import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handOverAll, parseArgs, runTrain, shellRunner } from '../plugins/bstack/scripts/train.mjs';
import { CLAIM_LIMIT_MS, claimTrain, decisiveLines, handOver, postStatuses, pushRecord, readyMembers, releaseTrain, statusText, takeMarksOff } from '../plugins/bstack/scripts/lib/train.mjs';
import { ciState } from '../plugins/bstack/scripts/lib/merge-gate.mjs';
import { GREEN } from './fast-lane-github.mjs';
import { gitIn, REPO, world } from './train-github.mjs';

const run = (w, git, over) => runTrain(w.deps(git, { run: shellRunner().run, ...over }));
const numbers = list => list.map(m => m.pr);
const CLAIM = 'refs/bstack/train/main';
const RECORD = 'refs/bstack/train-record/main';

// The base as GitHub's squash merge leaves it: one commit on the tip with the merged tree.
function squashMerge(w, number) {
  const git = w.git;
  git(['fetch', '-q', 'origin', 'main', `refs/pull/${number}/head`]);
  git(['checkout', '-q', '-B', 'landing', 'origin/main']);
  git(['merge', '-q', '--squash', w.headOf(number)]);
  git(['commit', '-q', '-m', `land ${number}`]);
  git(['push', '-q', 'origin', 'HEAD:main']);
}

test('one member: the fast tier runs once on the candidate and the record is on its head', async t => {
  const w = world(t);
  const head = w.open(1, { 'a.txt': 'a\n' });
  const out = await run(w, w.clone('m1'));
  assert.equal(out.state, 'green');
  assert.equal(out.tier, 'fast');
  assert.deepEqual(w.ran(), ['a.txt base.txt']);
  assert.equal(w.state.statuses.length, 1);
  const [status] = w.state.statuses;
  assert.deepEqual([status.sha, status.state, status.context], [head, 'success', 'bstack/train']);
  const record = w.recordOf(status);
  assert.equal(record.base.tip, w.at(['rev-parse', 'main']).trim());
  assert.equal(record.members[0].before, w.tree('main'));
  squashMerge(w, 1);
  assert.equal(record.members[0].after, w.tree('main'));
  assert.deepEqual(w.refs(), [RECORD]);
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'trains')), []);
  assert.deepEqual(w.state.prs.get(1).labels, ['merge-train']);
});

