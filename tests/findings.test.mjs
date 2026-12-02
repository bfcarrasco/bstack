// #219: findings are data. The judge ends its report with one fenced `json bstack-findings` block;
// the hook reads only that block, declares nothing from prose, and checks each finding for consistency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, handle } from '../plugins/bstack/scripts/verdict.mjs';
import { blocks, latestFor, readFindings, statusArgs, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const SHA = 'c'.repeat(40);
const PR7 = 'https://github.com/o/r/pull/7';
const verdictLine = result => `${['bstack', 'verdict'].join('-')}: ${result} pr=7 sha=${SHA}`;
const interrogateLine = (confirmed, blocking) => `${['bstack', 'interrogate'].join('-')}: confirmed=${confirmed} blocking=${blocking} pr=7 sha=${SHA}`;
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
  const status = calls.find(a => a[0] === 'api');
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
  assert.equal(posted('bstack:reviewer', report(prose, [dropped], verdictLine('PASS+NOTES'))), 'FAIL pr=7');
  assert.equal(posted('bstack:adversary', report(prose, [dropped], interrogateLine(1, 0))), 'confirmed=1 blocking=1 pr=7');
});

test('repro 2: a previous round\'s findings quoted in an ordinary fence are ignored', () => {
  const quoted = `Round 1 said:\n${FENCE}json\n${JSON.stringify([REGRESSION])}\n${FENCE}\nand also\n${FENCE}\nF1 Empty cart\nBase: pass\nHead: fail\nBlocks: regression\n${FENCE}\nBoth are fixed.`;
  assert.equal(posted('bstack:reviewer', report(quoted, [], verdictLine('PASS'))), 'PASS pr=7');
});

test('of two tagged blocks the last wins', () => {
  assert.equal(posted('bstack:reviewer', `Earlier:\n${tagged([REGRESSION])}\nRe-ran it, fixed.\n\n${tagged([NOTE])}\n${verdictLine('PASS+NOTES')}`), 'PASS+NOTES pr=7');
  assert.equal(posted('bstack:reviewer', `Earlier:\n${tagged([NOTE])}\nThen worse.\n\n${tagged([REGRESSION])}\n${verdictLine('PASS+NOTES')}`), 'FAIL pr=7');
});

test('a missing block, a block not at the end, or malformed JSON is sent back with what was wrong', () => {
  assert.match(restated('bstack:reviewer', `Works.\n${verdictLine('PASS')}`), /no .*json bstack-findings.* block/);
  assert.match(restated('bstack:reviewer', `Works.\n${tagged([])}\nOne more thing.\n${verdictLine('PASS')}`), /must end the report/);
  assert.match(restated('bstack:reviewer', report('Works.', '[{"id": "F1",]', verdictLine('PASS'))), /not valid JSON/);
  assert.match(restated('bstack:adversary', report('Works.', '42', interrogateLine(0, 0))), /an array of findings, or an object with findings and missing/);
  const late = judge('bstack:reviewer', `Works.\n${verdictLine('FAIL')}`, { stopHookActive: true });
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
    [{ ...REGRESSION, severity: 'high' }, /F1: unknown field severity/],
    ['not an object', /finding 1 must be an object/],
  ];
  for (const [bad, why] of cases) {
    for (const [agent, line] of [['bstack:reviewer', verdictLine('FAIL')], ['bstack:adversary', interrogateLine(1, 1)]]) {
      assert.match(restated(agent, report('Prose.', [bad], line)), why, JSON.stringify(bad));
    }
  }
  assert.match(restated('bstack:reviewer', report('Prose.', [REGRESSION, { ...NOTE, id: 'F1' }], verdictLine('FAIL'))), /F1 is used twice/);
});

test('every consistency rule is enforced, fail closed', () => {
  const cases = [
    [{ ...REGRESSION, base: 'fail' }, /F1: blocks regression needs base pass and head fail/],
    [{ ...REGRESSION, base: 'not run' }, /F1: blocks regression needs base pass and head fail/],
    [{ ...CANNOT_FAIL, criterion: undefined }, /F1: blocks criterion needs criterion, quoting the acceptance criterion/],
    [{ ...CANNOT_FAIL, criterion: '  ' }, /F1: blocks criterion needs criterion/],
    [{ ...WEAKENED, reproduction: '' }, /F1: blocks weakened-check needs a reproduction naming the check/],
  ];
  for (const [bad, why] of cases) {
    for (const line of [verdictLine('FAIL'), verdictLine('PASS')]) assert.match(restated('bstack:reviewer', report('Prose.', [bad], line)), why);
  }
});

