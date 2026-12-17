#!/usr/bin/env node
// The orchestrator's queue (#324): which tickets of one or more specs start now, and in which lane.
//   queue.mjs <spec or ticket>... [-R owner/repo] [--areas <file>] [--running <ref[@machine],...>] [--machines <id,...>] [--off <id,...>] [--builders <n>]
// Refs are owner/repo#n, issue URLs, or #n with -R. Open tickets come from tracker.mjs next; --areas is a JSON
// object from ticket ref to the paths it is likely to touch. Tickets of one repo whose areas overlap form one
// lane, in blocker order, and a lane runs one ticket at a time. Running: claimed tickets plus --running (lanes
// alive without a claim). Prints { lanes, running, start, waiting, end } as JSON; `end` is "done" when no ticket
// is open, "owner" when nothing runs or can start and the rest waits for a person, else null. In a repo with an open
// broken-base issue (#421) only that fix starts; the other ready tickets wait for it.
// --machines (#536) names the reachable machines and ref@machine where a running ticket is. With two or more known,
// --builders caps each machine, and tickets that overlap only in part may start on different ones. The output then
// adds `machines` (running, free) and per start `notOn` (machines), `notWith` (tickets) and `overlaps` (tickets it
// shares an area with). place.mjs pick reads all of it.
// --off (#537) names the linked machines that do not answer. A ticket not in --running is looked up by the placement
// line on it: on a machine that is off its state is unknown, so it is not started and stands in `waiting`. With several
// machines, or one off, `waiting` also names each ready ticket that does not start now, with the reason.
// A repo that builds into a shared target dir (#589; sharedBuilds reads it from the repo, and counts one it cannot read
// as shared) takes one builder per machine, across repos, however many tickets are ready: --builders raises it.
// The command prints `shared` (repo to the reason it counts) for place.mjs pick.
// A start with `batch` (#603) is one lane that builds those tickets, in that order, in one PR: up to four of one spec in
// an internal repo, each pair sharing an area, each with expected tier 0 or 1 and no open blocker outside the batch.
// --running names such a lane as owner/repo#1+2+3.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { frontier, missingTools } from './tracker.mjs';
import { isMain } from './lib/is-main.mjs';
import { capsOf, laneRef, machineName, placedOn, plural, repoOfRef, ticketsIn } from './lib/lane-threads.mjs';
import { EXPOSURE, exposureOf } from './risk-tier.mjs';

const USAGE = 'usage: queue.mjs <spec or ticket>... [-R owner/repo] [--areas <file>] [--running <ref[@machine],...>] [--machines <id,...>] [--off <id,...>] [--builders <n>]';
export const BROKEN_BASE = 'broken-base';
const OWNER_LABELS = {
  'ready-for-human': 'needs a person (ready-for-human)',
  'plan:grill': 'a decision to settle with the owner (plan:grill)',
  'plan:prototype': 'a prototype to react to with the owner (plan:prototype)',
};

export function toRef(value, repo) {
  const s = String(value).trim();
  const url = /github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)/.exec(s);
  if (url) return `${url[1]}#${url[2]}`.toLowerCase();
  const full = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(s);
  if (full) return `${full[1]}#${full[2]}`.toLowerCase();
  const bare = /^#?(\d+)$/.exec(s);
  if (bare && repo) return `${repo}#${bare[1]}`.toLowerCase();
  throw new Error(`cannot read ticket ref ${s}${bare ? ' without -R owner/repo' : ''}`);
}

const repoOf = ref => ref.slice(0, ref.lastIndexOf('#'));
const issueArg = ref => `https://github.com/${repoOf(ref)}/issues/${ref.slice(ref.lastIndexOf('#') + 1)}`;
const labels = t => (t.labels ?? []).map(l => l.name ?? l);
const isParent = i => labels(i).some(l => l === 'plan:spec' || l === 'plan:map') || (i.subIssuesSummary?.total ?? 0) > 0;

