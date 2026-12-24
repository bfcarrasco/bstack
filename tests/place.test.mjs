// #325: the orchestrator spreads lanes over the machine and account pairs T3 reports, fewest running
// lanes first, more quota left in a tie, and never on an account at its limit.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accounts, machines, pick as pickRound, quota, quotaOf, withRun } from '../plugins/bstack/scripts/place.mjs';
import { plan } from '../plugins/bstack/scripts/queue.mjs';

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
const pick = input => pickRound(input).placed;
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
  assert.match(placed[0].line, /^Placement: machine mach1, account 1\./, 'a disabled account gets no number');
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
  const accountIdOf = dir => `uuid of ${path.basename(dir)}`;
  assert.deepEqual(accounts(settings, accountIdOf), [
    { id: 'main', configDir: path.join(os.homedir(), '.claude'), account: 'main', read: true },
    { id: 'second', configDir: path.join(os.homedir(), '.claude-second'), account: 'second', read: true },
  ]);
  const seen = [];
  const result = quota(settings, dir => { seen.push(dir); return dir.endsWith('second') ? REJECTED_STREAM : ALLOWED_STREAM; }, accountIdOf);
  assert.equal(seen.length, 2);
  assert.deepEqual(result, {
    main: { account: 'main', status: 'allowed_warning', left: 0.19, resetsAt: 1796612400 },
    second: { account: 'second', status: 'rejected', left: 0, resetsAt: 1796706000 },
  });
});

test('the command prints placements as JSON or exits 1 with the reason', () => {
  const input = JSON.stringify({ repo: 'o/r', tickets: [5], environments: [env('mach1')], quota: OPEN, now: NOW, shared: {} });
  const ok = spawnSync(process.execPath, [SCRIPT, 'pick'], { input: `\uFEFF${input}`, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).placed[0].providerInstanceId, 'acctB');
  const none = spawnSync(process.execPath, [SCRIPT, 'pick'], { input: JSON.stringify({ repo: 'o/r', tickets: [5], environments: [], shared: {} }), encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.equal(spawnSync(process.execPath, [SCRIPT, 'nope'], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [SCRIPT, 'quota', '--bad'], { encoding: 'utf8' }).status, 1);
});

test('the skill runs placement before every lane and posts its line', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'plugins', 'bstack', 'skills', 'orchestrator', 'SKILL.md'), 'utf8');
  for (const cmd of ['<bstack scripts>/place.mjs" quota', '<bstack scripts>/place.mjs" machines', '<bstack scripts>/place.mjs" pick']) assert.ok(skill.includes(cmd), cmd);
});

// #537: a round runs on every machine that answers, under the limits queue.mjs names.
const lane = (title, status = 'running', more = {}) => ({ title, status, providerInstanceId: 'acctA', ...more });
const link = (environmentId, status = 'reachable', more = {}) => ({ environmentId, label: `box-${environmentId}`, status, lastError: null, ...more });
const round = (environments, links = [link('mach2')]) => ({ links: { environmentId: 'mach1', links }, environments, quota: OPEN, now: NOW });
const ticket = (n, more = {}) => ({ ref: `o/r#${n}`, number: n, title: `ticket ${n}`, url: `https://github.com/o/r/issues/${n}`, state: 'ready', labels: [], blockedBy: [], ...more });
const machineOf = out => Object.fromEntries(out.placed.map(p => [p.ticket, p.environmentId]));

test('#537: a round names every machine that answers and has the repo, and where its lanes run', () => {
  const out = machines(round([
    env('mach1', { running: [lane('o/r#1 a'), lane('o/r#2 b', 'waiting'), lane('o/r#3 c', 'completed'), lane('Judge PR 4'), lane('O/R#1 a again', 'queued')] }),
    env('mach2', { running: [lane('x/y#9 z'), lane('o/r#5 e', 'running', { settled: true })] }),
  ]), ['o/r']);
  assert.deepEqual(out, {
    machines: ['mach1', 'mach2'], off: [], running: ['o/r#1@mach1', 'o/r#2@mach1', 'x/y#9@mach2'], skipped: [],
    args: '--machines "mach1,mach2" --running "o/r#1@mach1,o/r#2@mach1,x/y#9@mach2"',
  });
});

