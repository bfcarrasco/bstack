import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTrain, shellRunner } from '../plugins/bstack/scripts/train.mjs';
import { CLAIM_LIMIT_MS, claimTrain, pushRecord, releaseTrain } from '../plugins/bstack/scripts/lib/train.mjs';
import { world } from './train-github.mjs';

const run = (w, git, over) => runTrain(w.deps(git, { run: shellRunner().run, ...over }));
const CLAIM = 'refs/bstack/train/main';
const RECORD = 'refs/bstack/train-record/main';

test('a second train at once, from another clone, is told who holds the claim', async t => {
  const w = world(t);
  w.open(1, { 'a.txt': 'a\n' });
  const { run: shell } = shellRunner();
  let second;
  const first = await run(w, w.clone('m1'), {
    run: async (...args) => { second = await run(w, w.clone('m2'), { machine: 'machine-b' }); return shell(...args); },
  });
  assert.equal(first.state, 'green');
  assert.equal(second.state, 'busy');
  assert.equal(second.holder.machine, 'machine-a');
  assert.equal(w.ran().length, 1);
  assert.equal((await run(w, w.clone('m3'))).state, 'green');
});

test('of two trains that both saw a free claim, one wins', t => {
  const w = world(t);
  const [a, b] = [w.clone('m1'), w.clone('m2')];
  let other;
  const racing = (args, opts) => { if (args[0] === 'push') other ??= claimTrain(b, 'main', { machine: 'b', token: '2' }); return a(args, opts); };
  const mine = claimTrain(racing, 'main', { machine: 'a', token: '1' });
  assert.ok(other.held);
  assert.equal(mine.busy.machine, 'b');
});

test('a claim push whose answer is lost still counts as held', t => {
  const w = world(t);
  const git = w.clone('m1');
  const lossy = (args, opts) => { const out = git(args, opts); if (args[0] === 'push') throw new Error('connection reset'); return out; };
  assert.ok(claimTrain(lossy, 'main', { machine: 'a', token: '1' }).held);
});

test('killed while it holds the claim: others wait until the limit, then take it over', async t => {
  const w = world(t);
  w.open(1, { 'a.txt': 'a\n' });
  w.clone('m1');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./train-killed.mjs', import.meta.url)), path.join(w.dir, 'm1')], { stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout, 'data');
  child.kill('SIGKILL');
  await once(child, 'exit');
  const git = w.clone('m2');
  const before = await run(w, git);
  assert.deepEqual([before.state, before.holder.machine], ['busy', 'killed']);
  assert.deepEqual(w.ran(), []);
  const after = await run(w, git, { now: () => Date.now() + CLAIM_LIMIT_MS + 60000 });
  assert.equal(after.state, 'green');
  assert.deepEqual(w.refs(), [RECORD]);
});

test('a train whose claim was taken over records nothing and leaves the new claim', async t => {
  const w = world(t);
  w.open(1, { 'a.txt': 'a\n' });
  let taken;
  const late = run(w, w.clone('m1'), { run: async () => { taken = claimTrain(w.clone('m2'), 'main', { machine: 'b', token: '2' }, Date.now() + CLAIM_LIMIT_MS + 60000); return { status: 1, output: 'x' }; } });
  await assert.rejects(late, /another train took the claim over/);
  assert.deepEqual(w.state.statuses, []);
  assert.deepEqual(w.refs(), [CLAIM]);
  assert.equal(w.at(['rev-parse', CLAIM]).trim(), taken.held);
  assert.deepEqual(w.state.prs.get(1).labels, ['merge-train']);
});

test('a later record keeps the earlier one as its parent', async t => {
  const w = world(t);
  w.open(1, { 'a.txt': 'a\n' });
  const git = w.clone('m1');
  const [first, second] = [await run(w, git), await run(w, w.clone('m2'))];
  assert.equal(w.at(['rev-parse', `${second.record}^`]).trim(), first.record);
});

test('a release after the record frees the claim, and a base branch with a slash has one of its own', t => {
  const w = world(t);
  const git = w.clone('m1');
  const claim = claimTrain(git, 'feat/x', { machine: 'a', token: '1' });
  assert.ok(claimTrain(git, 'feat', { machine: 'a', token: '2' }).held);
  pushRecord(git, 'feat/x', claim, { state: 'green' });
  assert.equal(releaseTrain(git, claim), true);
  assert.deepEqual(w.refs(), ['refs/bstack/train-record/feat%2Fx', 'refs/bstack/train/feat']);
});

test('stopping the command stops what it runs', { skip: process.platform === 'win32' }, async () => {
  const shell = shellRunner();
  const started = Date.now();
  const running = shell.run('node -e "setTimeout(() => {}, 20000)"; true', { cwd: process.cwd(), env: process.env });
  setTimeout(() => shell.stop('SIGTERM'), 300);
  await assert.rejects(running, /stopped by SIGTERM/);
  assert.ok(Date.now() - started < 10000);
});