export function collect(gh, refs, { has } = {}) {
  const tickets = new Map();
  const add = (rows, state) => {
    for (const r of rows) {
      const ref = toRef(r.url);
      const blockedBy = (r.blockedBy ?? []).map(b => toRef(b, repoOf(ref)));
      const blockers = state === 'running' ? { blockedBy: [], startedBefore: blockedBy } : { blockedBy };
      tickets.set(ref, { ref, number: r.number, title: r.title, url: r.url, labels: labels(r), state, ...blockers, reason: r.reason });
    }
  };
  const loose = [];
  const order = [];
  for (const ref of refs) {
    const head = JSON.parse(gh(['issue', 'view', issueArg(ref), '--json', 'url,labels,subIssues,subIssuesSummary']));
    if (!isParent(head)) { loose.push(issueArg(ref)); order.push(ref); continue; }
    order.push(...(head.subIssues?.nodes ?? []).filter(s => s.url).map(s => toRef(s.url)));
    const f = frontier(gh, { parent: issueArg(ref), has });
    add(f.ready, 'ready'); add(f.blocked, 'blocked'); add(f.claimed, 'running'); add(f.unprovable, 'owner');
  }
  if (loose.length) {
    const f = frontier(gh, { tickets: loose, has });
    add(f.ready, 'ready'); add(f.blocked, 'blocked'); add(f.claimed, 'running'); add(f.unprovable, 'owner');
  }
  const rank = ref => (order.includes(ref) ? order.indexOf(ref) : order.length);
  return [...tickets.values()].sort((a, b) => rank(a.ref) - rank(b.ref));
}

const norm = area => String(area).trim().replace(/\\/g, '/').replace(/^\.(\/|$)/, '').replace(/\/+$/, '').toLowerCase();
const wholeRepo = '';
const overlaps = (a, b) => a === b || a === wholeRepo || b === wholeRepo || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

function areasOf(areas, ref) {
  const entry = Object.entries(areas).find(([k]) => toRef(k, repoOf(ref)) === ref);
  return (entry?.[1] ?? []).map(norm);
}

function blockerOrder(group) {
  const inGroup = new Set(group.map(t => t.ref));
  const done = new Set();
  const order = [];
  while (order.length < group.length) {
    const next = group.find(t => !done.has(t.ref) && t.blockedBy.every(b => !inGroup.has(b) || done.has(b)))
      ?? group.find(t => !done.has(t.ref));
    done.add(next.ref);
    order.push(next);
  }
  return order;
}

export function lanes(tickets, areas = {}) {
  const parent = new Map(tickets.map(t => [t.ref, t.ref]));
  const root = r => (parent.get(r) === r ? r : root(parent.get(r)));
  const touched = tickets.map(t => ({ t, areas: areasOf(areas, t.ref) }));
  for (const [i, a] of touched.entries()) {
    for (const b of touched.slice(i + 1)) {
      if (repoOf(a.t.ref) !== repoOf(b.t.ref)) continue;
      if (a.areas.some(x => b.areas.some(y => overlaps(x, y)))) parent.set(root(b.t.ref), root(a.t.ref));
    }
  }
  const groups = new Map();
  for (const { t, areas: own } of touched) {
    const g = groups.get(root(t.ref)) ?? { repo: repoOf(t.ref), areas: new Set(), tickets: [] };
    own.forEach(a => g.areas.add(a));
    g.tickets.push(t);
    groups.set(root(t.ref), g);
  }
  return [...groups.values()].map(g => ({ repo: g.repo, areas: [...g.areas].sort(), tickets: blockerOrder(g.tickets) }));
}

const touches = (area, t) => t.areas.some(other => overlaps(area, other));
const isWholeRepo = t => t.areas.includes(wholeRepo);

function relation(a, b) {
  if (repoOf(a.ref) !== repoOf(b.ref) || !a.areas.some(x => touches(x, b))) return 'apart';
  const inPart = a.areas.some(x => !touches(x, b)) && b.areas.some(x => !touches(x, a));
  return inPart ? 'part' : 'lane';
}

const withAreas = (tickets, areas) => tickets.map(t => ({ ...t, areas: areasOf(areas, t.ref) }));
const wholeRepoLast = tickets => [...tickets.filter(t => !isWholeRepo(t)), ...tickets.filter(isWholeRepo)];

