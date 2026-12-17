// #600: a train merges its members in order through the real merge gate, and reads the base back after each. Real git, with
// GitHub's answers from train-github.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTrain, shellRunner } from '../plugins/bstack/scripts/train.mjs';
import { claimTrain, CLAIM_LIMIT_MS, handOver } from '../plugins/bstack/scripts/lib/train.mjs';
import { REPO, world } from './train-github.mjs';

const CLAIM = 'refs/bstack/train/main';
const ride = (w, over, merging) => { const git = w.clone('m1'); return runTrain(w.deps(git, { run: shellRunner().run, merge: w.merging(git, merging), ...over })); };
const numbers = list => list.map(m => m.pr);
const stateOf = (w, n) => w.state.prs.get(n).state;

test('four ready PRs land in hand-over order with one check run, each on the tree the record names', async t => {
  const w = world(t);
  w.open(4, { 'base.txt': 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
  w.open(2, { 'base.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n' });
  for (const n of [3, 1]) w.open(n, { [`${n}.mjs`]: 'x\n' });
  const out = await ride(w);
  assert.deepEqual([numbers(out.merged), w.state.merges, w.ran().length], [[4, 2, 3, 1], [4, 2, 3, 1], 1]);
  assert.deepEqual([out.stopped, out.differs], [undefined, undefined]);
  for (const [i, { commit }] of out.merged.entries()) assert.deepEqual([w.tree(`${commit}^`), w.tree(commit)], [out.members[i].before, out.members[i].after]);
  assert.ok(!w.refs().includes(CLAIM));
});

test('a member pushed after the record stops the train before it: those ahead are merged, the rest stay open and marked', async t => {
  const w = world(t);
  for (const n of [1, 2, 3, 4]) w.open(n, { [`${n}.mjs`]: 'x\n' });
  w.state.onMerge = n => { if (n === 1) w.push(3, { '3.mjs': 'y\n' }); };
  const out = await ride(w);
  assert.deepEqual([numbers(out.merged), out.stopped.pr, stateOf(w, 3), stateOf(w, 4)], [[1, 2], 3, 'OPEN', 'OPEN']);
  assert.match(out.stopped.reason, /^The head of .*\/pull\/3 is /);
  assert.deepEqual([w.state.prs.get(3).labels, w.ran().length, out.baseChecks], [['merge-train'], 1, undefined]);
  assert.ok(!w.refs().includes(CLAIM));
});

test('a base that gets another tree stops the train, frees the claim, and files one broken-base issue when its checks fail', async t => {
  const w = world(t, { files: { '.github/bstack-checks.txt': 'node check.mjs\n' } });
  for (const n of [1, 2]) w.open(n, { [`${n}.mjs`]: 'x\n' });
  w.open(9, { 'broken.txt': 'b\n' }, { marked: false });
  w.state.onMerge = () => w.land(9);
  const { run } = shellRunner();
  const claims = [];
  const out = await ride(w, { run: (...args) => { claims.push(w.refs().includes(CLAIM)); return run(...args); } });
  assert.deepEqual([numbers(out.merged), out.differs.pr, out.differs.tree, stateOf(w, 2)], [[1], 1, w.tree('main'), 'OPEN']);
  assert.notEqual(out.differs.expected, out.differs.tree);
  assert.deepEqual(claims, [true, false], 'the claim is free while the checks run on the base');
  assert.equal(w.ran().at(-1), 'base.txt broken.txt');
  assert.deepEqual([out.baseChecks.issue.filed, w.state.issues.length], [true, 1]);
  assert.match(w.state.issues[0].title, /^main fails its checks at [0-9a-f]{7}: node check\.mjs$/);
  assert.match(w.state.issues[0].body, new RegExp(`at ${w.at(['rev-parse', 'main']).trim()}[^]*merged #1[^]*Error: broken\\.txt is here`));
});

test('a base with another tree whose checks pass gets no issue', async t => {
  const w = world(t, { files: { '.github/bstack-checks.txt': 'node check.mjs\n' } });
  w.open(1, { '1.mjs': 'x\n' });
  w.open(9, { '9.mjs': 'x\n' }, { marked: false });
  w.state.onMerge = () => w.land(9);
  const out = await ride(w);
  assert.deepEqual([out.differs.pr, out.baseChecks.failures, w.state.issues], [1, [], []]);
});

test('a base that moved before a member merges is a refusal of the gate, and the member loses its mark', async t => {
  const w = world(t);
  for (const n of [1, 2]) w.open(n, { [`${n}.mjs`]: 'x\n' });
  w.open(9, { '9.mjs': 'x\n' }, { marked: false });
  const { run } = shellRunner();
  const out = await ride(w, { run: (...args) => { w.land(9); return run(...args); } });
  assert.deepEqual([out.merged, out.stopped.pr, w.state.merges], [[], 1, []]);
  assert.match(out.stopped.reason, /main has the tree .* before #1, member 1 of 2/);
  assert.deepEqual([w.state.prs.get(1).labels, w.state.prs.get(2).labels], [[], ['merge-train']]);
});

test('a merge whose answer is lost is read back, one GitHub is not ready for is sent again, and one it refuses stops the train', async t => {
  const w = world(t);
  for (const n of [1, 2, 3]) w.open(n, { [`${n}.mjs`]: 'x\n' });
  let early = 0;
  w.state.afterMerge = n => { if (n === 1) throw new Error('error connecting to api.github.com'); };
  w.state.onMerge = n => { if (n === 2 && !early++) throw new Error('GraphQL: Base branch was modified. Review and try the merge again.'); if (n === 3) throw new Error('GraphQL: Required status check "x" is expected.'); };
  const out = await ride(w);
  assert.deepEqual([numbers(out.merged), w.state.merges, out.stopped], [[1, 2], [1, 2], { pr: 3, reason: 'GraphQL: Required status check "x" is expected.' }]);
});

test('a train that loses its claim, or is stopped, merges no further member', async t => {
  for (const [reason, over] of [[/another train took the claim over/, {}], [/was stopped/, { stopping: () => true }]]) {
    const w = world(t);
    for (const n of [1, 2]) w.open(n, { [`${n}.mjs`]: 'x\n' });
    if (!over.stopping) w.state.onMerge = () => claimTrain(w.clone('m2'), 'main', { machine: 'b', token: '2' }, Date.now() + CLAIM_LIMIT_MS + 60000);
    const out = await ride(w, {}, over);
    assert.deepEqual(numbers(out.merged), over.stopping ? [] : [1]);
    assert.match(out.stopped.reason, reason);
  }
});

test('a PR judged from the session that hands it over is not handed over: another lane would merge it', t => {
  const w = world(t);
  w.open(1, { '1.mjs': 'x\n' }, { marked: false });
  const judged = args => { const out = w.gh(args); return args.includes('graphql') && out ? JSON.stringify({ ...JSON.parse(out), description: `${JSON.parse(out).description} by=x/y/builder` }) : out; };
  assert.throws(() => handOver(judged, REPO, 1, { sessions: ['builder'] }), /#1 was judged from this session/);
  assert.deepEqual(w.state.prs.get(1).labels, []);
  handOver(judged, REPO, 1, { sessions: ['other'] });
  assert.deepEqual(w.state.prs.get(1).labels, ['merge-train']);
});
