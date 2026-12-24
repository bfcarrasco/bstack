#!/usr/bin/env node
// Where the orchestrator starts a lane (#325): a slot is one machine and one Claude account.
//   place.mjs quota [--settings <file>]   probes each Claude account in T3's settings once
//   place.mjs machines <owner/repo>... [--run <file>] [--round <file>]   which machines a round uses (#537)
//   place.mjs pick [--run <file>] [--round <file>] [--queue <file>] [--builders <n>]
// The round is read from stdin without --round: { links, environments, quota, pin?, normal? }, T3's own answers (links,
// and per machine platform, capabilities, projects and threads). `machines` prints { machines, off, running, skipped, args }:
// `args` goes to queue.mjs as it is, `skipped` to the report. `pick` places the `start` list of queue.mjs (--queue), or the round's
// own { repo, tickets }. --run names a file { environments } with what stays the same for a whole run (platform,
// capabilities, projects), so a round's own environments need only their threads (#864). `pick` prints { placed, waiting }: per placed ticket its slot, the line the orchestrator posts
// on it and extra constraints for its brief; per waiting ticket why no machine may take it now. `pin` maps a ticket to
// the only machine it may run on, `normal` lists those that keep the normal profile where an account has a lean one
// (#601). A machine's cap counts every lane thread on it. A lane of a repo that builds into a shared target dir (#589)
// also counts against the cap of one such builder per machine, across repos, unless --builders raises it. `shared` (repo
// to why, queue.mjs prints it) names those repos; without it the command reads them from the repos of the round, and a
// repo it cannot read counts as shared. A start with a `batch` (#603) is one lane: its `placed` names the batch, and the
// `lane` its thread title starts with.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain } from './lib/is-main.mjs';
import { isLean, normalOf } from './lib/lean.mjs';
import { capsOf, HOLDS_A_PROCESS, laneOf, laneRef, machineName, plural, repoOfRef, ticketsIn } from './lib/lane-threads.mjs';
import { realGh, sharedBuilds } from './queue.mjs';

const USAGE = 'usage: place.mjs quota [--settings <file>] | machines <owner/repo>... [--run <file>] [--round <file>] | pick [--run <file>] [--round <file>] [--queue <file>] [--builders <n>]';
const CLAUDE_DRIVER = 'claudeAgent';
const PROBE_ARGS = ['-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--max-turns', '1'];

export const settingsFile = () => path.join(os.homedir(), '.t3', 'userdata', 'settings.json');
const expandHome = dir => (/^~($|[\\/])/.test(dir) ? path.join(os.homedir(), dir.slice(1)) : dir);

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

const realAccountId = configDir => {
  try {
    return readJson(path.join(configDir, '.claude.json')).oauthAccount?.accountUuid ?? null;
  } catch {
    return null;
  }
};

export function accounts(settings, accountIdOf = realAccountId) {
  const enabled = Object.entries(settings.providerInstances ?? {}).filter(([, p]) => p.driver === CLAUDE_DRIVER && p.enabled !== false)
    .sort(([a], [b]) => a.localeCompare(b));
  const firstOn = new Map();
  return enabled.map(([id, p]) => {
    const configDir = expandHome(p.config?.homePath ?? '~/.claude');
    const accountId = accountIdOf(configDir);
    if (accountId && !firstOn.has(accountId)) firstOn.set(accountId, id);
    return { id, configDir, account: accountId ? firstOn.get(accountId) : id, read: Boolean(accountId) };
  });
}

export function quotaOf(streamJson) {
  const event = streamJson.split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(e => e?.type === 'rate_limit_event');
  const info = event?.rate_limit_info;
  if (!info) return { status: 'unknown' };
  const windows = Object.values(info.unifiedWindows ?? {});
  const used = Math.max(info.utilization ?? 0, ...windows.map(w => w.utilization ?? 0));
  const blocking = windows.filter(w => w.status === 'rejected');
  const resets = blocking.map(w => w.resetsAt).filter(Number.isFinite);
  const latestReset = resets.length ? Math.max(...resets) : null;
  const resetsAt = blocking.length ? latestReset : info.resetsAt;
  return { status: info.status, left: Math.round((1 - used) * 100) / 100, resetsAt };
}

const realProbe = configDir => spawnSync('claude', PROBE_ARGS, {
  input: 'Reply with OK only.', encoding: 'utf8', timeout: 60000,
  env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
}).stdout ?? '';

const UNREAD = { status: 'unknown', why: 'its account could not be read' };

