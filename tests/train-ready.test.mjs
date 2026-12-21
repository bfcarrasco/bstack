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

test('a tier 2 change judged after its mark is no member until its lane hands it over again', t => {
  const w = world(t);
  const removes = { 'a.mjs': 'fs.rmSync(file);\n' };
  w.open(1, removes);
  w.open(2, { 'b.mjs': '2\n' });
  for (const n of [1, 2]) w.state.prs.get(n).comments[0].createdAt = '2026-12-17T09:00:00Z';
  const { members, leftOut } = readyMembers(w.gh, REPO, 'main');
  assert.deepEqual([numbers(members), numbers(leftOut)], [[2], [1]]);
  assert.match(leftOut[0].reason, /tier 2 change judged after it was handed over/);
  w.state.prs.get(1).comments[0].createdAt = '2026-12-16T09:00:00Z';
  assert.deepEqual(numbers(readyMembers(w.gh, REPO, 'main').members), [1, 2]);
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

test('short output is kept whole but for its passed tests and colours', () => {
  assert.deepEqual(decisiveLines('ok 1\n\u001b[31mnot ok 2 - adds\u001b[0m\n\nexit'), ['not ok 2 - adds', 'exit']);
});

test('a failure line with the word PASSED is kept, a passed pytest test is not', () => {
  const passed = ['t.py::test_refund PASSED      [ 50%]', 'PASSED t.py::test_total', '[gw0] [ 50%] PASSED t.py::test_x', 'tests\\t.py::Cls::test_y[a-1] PASSED', 't.py::test_z PASSED      [ 12ms]', 't.py::test_w PASSED [1/2]'];
  const failures = [
    'not ok 2 - status stays PASSED after a refund',
    "thread 'refund' panicked at src/lib.rs:5:9: expected Status::FAILED, got Status::PASSED",
    "ERROR t.py::test_x - assert 'PASSED' == 'FAILED'",
    "FAILED t.py::test_y - assert 'OPEN' == 'PASSED'",
    "FAILED tests/test_cli.py::test_report - assert 't.py::test_a PASSED' in out",
    "E       assert 't.py::test_a PASSED' in result.stdout",
    "FAILED tests/test_cli.py::test_report - assert 'PASSED t.py::test_a' in out",
    'E       AssertionError: expected PASSED t.py::test_a',
    'not ok 3 - prints t.py::test_a PASSED',
  ];
  assert.deepEqual(decisiveLines([...passed, ...failures].join('\n')), failures);
});

test('lines left out of long output leave a mark', () => {
  const lines = decisiveLines(Array.from({ length: 500 }, (_, i) => `note ${i}`).join('\n'));
  assert.deepEqual([lines.length, lines[9], lines[10], lines[11]], [21, 'note 9', '…', 'note 490']);
});

const NODE_TAIL = ['✖ failing tests:', 'test at a.mjs:1:1', '✖ invoice total is rounded once', '  AssertionError: not equal', 'actual: 1,', 'expected: 2,', 'operator: x', 'diff: simple', '}'];
const passing = (line, n = 100) => Array.from({ length: n }, (_, i) => line(i));
for (const [runner, lines, expected] of [
  ['node', [...passing(i => `✔ refuses a failed login, error ${i}`), ...NODE_TAIL], /invoice total/],
  ['node, with errors that passing tests print', [...passing(i => `Error: printed on purpose ${i}`), ...NODE_TAIL, ...passing(() => 'tail', 6)], /invoice total/],
  ['TAP', [...passing(i => `ok ${i} - cannot fail`), 'not ok 101 - invoice total', ...passing(i => `# note ${i}`)], /invoice total/],
  ['cargo', [...passing(i => `test fails_on_error_${i} ... ok`), 'test invoice_total ... FAILED', ...passing(i => `note ${i}`)], /invoice_total/],
  ['pytest', [...passing(i => `t.py::test_error_${i} PASSED`), 'FAILED t.py::test_invoice_total - assert 1 == 2', ...passing(i => `note ${i}`)], /invoice_total/],
  ['tsc', ['a.ts(1,2): error TS2322: invoice total', ...passing(i => `cannot say ${i}`)], /invoice total/],
  ['unittest, a test that crashed', [...passing(i => `working ${i}`), 'ERROR: test_invoice_total (t.T.test_invoice_total)', ...passing(i => `note ${i}`)], /test_invoice_total/],
  ['ruff', ['F821 Undefined name y', ' --> invoice.py:5:25', '  |', '5 |     return y', '  |            ^', '', 'Found 1 error.'], /F821[^]*invoice\.py:5/],
  ['ruff, long', [...passing(i => `checking ${i}`), 'F821 Undefined name y', ' --> invoice.py:5:25', ...passing(i => `${i} | code`), 'Found 1 error.'], /F821[^]*invoice\.py:5/],
  ['rustfmt', [...passing(i => `checking ${i}`), 'Diff in /src/invoice.rs:12:', ...passing(i => `-    let a = ${i};`)], /invoice\.rs:12/],
  ['eslint', [...passing(i => `checking ${i}`), '/src/invoice.js', '  3:8  error  total is not defined  no-undef', ...passing(i => `  ${i}:1  warning  long line`)], /invoice\.js[^]*total is not defined/],
  ['go', [...passing(i => `=== RUN TestA${i}`), '--- FAIL: TestInvoiceTotal (0.00s)', ...passing(i => `note ${i}`)], /TestInvoiceTotal/],
  ['prettier', [...passing(i => `checking ${i}`), '[warn] src/invoice.css', ...passing(i => `note ${i}`)], /invoice\.css/],
  ['ruff format', ['unformatted: File would be reformatted', ' --> invoice.py:2:1', '  |', ...passing(i => `${i} +     a = ${i}`), '  |', 'unformatted: File would be reformatted', ' --> later.py:1:1', '  |', ...passing(i => `${i} +     b = ${i}`), '2 files would be reformatted'], /invoice\.py:2[^]*later\.py:1/],
  ['shellcheck', [1, 2, 3].flatMap(n => [`In deploy${n}.sh line ${n}:`, ...passing(i => `echo $a${i}`, 40), '^-- SC2086 (info): Double quote to prevent globbing.']), /deploy1\.sh line 1[^]*deploy2\.sh line 2[^]*deploy3\.sh line 3/],
  ['pytest, comparing with a status', [...passing(i => `working ${i}`), "E       AssertionError: assert 'OPEN' == 'PASSED '", "FAILED t.py::test_invoice_total - assert 'OPEN' == 'PASSED'", ...passing(i => `note ${i}`)], /'PASSED '[^]*test_invoice_total/],
  ['eslint, the error below warnings', [...passing(i => `/src/a${i}.js\n  1:7  warning  unused`), '/src/invoice.js', ...passing(i => `  ${i}:7  warning  unused`), '  118:1  error  total is not defined', ...passing(i => `/src/z${i}.js\n  1:7  warning  unused`)], /invoice\.js\n…\n[^]*118:1/],
  ['a tool with words only', [...passing(i => `working ${i}`), 'the invoice total cannot be read', ...passing(i => `note ${i}`)], /invoice total/],
]) {
  test(`decisive lines name what failed, not the passed tests with such words in their names: ${runner}`, () => {
    const found = decisiveLines(lines.join('\n'));
    assert.match(found.join('\n'), expected);
    assert.ok(found.length <= 150);
    assert.ok(!found.some(l => /✔|^ok |\.\.\. ok|PASSED$/.test(l)));
  });
}

test('PRs handed over in one command get marks of different seconds', async t => {
  const w = world(t);
  for (const n of [4, 5, 6]) w.open(n, { [`${n}.mjs`]: 'x\n' }, { marked: false });
  const steps = [];
  const gh = args => { if (args.includes('POST')) steps.push('mark'); return w.gh(args); };
  await handOverAll(gh, REPO, [5, 4, 6], { pause: async () => { steps.push('pause'); } });
  assert.deepEqual(steps, ['mark', 'pause', 'mark', 'pause', 'mark']);
});

test('arguments', () => {
  assert.deepEqual(parseArgs(['hand-over', '4', '5', '-R', 'o/r']), { command: 'hand-over', prs: [4, 5], base: null, repo: 'o/r' });
  assert.equal(parseArgs(['run', '--base', 'dev']).base, 'dev');
  for (const argv of [[], ['hand-over'], ['hand-over', 'x'], ['run', '5'], ['run', '-R', 'o/r'], ['ready', '--base'], ['other']]) assert.throws(() => parseArgs(argv), /usage/);
});
