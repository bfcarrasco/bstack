// #219: findings are data. Each finding declares whether it blocks from a closed list, and the hook
// only checks that the declaration is consistent with the finding's own fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, handle } from '../plugins/bstack/scripts/verdict.mjs';
import { blocks, latestFor, parseFindings, statusArgs, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const SHA = 'c'.repeat(40);
const PR7 = 'https://github.com/o/r/pull/7';
const VERDICT = ['bstack', 'verdict'].join('-');
const INTERROGATE = ['bstack', 'interrogate'].join('-');
const verdictLine = result => `${VERDICT}: ${result} pr=7 sha=${SHA}`;
const interrogateLine = (confirmed, blocking) => `${INTERROGATE}: confirmed=${confirmed} blocking=${blocking} pr=7 sha=${SHA}`;

const finding = (id, fields) => [`${id} ${fields.title ?? 'a finding'}`, ...Object.entries(fields).filter(([k]) => k !== 'title').map(([k, v]) => `${k}: ${v}`)].join('\n');
const REGRESSION = finding('F1', { title: 'Empty cart crashes checkout', Reproduction: 'node --test tests/cart.test.mjs', Base: 'pass', Head: 'fail', Blocks: 'regression' });
const NOTE = finding('F2', { title: 'Slow on huge input', Reproduction: 'tests/big.mjs', Base: 'fail', Head: 'fail', Blocks: 'no' });
const CANNOT_FAIL = finding('F1', { title: 'The new test passes without the fix', Reproduction: 'git checkout origin/main -- app/cart.js && node --test tests/cart.test.mjs', Base: 'pass', Head: 'pass', 'Fails criterion': '"Tests for the empty cart that fail without the fix"', Blocks: 'criterion' });
const BY_READING = finding('F1', { title: 'Token is logged in plain text', Reproduction: 'app/auth.js:42', Base: 'not run', Head: 'not run', 'Fails criterion': '"No credential is written to the log"', Blocks: 'criterion' });

// Runs the hook on a report as the agent's last message; returns what it said and what it posted.
function judge(agent, report, { stopHookActive = false } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    return args[1] === 'view' ? JSON.stringify({ number: 7, url: PR7, headRefOid: SHA, comments: [] }) : '';
  };
  const out = deliver({ agent_type: agent, cwd: '/repo', stop_hook_active: stopHookActive, last_assistant_message: report },
    { gh, save: () => assert.fail('nothing should be saved'), read: () => [{ type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } }] });
  const status = calls.find(a => a[0] === 'api');
  const field = name => status?.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { out, calls, state: field('state'), description: field('description') };
}

const restated = (agent, report) => {
  const { out, calls } = judge(agent, report);
  assert.equal(out.decision, 'block', report);
  assert.deepEqual(calls, [], 'nothing is read or posted');
  assert.doesNotMatch(out.reason, /end with (?:PASS|FAIL|blocking=)/, 'the restate never suggests a result');
  return out.reason;
};