test('#537: a machine that is off, expired, silent or without the repo is skipped with one line, and used again when it is back', () => {
  const cases = [
    [[env('mach1')], link('mach2', 'unreachable', { lastError: 'timed out' }), 'machine mach2 (box-mach2) is off: link unreachable, timed out'],
    [[env('mach1'), env('mach2')], link('mach2', 'expired'), 'machine mach2 (box-mach2) is off: link expired'],
    [[env('mach1'), { environmentId: 'mach2', error: 'no answer' }], link('mach2'), 'machine mach2 (box-mach2) is off: it did not answer: no answer'],
    [[env('mach1')], link('mach2'), 'machine mach2 (box-mach2) is off: it was not read'],
  ];
  for (const [environments, linked, line] of cases) {
    const input = round(environments, [linked]);
    const out = machines(input, ['o/r']);
    assert.deepEqual([out.machines, out.off, out.skipped], [['mach1'], ['mach2'], [line]]);
    assert.deepEqual(new Set(pick({ ...input, repo: 'o/r', tickets: [1, 2, 3] }).map(p => p.environmentId)), new Set(['mach1']));
  }
  const bare = machines(round([env('mach1'), env('mach2', { projects: [] })]), ['o/r']);
  assert.deepEqual([bare.machines, bare.off, bare.skipped], [['mach1'], [], ['machine mach2 (box-mach2) has no clone of o/r']]);
  assert.deepEqual(machines(round([env('mach1'), env('mach2')]), ['o/r']).machines, ['mach1', 'mach2']);
  assert.throws(() => machines({ environments: [] }, ['o/r']), /needs links/);
  assert.throws(() => machines(round([env('mach1')], []), ['o/none']), /no machine can take a lane for o\/none: machine mach1 has no clone of o\/none/);
});

test('#765: a lane of the bstack repo goes only to a Linux machine; other repos also go to Windows', () => {
  const on = (id, os, running) => ({ ...env(id, { projects: [project('own', 'github.com/bfcarrasco/bstack'), project('work', 'github.com/o/r')], running }), ...(os && { platform: { os } }) });
  const linux = on('mach1', 'linux', [...threads('acctA', 2), ...threads('acctB', 2)]);
  for (const [other, why] of [[on('mach2', 'windows'), 'on windows'], [on('mach2'), 'on an unknown platform']]) {
    const input = round([linux, other]);
    for (const repo of ['bfcarrasco/bstack', 'BFCarrasco/BStack']) {
      const placed = pick({ ...input, repo, tickets: [1, 2, 3] });
      assert.deepEqual(placed.map(p => p.environmentId), ['mach1', 'mach1', 'mach1']);
      assert.ok(placed[0].line.includes(`skipped: machine mach2 is ${why}, and lanes of the repo run on Linux only`), placed[0].line);
      const { machines: usable, skipped } = machines(input, [repo]);
      assert.deepEqual([usable, skipped], [['mach1'], [`machine mach2 (box-mach2) is ${why}, and lanes of ${repo} run on Linux only`]]);
    }
    assert.throws(() => pick({ environments: [other], quota: OPEN, now: NOW, repo: 'bfcarrasco/bstack', tickets: [1] }), /run on Linux only/);
    assert.equal(pick({ ...input, repo: 'o/r', tickets: [1] })[0].environmentId, 'mach2');
    assert.deepEqual(machines(input, ['bfcarrasco/bstack', 'o/r']).machines, ['mach1', 'mach2']);
  }
  const pinned = pickRound({ ...round([linux, on('mach2', 'windows')]), start: [{ ref: 'bfcarrasco/bstack#1' }], pin: { 'bfcarrasco/bstack#1': 'mach2' } });
  assert.equal(pinned.placed.length, 0);
});

test('#537: a repo T3 still shows under its old owner on one machine is found on both', () => {
  const moved = env('mach2', { projects: [project('other', 'github.com/o/else'), project('moved', 'github.com/old/r')] });
  const asked = [];
  const currentName = name => { asked.push(name); return name === 'old/r' ? 'O/R' : name; };
  assert.deepEqual(machines(round([env('mach1'), moved]), ['o/r'], currentName).machines, ['mach1', 'mach2']);
  assert.deepEqual(asked, ['old/r']);
  const out = pickRound({ ...round([env('mach1'), moved]), start: [{ ref: 'o/r#1' }, { ref: 'o/r#2' }] }, currentName);
  assert.deepEqual(out.placed.map(p => p.projectId), ['p-mach1', 'moved']);
});

