// #325: the quota of each Claude account in T3's settings, so no lane starts on an account at its limit.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accounts, quota, quotaOf } from '../plugins/bstack/scripts/place.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'plugins', 'bstack', 'scripts', 'place.mjs');
const NOW = 1796500000;
const RESET = NOW + 3600;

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

test('a rejected window without a numeric reset gives no reset', () => {
  for (const unusable of [null, undefined, 'soon', String(NOW - 1), true]) {
    const limited = quotaOf(rejectedStream(unusable));
    assert.deepEqual(limited, { status: 'rejected', left: 0, resetsAt: null }, String(unusable));
    assert.equal(quotaOf(rejectedStream(unusable, RESET)).resetsAt, RESET, String(unusable));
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

test('the quota command reads the settings file and refuses anything else', () => {
  const settings = path.join(tempFolder(), 'settings.json');
  fs.writeFileSync(settings, '\uFEFF{"providerInstances":{"codex":{"driver":"codex"}}}');
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const ok = run('quota', '--settings', settings);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '{}\n');
  assert.equal(run('nope').status, 2);
  assert.equal(run('quota', '--bad').status, 1);
});

// #638: an instance shares a quota only with the instances logged in to the same account.
const instance = (homePath, enabled = true) => ({ driver: 'claudeAgent', enabled, config: { homePath } });
const PROFILES = { providerInstances: { claudeInno: instance('/c'), 'claudeInno-lean': instance('/c-lean') } };
const usedStream = utilization => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: utilization >= 1 ? 'rejected' : 'allowed', resetsAt: RESET, utilization } });
const probeOf = used => { const seen = []; return { seen, probe: dir => { seen.push(dir); return usedStream(used[dir]); } }; };

test('#638: a lean profile on another account is probed for its own quota', () => {
  const other = { '/c': 'uuid-1', '/c-lean': 'uuid-2' };
  const { seen, probe } = probeOf({ '/c': 0.99, '/c-lean': 0.4 });
  const q = quota(PROFILES, probe, dir => other[dir]);
  assert.deepEqual(seen, ['/c', '/c-lean']);
  assert.deepEqual(q, {
    claudeInno: { account: 'claudeInno', status: 'allowed', left: 0.01, resetsAt: RESET },
    'claudeInno-lean': { account: 'claudeInno-lean', status: 'allowed', left: 0.6, resetsAt: RESET },
  });
});

test('#638: two instances on the same account share one probe and one quota', () => {
  const { seen, probe } = probeOf({ '/c': 1, '/c-lean': 0 });
  const q = quota(PROFILES, probe, () => 'uuid-1');
  assert.deepEqual(seen, ['/c']);
  assert.deepEqual(q['claudeInno-lean'], { ...q.claudeInno, account: 'claudeInno' });
  const disabled = { providerInstances: { ...PROFILES.providerInstances, claudeInno: instance('/c', false) } };
  assert.deepEqual(accounts(disabled, () => 'uuid-1'), [{ id: 'claudeInno-lean', configDir: '/c-lean', account: 'claudeInno-lean', read: true }]);
});

test('#638: an instance whose account cannot be read is not probed and says so', () => {
  const { seen, probe } = probeOf({ '/c': 1 });
  const q = quota(PROFILES, probe, dir => (dir === '/c' ? 'uuid-1' : null));
  assert.deepEqual(seen, ['/c']);
  assert.deepEqual(q['claudeInno-lean'], { account: 'claudeInno-lean', status: 'unknown', why: 'its account could not be read' });
});
