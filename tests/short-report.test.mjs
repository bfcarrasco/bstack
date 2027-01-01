// #962: a judge report is the verdict, what failed, and one line per met criterion; an older verdict is hidden as outdated.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HANDBACK_RETRIES, deliver, handbackCheck } from '../plugins/bstack/scripts/verdict.mjs';
import { readReport } from '../plugins/bstack/scripts/fast-lane-batch.mjs';
import { partOf } from '../plugins/bstack/scripts/lib/pr-text.mjs';
import { PROSE_LIMIT, commentBody, ownerOkBody, tooLong } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { commentAt, gateAnswer, isStatusRead, resultStatuses } from './github-statuses.mjs';

const SHA = 'c'.repeat(40);
const OLD = 'b'.repeat(40);
const PR = 'https://github.com/o/r/pull/7';
const NO_NAMES = { patterns: [], invalid: [] };
const FENCE = '```';
const block = value => `${FENCE}json bstack-findings\n${JSON.stringify(value)}\n${FENCE}`;
const judgeLine = (result = 'PASS') => `${['bstack', 'judge'].join('-')}: ${result} pr=7 sha=${SHA}`;
const report = (prose, findings = [], result = 'PASS') => `${prose}\n\n${block(findings)}\n${judgeLine(result)}`;
const filler = n => 'The cart total is right. '.repeat(Math.ceil(n / 25)).slice(0, n);
const FINDING = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression', files: ['src/cart.mjs'] };

const FIVE_MET = [
  'PR 7 adds a CSV export of orders, and it can merge: all five criteria are met and nothing was found.',
  '',
  '- Export has a header row: `curl -s localhost:3000/orders.csv | head -1` prints `id,customer,total,created`.',
  '- One line per order: 42 orders in the fixture database, 43 lines in the file.',
  '- Totals use a decimal point: the row of order 17 reads `17,Jensen,1249.50,2026-12-01`.',
  '- A customer name with a comma is quoted: order 23 reads `23,"Holm, Anna",80.00,2026-12-02`.',
  '- Only a signed-in admin gets the file: without a session the route answers 302 to /login, as a clerk 403.',
].join('\n');

const verdictOn = (sha, result = 'PASS') => commentBody({ result, tier: 1, ...(result === 'FAIL' ? { blocking: 1 } : {}) }, sha, report('Judged.', result === 'FAIL' ? [FINDING] : [], result).replace(/\n[^\n]*$/, ''));
const OWN = { viewerDidAuthor: true, isMinimized: false, createdAt: '2026-12-01T10:00:00Z' };

// GitHub as the hook sees it: PR 7 with the comments it has, the posts and the hide calls.
function github(comments = [], { hideFails = false } = {}) {
  const calls = [];
  const gh = (_cwd, args, input) => {
    calls.push({ args, input });
    if (args[1] === 'view') return JSON.stringify({ number: 7, url: PR, headRefOid: SHA, comments });
    if (args[1] === 'comment') return `${PR}#issuecomment-99`;
    if (args[1] === 'graphql' && hideFails) throw new Error('gh: Resource not accessible by personal access token (HTTP 403)');
    return '';
  };
  const posted = () => calls.filter(c => c.args[1] === 'comment').map(c => c.input);
  const hidden = () => calls.filter(c => c.args[1] === 'graphql').map(c => c.args.at(-1));
  return { gh, calls, posted, hidden };
}

const PROMPT = { type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } };
const stop = (text, hub, more = {}) => deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: text, ...more }, { gh: hub.gh, names: NO_NAMES, read: () => [PROMPT] });

test('a PASS report with five met criteria, one line each, is under 1,500 characters apart from the block and is posted as it is', () => {
  assert.ok(FIVE_MET.length < 1500, `${FIVE_MET.length} characters`);
  assert.equal(tooLong(report(FIVE_MET).replace(judgeLine(), ''), 0), null);
  const hub = github();
  assert.deepEqual(stop(report(FIVE_MET), hub), { systemMessage: `bstack: verdict posted on ${PR}` });
  assert.ok(hub.posted()[0].includes(FIVE_MET));
});

test('a report over the limit is sent back once with its length and the form, and is posted when the judge was already asked', () => {
  const long = report(filler(PROSE_LIMIT.report + 1));
  const hub = github();
  const asked = stop(long, hub);
  assert.equal(asked.decision, 'block');
  assert.match(asked.reason, /The report is 1,501 characters apart from the findings block, and its form allows 1,500/);
  assert.match(asked.reason, /A met criterion is one line naming its proof\..*End with the block and the result line again\./);
  assert.deepEqual(hub.posted(), [], 'nothing is posted before the judge answers');

  assert.deepEqual(stop(long, hub, { stop_hook_active: true }), { systemMessage: `bstack: verdict posted on ${PR}` });
  assert.equal(hub.posted().length, 1, 'a verdict is never lost to its length');
  assert.equal(stop(report(filler(PROSE_LIMIT.report)), github()).systemMessage, `bstack: verdict posted on ${PR}`, 'the limit itself passes');
});

