// #219: findings are data. The judge ends its report with one fenced `json bstack-findings` block;
// the hook reads only that block, declares nothing from prose, and checks each finding for consistency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, handle } from '../plugins/bstack/scripts/verdict.mjs';
import { blocks, latestFor, readFindings, statusArgs, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const SHA = 'c'.repeat(40);
const PR7 = 'https://github.com/o/r/pull/7';
const judgeLine = result => `${['bstack', 'judge'].join('-')}: ${result} pr=7 sha=${SHA}`;
const FENCE = '```';
const tagged = value => `${FENCE}json bstack-findings\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n${FENCE}`;

const finding = (id, fields) => ({ id, title: 'a finding', reproduction: 'node --test tests/x.test.mjs', ...fields });
const REGRESSION = finding('F1', { title: 'Empty cart crashes checkout', base: 'pass', head: 'fail', blocks: 'regression' });
const NOTE = finding('F2', { title: 'Slow on huge input', base: 'fail', head: 'fail', blocks: 'no' });
const CANNOT_FAIL = finding('F1', { title: 'The new test passes without the fix', base: 'pass', head: 'pass', blocks: 'criterion', criterion: '"Tests for the empty cart that fail without the fix"' });
const BY_READING = finding('F1', { title: 'Token is logged in plain text', reproduction: 'app/auth.js:42', base: 'not run', head: 'not run', blocks: 'criterion', criterion: '"No credential is written to the log"' });
const WEAKENED = finding('F1', { title: 'Lint step skipped in CI', reproduction: '.github/workflows/ci.yml: the lint job has if: false', base: 'pass', head: 'pass', blocks: 'weakened-check' });

const report = (prose, findings, line) => `${prose}\n\n${tagged(findings)}\n${line}`;

// Runs the hook on a report as the agent's last message; returns what it said and what it posted.
function judge(agent, text, { stopHookActive = false } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    return args[1] === 'view' ? JSON.stringify({ number: 7, url: PR7, headRefOid: SHA, comments: [] }) : '';
  };
  const out = deliver({ agent_type: agent, cwd: '/repo', stop_hook_active: stopHookActive, last_assistant_message: text },
    { gh, save: () => assert.fail('nothing should be saved'), read: () => [{ type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } }] });
  const status = calls.find(a => a[0] === 'api' && a[1].includes('/statuses/'));
  const field = name => status?.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { out, calls, state: field('state'), description: field('description') };
}

const posted = (agent, text) => judge(agent, text).description;

const restated = (agent, text) => {
  const { out, calls } = judge(agent, text);
  assert.equal(out.decision, 'block', text);
  assert.deepEqual(calls, [], 'nothing is read or posted');
  assert.match(out.reason, /json bstack-findings/, 'the restate shows the schema');
  assert.match(out.reason, /"blocks": "regression\|criterion\|weakened-check\|no"/);
  assert.doesNotMatch(out.reason, /end with (?:PASS|FAIL|blocking=)/, 'the restate never suggests a result');
  return out.reason;
};

test('the block parses as an array, or as an object with findings and missing', () => {
  assert.deepEqual(readFindings(report('Prose.', [REGRESSION, NOTE], '')), { findings: [REGRESSION, NOTE], missing: null });
  assert.deepEqual(readFindings(tagged({ findings: [NOTE], missing: 'an iPhone simulator' })), { findings: [NOTE], missing: 'an iPhone simulator' });
  assert.deepEqual(readFindings(tagged([])), { findings: [], missing: null });
  assert.match(readFindings('Prose only.').error, /no .*json bstack-findings.* block/);
});

test('repro 1: a blocking finding whose title says dropped or rejected, under prose headings that say so, still blocks', () => {
  const dropped = { ...REGRESSION, title: 'Dropped rows on import are rejected silently' };
  const prose = '## Rejected ideas\n**Dropped hypotheses**\nDropped hypotheses:\nH1 concurrency: not reproduced.';
  assert.equal(posted('bstack:judge', report(prose, [dropped], judgeLine('PASS+NOTES'))), 'FAIL blocking=1 pr=7');
});

test('repro 2: a previous round\'s findings quoted in an ordinary fence are ignored', () => {
  const quoted = `Round 1 said:\n${FENCE}json\n${JSON.stringify([REGRESSION])}\n${FENCE}\nand also\n${FENCE}\nF1 Empty cart\nBase: pass\nHead: fail\nBlocks: regression\n${FENCE}\nBoth are fixed.`;
  assert.equal(posted('bstack:judge', report(quoted, [], judgeLine('PASS'))), 'PASS pr=7');
});