export function lanesPerPair(tickets, areas = {}) {
  const groups = [];
  for (const t of wholeRepoLast(withAreas(tickets, areas))) {
    const group = groups.find(g => g.every(other => relation(t, other) === 'lane'));
    if (group) group.push(t);
    else groups.push([t]);
  }
  return groups.map(g => ({ repo: repoOf(g[0].ref), areas: [...new Set(g.flatMap(t => t.areas))].sort(), tickets: blockerOrder(g) }));
}

const refsOf = t => t.batch ?? [t.ref];
const blocks = (a, b) => refsOf(a).some(ref => [...(b.blockedBy ?? []), ...(b.startedBefore ?? [])].includes(ref));

const MAX_BATCH = 4;

// Tickets one lane builds, seen as one ticket.
function asOne(members) {
  if (members.length === 1) return members[0];
  const batch = members.map(t => t.ref);
  const all = key => [...new Set(members.flatMap(t => t[key] ?? []))].filter(ref => !batch.includes(ref));
  return { ...members[0], batch, areas: all('areas'), blockedBy: all('blockedBy'), startedBefore: all('startedBefore') };
}

function batchFrom(first, candidates, mayShare) {
  const batch = [first];
  const inBatch = ref => batch.some(t => t.ref === ref);
  const fits = t => !inBatch(t.ref) && t.blockedBy.every(inBatch) && batch.every(other => mayShare(t, other));
  while (batch.length < MAX_BATCH) {
    const next = candidates.find(fits);
    if (!next) break;
    batch.push(next);
  }
  return asOne(batch);
}

function buildersOf(alive, together) {
  let groups = [];
  for (const t of alive) {
    const own = groups.filter(g => g.some(other => together(t, other)));
    groups = [...groups.filter(g => !own.includes(g)), [...own.flat(), t]];
  }
  return groups.map(asOne);
}

function mayStartBeside(t, going, ready) {
  if (going.some(g => relation(t, g) === 'lane' || blocks(t, g) || blocks(g, t))) return false;
  if (!isWholeRepo(t)) return true;
  const sameRepo = other => other.ref !== t.ref && repoOf(other.ref) === repoOf(t.ref);
  return !going.some(sameRepo) && !ready.some(r => sameRepo(r) && !isWholeRepo(r));
}

const startOf = t => ({ ref: t.ref, ...(t.batch ? { batch: t.batch } : {}) });
const overlapsOf = (t, going) => going.filter(g => g.ref !== t.ref && relation(t, g) === 'part').map(g => g.ref);

function roomFor(starts, running, machines, { caps, isShared }) {
  const going = [...running, ...starts];
  const slots = machines.map(machine => {
    const here = running.filter(r => r.machine === undefined || r.machine === machine);
    const free = Math.max(0, caps.all - here.length);
    const sharedFree = Math.min(free, Math.max(0, caps.shared - here.filter(r => isShared(r.ref)).length));
    return { machine, running: here.length, free, sharedFree, takesOverlap: free > 0 && !here.some(r => overlapsOf(r, going).length) };
  });
  const overlapping = starts.filter(s => overlapsOf(s, going).length);
  const building = starts.filter(s => isShared(s.ref));
  const fits = starts.length <= slots.reduce((sum, s) => sum + s.free, 0)
    && overlapping.length <= slots.filter(s => s.takesOverlap).length
    && building.length <= slots.reduce((sum, s) => sum + s.sharedFree, 0)
    && building.filter(s => overlapping.includes(s)).length <= slots.filter(s => s.takesOverlap && s.sharedFree > 0).length;
  return { fits, slots, overlapping, going };
}

