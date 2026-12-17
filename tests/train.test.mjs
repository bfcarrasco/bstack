import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { runTrain, shellRunner } from '../plugins/bstack/scripts/train.mjs';
import { takeMarksOff } from '../plugins/bstack/scripts/lib/train.mjs';
import { REPO, world } from './train-github.mjs';

const run = (w, git, over) => runTrain(w.deps(git, { run: shellRunner().run, ...over }));
const numbers = list => list.map(m => m.pr);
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