export function quota(settings, probe = realProbe, accountIdOf = realAccountId) {
  const all = accounts(settings, accountIdOf);
  const probed = new Map(all.filter(a => a.read && a.account === a.id).map(a => [a.id, quotaOf(probe(a.configDir))]));
  return Object.fromEntries(all.map(a => [a.id, { account: a.account, ...(a.read ? probed.get(a.account) : UNREAD) }]));
}

const accountsIn = (q = {}) => id => q[id]?.account ?? normalOf(id);

const utc = epoch => `${new Date(epoch * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const repoOf = ref => ref.slice(0, ref.lastIndexOf('#'));
const onGithub = p => /^github\.com\/(.+)$/.exec(p.repositoryIdentity?.canonicalKey?.toLowerCase() ?? '')?.[1];
const LINUX_ONLY_REPOS = new Set(['bfcarrasco/bstack']);
const sameName = (a, b) => a.split('/')[1] === b.split('/')[1];

// A repo that moved keeps its old owner in T3, on each machine by itself, so a name that does not match is looked up.
function projectOf(env, repo, currentName) {
  const wanted = repo.toLowerCase();
  const projects = (env.projects ?? []).filter(p => !p.archivedAt && !p.deletedAt && onGithub(p));
  return projects.find(p => onGithub(p) === wanted)
    ?? projects.sort((a, b) => sameName(onGithub(b), wanted) - sameName(onGithub(a), wanted))
      .find(p => currentName(onGithub(p))?.toLowerCase() === wanted);
}

function unfitFor(env, repo, currentName, repoName = repo) {
  if (!projectOf(env, repo, currentName)) return `has no clone of ${repoName}`;
  if (!LINUX_ONLY_REPOS.has(repo.toLowerCase()) || env.platform?.os === 'linux') return null;
  return `is ${env.platform?.os ? `on ${env.platform.os}` : 'on an unknown platform'}, and lanes of ${repoName} run on Linux only`;
}

function offReason(link, env) {
  if (link && link.status !== 'reachable') return [`link ${link.status}`, link.lastError].filter(Boolean).join(', ');
  if (!env) return 'it was not read';
  if (env.error) return `it did not answer: ${env.error}`;
  return null;
}

function machinesOf({ links, environments }) {
  if (!links) return environments.map(env => ({ id: env.environmentId, env, off: offReason(null, env) }));
  const linked = links.links ?? [];
  return [{ environmentId: links.environmentId }, ...linked].map(({ environmentId: id, label }) => {
    const env = environments.find(e => e.environmentId === id);
    return { id, label, env, off: offReason(linked.find(l => l.environmentId === id), env) };
  });
}

function lanesOn(env) {
  const alive = (env.threads ?? []).filter(t => !t.settled).map(laneOf).filter(lane => lane && lane.running !== false)
    .sort((a, b) => Number(b.running === true) - Number(a.running === true));
  return [...new Set(alive.map(lane => `${lane.repo}#${(lane.tickets ?? [lane.ticket]).join('+')}`.toLowerCase()))];
}

export function machines(round, repos, currentName = name => name) {
  if (!round.links?.environmentId || !Array.isArray(round.environments)) throw new Error('machines needs links and environments');
  if (!repos.length) throw new Error('machines needs at least one owner/repo');
  const all = machinesOf(round).map(m => ({ ...m, unfit: m.off ? [] : repos.map(repo => unfitFor(m.env, repo, currentName)).filter(Boolean) }));
  const on = all.filter(m => !m.off);
  const usable = on.filter(m => m.unfit.length < repos.length).map(m => m.id);
  const off = all.filter(m => m.off).map(m => m.id);
  const title = m => (m.label ? `${machineName(m.id)} (${m.label})` : machineName(m.id));
  const skipped = all.flatMap(m => (m.off ? [`${title(m)} is off: ${m.off}`] : m.unfit.map(why => `${title(m)} ${why}`)));
  if (!usable.length) throw new Error(`no machine can take a lane for ${repos.join(', ')}: ${skipped.join('; ')}`);
  const seen = new Set();
  const running = on.flatMap(m => lanesOn(m.env).flatMap(ref => {
    const tickets = ticketsIn(ref).filter(one => !seen.has(one));
    tickets.forEach(one => seen.add(one));
    return tickets.length ? [`${laneRef(tickets)}@${m.id}`] : [];
  }));
  const flags = { '--machines': usable, '--off': off, '--running': running };
  const args = Object.entries(flags).filter(([, list]) => list.length).map(([flag, list]) => `${flag} "${list.join(',')}"`).join(' ');
  return { machines: usable, off, running, skipped, args };
}