test('consistent declarations decide the result: criterion with any base and head, weakened-check, and no as a note', () => {
  assert.equal(posted('bstack:reviewer', report('The test is weak but fine.', [CANNOT_FAIL], verdictLine('PASS+NOTES'))), 'FAIL pr=7');
  assert.equal(posted('bstack:reviewer', report('Read it.', [BY_READING], verdictLine('PASS'))), 'FAIL pr=7');
  assert.equal(posted('bstack:adversary', report('Read it.', [BY_READING], interrogateLine(1, 0))), 'confirmed=1 blocking=1 pr=7');
  assert.equal(posted('bstack:reviewer', report('CI.', [WEAKENED], verdictLine('PASS'))), 'FAIL pr=7');
  const note = { ...BY_READING, blocks: 'no', criterion: 'none, also fails on base' };
  assert.equal(posted('bstack:reviewer', report('Read it.', [note], verdictLine('PASS+NOTES'))), 'PASS+NOTES pr=7');
  assert.equal(posted('bstack:adversary', report('Read it.', [note], interrogateLine(1, 0))), 'confirmed=1 blocking=0 pr=7');
  assert.deepEqual([REGRESSION, NOTE, CANNOT_FAIL, BY_READING, WEAKENED, note].map(blocks), [true, false, true, true, true, false]);
});

test('the computed result replaces the judge line; a blocking claim with no finding at all is sent back', () => {
  assert.equal(posted('bstack:reviewer', report('F1 is not a regression.', [REGRESSION, NOTE], verdictLine('PASS+NOTES'))), 'FAIL pr=7');
  assert.equal(posted('bstack:reviewer', report('Base allowed it, but I fail it.', [NOTE], verdictLine('FAIL'))), 'PASS+NOTES pr=7');
  assert.equal(posted('bstack:reviewer', report('Works.', [], verdictLine('PASS'))), 'PASS pr=7');
  assert.equal(posted('bstack:adversary', report('Two.', [REGRESSION, NOTE], interrogateLine(2, 0))), 'confirmed=2 blocking=1 pr=7');
  assert.equal(posted('bstack:adversary', report('One.', [NOTE], interrogateLine(1, 1))), 'confirmed=1 blocking=0 pr=7');
  assert.match(restated('bstack:reviewer', report('Broken, trust me.', [], verdictLine('FAIL'))), /claims a blocking result but the block lists no finding/);
  assert.match(restated('bstack:adversary', report('Two bad ones.', [], interrogateLine(2, 2))), /claims a blocking result but the block lists no finding/);
});