function startOnMachines(queued, { outside, caps, isShared, machines, on, stateOf, together, mayShare, candidates }) {
  const alive = buildersOf([...queued.filter(t => ['running', 'unknown'].includes(stateOf(t))), ...outside].map(t => ({ ...t, machine: on[t.ref] })), together);
  const ready = queued.filter(t => stateOf(t) === 'ready');
  const starts = [];
  const free = t => !starts.some(s => refsOf(s).includes(t.ref));
  const canStart = t => mayStartBeside(t, [...alive, ...starts], ready) && roomFor([...starts, t], alive, machines, { caps, isShared }).fits;
  for (const t of wholeRepoLast(blockerOrder(ready))) {
    if (!free(t)) continue;
    const start = [batchFrom(t, candidates.filter(free), mayShare), t].find(canStart);
    if (start) starts.push(start);
  }
  const { slots, overlapping, going } = roomFor(starts, alive, machines, { caps, isShared });
  const building = [...alive, ...starts].filter(t => isShared(t.ref)).map(t => t.ref);
  const sharedLeft = slots.reduce((sum, s) => sum + s.sharedFree, 0) - starts.filter(t => isShared(t.ref)).length;
  const start = starts.map(t => {
    const overlap = overlapping.includes(t);
    return {
      ...startOf(t),
      notOn: slots.filter(s => (overlap ? !s.takesOverlap : !s.free) || (isShared(t.ref) && !s.sharedFree)).map(s => s.machine),
      notWith: overlap ? overlapping.filter(o => o !== t).map(o => o.ref) : [],
      overlaps: overlapsOf(t, going),
    };
  });
  return { running: alive.filter(t => stateOf(t) !== 'unknown').length, start, machines: slots.map(({ machine, running: count, free }) => ({ machine, running: count, free })),
    building: sharedLeft <= 0 ? [...new Set(building)] : null };
}

function startPerLane(queued, { laneList, outside, caps, isShared, stateOf, together, mayShare, candidates }) {
  const byRef = new Map(queued.map(t => [t.ref, t]));
  const ticketsOf = lane => lane.tickets.map(t => byRef.get(t.ref));
  const isRunning = t => stateOf(t) === 'running';
  const builders = buildersOf([...laneList.flatMap(ticketsOf).filter(isRunning), ...outside], together);
  const running = builders.filter(b => refsOf(b).some(ref => byRef.has(ref))).length;
  const building = builders.map(b => b.ref).filter(isShared);
  const start = [];
  for (const lane of laneList.map(ticketsOf)) {
    if (running + start.length >= caps.all) break;
    if (lane.some(isRunning)) continue;
    const next = lane.find(t => stateOf(t) === 'ready');
    if (!next || (isShared(next.ref) && building.length >= caps.shared)) continue;
    start.push(startOf(batchFrom(next, candidates.filter(t => lane.includes(t)), mayShare)));
    if (isShared(next.ref)) building.push(next.ref);
  }
  return { running, start, building: building.length >= caps.shared ? building : null };
}

function heldBackBy(t, laneList, going, sharedWhy) {
  const lane = laneList.find(l => l.tickets.some(x => x.ref === t.ref)).tickets.map(x => x.ref);
  const before = going.filter(g => lane.includes(g.ref) || relation(t, g) === 'lane' || blocks(t, g) || blocks(g, t)).map(g => g.ref);
  if (before.length) return `goes after ${before.join(', ')}: they share files or one blocks the other`;
  if (sharedWhy) return sharedWhy;
  if (isWholeRepo(t)) return 'changes the whole repo, so it goes last';
  return 'no machine has room: each is at its builder cap or already has a lane for an overlapping ticket';
}

export function brokenBases(gh, repos) {
  const broken = {};
  for (const repo of new Set(repos)) {
    const open = JSON.parse(gh(['issue', 'list', '-R', repo, '--state', 'open', '--label', BROKEN_BASE, '--json', 'url']));
    if (open.length) broken[repo] = open.map(i => toRef(i.url));
  }
  return broken;
}

export function placements(gh, tickets, { machines = [], off = [], on = {} } = {}) {
  const read = tickets.filter(t => !on[t.ref] && (off.length || t.state === 'running'));
  return Object.fromEntries(read.map(t => {
    const { comments } = JSON.parse(gh(['issue', 'view', issueArg(t.ref), '--json', 'comments']));
    return [t.ref, placedOn(comments, [...machines, ...off])];
  }).filter(([, machine]) => machine));
}

