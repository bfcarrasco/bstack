#!/usr/bin/env node
// Where the orchestrator starts a lane (#325): a slot is one machine and one Claude account.
//   place.mjs quota [--settings <file>]   probes each Claude account in T3's settings once
//   place.mjs pick < {"repo", "tickets", "environments", "quota", "now"?}
// `pick` reads the slots from T3's own answers (capabilities, projects, threads per environment) and
// prints one placement per ticket, each with the line the orchestrator posts on that ticket.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain } from './lib/is-main.mjs';

const USAGE = 'usage: place.mjs quota [--settings <file>] | place.mjs pick < input';
const CLAUDE_DRIVER = 'claudeAgent';
export const HOLDS_A_PROCESS = new Set(['running', 'starting', 'preparing', 'queued']);
const PROBE_ARGS = ['-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--max-turns', '1'];

export const settingsFile = () => path.join(os.homedir(), '.t3', 'userdata', 'settings.json');
const expandHome = dir => (/^~($|[\\/])/.test(dir) ? path.join(os.homedir(), dir.slice(1)) : dir);

export function accounts(settings) {
  return Object.entries(settings.providerInstances ?? {})
    .filter(([, p]) => p.driver === CLAUDE_DRIVER && p.enabled !== false)
    .map(([id, p]) => ({ id, configDir: expandHome(p.config?.homePath ?? '~/.claude') }));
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

export function quota(settings, probe = realProbe) {
  return Object.fromEntries(accounts(settings).map(a => [a.id, quotaOf(probe(a.configDir))]));
}

const repoKey = repo => `github.com/${repo}`.toLowerCase();
const utc = epoch => `${new Date(epoch * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function slotsOf({ repo, environments, quota: q = {}, now }) {
  const accountIds = [...new Set(environments.flatMap(e => (e.capabilities?.providers ?? [])
    .filter(p => p.driverKind === CLAUDE_DRIVER).map(p => p.providerInstanceId)))].sort();
  const accountName = id => `account ${accountIds.indexOf(id) + 1}`;
  const machineName = e => `machine ${e.environmentId.slice(0, 8)}`;
  const slots = [];
  const skipped = [];
  for (const env of environments) {
    const project = (env.projects ?? []).find(p => !p.archivedAt && !p.deletedAt
      && p.repositoryIdentity?.canonicalKey?.toLowerCase() === repoKey(repo));
    if (!project) { skipped.push(`${machineName(env)} has no clone of the repo`); continue; }
    for (const provider of env.capabilities?.providers ?? []) {
      if (provider.driverKind !== CLAUDE_DRIVER || !provider.canRunChildTask) continue;
      const id = provider.providerInstanceId;
      const account = q[id] ?? { status: 'unknown' };
      const reset = Number.isFinite(account.resetsAt) ? account.resetsAt : null;
      if (account.status === 'rejected' && (reset === null || reset > now)) {
        skipped.push(`${accountName(id)} at its limit until ${reset === null ? 'an unknown reset' : utc(reset)}`);
        continue;
      }
      const running = (env.threads ?? []).filter(t => t.providerInstanceId === id && HOLDS_A_PROCESS.has(t.status)).length;
      slots.push({ environmentId: env.environmentId, projectId: project.id, providerInstanceId: id, running,
        left: typeof account.left === 'number' ? account.left : null, name: `${machineName(env)}, ${accountName(id)}` });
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
  if (skipped.length) parts.push(`skipped: ${skipped.join('; ')}`);
  return parts.join('; ');
}

export function pick(input) {
  const { tickets = [], environments } = input;
  if (typeof input.repo !== 'string' || !Array.isArray(environments) || !tickets.length) throw new Error('pick needs repo, tickets and environments');
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const { slots, skipped } = slotsOf({ ...input, now });
  if (!slots.length) throw new Error(`no slot for ${input.repo}: ${skipped.join('; ') || 'no Claude account can run a child task'}`);
  return tickets.map(ticket => {
    const best = [...slots].sort(byLoadThenQuota)[0];
    const placement = {
      ticket, environmentId: best.environmentId, projectId: best.projectId, providerInstanceId: best.providerInstanceId,
      line: `Placement: ${best.name}. Reason: ${reasonFor(best, slots, skipped)}.`,
    };
    best.running++;
    return placement;
  });
}

function settingsArg(args) {
  if (args.length === 0) return settingsFile();
  if (args.length === 2 && args[0] === '--settings') return args[1];
  throw new Error(USAGE);
}

const MODES = {
  quota: args => `${JSON.stringify(quota(JSON.parse(fs.readFileSync(settingsArg(args), 'utf8').replace(/^﻿/, ''))))}\n`,
  pick: () => `${JSON.stringify(pick(JSON.parse(fs.readFileSync(0, 'utf8').replace(/^﻿/, ''))))}\n`,
};

if (isMain(import.meta.url)) {
  const mode = MODES[process.argv[2]];
  if (!mode) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    process.stdout.write(mode(process.argv.slice(3)));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