test('three members in hand-over order, two of them changing the same file: each squash leaves the recorded tree', async t => {
  const w = world(t);
  w.open(3, { 'base.txt': 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
  w.open(1, { 'base.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n' });
  w.open(2, { 'b.txt': 'b\n' });
  const out = await run(w, w.clone('m1'));
  assert.deepEqual(numbers(out.members), [3, 1, 2]);
  assert.equal(w.state.statuses.length, 3);
  assert.deepEqual(w.ran(), ['b.txt base.txt']);
  for (const [i, status] of w.state.statuses.entries()) {
    const { members } = w.recordOf(status);
    assert.equal(status.sha, members[i].head);
    assert.equal(members[i].before, w.tree('main'));
    squashMerge(w, members[i].pr);
    assert.equal(members[i].after, w.tree('main'));
  }
  assert.match(w.at(['show', 'main:base.txt']), /^ONE[^]*SEVEN/);
});

test('a member that conflicts is left out by name and the rest go on', async t => {
  const w = world(t);
  w.open(1, { 'base.txt': 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
  const conflicting = w.open(2, { 'base.txt': 'UNO\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
  w.open(3, { 'c.txt': 'c\n' });
  const out = await run(w, w.clone('m1'));
  assert.deepEqual(numbers(out.members), [1, 3]);
  assert.deepEqual(out.leftOut, [{ pr: 2, head: conflicting, reason: 'it conflicts in base.txt' }]);
  assert.equal(out.members[1].before, out.members[0].after);
  assert.ok(!w.state.statuses.some(s => s.sha === conflicting));
});

test('a member that changes a file an earlier one renames is left out by name, as GitHub refuses it, whatever git is told', async t => {
  const w = world(t);
  w.open(1, { 'base.txt': null, 'renamed.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
  const edits = w.open(2, { 'base.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n' });
  w.open(3, { 'c.txt': 'c\n' });
  const git = w.clone('m1');
  git(['config', 'merge.renames', 'true']);
  const out = await run(w, git);
  assert.deepEqual(numbers(out.members), [1, 3]);
  assert.deepEqual(out.leftOut, [{ pr: 2, head: edits, reason: 'it conflicts in base.txt' }]);
});

test('a head pushed while the candidate is checked is not covered by the record', async t => {
  const w = world(t);
  const checked = w.open(1, { 'a.txt': 'a\n' });
  w.open(2, { 'b.txt': 'b\n' });
  const { run: shell } = shellRunner();
  let pushed;
  const out = await run(w, w.clone('m1'), { run: async (...args) => { pushed = w.push(1, { 'later.txt': 'x\n' }); return shell(...args); } });
  assert.equal(out.state, 'green');
  assert.deepEqual(out.moved, [1]);
  assert.equal(out.members[0].head, checked);
  assert.ok(!w.state.statuses.some(s => s.sha === pushed));
  assert.ok(!JSON.stringify(w.recordOf(w.state.statuses[0])).includes(pushed));
});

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

test('a red candidate records the command and its decisive lines for every member and frees the claim', async t => {
  const w = world(t);
  w.open(1, { 'a.txt': 'a\n' });
  w.open(2, { 'broken.txt': 'b\n' });
  const out = await run(w, w.clone('m1'));
  assert.equal(out.state, 'red');
  assert.deepEqual(w.state.statuses.map(s => [s.sha, s.state]), [[w.headOf(1), 'failure'], [w.headOf(2), 'failure']]);
  for (const status of w.state.statuses) {
    assert.match(status.description, /1 of 1 failed: node check\.mjs/);
    const [failure] = w.recordOf(status).failures;
    assert.equal(failure.command, 'node check.mjs');
    assert.ok(failure.lines.includes('Error: broken.txt is here'));
  }
  assert.deepEqual(w.refs(), [RECORD]);
  assert.deepEqual([1, 2].map(n => w.state.prs.get(n).labels), [[], []]);
  assert.equal((await run(w, w.clone('m2'))).state, 'empty');
});

test('a later record keeps the earlier one as its parent', async t => {
  const w = world(t);
  w.open(1, { 'a.txt': 'a\n' });
  const git = w.clone('m1');
  const [first, second] = [await run(w, git), await run(w, w.clone('m2'))];
  assert.equal(w.at(['rev-parse', `${second.record}^`]).trim(), first.record);
});

test('without a fast list the full one runs, and without both the train records nothing and frees the claim', async t => {
  const full = world(t, { files: { '.github/bstack-checks-fast.txt': '# none\n', '.github/bstack-checks.txt': 'node check.mjs\nnode check.mjs\n' } });
  full.open(1, { 'a.txt': 'a\n' });
  assert.equal((await run(full, full.clone('m1'))).tier, 'full');
  assert.equal(full.ran().length, 2);
  const none = world(t, { files: { '.github/bstack-checks-fast.txt': '', '.github/bstack-checks.txt': '' } });
  none.open(1, { 'a.txt': 'a\n' });
  await assert.rejects(run(none, none.clone('m1')), /no commands in/);
  assert.deepEqual([none.refs(), none.state.statuses], [[], []]);
});

test('a check that changes the tree makes the candidate red', async t => {
  const w = world(t, { files: { '.github/bstack-checks-fast.txt': 'node -e "fs.writeFileSync(\'made.txt\',\'x\')"\nnode check.mjs\n' } });
  w.open(1, { 'a.txt': 'a\n' });
  const out = await run(w, w.clone('m1'));
  assert.equal(out.state, 'red');
  assert.match(out.failures[0].lines.join('\n'), /changed the tree:\n\?\? made\.txt/);
  assert.deepEqual(w.ran(), []);
});

test('only marked, green and judged PRs are members; the others are named with the reason', t => {
  const w = world(t);
  const red = { ...GREEN, conclusion: 'FAILURE' };
  w.open(1, { 'a.txt': '1\n' }, { marked: false });
  w.open(2, { 'b.mjs': '2\n' }, { rollup: [red] });
  w.open(3, { 'c.mjs': '3\n' }, { verdict: null });
  w.open(4, { 'd.mjs': '4\n' }, { verdict: 'FAIL' });
  w.open(5, { 'e.mjs': '5\n' }, { isDraft: true });
  w.open(6, { 'f.mjs': '6\n' }, { baseRefName: 'other' });
  w.open(7, { 'g.mjs': '7\n' }, { state: 'CLOSED' });
  w.open(8, { 'h.mjs': '8\n' });
  w.open(9, { 'i.mjs': '9\n' });
  w.push(9, { 'i.mjs': '10\n' });
  const { members, leftOut } = readyMembers(w.gh, REPO, 'main');
  assert.deepEqual(numbers(members), [8]);
  assert.deepEqual(numbers(leftOut), [2, 3, 4, 5, 9]);
  const reasons = leftOut.map(m => m.reason);
  for (const [i, text] of [/not green: failed: check/, /no verdict/, /FAIL/, /draft/, /does not carry/].entries()) assert.match(reasons[i], text);
});

test('a verdict from before a merge of the base branch still makes a member', t => {
  const w = world(t);
  w.open(1, { 'a.mjs': '1\n' });
  w.git(['checkout', '-q', 'main']);
  w.git(['commit', '-q', '--allow-empty', '-m', 'base moves']);
  w.git(['push', '-q', 'origin', 'main']);
  w.git(['checkout', '-q', 'pr-1']);
  w.git(['merge', '-q', '--no-edit', 'main']);
  w.git(['push', '-q', 'origin', 'HEAD:refs/pull/1/head']);
  assert.deepEqual(readyMembers(w.gh, REPO, 'main').leftOut, []);
});

test('hand-over marks an open PR, and the order is that of the marks', t => {
  const w = world(t);
  w.open(1, { 'a.mjs': '1\n' }, { marked: false });
  w.open(2, { 'b.mjs': '2\n' }, { marked: false });
  w.open(3, { 'c.mjs': '3\n' }, { marked: false, state: 'MERGED' });
  handOver(w.gh, REPO, 2);
  handOver(w.gh, REPO, 1);
  assert.throws(() => handOver(w.gh, REPO, 3), /#3 is merged/);
  assert.deepEqual(numbers(readyMembers(w.gh, REPO, 'main').members), [2, 1]);
});

test('a status GitHub refuses is named and the others are still posted', t => {
  const w = world(t);
  const record = { state: 'green', base: { branch: 'main', tip: 'f'.repeat(40) }, members: [{ pr: 1, head: 'a'.repeat(40) }, { pr: 2, head: 'b'.repeat(40) }] };
  w.state.onStatus = sha => { if (sha.startsWith('a')) throw new Error('HTTP 422'); };
  assert.deepEqual(postStatuses(w.gh, REPO, record, 'c'.repeat(40), 'ok'), [{ pr: 1, head: 'a'.repeat(40), error: 'HTTP 422' }]);
  assert.equal(w.state.statuses.length, 1);
  assert.ok(statusText(record, 1, 'x'.repeat(300)).length <= 140);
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

test('the train status is no CI check of the merge gate, red or green', () => {
  const train = state => ({ __typename: 'StatusContext', context: 'bstack/train', state });
  assert.equal(ciState([GREEN, train('FAILURE')]).ok, true);
  assert.equal(ciState([train('SUCCESS')]).ok, false);
});

test('stopping the command stops what it runs', { skip: process.platform === 'win32' }, async () => {
  const shell = shellRunner();
  const started = Date.now();
  const running = shell.run('node -e "setTimeout(() => {}, 20000)"; true', { cwd: process.cwd(), env: process.env });
  setTimeout(() => shell.stop('SIGTERM'), 300);
  await assert.rejects(running, /stopped by SIGTERM/);
  assert.ok(Date.now() - started < 10000);
});

test('decisive lines are those that name a failure and the last ones', () => {
  const lines = decisiveLines(['ok 1', '\u001b[31mnot ok 2 - adds\u001b[0m', ...Array.from({ length: 50 }, (_, i) => `noise ${i}`), '0 errors', 'exit'].join('\n'), { last: 1 });
  assert.deepEqual(lines, ['not ok 2 - adds', 'exit']);
});

const NODE_TAIL = ['✖ failing tests:', 'test at a.mjs:1:1', '✖ invoice total is rounded once', '  AssertionError: not equal', 'actual: 1,', 'expected: 2,', 'operator: x', 'diff: simple', '}'];
const passing = (line, n = 30) => Array.from({ length: n }, (_, i) => line(i));
for (const [runner, lines, expected] of [
  ['node', [...passing(i => `✔ refuses a failed login, error ${i}`), ...NODE_TAIL], /invoice total/],
  ['node, with errors that passing tests print', [...passing(i => `Error: printed on purpose ${i}`), ...NODE_TAIL, ...passing(() => 'tail', 6)], /invoice total/],
  ['TAP', [...passing(i => `ok ${i} - cannot fail`), 'not ok 31 - invoice total', ...passing(i => `# note ${i}`)], /invoice total/],
  ['cargo', [...passing(i => `test fails_on_error_${i} ... ok`), 'test invoice_total ... FAILED', ...passing(i => `note ${i}`)], /invoice_total/],
  ['pytest', [...passing(i => `t.py::test_error_${i} PASSED`), 'FAILED t.py::test_invoice_total - assert 1 == 2', ...passing(i => `note ${i}`)], /invoice_total/],
  ['tsc', ['a.ts(1,2): error TS2322: invoice total', ...passing(i => `cannot say ${i}`)], /invoice total/],
  ['a tool with words only', [...passing(i => `working ${i}`), 'the invoice total cannot be read', ...passing(i => `note ${i}`)], /invoice total/],
]) {
  test(`decisive lines name what failed, not the passed tests with such words in their names: ${runner}`, () => {
    const found = decisiveLines(lines.join('\n'));
    assert.match(found.join('\n'), expected);
    assert.ok(found.length <= 17);
    assert.ok(!found.some(l => /✔|^ok |\.\.\. ok|PASSED/.test(l)));
  });
}

test('PRs handed over in one command get marks of different seconds', async t => {
  const w = world(t);
  for (const n of [4, 5, 6]) w.open(n, { [`${n}.mjs`]: 'x\n' }, { marked: false });
  const steps = [];
  const gh = args => { if (args.includes('POST')) steps.push('mark'); return w.gh(args); };
  await handOverAll(gh, REPO, [5, 4, 6], async () => { steps.push('pause'); });
  assert.deepEqual(steps, ['mark', 'pause', 'mark', 'pause', 'mark']);
});

test('a mark GitHub does not take off is named and the others still go', async t => {
  const w = world(t);
  w.open(1, { 'a.txt': 'a\n' });
  w.open(2, { 'broken.txt': 'b\n' });
  const gh = args => { if (args.includes('DELETE') && args.some(a => /\/issues\/1\//.test(a))) throw new Error('HTTP 502'); return w.gh(args); };
  const out = await run(w, w.clone('m1'), { gh });
  assert.deepEqual([out.state, out.stillMarked], ['red', [{ pr: 1, error: 'HTTP 502' }]]);
  assert.deepEqual([1, 2].map(n => w.state.prs.get(n).labels), [['merge-train'], []]);
  assert.deepEqual(takeMarksOff(() => { throw new Error('HTTP 404'); }, REPO, [{ pr: 1 }]), []);
});

test('arguments', () => {
  assert.deepEqual(parseArgs(['hand-over', '4', '5', '-R', 'o/r']), { command: 'hand-over', prs: [4, 5], base: null, repo: 'o/r' });
  assert.equal(parseArgs(['run', '--base', 'dev']).base, 'dev');
  for (const argv of [[], ['hand-over'], ['hand-over', 'x'], ['run', '5'], ['run', '-R', 'o/r'], ['ready', '--base'], ['other']]) assert.throws(() => parseArgs(argv), /usage/);
});