test('a FAIL report has room to tell each finding in full: 700 characters more for each', () => {
  const full = `PR 7 cannot merge: checkout crashes for a customer with an empty cart.\n\n${filler(2000)}`;
  assert.equal(stop(report(full, [FINDING], 'FAIL'), github()).systemMessage, `bstack: verdict posted on ${PR}`);
  assert.equal(stop(report(full, [], 'PASS'), github()).decision, 'block', 'the same words without a finding are too many');
  assert.match(stop(report(filler(2201), [FINDING], 'FAIL'), github()).reason, /its form allows 2,200/);
});

test('a report that is too long but has another problem is sent back for that problem', () => {
  const asked = stop(`${filler(3000)}\n${judgeLine()}`, github());
  assert.match(asked.reason, /There is no `json bstack-findings` block/);
});

test('a judge that hands back a long report is asked to shorten it while it runs, and the report is posted after the last ask', () => {
  const dir = tempFolder('bstack-short-report-');
  const main = path.join(dir, 'sess.jsonl');
  const agent = path.join(dir, 'sess', 'subagents', 'agent-a1.jsonl');
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  fs.writeFileSync(main, '');
  const long = report(filler(1599));
  const call = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'SubagentHandback', input: { message: long } }] } };
  const refused = reason => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: `PreToolUse:SubagentHandback hook error: ${reason}` }] } });
  const input = { hook_event_name: 'PreToolUse', agent_type: 'bstack:judge', agent_id: 'a1', transcript_path: main, cwd: '/repo', tool_name: 'SubagentHandback', tool_input: { message: long } };
  const entries = [PROMPT, call];
  const hub = github();
  for (let i = 0; i < HANDBACK_RETRIES; i++) {
    fs.writeFileSync(agent, entries.map(e => JSON.stringify(e)).join('\n'));
    const out = handbackCheck(input, hub.gh, NO_NAMES).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /The report is 1,599 characters apart from the findings block/);
    entries.push(refused(out.permissionDecisionReason), call);
  }
  fs.writeFileSync(agent, entries.map(e => JSON.stringify(e)).join('\n'));
  assert.equal(handbackCheck(input, hub.gh, NO_NAMES), null, 'the hand-back goes through');
  assert.equal(hub.posted().length, 1);
});

test('after a newer verdict is posted, the older verdict comments of this account are hidden as outdated, and nothing else', () => {
  const comments = [
    { ...OWN, id: 'IC_first', body: verdictOn(OLD, 'FAIL') },
    { ...OWN, id: 'IC_second', body: verdictOn(OLD) },
    { ...OWN, id: 'IC_hidden', body: verdictOn(OLD), isMinimized: true },
    { ...OWN, id: 'IC_stranger', body: verdictOn(OLD), viewerDidAuthor: false },
    { ...OWN, id: 'IC_ok', body: ownerOkBody(OLD, 'yes') },
    { ...OWN, id: 'IC_talk', body: 'The export also needs a header row.' },
  ];
  const hub = github(comments);
  assert.deepEqual(stop(report(FIVE_MET), hub), { systemMessage: `bstack: verdict posted on ${PR}` });
  assert.deepEqual(hub.hidden(), ['id=IC_first', 'id=IC_second']);
  const order = hub.calls.map(c => (c.args[1].includes('/statuses/') ? 'status' : c.args[1]));
  assert.deepEqual(order.slice(order.indexOf('comment')), ['comment', 'status', 'graphql', 'graphql'], 'PR 970 F1: the comment and the status are posted before an older verdict is hidden');
  assert.match(hub.calls.find(c => c.args[1] === 'graphql').args[3], /minimizeComment\(input: \{subjectId: \$id, classifier: OUTDATED\}\)/);
});

test('a first verdict hides nothing, and a verdict GitHub will not hide is still posted and the session is told', () => {
  const first = github();
  stop(report(FIVE_MET), first);
  assert.deepEqual(first.hidden(), []);

  const hub = github([{ ...OWN, id: 'IC_first', body: verdictOn(OLD) }], { hideFails: true });
  const said = stop(report(FIVE_MET), hub).systemMessage;
  assert.match(said, /^bstack: verdict posted on \S+ bstack: 1 older verdict could not be hidden as outdated \(gh: Resource not accessible/);
  const calls = hub.calls.map(c => c.args[1]);
  assert.ok(calls.findIndex(c => c.includes('/statuses/')) < calls.indexOf('graphql'), 'PR 970 F1: the status is posted before GitHub is asked to hide anything');
});

test('PR 970 F1: when the status is refused, no older verdict is hidden', () => {
  const hub = github([{ ...OWN, id: 'IC_first', body: verdictOn(OLD) }]);
  const gh = (cwd, args, input) => { if (args[0] === 'api' && args[1].includes('/statuses/')) throw new Error('gh: Resource not accessible (HTTP 403)'); return hub.gh(cwd, args, input); };
  const out = deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: report(FIVE_MET) }, { gh, names: NO_NAMES, read: () => [PROMPT] });
  assert.match(out.reason, /only the comment was posted/);
  assert.deepEqual(hub.hidden(), []);
});

