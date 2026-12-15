// #325: the orchestrator spreads lanes over the machine and account pairs T3 reports, fewest running
// lanes first, more quota left in a tie, and never on an account at its limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accounts, pick, quota, quotaOf } from '../plugins/bstack/scripts/place.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'plugins', 'bstack', 'scripts', 'place.mjs');
const NOW = 1796500000;
const RESET = NOW + 3600;

const claude = (id, canRun = true) => ({ providerInstanceId: id, driverKind: 'claudeAgent', canRunChildTask: canRun });
const project = (id, key) => ({ id, repositoryIdentity: key ? { canonicalKey: key } : null, archivedAt: null, deletedAt: null });
const threads = (id, n, status = 'running') => Array.from({ length: n }, () => ({ providerInstanceId: id, status }));
const env = (environmentId, { projects = [project(`p-${environmentId}`, 'github.com/o/r')], providers = [claude('acctA'), claude('acctB')], running = [] } = {}) => ({
  environmentId, capabilities: { providers: [...providers, { providerInstanceId: 'other', driverKind: 'codex', canRunChildTask: true }] }, projects, threads: running,
});
const OPEN = { acctA: { status: 'allowed', left: 0.5, resetsAt: RESET }, acctB: { status: 'allowed', left: 0.8, resetsAt: RESET } };
const slotOf = p => `${p.environmentId}/${p.providerInstanceId}`;

test('four lanes started at once land on both machines and both accounts', () => {
  const placed = pick({ repo: 'o/r', tickets: [1, 2, 3, 4], environments: [env('mach1'), env('mach2')], quota: OPEN, now: NOW });
  assert.deepEqual(new Set(placed.map(slotOf)), new Set(['mach1/acctA', 'mach1/acctB', 'mach2/acctA', 'mach2/acctB']));
  assert.deepEqual(placed.map(p => p.projectId), ['p-mach1', 'p-mach2', 'p-mach1', 'p-mach2']);
});

test('a lane goes only to a machine that has the repo', () => {
  const placed = pick({ repo: 'O/R', tickets: [1, 2], environments: [env('mach1', { projects: [project('x', 'github.com/o/other'), project('y', null)] }), env('mach2')], quota: OPEN, now: NOW });
  assert.deepEqual(placed.map(p => p.environmentId), ['mach2', 'mach2']);
  assert.match(placed[0].line, /skipped: machine mach1 has no clone of the repo/);
  const archived = { ...project('z', 'github.com/o/r'), archivedAt: '2026-12-01' };
  assert.throws(() => pick({ repo: 'o/r', tickets: [1], environments: [env('mach1', { projects: [archived] })], quota: OPEN, now: NOW }), /no slot for o\/r: machine mach1 has no clone/);
});

test('the slot with the fewest running lanes wins; waiting and finished threads hold no process', () => {
  const busy = [...threads('acctA', 2), ...threads('acctB', 1), ...threads('acctB', 1, 'starting'), ...threads('acctA', 3, 'waiting'), ...threads('acctB', 2, 'completed')];
  const placed = pick({ repo: 'o/r', tickets: [1], environments: [env('mach1', { running: busy }), env('mach2', { running: [...threads('acctA', 1), ...threads('acctB', 1, 'queued')] })], quota: OPEN, now: NOW });
  assert.equal(slotOf(placed[0]), 'mach2/acctB');
  assert.equal(placed[0].line, 'Placement: machine mach2, account 2. Reason: fewest running lanes (1, against 2, 2, 1); most quota left in the tie (80 %, against 50 %).');
});

test('more quota left wins a tie; an unknown figure loses it', () => {
  const placed = pick({ repo: 'o/r', tickets: [1], environments: [env('mach1')], quota: { acctA: { status: 'allowed', left: 0.9 } }, now: NOW });
  assert.equal(placed[0].providerInstanceId, 'acctA');
  assert.match(placed[0].line, /most quota left in the tie \(90 %, against unknown\)/);
  const even = pick({ repo: 'o/r', tickets: [1], environments: [env('mach1')], quota: {}, now: NOW });
  assert.match(even[0].line, /a tie, taken in id order/);
});

test('an account at its limit gets no lanes until its reset', () => {
  const limited = { ...OPEN, acctB: { status: 'rejected', left: 0, resetsAt: RESET } };
  const placed = pick({ repo: 'o/r', tickets: [1, 2, 3], environments: [env('mach1'), env('mach2')], quota: limited, now: NOW });
  assert.deepEqual(placed.map(p => p.providerInstanceId), ['acctA', 'acctA', 'acctA']);
  assert.match(placed[0].line, /skipped: account 2 at its limit until 2026-12-0\d \d\d:\d\d UTC\.$/);
  const after = pick({ repo: 'o/r', tickets: [1, 2], environments: [env('mach1')], quota: limited, now: RESET });
  assert.deepEqual(after.map(p => p.providerInstanceId).sort(), ['acctA', 'acctB']);
  const allOut = { acctA: { status: 'rejected', resetsAt: RESET }, acctB: { status: 'rejected' } };
  assert.throws(() => pick({ repo: 'o/r', tickets: [1], environments: [env('mach1')], quota: allOut, now: NOW }), /account 1 at its limit until .*; account 2 at its limit until an unknown reset/);
});

