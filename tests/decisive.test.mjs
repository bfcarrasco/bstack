import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decisiveLines } from '../plugins/bstack/scripts/lib/decisive.mjs';

function decisive(text, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-decisive-'));
  try {
    fs.writeFileSync(path.join(dir, 'log'), text);
    return decisiveLines(path.join(dir, 'log'), options);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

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
  ['pytest, comparing with PASSED', [...passing(i => `working ${i}`), "FAILED t.py::test_invoice_total - assert 'OPEN' == 'PASSED'", ...passing(i => `note ${i}`)], /test_invoice_total/],
  ['eslint, the error below warnings', ['/src/invoice.js', ...passing(i => `  ${i}:7  warning  unused`), '  118:1  error  total is not defined', '/src/z.js', ...passing(i => `  ${i}:7  warning  unused`)], /invoice\.js\n {2}118:1/],
]) {
  test(`decisive lines name what failed, not the passed tests with such words in their names: ${runner}`, () => {
    const found = decisive(lines.join('\n'), { failed: true });
    assert.match(found.join('\n'), expected);
    assert.ok(!found.some(l => /✔|^ok |\.\.\. ok|PASSED$/.test(l)));
  });
}