const claudeIds = env => (env.capabilities?.providers ?? []).filter(p => p.driverKind === CLAUDE_DRIVER && p.canRunChildTask).map(p => p.providerInstanceId);

function slotsOf({ repo, keepsNormal, environments, quota: q = {}, now, currentName }) {
  const accountOf = accountsIn(q);
  const accountIds = [...new Set(environments.flatMap(claudeIds).map(accountOf))].sort();
  const accountName = id => `account ${accountIds.indexOf(id) + 1}`;
  const slots = [];
  const skipped = [];
  for (const env of environments) {
    const unfit = unfitFor(env, repo, currentName, 'the repo');
    if (unfit) { skipped.push(`${machineName(env.environmentId)} ${unfit}`); continue; }
    const project = projectOf(env, repo, currentName);
    const ids = claudeIds(env);
    for (const id of new Set(ids.map(accountOf))) {
      const profiles = ids.filter(other => accountOf(other) === id);
      const normal = profiles.find(other => !isLean(other));
      const profile = keepsNormal ? normal : profiles.find(isLean) ?? normal;
      if (!profile) { skipped.push(`${machineName(env.environmentId)} has only the lean profile of ${accountName(id)}`); continue; }
      const account = q[id] ?? { status: 'unknown' };
      const reset = Number.isFinite(account.resetsAt) ? account.resetsAt : null;
      if (account.status === 'rejected' && (reset === null || reset > now)) {
        skipped.push(`${accountName(id)} at its limit until ${reset === null ? 'an unknown reset' : utc(reset)}`);
        continue;
      }
      slots.push({ environmentId: env.environmentId, projectId: project.id, providerInstanceId: profile,
        left: typeof account.left === 'number' ? account.left : null, unread: account.why ? `the quota of ${accountName(id)} is unknown: ${account.why}` : null, name: `${machineName(env.environmentId)}, ${accountName(id)}${isLean(profile) ? ', lean profile' : ''}` });
    }
  }
  return { slots, skipped: [...new Set(skipped)] };
}

const byLoadThenQuota = (a, b) => a.running - b.running || (b.left ?? -1) - (a.left ?? -1)
  || a.environmentId.localeCompare(b.environmentId) || a.providerInstanceId.localeCompare(b.providerInstanceId);

function reasonFor(best, slots, skipped) {
  const others = slots.filter(s => s !== best);
  const parts = [`fewest running lanes (${best.running}${others.length ? `, against ${others.map(s => s.running).join(', ')}` : ''})`];
  const tied = others.filter(s => s.running === best.running);
  const percent = left => (left === null ? 'unknown' : `${Math.round(left * 100)} %`);
  if (best.left !== null && tied.some(s => (s.left ?? -1) < best.left)) parts.push(`most quota left in the tie (${percent(best.left)}, against ${tied.map(s => percent(s.left)).join(', ')})`);
  else if (tied.length) parts.push('a tie, taken in id order');
  if (best.unread) parts.push(`placed by running lanes alone: ${best.unread}`);
  if (skipped.length) parts.push(`skipped: ${skipped.join('; ')}`);
  return parts.join('; ');
}

const OVERLAP_CONSTRAINT = 'Put the label `overlap-lane` on the PR when you open it: `gh pr edit <pr> --add-label overlap-lane`. '
  + 'When the repo lacks the label, `node "<bstack scripts>/tracker.mjs" labels -R <owner/repo>` creates it.';
const batchConstraint = batch => `Build ${batch.join(', ')} in this order in one PR, by "Several tickets in one PR" of the ticket playbook.`;