test('#537: overlapping tickets never share a machine, also when one has the fewest lanes and most quota', () => {
  const busy = [...threads('acctA', 9), ...threads('acctB', 9)];
  const input = round([env('mach1', { running: busy }), env('mach2')]);
  const areas = { 'o/r#1': ['p', 'a'], 'o/r#2': ['p', 'b'], 'o/r#3': ['c'], 'o/r#4': ['d'] };
  const queue = plan([4, 3, 2, 1].map(n => ticket(n)), { areas, machines: ['mach1', 'mach2'] });
  const out = pickRound({ ...input, start: queue.start, machines: queue.machines });
  const at = machineOf(out);
  assert.equal(out.placed.length, 4);
  assert.notEqual(at['o/r#1'], at['o/r#2']);
  assert.equal(at['o/r#3'], 'mach2');
  const byTicket = Object.fromEntries(out.placed.map(p => [p.ticket, p]));
  assert.match(byTicket['o/r#1'].line, /Reason: apart from o\/r#2, which shares files with it; /);
  assert.match(byTicket['o/r#1'].constraints.join(), /label `overlap-lane` on the PR/);
  assert.deepEqual(byTicket['o/r#3'].constraints, []);
});

test('#537: an overlapping ticket stays off the machine of the running one, and waits when no other has room', () => {
  const areas = { 'o/r#1': ['p', 'a'], 'o/r#2': ['p', 'b'] };
  const at1 = [lane('o/r#1 x')];
  const tickets = [ticket(1, { state: 'running' }), ticket(2)];
  const queue = plan(tickets, { areas, machines: ['mach1', 'mach2'], running: ['o/r#1'], on: { 'o/r#1': 'mach1' } });
  const free = { start: queue.start, machines: queue.machines };
  assert.deepEqual(machineOf(pickRound({ ...round([env('mach1', { running: at1 }), env('mach2', { running: threads('acctA', 8) })]), ...free })), { 'o/r#2': 'mach2' });
  const full = env('mach2', { running: [6, 7, 8].map(n => lane(`x/y#${n} other`)) });
  const held = pickRound({ ...round([env('mach1', { running: at1 }), full]), ...free });
  assert.deepEqual(held, { placed: [], waiting: [{ ticket: 'o/r#2', for: 'machine mach1 already has a lane for an overlapping ticket; machine mach2 is at its cap of 3 builders' }] });
});

test('#537: no machine goes above its cap, from its lane threads or from the queue, and the rest waits by name', () => {
  const start = [1, 2, 3, 4, 5, 6].map(n => ({ ref: `o/r#${n}` }));
  const out = pickRound({ ...round([env('mach1', { running: [lane('x/y#1 other', 'waiting'), lane('x/y#2 other')] }), env('mach2')]), start, machines: [{ machine: 'mach1', free: 3 }, { machine: 'mach2', free: 2 }] });
  const count = id => out.placed.filter(p => p.environmentId === id).length;
  assert.deepEqual([count('mach1'), count('mach2')], [1, 2]);
  assert.deepEqual(out.waiting.map(w => w.ticket), ['o/r#4', 'o/r#5', 'o/r#6']);
  assert.equal(out.waiting[0].for, 'machine mach1 is at its cap of 3 builders; machine mach2 is at its cap of 3 builders');
  assert.equal(pickRound({ ...round([env('mach1'), env('mach2')]), start, builders: 1 }).placed.length, 2);
});

test('#537: a ticket only one machine can take is placed before those that fit anywhere', () => {
  const both = [project('r', 'github.com/o/r'), project('s', 'github.com/o/s')];
  const out = pickRound({ ...round([env('mach1', { projects: both }), env('mach2')]), builders: 1, start: [{ ref: 'o/r#1' }, { ref: 'o/s#2' }] });
  assert.deepEqual(machineOf(out), { 'o/r#1': 'mach2', 'o/s#2': 'mach1' });
});

test('#537: work the owner looks at runs on the named machine or waits for it', () => {
  const busy = env('mach1', { running: threads('acctA', 5) });
  const start = [{ ref: 'o/r#1' }, { ref: 'o/r#2' }];
  const out = pickRound({ ...round([busy, env('mach2')]), start, pin: { 'O/R#1': 'mach1' } });
  assert.deepEqual(machineOf(out), { 'o/r#1': 'mach1', 'o/r#2': 'mach2' });
  assert.equal(pick({ ...round([busy, env('mach2')]), repo: 'o/r', tickets: [1], pin: { 'o/r#1': 'mach1' } })[0].environmentId, 'mach1');
  const full = env('mach1', { running: [7, 8, 9].map(n => lane(`o/r#${n} x`)) });
  const held = pickRound({ ...round([full, env('mach2')]), start, pin: { 'o/r#1': 'mach1' } });
  assert.deepEqual(held.waiting.map(w => w.ticket), ['o/r#1']);
  assert.match(held.waiting[0].for, /machine mach1 is at its cap of 3 builders; it must run on machine mach1/);
});

test('#537: one repo without a slot waits by name while the others are placed; an empty start list places nothing', () => {
  const out = pickRound({ ...round([env('mach1'), env('mach2')]), start: [{ ref: 'o/r#1' }, { ref: 'o/none#2' }] });
  assert.deepEqual(out.placed.map(p => p.ticket), ['o/r#1']);
  assert.deepEqual(out.waiting, [{ ticket: 'o/none#2', for: 'machine mach1 has no clone of the repo; machine mach2 has no clone of the repo' }]);
  assert.deepEqual(pickRound({ ...round([env('mach1')]), start: [] }), { placed: [], waiting: [] });
});

test('#537: the commands read the round and the queue from files and refuse what they cannot use', () => {
  const dir = tempFolder('place-');
  const file = (name, value) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(value)); return f; };
  const roundFile = file('round.json', round([env('mach1'), env('mach2')]));
  const queueFile = file('queue.json', { start: [{ ref: 'o/r#1', notOn: ['mach1'] }], machines: [{ machine: 'mach1', free: 1 }, { machine: 'mach2', free: 1 }], shared: {} });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  assert.equal(JSON.parse(run('machines', 'o/r', '--round', roundFile).stdout).args, '--machines "mach1,mach2"');
  assert.equal(JSON.parse(run('pick', '--round', roundFile, '--queue', queueFile).stdout).placed[0].environmentId, 'mach2');
  for (const bad of [['machines', '--round', roundFile], ['machines', 'o/r', '--queue', queueFile], ['pick', '--round', roundFile, '--builders', '0'], ['pick', '--round'], ['pick', 'x', '--round', roundFile]]) {
    assert.equal(run(...bad).status, 1, bad.join(' '));
  }
  fs.rmSync(dir, { recursive: true });
});