test('of two tagged blocks the last wins', () => {
  assert.equal(posted('bstack:judge', `Earlier:\n${tagged([REGRESSION])}\nRe-ran it, fixed.\n\n${tagged([NOTE])}\n${judgeLine('PASS+NOTES')}`), 'PASS+NOTES pr=7');
  assert.equal(posted('bstack:judge', `Earlier:\n${tagged([NOTE])}\nThen worse.\n\n${tagged([REGRESSION])}\n${judgeLine('PASS+NOTES')}`), 'FAIL blocking=1 pr=7');
});

test('a missing block, a block not at the end, or malformed JSON is sent back with what was wrong', () => {
  assert.match(restated('bstack:judge', `Works.\n${judgeLine('PASS')}`), /no .*json bstack-findings.* block/);
  assert.match(restated('bstack:judge', `Works.\n${tagged([])}\nOne more thing.\n${judgeLine('PASS')}`), /must end the report/);
  assert.match(restated('bstack:judge', report('Works.', '[{"id": "F1",]', judgeLine('PASS'))), /not valid JSON/);
  assert.match(restated('bstack:judge', report('Works.', '42', judgeLine('PASS'))), /an array of findings, or an object with findings and missing/);
  const late = judge('bstack:judge', `Works.\n${judgeLine('FAIL')}`, { stopHookActive: true });
  assert.match(late.out.systemMessage, /nothing was posted/);
  assert.deepEqual(late.calls, []);
});

test('every field is checked against the schema', () => {
  const cases = [
    [{ ...REGRESSION, blocks: 'yes' }, /F1: blocks must be one of regression, criterion, weakened-check, no/],
    [{ ...REGRESSION, blocks: undefined }, /F1: blocks must be one of/],
    [{ ...REGRESSION, base: 'passes' }, /F1: base must be one of pass, fail, not run/],
    [{ ...REGRESSION, head: undefined }, /F1: head must be one of pass, fail, not run/],
    [{ ...REGRESSION, id: 'H1' }, /finding 1: id must be F followed by a number/],
    [{ ...REGRESSION, title: '' }, /F1: title must be a non-empty string/],
    [{ ...REGRESSION, blocks: 'no', reason: 7 }, /F1: reason must be a string/],
    ['not an object', /finding 1 must be an object/],
  ];
  for (const [bad, why] of cases) {
    assert.match(restated('bstack:judge', report('Prose.', [bad], judgeLine('FAIL'))), why, JSON.stringify(bad));
  }
  assert.match(restated('bstack:judge', report('Prose.', [REGRESSION, { ...NOTE, id: 'F1' }], judgeLine('FAIL'))), /F1 is used twice/);
  assert.equal(posted('bstack:judge', report('Prose.', [{ ...REGRESSION, severity: 'high' }], judgeLine('FAIL'))), 'FAIL blocking=1 pr=7', 'an unknown field is ignored (#282)');
});

test('every consistency rule is enforced, fail closed', () => {
  const cases = [
    [{ ...REGRESSION, base: 'fail' }, /F1: blocks regression needs base pass and head fail/],
    [{ ...REGRESSION, base: 'not run' }, /F1: blocks regression needs base pass and head fail/],
    [{ ...CANNOT_FAIL, criterion: undefined }, /F1: blocks criterion needs criterion, quoting the acceptance criterion/],
    [{ ...CANNOT_FAIL, criterion: '  ' }, /F1: blocks criterion needs criterion/],
    [{ ...WEAKENED, reproduction: '' }, /F1: reproduction must be a command or a file path/],
  ];
  for (const [bad, why] of cases) {
    for (const line of [judgeLine('FAIL'), judgeLine('PASS')]) assert.match(restated('bstack:judge', report('Prose.', [bad], line)), why);
  }
});

test('consistent declarations decide the result: criterion with any base and head, weakened-check, and no as a note', () => {
  assert.equal(posted('bstack:judge', report('The test is weak but fine.', [CANNOT_FAIL], judgeLine('PASS+NOTES'))), 'FAIL blocking=1 pr=7');
  assert.equal(posted('bstack:judge', report('Read it.', [BY_READING], judgeLine('PASS'))), 'FAIL blocking=1 pr=7');
  assert.equal(posted('bstack:judge', report('CI.', [WEAKENED], judgeLine('PASS'))), 'FAIL blocking=1 pr=7');
  const note = { ...BY_READING, blocks: 'no', criterion: 'none, also fails on base' };
  assert.equal(posted('bstack:judge', report('Read it.', [note], judgeLine('PASS+NOTES'))), 'PASS+NOTES pr=7');
  assert.deepEqual([REGRESSION, NOTE, CANNOT_FAIL, BY_READING, WEAKENED, note].map(blocks), [true, false, true, true, true, false]);
});