const READ_RAW = 'Accept: application/vnd.github.raw+json';
const CARGO_COMMAND = /(^|[\s;&|(])cargo(\s|$)/;

function fileOnDefaultBranch(gh, repo, file) {
  try {
    return gh(['api', '-H', READ_RAW, `repos/${repo}/contents/${file}`]);
  } catch (e) {
    if (/HTTP 404|Not Found/.test(String(e.stderr ?? e.message))) return null;
    throw e;
  }
}

function sharedReason(gh, repo) {
  const cargo = (fileOnDefaultBranch(gh, repo, '.github/bstack-checks.txt') ?? '').split('\n').map(l => l.trim())
    .find(l => l && !l.startsWith('#') && CARGO_COMMAND.test(l));
  if (cargo) return `a cargo command in .github/bstack-checks.txt: ${cargo}`;
  return fileOnDefaultBranch(gh, repo, 'Cargo.toml') === null ? null : 'a Cargo.toml on its default branch';
}

export function sharedBuilds(gh, repos) {
  const shared = {};
  for (const repo of new Set(repos.map(r => r.toLowerCase()))) {
    try {
      const why = sharedReason(gh, repo);
      if (why) shared[repo] = why;
    } catch (e) {
      shared[repo] = `it could not be read (${String(e.stderr || e.message).trim().split('\n')[0]}), so it counts as shared`;
    }
  }
  return shared;
}

const EXPECTED_TIER_0_OR_1 = /^Expected tier:[ \t]*[01](?![\d|])/m;
const needsOwnPr = t => labels(t).some(l => OWNER_LABELS[l] || l.startsWith('plan:') || l === BROKEN_BASE);

function isInternal(gh, repo) {
  try { return exposureOf(fileOnDefaultBranch(gh, repo, EXPOSURE) ?? '') === 'internal'; } catch { return false; }
}

function cached(read) {
  const known = new Map();
  return key => (known.has(key) ? known.get(key) : known.set(key, read(key)).get(key));
}

// The spec of each ticket that may share a PR with another one, read only where two tickets of an internal repo overlap.
export function batchable(gh, tickets, { areas = {}, has } = {}) {
  const internal = cached(repo => isInternal(gh, repo));
  const isSpec = cached(url => labels(JSON.parse(gh(['issue', 'view', url, '--json', 'labels']))).includes('plan:spec'));
  const listed = withAreas(tickets, areas);
  const sharesAnArea = t => listed.some(other => other.ref !== t.ref && relation(t, other) !== 'apart');
  const read = listed.filter(t => t.state !== 'owner' && !needsOwnPr(t) && !isWholeRepo(t) && sharesAnArea(t) && internal(repoOf(t.ref)));
  return Object.fromEntries(read.flatMap(t => {
    const { body, parent } = JSON.parse(gh(['issue', 'view', issueArg(t.ref), '--json', 'body,parent']));
    const fits = EXPECTED_TIER_0_OR_1.test(body ?? '') && !missingTools(body, has).length && parent && isSpec(parent.url);
    return fits ? [[t.ref, toRef(parent.url)]] : [];
  }));
}

const heldFor = (ref, broken) => `the base of ${repoOf(ref)} is broken: waits for the fix in ${broken[repoOf(ref)].join(', ')}`;

function waitsFor(t, all) {
  const label = labels(t).find(l => OWNER_LABELS[l]);
  if (label) return OWNER_LABELS[label];
  if (t.reason) return `cannot be proven here: ${t.reason}`;
  return `blocked by ${t.blockedBy.map(b => (all.has(b) ? b : `${b} (outside the queue)`)).join(', ')}`;
}

export function plan(tickets, { areas = {}, running = [], builders = null, broken = {}, machines = [], off = [], on: live = {}, placed = {}, shared = {}, specs = {} } = {}) {
  const caps = capsOf(builders);
  const sharedBy = new Map(Object.entries(shared).map(([repo, why]) => [repo.toLowerCase(), why]));
  const isShared = ref => sharedBy.has(repoOfRef(ref));
  const liveLanes = running.map(ticketsIn);
  const alive = new Set(liveLanes.flat());
  const isClaimed = t => t.state === 'running';
  const onOff = t => off.includes(placed[t.ref]) && !alive.has(t.ref) && (isClaimed(t) || !labels(t).some(l => OWNER_LABELS[l]));
  const unknown = new Set(tickets.filter(onOff).map(t => t.ref));
  const on = { ...Object.fromEntries(tickets.filter(t => placed[t.ref] && (isClaimed(t) || onOff(t))).map(t => [t.ref, placed[t.ref]])), ...live };
  const all = new Map(tickets.map(t => [t.ref, t]));
  const heldByBase = t => (broken[repoOf(t.ref)] ?? []).length > 0 && !broken[repoOf(t.ref)].includes(t.ref);
  const stateOf = t => (unknown.has(t.ref) ? 'unknown' : alive.has(t.ref) ? 'running'
    : t.state === 'ready' && labels(t).some(l => OWNER_LABELS[l]) ? 'owner'
      : t.state === 'ready' && heldByBase(t) ? 'held' : t.state);
  const severalMachines = new Set([...machines, ...Object.values(on)]).size > 1;
  const laneList = (severalMachines ? lanesPerPair : lanes)(tickets, areas).map((lane, i) => ({
    lane: i + 1, repo: lane.repo, areas: lane.areas,
    tickets: lane.tickets.map(t => ({ ref: t.ref, number: t.number, title: t.title, url: t.url, state: stateOf(t), ...(severalMachines && on[t.ref] ? { machine: on[t.ref] } : {}) })),
  }));
  const inQueue = new Set(tickets.map(t => t.ref));
  const queued = withAreas(tickets, areas);
  const mayShare = (a, b) => Boolean(specs[a.ref]) && specs[a.ref] === specs[b.ref] && relation(a, b) !== 'apart';
  const liveLaneOf = t => liveLanes.find(refs => refs.includes(t.ref));
  // Two overlapping lanes never run on one machine, so claimed tickets there that may share a PR are one builder.
  const together = (a, b) => (liveLaneOf(a) && liveLaneOf(b) ? liveLaneOf(a) === liveLaneOf(b) : a.machine === b.machine && mayShare(a, b));
  const choice = {
    outside: withAreas([...alive].filter(ref => !inQueue.has(ref)).map(ref => ({ ref })), areas),
    candidates: queued.filter(t => ['ready', 'blocked'].includes(stateOf(t))), caps, isShared, stateOf, together, mayShare,
  };
  const { running: runningCount, start: chosen, building, ...perMachine } = severalMachines
    ? startOnMachines(queued, { ...choice, machines, on })
    : startPerLane(queued, { ...choice, laneList });
  const only = machines[0] ?? Object.values(on)[0];
  const place = severalMachines ? 'every machine' : only ? machineName(only) : 'this machine';
  const sharedWhy = t => building && isShared(t.ref)
    && `its repo builds into a shared target dir (${sharedBy.get(repoOfRef(t.ref))}): ${place} holds ${plural(caps.shared, 'such builder')} at a time, now ${building.join(', ')}`;
  const listed = new Map(laneList.flatMap(l => l.tickets.map(t => [t.ref, { ...t, lane: l.lane }])));
  const start = chosen.map(({ ref, ...placing }) => ({ ...listed.get(ref), ...placing }));
  const ownRunning = tickets.some(t => stateOf(t) === 'running');
  const end = !tickets.length ? 'done' : !ownRunning && !start.length ? 'owner' : null;
  const reasons = {
    held: t => heldFor(t.ref, broken),
    unknown: t => `its lane is on ${machineName(on[t.ref])}, which is off: state unknown, so it is not started again`,
    ready: t => heldBackBy(touched.get(t.ref), laneList, going, sharedWhy(t)),
  };
  const started = new Set(start.flatMap(refsOf));
  const touched = new Map(queued.map(t => [t.ref, t]));
  const going = [...touched.values()].filter(t => started.has(t.ref) || ['running', 'unknown'].includes(stateOf(t)));
  const namesReady = severalMachines || off.length > 0;
  const waits = ['owner', 'blocked', 'held', 'unknown', ...(namesReady ? ['ready'] : [])];
  const listedAsWaiting = t => waits.includes(t.state) || (t.state === 'ready' && sharedWhy(t));
  const waiting = laneList.flatMap(l => l.tickets).filter(t => listedAsWaiting(t) && !started.has(t.ref))
    .map(t => ({ ref: t.ref, url: t.url, title: t.title, for: (reasons[t.state] ?? (() => waitsFor(all.get(t.ref), all)))(t) }));
  return { lanes: laneList, running: runningCount, ...perMachine, start, waiting, end };
}

export function parseArgs(argv) {
  const out = { refs: [], repo: null, areas: null, running: [], machines: [], off: [], on: {}, builders: null };
  const used = new Set();
  const value = (flag, v) => {
    const option = flag === '--repo' ? '-R' : flag;
    if (option !== '--running' && used.has(option)) throw new Error(`${flag} is repeated\n${USAGE}`);
    used.add(option);
    if (v === undefined || v.startsWith('-')) throw new Error(`${flag} needs a value\n${USAGE}`);
    return v;
  };
  const raw = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-R' || a === '--repo') out.repo = value(a, argv[++i]);
    else if (a === '--areas') out.areas = value(a, argv[++i]);
    else if (a === '--running') out.running.push(...value(a, argv[++i]).split(',').filter(Boolean));
    else if (a === '--machines' || a === '--off') {
      const ids = [...new Set(value(a, argv[++i]).split(',').map(m => m.trim()).filter(Boolean))];
      if (!ids.length) throw new Error(`${a} needs at least one machine\n${USAGE}`);
      out[a.slice(2)] = ids;
    } else if (a === '--builders') {
      out.builders = Number(value(a, argv[++i]));
      if (!Number.isInteger(out.builders) || out.builders < 1) throw new Error(`--builders needs a whole number above 0\n${USAGE}`);
    } else if (a.startsWith('-')) throw new Error(`unknown flag ${a}\n${USAGE}`);
    else raw.push(a);
  }
  if (!raw.length) throw new Error(USAGE);
  if (out.off.length && !out.machines.length) throw new Error(`--off needs --machines\n${USAGE}`);
  const both = out.off.find(id => out.machines.includes(id));
  if (both) throw new Error(`${both} is in --machines and --off\n${USAGE}`);
  out.refs = raw.map(r => toRef(r, out.repo));
  out.running = out.running.map(entry => {
    const [, ticket, machine] = /^([^@]*)(?:@(.*))?$/.exec(entry.trim());
    const [first, ...more] = ticket.split('+');
    const head = toRef(first, out.repo);
    const tickets = [head, ...more.map(n => toRef(n, repoOf(head)))];
    if (tickets.some(ref => repoOf(ref) !== repoOf(head))) throw new Error(`--running ${entry} names two repos in one lane\n${USAGE}`);
    const ref = laneRef(tickets);
    if (machine === undefined) return ref;
    if (!machine) throw new Error(`--running ${entry} names no machine after @\n${USAGE}`);
    if (!out.machines.length) throw new Error(`--running ${entry} names a machine, so --machines is needed\n${USAGE}`);
    for (const one of tickets) {
      if ((out.on[one] ?? machine) !== machine) throw new Error(`--running puts ${one} on two machines\n${USAGE}`);
      out.on[one] = machine;
    }
    return ref;
  });
  return out;
}

export const realGh = args => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, maxBuffer: 64 << 20 });

if (isMain(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const areas = args.areas ? JSON.parse(fs.readFileSync(args.areas, 'utf8').replace(/^﻿/, '')) : {};
    const tickets = collect(realGh, args.refs);
    const broken = brokenBases(realGh, tickets.map(t => repoOf(t.ref)));
    const placed = args.machines.length ? placements(realGh, tickets, args) : {};
    const shared = sharedBuilds(realGh, [...tickets.map(t => repoOf(t.ref)), ...args.running.map(repoOf)]);
    const specs = batchable(realGh, tickets, { areas });
    const result = { ...plan(tickets, { ...args, areas, broken, placed, shared, specs }), shared };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (e) {
    process.stderr.write(`queue: ${String(e.stderr || e.message || e).trim()}\n`);
    process.exit(1);
  }
}