// #864: what stays the same for a run is read once, so a round carries only the threads.
test('#864: a round with only threads places as the full round does, from the file of the run', () => {
  const dir = tempFolder('place-');
  const file = (name, value) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(value)); return f; };
  const full = round([env('mach1', { running: [lane('o/r#7')] }), env('mach2')]);
  const fullFile = file('full.json', full);
  const runFile = file('run.json', { environments: full.environments.map(({ threads: _, ...fixed }) => fixed) });
  const small = file('small.json', { ...full, environments: full.environments.map(({ environmentId, threads }) => ({ environmentId, threads })) });
  const queueFile = file('queue.json', { start: [{ ref: 'o/r#1' }, { ref: 'o/r#2' }], shared: {} });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  for (const args of [['machines', 'o/r'], ['pick', '--queue', queueFile]]) {
    const wanted = run(...args, '--round', fullFile);
    assert.equal(wanted.status, 0, wanted.stderr);
    assert.equal(run(...args, '--run', runFile, '--round', small).stdout, wanted.stdout);
    assert.notEqual(run(...args, '--round', small).stdout, wanted.stdout);
  }
  fs.rmSync(dir, { recursive: true });
});

test('#864: a machine the run has not read is refused by name; one that did not answer is only off', () => {
  const run = { environments: [env('mach1')] };
  assert.throws(() => withRun(round([{ environmentId: 'mach1', threads: [] }, { environmentId: 'mach2', threads: [] }]), run), /not in the --run file: machine mach2;/);
  const out = machines(withRun(round([{ environmentId: 'mach1', threads: [] }, { environmentId: 'mach2', error: 'timeout' }]), run), ['o/r']);
  assert.deepEqual([out.machines, out.off], [['mach1'], ['mach2']]);
  const failed = machines(withRun(round([{ environmentId: 'mach1', error: 'timeout' }, env('mach2')]), run), ['o/r']);
  assert.deepEqual([failed.machines, failed.off], [['mach2'], ['mach1']]);
});