test('the computed result replaces the judge line; a blocking claim with no finding at all is sent back', () => {
  assert.equal(posted('bstack:judge', report('F1 is not a regression.', [REGRESSION, NOTE], judgeLine('PASS+NOTES'))), 'FAIL blocking=1 pr=7');
  assert.equal(posted('bstack:judge', report('Base allowed it, but I fail it.', [NOTE], judgeLine('FAIL'))), 'PASS+NOTES pr=7');
  assert.equal(posted('bstack:judge', report('Works.', [], judgeLine('PASS'))), 'PASS pr=7');
  assert.match(restated('bstack:judge', report('Broken, trust me.', [], judgeLine('FAIL'))), /claims a blocking result but the block lists no finding/);
});

test('UNPROVEN names what was missing in the block; notes keep it UNPROVEN, a consistent blocking finding beats it', () => {
  const unrun = finding('F1', { title: 'Login on iOS', reproduction: 'xcrun simctl launch', base: 'not run', head: 'not run', blocks: 'no' });
  const { state, description, calls } = judge('bstack:judge', report('No simulator here.', { findings: [unrun], missing: 'an iPhone simulator' }, judgeLine('UNPROVEN')));
  assert.deepEqual([state, description], ['failure', 'UNPROVEN missing=an iPhone simulator pr=7']);
  assert.ok(calls.find(a => a[1] === 'comment'));
  assert.equal(posted('bstack:judge', report('Also a bug.', { findings: [REGRESSION], missing: 'an iPhone simulator' }, judgeLine('UNPROVEN'))), 'FAIL blocking=1 pr=7');
  assert.match(restated('bstack:judge', report('No simulator.', [unrun], judgeLine('UNPROVEN'))), /UNPROVEN needs the object form with missing/);
  assert.match(restated('bstack:judge', report('No simulator.', { findings: [], missing: ' ' }, judgeLine('UNPROVEN'))), /UNPROVEN needs the object form with missing/);
  const out = handle({ agent_type: 'bstack:judge', last_assistant_message: report('Could not run it.', { findings: [], missing: 'an iPhone simulator (Xcode)' }, judgeLine('UNPROVEN')) }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  assert.match(out.post.body, /Owner: the proof could not be run here: an iPhone simulator \(Xcode\); run the judge on a machine that has it, or give the owner's OK line/);
  assert.match(out.post.body, /Nothing is asked of the builder/);
  assert.deepEqual(latestFor('judge', [{ body: out.post.body }], SHA), { result: 'UNPROVEN', missing: 'an iPhone simulator (Xcode)' });
});

test('the whole status description stays within 140 characters, carried or not', () => {
  const missing = 'x'.repeat(300);
  for (const [number, carriedFrom] of [['7', undefined], ['123456', 'd'.repeat(40)]]) {
    const args = statusArgs(`https://github.com/o/r/pull/${number}`, SHA, 'judge', { result: 'UNPROVEN', missing }, carriedFrom);
    const description = args.find(a => a.startsWith('description=')).slice('description='.length);
    assert.ok(description.length <= 140, `${description.length}: ${description}`);
    assert.match(description, new RegExp(`^UNPROVEN missing=x+${carriedFrom ? ` carried-from=${carriedFrom}` : ''} pr=${number}$`));
  }
});

test('a carried UNPROVEN status is read back as carried, not as an UNPROVEN whose missing text names the commit', () => {
  const carried = { sha: SHA, context: 'bstack/verdict', description: `UNPROVEN missing=a phone carried-from=${'d'.repeat(40)} pr=7`, targetUrl: PR7, createdAt: '2026-11-22T10:00:00Z' };
  assert.deepEqual(statusRecords([carried], PR7), []);
  assert.deepEqual(latestFor('verdict', statusRecords([{ ...carried, description: 'UNPROVEN missing=a phone pr=7' }], PR7), SHA), { result: 'UNPROVEN', missing: 'a phone' });
});

test('the posted comment starts with the blocking ids and keeps the prose and the block, which read back unchanged', () => {
  const text = report('Prose for people.', [REGRESSION, NOTE], judgeLine('FAIL'));
  const out = handle({ agent_type: 'bstack:judge', last_assistant_message: text }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  const lines = out.post.body.split('\n');
  assert.equal(lines[3], 'Blocking: F1.');
  assert.ok(out.post.body.includes(`Prose for people.\n\n${tagged([REGRESSION, NOTE])}`));
  assert.deepEqual(readFindings(out.post.body), { findings: [REGRESSION, NOTE], missing: null });
});

test('round 4 F1: passing on base and failing on head blocks whatever the label says, and the comment says the hook raised it', () => {
  const labelledNote = { ...REGRESSION, blocks: 'no' };
  assert.equal(blocks(labelledNote), true);
  assert.equal(posted('bstack:judge', report('A regression, but base allowed it.', [labelledNote, NOTE], judgeLine('PASS+NOTES'))), 'FAIL blocking=1 pr=7');
  const out = handle({ agent_type: 'bstack:judge', last_assistant_message: report('Prose.', [labelledNote, NOTE], judgeLine('PASS+NOTES')) }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  const lines = out.post.body.split('\n');
  assert.equal(lines[3], 'F1 raised to blocking: passes on base, fails on head.');
  assert.equal(lines[4], 'Blocking: F1.');
  assert.deepEqual(readFindings(out.post.body).findings, [labelledNote, NOTE], 'the block is kept as the judge wrote it');
});

test('#782: the posted result for each combination of label, base, head and reason', () => {
  const OUTCOMES = ['pass', 'fail', 'not run'];
  const LABELS = { regression: {}, criterion: { criterion: '"It works"' }, 'weakened-check': {}, no: {} };
  const expected = (blocks, regressed, reason) => {
    if (blocks === 'regression' && !regressed) return 'sent back';
    return blocks === 'no' && (!regressed || reason?.trim()) ? 'PASS+NOTES pr=7' : 'FAIL blocking=1 pr=7';
  };
  for (const [blocks, fields] of Object.entries(LABELS)) for (const base of OUTCOMES) for (const head of OUTCOMES) for (const reason of [undefined, '', '  ', 'Only a contrived input.']) {
    const found = finding('F1', { base, head, blocks, ...fields, reason });
    const { out, description } = judge('bstack:judge', report('Prose.', [found], judgeLine('PASS+NOTES')));
    assert.equal(out.decision === 'block' ? 'sent back' : description, expected(blocks, base === 'pass' && head === 'fail', reason), JSON.stringify(found));
  }
});

test('#782: a reasoned note makes a PASS line PASS+NOTES, leaves UNPROVEN and another blocking finding as they are, and the comment shows its reason on one line', () => {
  const reasoned = { ...REGRESSION, id: 'F3', blocks: 'no', reason: 'Only a name of\n10,000 characters.' };
  assert.equal(posted('bstack:judge', report('Prose.', [reasoned], judgeLine('PASS'))), 'PASS+NOTES pr=7');
  assert.equal(posted('bstack:judge', report('Prose.', [reasoned, REGRESSION], judgeLine('PASS+NOTES'))), 'FAIL blocking=1 pr=7');
  assert.equal(posted('bstack:judge', report('Prose.', { findings: [reasoned], missing: 'a phone' }, judgeLine('UNPROVEN'))), 'UNPROVEN missing=a phone pr=7');
  const out = handle({ agent_type: 'bstack:judge', last_assistant_message: report('Prose.', [reasoned], judgeLine('PASS+NOTES')) }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  assert.equal(out.post.body.split('\n')[3], 'F3 does not block (Empty cart crashes checkout): Only a name of 10,000 characters.');
  assert.deepEqual(readFindings(out.post.body).findings, [reasoned]);
});

test('round 4 F2: a report that quotes its own result line earlier is read by its last copy', () => {
  const line = judgeLine('PASS');
  assert.equal(posted('bstack:judge', `I will end with this line:\n${line}\nChecked everything.\n\n${tagged([])}\n${line}`), 'PASS pr=7');
  assert.match(restated('bstack:judge', `Checked.\n\n${tagged([])}\n${line}\nOne more thing.\n${line}`), /must end the report/);
});

test('round 4 F3: a long report is cut in the middle of its prose, keeping the findings block and the result line', () => {
  const prose = `START ${'a'.repeat(40000)} MIDDLE ${'b'.repeat(40000)} END`;
  const out = handle({ agent_type: 'bstack:judge', last_assistant_message: report(prose, [REGRESSION], judgeLine('FAIL')) }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  assert.ok(out.post.body.length <= 61000, String(out.post.body.length));
  assert.match(out.post.body, new RegExp(`^${['bstack', 'judge'].join('-')}: FAIL blocking=1 sha=${SHA}$`, 'm'));
  assert.match(out.post.body, /START a/);
  assert.match(out.post.body, /b END/);
  assert.doesNotMatch(out.post.body, /MIDDLE/);
  assert.match(out.post.body, /\[\d+ characters cut\]/);
  assert.deepEqual(readFindings(out.post.body), { findings: [REGRESSION], missing: null });
});