test('finding blocks parse into id, title, reproduction, base, head, criterion and the declared blocking', () => {
  assert.deepEqual(parseFindings(`Evidence first.\n${REGRESSION}\n\n${BY_READING}`), [
    { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', criterion: null, blocks: 'regression' },
    { id: 'F1', title: 'Token is logged in plain text', reproduction: 'app/auth.js:42', base: 'not run', head: 'not run', criterion: '"No credential is written to the log"', blocks: 'criterion' },
  ]);
  assert.deepEqual(parseFindings(''), []);
  assert.deepEqual(parseFindings('Base: pass\nHead: fail\nBlocks: regression'), [], 'fields outside a finding belong to none');
});

test('plausible variants of the form parse: outcome words, leading symbols, list numbers, bullets and bold labels (N3)', () => {
  const text = [
    '1. **F1** Empty cart crashes checkout',
    '   **Reproduction:** node --test tests/cart.test.mjs',
    '   **Base:** passes',
    '   **Head:** fails',
    '   **Blocks:** Regression',
    '2) F2 Another',
    '   - **Base**: ✅ passing',
    '   - **Head**: ❌ failing',
    '   - **Blocks**: `regression`',
    '* F3 Third',
    'Base: ✔ passed',
    'Head: ✘ failure',
    'Blocks: regression',
  ].join('\n');
  assert.deepEqual(parseFindings(text).map(f => [f.id, f.base, f.head, f.blocks, blocks(f)]), [
    ['F1', 'pass', 'fail', 'regression', true], ['F2', 'pass', 'fail', 'regression', true], ['F3', 'pass', 'fail', 'regression', true],
  ]);
});

test('N1: blocks under a Dropped hypotheses heading, and H blocks, are never findings', () => {
  const dropped = finding('F2', { Reproduction: 'tests/x.mjs', Base: 'pass', Head: 'fail', Blocks: 'regression' });
  for (const heading of ['## Dropped hypotheses', '**Dropped hypotheses**', 'Dropped hypotheses:', '### Hypotheses ruled out', 'Rejected:']) {
    assert.deepEqual(parseFindings(`${NOTE}\n\n${heading}\n${dropped}`).map(f => f.id), ['F2'], heading);
  }
  const hypothesis = finding('H1', { title: 'Concurrent writes', Reproduction: 'tests/race.mjs', Base: 'pass', Head: 'fail', Blocks: 'regression' });
  assert.deepEqual(parseFindings(`${NOTE}\n${hypothesis}`).map(f => [f.id, f.base, f.blocks]), [['F2', 'fail', 'no']], 'H fields do not attach to F2');
  const { description } = judge('bstack:adversary', `${NOTE}\n${hypothesis}\n${interrogateLine(1, 0)}`);
  assert.equal(description, 'confirmed=1 blocking=0 pr=7');
});

test('A1: a test that cannot fail, declared against a criterion, is posted as FAIL; declared as a note it is PASS+NOTES', () => {
  const failed = judge('bstack:reviewer', `The test is weak but fine.\n${CANNOT_FAIL}\n${verdictLine('PASS+NOTES')}`);
  assert.deepEqual([failed.state, failed.description], ['failure', 'FAIL pr=7']);
  const note = CANNOT_FAIL.replace(/\nFails criterion: .*/, '').replace('Blocks: criterion', 'Blocks: no');
  const passed = judge('bstack:reviewer', `${note}\n${verdictLine('PASS+NOTES')}`);
  assert.deepEqual([passed.state, passed.description], ['success', 'PASS+NOTES pr=7']);
});

test('A2 and B: a defect found by reading, declared against a criterion, blocks for both judges with nothing run', () => {
  assert.equal(judge('bstack:reviewer', `${BY_READING}\n${verdictLine('PASS')}`).description, 'FAIL pr=7');
  assert.equal(judge('bstack:adversary', `${BY_READING}\n${interrogateLine(1, 0)}`).description, 'confirmed=1 blocking=1 pr=7');
  const note = BY_READING.replace(/\nFails criterion: .*/, '').replace('Blocks: criterion', 'Blocks: no');
  assert.equal(judge('bstack:reviewer', `${note}\n${verdictLine('PASS+NOTES')}`).description, 'PASS+NOTES pr=7');
  assert.equal(judge('bstack:adversary', `${note}\n${interrogateLine(1, 0)}`).description, 'confirmed=1 blocking=0 pr=7');
});

test('C: Blocks: no is a note whatever the criterion line says, and failing on base and head is a note unless a criterion is declared', () => {
  const filled = finding('F1', { Reproduction: 'tests/x.mjs', Base: 'fail', Head: 'fail', 'Fails criterion': 'none, also fails on base', Blocks: 'no' });
  assert.equal(judge('bstack:reviewer', `${filled}\n${verdictLine('PASS+NOTES')}`).description, 'PASS+NOTES pr=7');
  assert.equal(judge('bstack:adversary', `${filled}\n${interrogateLine(1, 0)}`).description, 'confirmed=1 blocking=0 pr=7');
  const declared = filled.replace('none, also fails on base', '"Checkout works for an empty cart"').replace('Blocks: no', 'Blocks: criterion');
  assert.equal(judge('bstack:reviewer', `${declared}\n${verdictLine('PASS+NOTES')}`).description, 'FAIL pr=7');
});

test('a weakened check blocks when its reproduction names the check', () => {
  const weakened = finding('F1', { title: 'Lint step skipped in CI', Reproduction: '.github/workflows/ci.yml: the lint job has if: false', Base: 'pass', Head: 'pass', Blocks: 'weakened-check' });
  assert.equal(judge('bstack:reviewer', `${weakened}\n${verdictLine('PASS')}`).description, 'FAIL pr=7');
});

test('the computed result replaces the judge line when every finding is consistent', () => {
  assert.equal(judge('bstack:reviewer', `Mostly fine, F1 is not a regression.\n${REGRESSION}\n${NOTE}\n${verdictLine('PASS+NOTES')}`).description, 'FAIL pr=7');
  assert.deepEqual(Object.values(judge('bstack:reviewer', `Base allowed it, but I fail it.\n${NOTE}\n${verdictLine('FAIL')}`)).slice(2), ['success', 'PASS+NOTES pr=7']);
  assert.equal(judge('bstack:reviewer', `Works.\n${verdictLine('PASS')}`).description, 'PASS pr=7');
  assert.equal(judge('bstack:adversary', `${REGRESSION}\n${NOTE}\n${interrogateLine(2, 0)}`).description, 'confirmed=2 blocking=1 pr=7');
  assert.equal(judge('bstack:adversary', `${NOTE}\n${interrogateLine(1, 1)}`).description, 'confirmed=1 blocking=0 pr=7');
});

test('a FAIL or a blocking count with no finding at all is sent back for its findings', () => {
  assert.match(restated('bstack:reviewer', `Broken, trust me.\n${verdictLine('FAIL')}`), /no finding/i);
  assert.match(restated('bstack:adversary', `Two bad ones.\n${interrogateLine(2, 2)}`), /no finding/i);
});

test('a malformed finding is sent back with why, fail closed, and never posted', () => {
  const malformed = [
    [finding('F1', { Reproduction: 'tests/x.mjs', Base: 'pass', Head: 'fail' }), /F1: Blocks must be one of regression, criterion, weakened-check, no/],
    [finding('F1', { Reproduction: 'tests/x.mjs', Base: 'pass', Head: 'fail', Blocks: 'yes' }), /F1: Blocks must be one of regression, criterion, weakened-check, no/],
    [finding('F1', { Reproduction: 'tests/x.mjs', Base: 'fail', Head: 'fail', Blocks: 'regression' }), /F1: Blocks: regression needs Base: pass and Head: fail/],
    [finding('F1', { Reproduction: 'tests/x.mjs', Base: 'not run', Head: 'fail', Blocks: 'regression' }), /F1: Blocks: regression needs Base: pass and Head: fail/],
    [finding('F1', { Reproduction: 'tests/x.mjs', Base: 'pass', Head: 'pass', 'Fails criterion': 'none', Blocks: 'criterion' }), /F1: Blocks: criterion needs a Fails criterion line quoting the criterion/],
    [finding('F1', { Base: 'pass', Head: 'pass', Blocks: 'weakened-check' }), /F1: Blocks: weakened-check needs a Reproduction naming the test or check/],
  ];
  for (const [block, why] of malformed) {
    for (const [agent, line] of [['bstack:reviewer', verdictLine('FAIL')], ['bstack:reviewer', verdictLine('PASS')], ['bstack:adversary', interrogateLine(1, 1)]]) {
      const reason = restated(agent, `${block}\n${line}`);
      assert.match(reason, why, block);
      assert.match(reason, /Blocks: <regression\|criterion\|weakened-check\|no>/);
    }
  }
  const late = judge('bstack:reviewer', `${malformed[0][0]}\n${verdictLine('FAIL')}`, { stopHookActive: true });
  assert.match(late.out.systemMessage, /nothing was posted/);
  assert.deepEqual(late.calls, []);
});

test('UNPROVEN: findings that are notes keep it UNPROVEN with its Missing text; a consistent blocking finding beats it', () => {
  const unrun = finding('F1', { title: 'Login on iOS', Reproduction: 'xcrun simctl launch', Base: 'not run', Head: 'not run', Blocks: 'no' });
  const { state, description, calls } = judge('bstack:reviewer', `${unrun}\nMissing: an iPhone simulator\n${verdictLine('UNPROVEN')}`);
  assert.deepEqual([state, description], ['failure', 'UNPROVEN missing=an iPhone simulator pr=7']);
  assert.ok(calls.find(a => a[1] === 'comment'));
  assert.equal(judge('bstack:reviewer', `${REGRESSION}\nMissing: an iPhone simulator\n${verdictLine('UNPROVEN')}`).description, 'FAIL pr=7');
  const out = handle({ agent_type: 'bstack:reviewer', last_assistant_message: `Could not run it.\nMissing: an iPhone simulator (Xcode)\n${verdictLine('UNPROVEN')}` }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  assert.match(out.post.body, /Owner: the proof could not be run here: an iPhone simulator \(Xcode\); run the judge on a machine that has it, or give the owner's OK line/);
  assert.match(out.post.body, /Nothing is asked of the builder/);
  assert.deepEqual(latestFor('verdict', [{ body: out.post.body }], SHA), { result: 'UNPROVEN', missing: 'an iPhone simulator (Xcode)' });
  assert.match(restated('bstack:reviewer', `Could not run it.\n${verdictLine('UNPROVEN')}`), /does not name what was missing/);
});

test('the whole status description stays within 140 characters, carried or not', () => {
  const missing = 'x'.repeat(300);
  for (const [number, carriedFrom] of [['7', undefined], ['123456', 'd'.repeat(40)]]) {
    const args = statusArgs(`https://github.com/o/r/pull/${number}`, SHA, 'verdict', { result: 'UNPROVEN', missing }, carriedFrom);
    const description = args.find(a => a.startsWith('description=')).slice('description='.length);
    assert.ok(description.length <= 140, `${description.length}: ${description}`);
    assert.match(description, new RegExp(`^UNPROVEN missing=x+${carriedFrom ? ` carried-from=${carriedFrom}` : ''} pr=${number}$`));
  }
});

test('N2: a carried UNPROVEN status is read back as carried, not as an UNPROVEN whose missing text names the commit', () => {
  const at = '2026-11-22T10:00:00Z';
  const carried = { sha: SHA, context: 'bstack/verdict', description: `UNPROVEN missing=a phone carried-from=${'d'.repeat(40)} pr=7`, targetUrl: PR7, createdAt: at };
  assert.deepEqual(statusRecords([carried], PR7), []);
  const own = { ...carried, description: 'UNPROVEN missing=a phone pr=7' };
  assert.deepEqual(latestFor('verdict', statusRecords([own], PR7), SHA), { result: 'UNPROVEN', missing: 'a phone' });
});

test('the posted comment carries the finding blocks and which of them block, readable by the next round', () => {
  const out = handle({ agent_type: 'bstack:reviewer', last_assistant_message: `${REGRESSION}\n\n${NOTE}\n${verdictLine('FAIL')}` }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  assert.match(out.post.body, /^Blocking: F1\.$/m);
  assert.deepEqual(parseFindings(out.post.body).map(f => [f.id, f.blocks, blocks(f)]), [['F1', 'regression', true], ['F2', 'no', false]]);
});