test('UNPROVEN names what was missing in the block; notes keep it UNPROVEN, a consistent blocking finding beats it', () => {
  const unrun = finding('F1', { title: 'Login on iOS', reproduction: 'xcrun simctl launch', base: 'not run', head: 'not run', blocks: 'no' });
  const { state, description, calls } = judge('bstack:reviewer', report('No simulator here.', { findings: [unrun], missing: 'an iPhone simulator' }, verdictLine('UNPROVEN')));
  assert.deepEqual([state, description], ['failure', 'UNPROVEN missing=an iPhone simulator pr=7']);
  assert.ok(calls.find(a => a[1] === 'comment'));
  assert.equal(posted('bstack:reviewer', report('Also a bug.', { findings: [REGRESSION], missing: 'an iPhone simulator' }, verdictLine('UNPROVEN'))), 'FAIL pr=7');
  assert.match(restated('bstack:reviewer', report('No simulator.', [unrun], verdictLine('UNPROVEN'))), /UNPROVEN needs the object form with missing/);
  assert.match(restated('bstack:reviewer', report('No simulator.', { findings: [], missing: ' ' }, verdictLine('UNPROVEN'))), /UNPROVEN needs the object form with missing/);
  const out = handle({ agent_type: 'bstack:reviewer', last_assistant_message: report('Could not run it.', { findings: [], missing: 'an iPhone simulator (Xcode)' }, verdictLine('UNPROVEN')) }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  assert.match(out.post.body, /Owner: the proof could not be run here: an iPhone simulator \(Xcode\); run the judge on a machine that has it, or give the owner's OK line/);
  assert.match(out.post.body, /Nothing is asked of the builder/);
  assert.deepEqual(latestFor('verdict', [{ body: out.post.body }], SHA), { result: 'UNPROVEN', missing: 'an iPhone simulator (Xcode)' });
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

test('a carried UNPROVEN status is read back as carried, not as an UNPROVEN whose missing text names the commit', () => {
  const carried = { sha: SHA, context: 'bstack/verdict', description: `UNPROVEN missing=a phone carried-from=${'d'.repeat(40)} pr=7`, targetUrl: PR7, createdAt: '2026-11-22T10:00:00Z' };
  assert.deepEqual(statusRecords([carried], PR7), []);
  assert.deepEqual(latestFor('verdict', statusRecords([{ ...carried, description: 'UNPROVEN missing=a phone pr=7' }], PR7), SHA), { result: 'UNPROVEN', missing: 'a phone' });
});

test('the posted comment starts with the blocking ids and keeps the prose and the block, which read back unchanged', () => {
  const text = report('Prose for people.', [REGRESSION, NOTE], verdictLine('FAIL'));
  const out = handle({ agent_type: 'bstack:reviewer', last_assistant_message: text }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  const lines = out.post.body.split('\n');
  assert.equal(lines[3], 'Blocking: F1.');
  assert.ok(out.post.body.includes(`Prose for people.\n\n${tagged([REGRESSION, NOTE])}`));
  assert.deepEqual(readFindings(out.post.body), { findings: [REGRESSION, NOTE], missing: null });
});

test('round 4 F1: passing on base and failing on head blocks whatever the label says, and the comment says the hook raised it', () => {
  const labelledNote = { ...REGRESSION, blocks: 'no' };
  assert.equal(blocks(labelledNote), true);
  assert.equal(posted('bstack:reviewer', report('A regression, but base allowed it.', [labelledNote, NOTE], verdictLine('PASS+NOTES'))), 'FAIL pr=7');
  assert.equal(posted('bstack:adversary', report('Not a regression.', [labelledNote], interrogateLine(1, 0))), 'confirmed=1 blocking=1 pr=7');
  const out = handle({ agent_type: 'bstack:reviewer', last_assistant_message: report('Prose.', [labelledNote, NOTE], verdictLine('PASS+NOTES')) }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  const lines = out.post.body.split('\n');
  assert.equal(lines[3], 'F1 raised to blocking: passes on base, fails on head.');
  assert.equal(lines[4], 'Blocking: F1.');
  assert.deepEqual(readFindings(out.post.body).findings, [labelledNote, NOTE], 'the block is kept as the judge wrote it');
});

test('round 4 F2: a report that quotes its own result line earlier is read by its last copy', () => {
  const line = verdictLine('PASS');
  assert.equal(posted('bstack:reviewer', `I will end with this line:\n${line}\nChecked everything.\n\n${tagged([])}\n${line}`), 'PASS pr=7');
  assert.match(restated('bstack:reviewer', `Checked.\n\n${tagged([])}\n${line}\nOne more thing.\n${line}`), /must end the report/);
});

test('round 4 F3: a long report is cut in the middle of its prose, keeping the findings block and the result line', () => {
  const prose = `START ${'a'.repeat(40000)} MIDDLE ${'b'.repeat(40000)} END`;
  const out = handle({ agent_type: 'bstack:reviewer', last_assistant_message: report(prose, [REGRESSION], verdictLine('FAIL')) }, () => JSON.stringify({ number: 7, url: PR7, headRefOid: SHA }));
  assert.ok(out.post.body.length <= 61000, String(out.post.body.length));
  assert.match(out.post.body, new RegExp(`^${['bstack', 'verdict'].join('-')}: FAIL sha=${SHA}$`, 'm'));
  assert.match(out.post.body, /START a/);
  assert.match(out.post.body, /b END/);
  assert.doesNotMatch(out.post.body, /MIDDLE/);
  assert.match(out.post.body, /\[\d+ characters cut\]/);
  assert.deepEqual(readFindings(out.post.body), { findings: [REGRESSION], missing: null });
});