function boardOf({ environments, quota, now, builders, shared = {}, machines: queued = [], currentName }) {
  const caps = capsOf(builders);
  const sharedBy = new Set(Object.keys(shared).map(repo => repo.toLowerCase()));
  const isShared = ref => sharedBy.has(repoOfRef(ref));
  const refOf = ({ ref, repo, batch }) => (batch ? laneRef(batch) : String(ref).includes('#') ? String(ref) : `${repo}#${ref}`).toLowerCase();
  const accountOf = accountsIn(quota);
  const keyOf = s => `${s.environmentId} ${accountOf(s.providerInstanceId)}`;
  const load = new Map();
  for (const { environmentId, threads = [] } of environments) {
    for (const { providerInstanceId } of threads.filter(t => t.providerInstanceId && HOLDS_A_PROCESS.has(t.status))) {
      const key = keyOf({ environmentId, providerInstanceId });
      load.set(key, (load.get(key) ?? 0) + 1);
    }
  }
  const queueFree = id => queued.find(m => m.machine === id)?.free ?? caps.all;
  const free = new Map(environments.map(env => [env.environmentId, Math.max(0, Math.min(caps.all - lanesOn(env).length, queueFree(env.environmentId)))]));
  const building = new Map(environments.map(env => [env.environmentId, lanesOn(env).filter(isShared)]));
  const perRepo = new Map();
  const placedAt = new Map();
  return {
    slotsFor({ repo, keepsNormal }) {
      const key = `${repo} ${keepsNormal}`;
      if (!perRepo.has(key)) perRepo.set(key, slotsOf({ repo, keepsNormal, environments, quota, now, currentName }));
      const { slots, skipped } = perRepo.get(key);
      return { slots: slots.map(s => ({ ...s, running: load.get(keyOf(s)) ?? 0 })), skipped };
    },
    closedTo(start, machine) {
      const beside = (start.notWith ?? []).find(ref => placedAt.get(ref) === machine);
      if (start.pin && start.pin !== machine) return `it must run on ${machineName(start.pin)}`;
      if (free.get(machine) === 0) return `${machineName(machine)} is at its cap of ${caps.all} builders`;
      if (isShared(refOf(start)) && building.get(machine).length >= caps.shared) {
        return `${machineName(machine)} is at its cap of ${plural(caps.shared, 'builder')} in a shared target dir: ${building.get(machine).join(', ')} build${building.get(machine).length === 1 ? 's' : ''} there`;
      }
      if (beside) return `${machineName(machine)} takes ${beside}, also an overlapping ticket`;
      if ((start.notOn ?? []).includes(machine)) return `${machineName(machine)} already has a lane for an overlapping ticket`;
      return null;
    },
    take(start, slot) {
      placedAt.set(start.ref, slot.environmentId);
      free.set(slot.environmentId, free.get(slot.environmentId) - 1);
      if (isShared(refOf(start))) building.get(slot.environmentId).push(refOf(start));
      load.set(keyOf(slot), slot.running + 1);
    },
  };
}

function optionsFor(start, board) {
  const { slots, skipped } = board.slotsFor(start);
  const closed = new Map([...new Set(slots.map(s => s.environmentId))].map(id => [id, board.closedTo(start, id)]).filter(([, why]) => why));
  const open = slots.filter(s => !closed.has(s.environmentId));
  return {
    start, open, hasSlot: slots.length > 0, why: [...new Set([...skipped, ...closed.values()])],
    machines: new Set(open.map(s => s.environmentId)).size, overlaps: Number((start.overlaps ?? []).length > 0),
  };
}

const hardestFirst = (a, b) => a.machines - b.machines || b.overlaps - a.overlaps;

function startsOf({ repo, tickets = [], start, pin = {}, normal = [] }) {
  const kept = new Set(normal.map(ref => String(ref).toLowerCase()));
  const pins = new Map(Object.entries(pin).map(([ref, machine]) => [ref.toLowerCase(), machine]));
  const starts = start ? start.map(s => ({ ...s, repo: repoOf(s.ref) })) : tickets.map(ticket => ({ ref: ticket, repo }));
  return starts.map(s => {
    const names = (s.batch ?? [s.ref]).flatMap(ref => [String(ref), `${s.repo}#${ref}`]).map(name => name.toLowerCase());
    return { ...s, pin: names.map(name => pins.get(name)).find(Boolean), keepsNormal: names.some(name => kept.has(name)) };
  });
}