// #589: lanes that build into one shared target dir take one builder per machine, across repos.
const CARGO = { 'o/r': 'a Cargo.toml on its default branch' };
const BOTH = [project('r', 'github.com/o/r'), project('s', 'github.com/o/s'), project('t', 'github.com/o/t')];
const withBoth = (name, running = []) => env(name, { projects: BOTH, running });
const where = out => Object.fromEntries(out.placed.map(p => [p.ticket, p.environmentId]));

test('#589: a machine with a cargo lane running places nothing more of a cargo repo and names the machine and the lane', () => {
  const out = pickRound({ ...round([env('mach1', { running: [lane('o/r#1 a')] })], []), repo: 'o/r', tickets: [2], shared: CARGO });
  assert.deepEqual(out, { placed: [], waiting: [{ ticket: 2, for: 'machine mach1 is at its cap of 1 builder in a shared target dir: o/r#1 builds there' }] });
});

test('#589: two machines and three unrelated cargo tickets start one on each machine, and one waits', () => {
  const out = pickRound({ ...round([env('mach1'), env('mach2')]), repo: 'o/r', tickets: [1, 2, 3], shared: CARGO });
  assert.deepEqual(new Set(out.placed.map(p => p.environmentId)), new Set(['mach1', 'mach2']));
  assert.equal(out.placed.length, 2);
  assert.deepEqual(out.waiting.map(w => w.ticket), [3]);
  assert.match(out.waiting[0].for, /machine mach1 is at its cap of 1 builder in a shared target dir: o\/r#\d builds there; machine mach2 is at its cap of 1 builder in a shared target dir: o\/r#\d builds there/);
});

test('#589: two cargo repos with one lane each never share a machine', () => {
  const shared = { ...CARGO, 'o/s': 'a cargo command in .github/bstack-checks.txt: cargo test' };
  const one = pickRound({ ...round([withBoth('mach1', [lane('o/r#1 a')]), withBoth('mach2')]), start: [{ ref: 'o/s#2' }], shared });
  assert.deepEqual(where(one), { 'o/s#2': 'mach2' });
  const alone = pickRound({ ...round([withBoth('mach1', [lane('o/r#1 a')])], []), start: [{ ref: 'o/s#2' }], shared });
  assert.deepEqual(alone, { placed: [], waiting: [{ ticket: 'o/s#2', for: 'machine mach1 is at its cap of 1 builder in a shared target dir: o/r#1 builds there' }] });
  const both = pickRound({ ...round([withBoth('mach1'), withBoth('mach2')]), start: [{ ref: 'o/r#1' }, { ref: 'o/s#2' }, { ref: 'o/t#3' }], shared: { ...shared, 'o/t': 'it could not be read (HTTP 500), so it counts as shared' } });
  assert.equal(both.placed.length, 2);
  assert.notEqual(...both.placed.map(p => p.environmentId));
  assert.equal(both.waiting.length, 1);
});

test('#589: a repo without a shared build keeps three lanes on a machine and starts beside a cargo lane', () => {
  const start = [1, 2, 3, 4].map(n => ({ ref: `o/s#${n}` }));
  const three = pickRound({ ...round([withBoth('mach1')], []), start, shared: CARGO });
  assert.equal(three.placed.length, 3);
  assert.equal(three.waiting.length, 1);
  assert.match(three.waiting[0].for, /machine mach1 is at its cap of 3 builders/);
  const beside = pickRound({ ...round([withBoth('mach1', [lane('o/r#1 a')])], []), start: start.slice(0, 2), shared: CARGO });
  assert.equal(beside.placed.length, 2);
  const cargoAfter = pickRound({ ...round([withBoth('mach1', [lane('o/s#9 a')])], []), start: [{ ref: 'o/r#1' }], shared: CARGO });
  assert.deepEqual(where(cargoAfter), { 'o/r#1': 'mach1' }, 'a lane without a shared build holds no shared builder');
  const capped = pickRound({ ...round([withBoth('mach1', [lane('o/s#8 a'), lane('o/s#9 b'), lane('o/t#7 c')])], []), start: [{ ref: 'o/r#1' }], shared: CARGO });
  assert.match(capped.waiting[0].for, /is at its cap of 3 builders$/);
});

test('#589: a pinned cargo ticket whose machine is taken waits; it is neither moved nor started', () => {
  const out = pickRound({ ...round([withBoth('mach1', [lane('o/r#1 a')]), withBoth('mach2')]), start: [{ ref: 'o/r#2' }], shared: CARGO, pin: { 'o/r#2': 'mach1' } });
  assert.deepEqual(out.placed, []);
  assert.deepEqual(out.waiting, [{ ticket: 'o/r#2', for: 'machine mach1 is at its cap of 1 builder in a shared target dir: o/r#1 builds there; it must run on machine mach1' }]);
});

test('#589: --builders 2 starts two lanes of a cargo repo on one machine, and a third waits', () => {
  const out = pickRound({ ...round([env('mach1')], []), repo: 'o/r', tickets: [1, 2, 3], shared: CARGO, builders: 2 });
  assert.equal(out.placed.length, 2);
  assert.deepEqual(out.waiting, [{ ticket: 3, for: 'machine mach1 is at its cap of 2 builders' }]);
  const shared = pickRound({ ...round([env('mach1', { running: [lane('o/r#1 a'), lane('o/r#2 b')] })], []), repo: 'o/r', tickets: [3], shared: CARGO, builders: 3 });
  assert.equal(shared.placed.length, 1, 'a named cap raises the shared cap too');
});

test('#589: a finished lane, a lane waiting for the owner and a judge hold no shared builder', () => {
  for (const status of ['idle', 'completed', 'interrupted']) {
    const out = pickRound({ ...round([env('mach1', { running: [lane('o/r#1 a', status)] })], []), repo: 'o/r', tickets: [2], shared: CARGO });
    assert.deepEqual(out.placed.map(p => p.ticket), [2], status);
  }
  const settled = pickRound({ ...round([env('mach1', { running: [lane('o/r#1 a', 'running', { settled: true })] })], []), repo: 'o/r', tickets: [2], shared: CARGO });
  assert.equal(settled.placed.length, 1);
  const judge = pickRound({ ...round([env('mach1', { running: [lane('Judge PR 4 in o/r'), lane('o/r#1 a', 'completed')] })], []), repo: 'o/r', tickets: [2], shared: CARGO });
  assert.equal(judge.placed.length, 1);
});

test('#589: the queue and pick agree: the queue starts one cargo ticket a machine and pick places what it names', () => {
  const tickets = [1, 2, 3, 4].map(n => ticket(n));
  const queue = plan(tickets, { machines: ['mach1', 'mach2'], shared: CARGO });
  assert.equal(queue.start.length, 2);
  const out = pickRound({ ...round([env('mach1'), env('mach2')]), start: queue.start, machines: queue.machines, shared: CARGO });
  assert.equal(out.placed.length, 2);
  assert.notEqual(...out.placed.map(p => p.environmentId));
});

// #601: build lanes go to the lean profile of the account where the machine has one.
const LEAN = [claude('acctA'), claude('acctA-lean'), claude('acctB')];

test('#601: a lane gets the lean profile of its account, and the normal one where the machine has none or it cannot run', () => {
  const only = { acctA: OPEN.acctA, acctB: { status: 'rejected' } };
  const one = providers => pick({ repo: 'o/r', tickets: [1], environments: [env('mach1', { providers })], quota: only, now: NOW })[0];
  assert.equal(one(LEAN).providerInstanceId, 'acctA-lean');
  assert.match(one(LEAN).line, /^Placement: machine mach1, account 1, lean profile\. Reason: .*skipped: account 2 at its limit/);
  assert.equal(one([claude('acctA'), claude('acctA-lean', false), claude('acctB')]).providerInstanceId, 'acctA');
  assert.equal(one([claude('acctA'), claude('acctB')]).line, 'Placement: machine mach1, account 1. Reason: fewest running lanes (0); skipped: account 2 at its limit until an unknown reset.');
});

test('#601: both profiles of an account count as one account, in lanes and in quota', () => {
  const running = [...threads('acctA', 1), ...threads('acctA-lean', 1), ...threads('acctB', 1)];
  assert.equal(pick({ repo: 'o/r', tickets: [1], environments: [env('mach1', { providers: LEAN, running })], quota: {}, now: NOW })[0].providerInstanceId, 'acctB');
  assert.throws(() => pick({ repo: 'o/r', tickets: [1], environments: [env('mach1', { providers: [claude('acctA'), claude('acctA-lean')] })], quota: { acctA: { status: 'rejected' } }, now: NOW }), /account 1 at its limit/);
});

test('#601: a UI session keeps the normal profile beside lanes on the lean one, and never falls back to the lean one', () => {
  const providers = [claude('acctA'), claude('acctA-lean')];
  const input = { ...round([env('mach1', { providers })], []), start: [{ ref: 'o/r#1' }, { ref: 'o/r#2' }], normal: ['O/R#2'] };
  assert.deepEqual(pickRound(input).placed.map(p => p.providerInstanceId), ['acctA-lean', 'acctA']);
  assert.equal(pick({ ...input, start: undefined, repo: 'o/r', tickets: [2] })[0].providerInstanceId, 'acctA');
  assert.throws(() => pickRound({ ...input, start: [{ ref: 'o/r#2' }], environments: [env('mach1', { providers: [claude('acctA-lean')] })] }), /machine mach1 has only the lean profile of account 1/);
});

// #638: an instance shares a quota only with the instances logged in to the same account.
const instance = (homePath, enabled = true) => ({ driver: 'claudeAgent', enabled, config: { homePath } });
const PROFILES = { providerInstances: { claudeInno: instance('/c'), 'claudeInno-lean': instance('/c-lean') } };
const usedStream = utilization => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: utilization >= 1 ? 'rejected' : 'allowed', resetsAt: RESET, utilization } });
const probeOf = used => { const seen = []; return { seen, probe: dir => { seen.push(dir); return usedStream(used[dir]); } }; };
const leanBox = () => env('mach1', { providers: [claude('claudeInno'), claude('claudeInno-lean')] });

