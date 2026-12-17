import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handOverAll, parseArgs, runTrain, shellRunner } from '../plugins/bstack/scripts/train.mjs';
import { decisiveLines, handOver, postStatuses, readyMembers, statusText } from '../plugins/bstack/scripts/lib/train.mjs';
import { ciState } from '../plugins/bstack/scripts/lib/merge-gate.mjs';
import { GREEN } from './fast-lane-github.mjs';
import { REPO, world } from './train-github.mjs';

const run = (w, git, over) => runTrain(w.deps(git, { run: shellRunner().run, ...over }));
const numbers = list => list.map(m => m.pr);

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

test('the train status is no CI check of the merge gate, red or green', () => {
  const train = state => ({ __typename: 'StatusContext', context: 'bstack/train', state });
  assert.equal(ciState([GREEN, train('FAILURE')]).ok, true);
  assert.equal(ciState([train('SUCCESS')]).ok, false);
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

test('arguments', () => {
  assert.deepEqual(parseArgs(['hand-over', '4', '5', '-R', 'o/r']), { command: 'hand-over', prs: [4, 5], base: null, repo: 'o/r' });
  assert.equal(parseArgs(['run', '--base', 'dev']).base, 'dev');
  for (const argv of [[], ['hand-over'], ['hand-over', 'x'], ['run', '5'], ['run', '-R', 'o/r'], ['ready', '--base'], ['other']]) assert.throws(() => parseArgs(argv), /usage/);
});