export function pick(input, currentName = name => name) {
  const starts = startsOf(input);
  if (!Array.isArray(input.environments) || (!input.start && !starts.length) || starts.some(s => typeof s.repo !== 'string')) {
    throw new Error('pick needs repo, tickets and environments, or environments and the start list of queue.mjs');
  }
  const environments = machinesOf(input).filter(m => !m.off).map(m => m.env);
  const board = boardOf({ ...input, environments, builders: input.builders, now: input.now ?? Math.floor(Date.now() / 1000), currentName });
  const placed = new Map();
  const waiting = new Map();
  for (let left = starts; left.length;) {
    const { start, open, why, hasSlot } = left.map(s => optionsFor(s, board)).sort(hardestFirst)[0];
    left = left.filter(s => s !== start);
    if (open.length) {
      const best = [...open].sort(byLoadThenQuota)[0];
      board.take(start, best);
      placed.set(start, { best, reason: reasonFor(best, open, why) });
    } else waiting.set(start, { hasSlot, for: why.join('; ') || 'no Claude account can run a child task' });
  }
  if (starts.length && !placed.size && [...waiting.values()].every(w => !w.hasSlot)) {
    throw new Error([...waiting].map(([s, w]) => `no slot for ${s.repo}: ${w.for}`).filter((line, i, all) => all.indexOf(line) === i).join('\n'));
  }
  const waits = new Set([...waiting.keys()].map(s => s.ref));
  return {
    placed: starts.filter(s => placed.has(s)).map(s => {
      const { best, reason } = placed.get(s);
      const beside = (s.overlaps ?? []).filter(ref => !waits.has(ref));
      const apart = beside.length ? `apart from ${beside.join(', ')}, which shares files with it; ` : '';
      return {
        ticket: s.ref, ...(s.batch ? { batch: s.batch, lane: laneRef(s.batch) } : {}), environmentId: best.environmentId, projectId: best.projectId, providerInstanceId: best.providerInstanceId,
        line: `Placement: ${best.name}. Reason: ${apart}${reason}.`, constraints: [...(s.batch ? [batchConstraint(s.batch)] : []), ...(beside.length ? [OVERLAP_CONSTRAINT] : [])],
      };
    }),
    waiting: starts.filter(s => waiting.has(s)).map(s => ({ ticket: s.ref, for: waiting.get(s).for })),
  };
}

function settingsArg(args) {
  if (args.length === 0) return settingsFile();
  if (args.length === 2 && args[0] === '--settings') return args[1];
  throw new Error(USAGE);
}

const STDIN = 0;

function roundArgs(args, allowed) {
  const out = { rest: [] };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!flag.startsWith('-')) { out.rest.push(flag); continue; }
    const key = flag.slice(2);
    if (!allowed.includes(key)) throw new Error(`unknown flag ${flag}\n${USAGE}`);
    if (key in out || args[i + 1] === undefined) throw new Error(`${flag} needs one value\n${USAGE}`);
    out[key] = args[++i];
  }
  if ('builders' in out && !/^[1-9]\d*$/.test(out.builders)) throw new Error(`--builders needs a whole number above 0\n${USAGE}`);
  return out;
}

function currentNameOnGithub() {
  const known = new Map();
  return name => {
    if (!known.has(name)) {
      const r = spawnSync('gh', ['repo', 'view', name, '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { encoding: 'utf8', timeout: 45000 });
      known.set(name, r.status === 0 ? r.stdout.trim() : null);
    }
    return known.get(name);
  };
}

function reposOf(input) {
  const laneRepos = (input.environments ?? []).flatMap(env => lanesOn(env).map(repoOfRef));
  return [...startsOf(input).map(s => s.repo), ...laneRepos];
}

export function withRun(round, run) {
  const fixed = new Map((run.environments ?? []).map(env => [env.environmentId, env]));
  const unread = (round.environments ?? []).filter(env => !env.error && !env.projects && !fixed.has(env.environmentId));
  if (unread.length) {
    throw new Error(`not in the --run file: ${unread.map(env => machineName(env.environmentId)).join(', ')}; add its platform, capabilities and projects there`);
  }
  return { ...round, environments: round.environments?.map(env => ({ ...fixed.get(env.environmentId), ...env })) };
}

function readRound({ round = STDIN, run }) {
  const input = readJson(round);
  return run ? withRun(input, readJson(run)) : input;
}

function pickCommand(args) {
  const { queue, builders, rest, ...files } = roundArgs(args, ['round', 'run', 'queue', 'builders']);
  if (rest.length) throw new Error(USAGE);
  const input = readRound(files);
  if (queue) {
    const { start, machines: caps, shared } = readJson(queue);
    Object.assign(input, { start, machines: caps, shared });
  }
  if (builders) input.builders = Number(builders);
  input.shared ??= sharedBuilds(realGh, reposOf(input));
  return pick(input, currentNameOnGithub());
}

function machinesCommand(args) {
  const { rest, ...files } = roundArgs(args, ['round', 'run']);
  return machines(readRound(files), rest, currentNameOnGithub());
}

const MODES = {
  quota: args => quota(readJson(settingsArg(args))),
  machines: machinesCommand,
  pick: pickCommand,
};

if (isMain(import.meta.url)) {
  const mode = MODES[process.argv[2]];
  if (!mode) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    process.stdout.write(`${JSON.stringify(mode(process.argv.slice(3)))}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