test('#638: a lean profile on another account is probed for its own quota and placed on it', () => {
  const other = { '/c': 'uuid-1', '/c-lean': 'uuid-2' };
  const { seen, probe } = probeOf({ '/c': 0.99, '/c-lean': 0.4 });
  const q = quota(PROFILES, probe, dir => other[dir]);
  assert.deepEqual(seen, ['/c', '/c-lean']);
  assert.deepEqual(q, {
    claudeInno: { account: 'claudeInno', status: 'allowed', left: 0.01, resetsAt: RESET },
    'claudeInno-lean': { account: 'claudeInno-lean', status: 'allowed', left: 0.6, resetsAt: RESET },
  });
  const [placed] = pick({ repo: 'o/r', tickets: [1], environments: [leanBox()], quota: q, now: NOW });
  assert.equal(placed.providerInstanceId, 'claudeInno-lean');
  assert.equal(placed.line, 'Placement: machine mach1, account 2, lean profile. Reason: fewest running lanes (0, against 0); most quota left in the tie (60 %, against 1 %).');
  const limited = quota(PROFILES, probeOf({ '/c': 1, '/c-lean': 0.4 }).probe, dir => other[dir]);
  const both = pick({ repo: 'o/r', tickets: [1, 2], environments: [leanBox()], quota: limited, now: NOW });
  assert.deepEqual(both.map(p => p.providerInstanceId), ['claudeInno-lean', 'claudeInno-lean']);
  assert.match(both[0].line, /skipped: account 1 at its limit until /);
});