test('a rejected account without a numeric reset gets no lanes', () => {
  for (const reset of [{ resetsAt: null }, {}, { resetsAt: 'soon' }, { resetsAt: String(NOW - 1) }]) {
    const placed = pick({ repo: 'o/r', tickets: [1, 2], environments: [env('mach1')], quota: { acctA: { status: 'rejected', ...reset }, acctB: { status: 'allowed', left: 0.5 } }, now: NOW });
    assert.deepEqual(placed.map(p => p.providerInstanceId), ['acctB', 'acctB'], JSON.stringify(reset));
    assert.match(placed[0].line, /skipped: account 1 at its limit until an unknown reset\.$/);
  }
});

test('only Claude accounts that can run a child task are slots', () => {
  const placed = pick({ repo: 'o/r', tickets: [1, 2], environments: [env('mach1', { providers: [claude('acctA', false), claude('acctB')] })], quota: OPEN, now: NOW });
  assert.deepEqual(placed.map(p => p.providerInstanceId), ['acctB', 'acctB']);
  assert.throws(() => pick({ repo: 'o/r', tickets: [1], environments: [env('mach1', { providers: [] })], quota: OPEN, now: NOW }), /no Claude account can run a child task/);
  assert.throws(() => pick({ repo: 'o/r', tickets: [], environments: [] }), /needs repo, tickets and environments/);
});

const ALLOWED_STREAM = [
  '{"type":"system","subtype":"init"}',
  '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":1796612400,"rateLimitType":"seven_day","utilization":0.81,"unifiedWindows":{"five_hour":{"utilization":0.08,"resetsAt":1796505600,"status":"allowed"},"seven_day":{"utilization":0.81,"resetsAt":1796612400,"status":"allowed_warning"}}}}',
  '{"type":"result","is_error":false}',
].join('\n');
const REJECTED_STREAM = '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1796508600,"rateLimitType":"seven_day","unifiedWindows":{"five_hour":{"utilization":0,"resetsAt":1796508600,"status":"allowed"},"seven_day":{"utilization":1,"resetsAt":1796706000,"status":"rejected"}}}}\n{"type":"result","is_error":true}';

test('the quota probe reads the rate limit event of a headless call', () => {
  assert.deepEqual(quotaOf(ALLOWED_STREAM), { status: 'allowed_warning', left: 0.19, resetsAt: 1796612400 });
  assert.deepEqual(quotaOf(REJECTED_STREAM), { status: 'rejected', left: 0, resetsAt: 1796706000 });
  assert.deepEqual(quotaOf('not json\n{"type":"result"}'), { status: 'unknown' });
});

const rejectedStream = (...resets) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: {
  status: 'rejected', resetsAt: null,
  unifiedWindows: Object.fromEntries(resets.map((resetsAt, i) => [`w${i}`, { status: 'rejected', resetsAt, utilization: 1 }])),
} });

test('a rejected window without a numeric reset gives no reset, and its account gets no lanes', () => {
  for (const unusable of [null, undefined, 'soon', String(NOW - 1), true]) {
    const limited = quotaOf(rejectedStream(unusable));
    assert.deepEqual(limited, { status: 'rejected', left: 0, resetsAt: null }, String(unusable));
    assert.equal(quotaOf(rejectedStream(unusable, RESET)).resetsAt, RESET, String(unusable));
    const placed = pick({ repo: 'o/r', tickets: [1, 2], environments: [env('mach1')], quota: { ...OPEN, acctB: limited }, now: NOW });
    assert.deepEqual(placed.map(p => p.providerInstanceId), ['acctA', 'acctA'], String(unusable));
    assert.match(placed[0].line, /skipped: account 2 at its limit until an unknown reset\.$/);
  }
});

test('each enabled Claude account in T3 settings is probed with its own config dir', () => {
  const settings = { providerInstances: {
    main: { driver: 'claudeAgent', enabled: true, config: {} },
    second: { driver: 'claudeAgent', enabled: true, config: { homePath: '~/.claude-second' } },
    off: { driver: 'claudeAgent', enabled: false },
    codex: { driver: 'codex', enabled: true },
  } };
  assert.deepEqual(accounts(settings), [
    { id: 'main', configDir: path.join(os.homedir(), '.claude') },
    { id: 'second', configDir: path.join(os.homedir(), '.claude-second') },
  ]);
  const seen = [];
  const result = quota(settings, dir => { seen.push(dir); return dir.endsWith('second') ? REJECTED_STREAM : ALLOWED_STREAM; });
  assert.equal(seen.length, 2);
  assert.deepEqual(result, { main: { status: 'allowed_warning', left: 0.19, resetsAt: 1796612400 }, second: { status: 'rejected', left: 0, resetsAt: 1796706000 } });
});

test('the command prints placements as JSON or exits 1 with the reason', () => {
  const input = JSON.stringify({ repo: 'o/r', tickets: [5], environments: [env('mach1')], quota: OPEN, now: NOW });
  const ok = spawnSync(process.execPath, [SCRIPT, 'pick'], { input: `\uFEFF${input}`, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout)[0].providerInstanceId, 'acctB');
  const none = spawnSync(process.execPath, [SCRIPT, 'pick'], { input: JSON.stringify({ repo: 'o/r', tickets: [5], environments: [] }), encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.equal(spawnSync(process.execPath, [SCRIPT, 'nope'], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [SCRIPT, 'quota', '--bad'], { encoding: 'utf8' }).status, 1);
});

test('the skill runs placement before every lane and posts its line', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'plugins', 'bstack', 'skills', 'orchestrator', 'SKILL.md'), 'utf8');
  for (const cmd of ['<bstack scripts>/place.mjs" quota', '<bstack scripts>/place.mjs" pick']) assert.ok(skill.includes(cmd), cmd);
});
