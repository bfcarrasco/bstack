#!/usr/bin/env node
// The limit of each Claude account the orchestrator can start a lane on (#325):
//   place.mjs quota [--settings <file>]   probes each Claude account in T3's settings once
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain } from './lib/is-main.mjs';

const USAGE = 'usage: place.mjs quota [--settings <file>]';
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

function settingsArg(args) {
  if (args.length === 0) return settingsFile();
  if (args.length === 2 && args[0] === '--settings') return args[1];
  throw new Error(USAGE);
}

if (isMain(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode !== 'quota') {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    process.stdout.write(`${JSON.stringify(quota(readJson(settingsArg(args))))}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