test('#638: two instances on the same account share one probe, one quota and one lane count', () => {
  const { seen, probe } = probeOf({ '/c': 1, '/c-lean': 0 });
  const q = quota(PROFILES, probe, () => 'uuid-1');
  assert.deepEqual(seen, ['/c']);
  assert.deepEqual(q['claudeInno-lean'], { ...q.claudeInno, account: 'claudeInno' });
  assert.throws(() => pick({ repo: 'o/r', tickets: [1], environments: [leanBox()], quota: q, now: NOW }), /no slot for o\/r: account 1 at its limit/);
  const open = quota(PROFILES, probeOf({ '/c': 0.5 }).probe, () => 'uuid-1');
  const placed = pick({ repo: 'o/r', tickets: [1, 2], environments: [leanBox()], quota: open, now: NOW });
  assert.deepEqual(placed.map(p => p.providerInstanceId), ['claudeInno-lean', 'claudeInno-lean']);
  const busy = env('mach1', { providers: [claude('claudeInno'), claude('claudeInno-lean'), claude('acctB')], running: [...threads('claudeInno', 1), ...threads('claudeInno-lean', 1), ...threads('acctB', 1)] });
  assert.equal(pick({ repo: 'o/r', tickets: [1], environments: [busy], quota: open, now: NOW })[0].providerInstanceId, 'acctB');
  const disabled = { providerInstances: { ...PROFILES.providerInstances, claudeInno: instance('/c', false) } };
  assert.deepEqual(accounts(disabled, () => 'uuid-1'), [{ id: 'claudeInno-lean', configDir: '/c-lean', account: 'claudeInno-lean', read: true }]);
});