// The merge gate's GitHub: PR 5 with these comments, each also a status as the hook posts it.
const PR5 = 'https://github.com/o/r/pull/5';
const DIFF = 'diff --git a/src/cart.mjs b/src/cart.mjs\n--- a/src/cart.mjs\n+++ b/src/cart.mjs\n@@ -1 +1 @@\n-export const total = 1;\n+export const total = 2;\n';
function gate(comments) {
  const gh = (_cwd, args) => {
    const end = String(args.at(-1));
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }], comments });
    if (isStatusRead(args)) return resultStatuses(comments, PR5, args);
    if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
    if (/\/compare\/main\.\.\./.test(end)) return DIFF;
    if (/\/contents\/\.github\//.test(end)) throw new Error('gh: Not Found (HTTP 404)');
    if (/^repos\/[\w.-]+\/[\w.-]+$/.test(end)) return 'o/r';
    if (commentAt(comments, args)) return commentAt(comments, args);
    if (args[0] === 'api' && args[1] === `repos/o/r/statuses/${SHA}`) return '{}';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return gateAnswer({ gh, git: () => { throw new Error('no git'); }, readFile: () => null });
}

test('the merge gate reads a hidden verdict as it read it before it was hidden', () => {
  const at = n => `2026-12-01T1${n}:00:00Z`;
  const verdicts = [
    [{ id: 1, createdAt: at(0), body: verdictOn(SHA, 'FAIL').replaceAll('pr=7', 'pr=5') }],
    [{ id: 1, createdAt: at(0), body: verdictOn(SHA).replaceAll('pr=7', 'pr=5') }],
  ];
  const [failShown, passShown] = verdicts.map(gate);
  const [failHidden, passHidden] = verdicts.map(comments => gate(comments.map(c => ({ ...c, isMinimized: true, minimizedReason: 'OUTDATED' }))));
  assert.match(failShown, /The verdict for ccccccc is FAIL/);
  assert.equal(failHidden, failShown);
  assert.equal(passShown, null);
  assert.equal(passHidden, null);
});

const TIP = 'a'.repeat(40);
const batch = (prose, findings, prs) => [prose, block(findings), ...prs.map(n => `bstack-batch: JUDGED pr=${n} sha=${TIP}`)].join('\n');
const problems = (prose, findings = [], prs = [1]) => readReport(batch(prose, findings, prs), prs.map(number => ({ number, filed: [] }))).problems.join(' ');

test('the batch judge\'s report has the same limit, with room for each further PR and each finding', () => {
  assert.equal(problems('#1 menu fits at 320 px: `node check.mjs` prints ok.'), '');
  assert.match(problems(filler(1501)), /The report is 1,501 characters apart from the findings block, and its form allows 1,500: 1,500, and 700 more for each finding\./);
  assert.equal(problems(filler(1800), [], [1, 2]), '');
  assert.match(problems(filler(1801), [], [1, 2]), /its form allows 1,800: 1,500, and 700 more for each finding, 300 for each further PR\./);
  const note = { id: 'F1', pr: 1, title: 'menu is slow', reproduction: 'node check.mjs', base: 'fail', merge: 'fail', head: 'fail', blocks: 'no' };
  assert.equal(problems(filler(2200), [note]), '');
});

const read = file => fs.readFileSync(new URL(`../plugins/bstack/${file}`, import.meta.url), 'utf8');

test('the judges\' instructions ask for the short form, and name the limit the hook and the file command hold', () => {
  const judge = read('agents/judge.md');
  assert.match(judge, /Each finding in full: what goes wrong for whom\. Its reproduction is in the block\./);
  assert.match(judge, /Each criterion not met or not proven, with the reason\./);
  assert.match(judge, /One line per met criterion/);
  assert.match(judge, /A later round .* names a criterion only when its result changed or the PR changed the part it rests on/);
  assert.ok(judge.includes(`over ${PROSE_LIMIT.report.toLocaleString('en-US')} characters apart from the block, with ${PROSE_LIMIT.finding} more for each finding`));
  assert.doesNotMatch(judge, /each criterion and its proof|the hypotheses you dropped;/);
  assert.match(judge, /checks that are green; a full run that is pending, missing or red is still said in one line \(step 7\)/, 'PR 970 F3: one rule about a missing full run');
  assert.doesNotMatch(judge, /and the state of the checks/);

  const batchJudge = read('agents/batch-judge.md');
  assert.match(batchJudge, /in the form of a judge's report: one line per PR naming what you proved and the proof/);
  assert.ok(batchJudge.includes(`over ${PROSE_LIMIT.report.toLocaleString('en-US')} characters apart from the block, with ${PROSE_LIMIT.pr} more for each further PR and ${PROSE_LIMIT.finding} for each finding`));
});

test('PR 968 F4: the ship playbook tells a PR that delivers part of a ticket to name the criteria it delivers, in a form the packet reads', () => {
  const example = /A PR that delivers part of a ticket names the criteria it delivers by their place in the list \(`(.+?)`\), since the judge holds it to those\./.exec(read('skills/mode/playbooks/ship.md'))?.[1];
  assert.equal(example, 'Part of #12, criteria 1 to 3');
  assert.deepEqual(partOf(example), ['#12']);
});