test('#638: an instance whose account cannot be read is not probed and is placed by running lanes, said in its line', () => {
  const { seen, probe } = probeOf({ '/c': 1 });
  const q = quota(PROFILES, probe, dir => (dir === '/c' ? 'uuid-1' : null));
  assert.deepEqual(seen, ['/c']);
  assert.deepEqual(q['claudeInno-lean'], { account: 'claudeInno-lean', status: 'unknown', why: 'its account could not be read' });
  const [placed] = pick({ repo: 'o/r', tickets: [1], environments: [leanBox()], quota: q, now: NOW });
  assert.equal(placed.providerInstanceId, 'claudeInno-lean');
  assert.match(placed.line, /^Placement: machine mach1, account 2, lean profile\. Reason: fewest running lanes \(0\); placed by running lanes alone: the quota of account 2 is unknown: its account could not be read; skipped: account 1 at its limit until .* UTC\.$/);
});

// #603: a batch of the queue is one lane.
test('#603: a batch takes one slot and names its lane and its tickets; a running one is read back as one', () => {
  const batch = ['o/r#1', 'o/r#2', 'o/r#3'];
  const start = [{ ref: 'o/r#1', batch }, { ref: 'o/r#4' }];
  const out = pickRound({ environments: [env('mach1')], quota: OPEN, now: NOW, start, shared: {} }).placed;
  assert.deepEqual(out.map(p => [p.ticket, p.batch, p.lane]), [['o/r#1', batch, 'o/r#1+2+3'], ['o/r#4', undefined, undefined]]);
  assert.match(out[0].constraints.join(), /^Build o\/r#1, o\/r#2, o\/r#3 in this order in one PR/);
  const pinned = pickRound({ environments: [env('mach1'), env('mach2')], quota: OPEN, now: NOW, start, shared: {}, pin: { 'o/r#3': 'mach2' } }).placed;
  assert.equal(pinned[0].environmentId, 'mach2', 'a pin on any of its tickets holds');
  const busy = round([env('mach1', { running: [lane('o/r#1+2+3 Three in one'), lane('o/r#5 x')] }), env('mach2', { running: [lane('o/r#2 old', 'waiting')] })]);
  const { args, running } = machines(busy, ['o/r']);
  assert.deepEqual(running, ['o/r#1+2+3@mach1', 'o/r#5@mach1']);
  assert.match(args, /--running "o\/r#1\+2\+3@mach1,o\/r#5@mach1"/);
  const next = pickRound({ ...busy, start: [{ ref: 'o/r#6' }, { ref: 'o/r#7' }], links: undefined, environments: busy.environments.slice(0, 1), shared: {} });
  assert.deepEqual([next.placed.length, next.waiting.length], [1, 1], 'the batch counts as one of the three');
});
