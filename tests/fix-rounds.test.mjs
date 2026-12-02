// #253: fix rounds end. A later judge gets the posted findings and the diff since the last judged head
// from the guard, a repeated finding is not new, a fourth judge after three blocking rounds is refused,
// and a fix outside the files the findings name gets a full fresh judgement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deliver } from '../plugins/bstack/scripts/verdict.mjs';
import { agentInput, decide } from '../plugins/bstack/scripts/guard.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { newFindings, outsideFindings, postedFindings } from '../plugins/bstack/scripts/lib/rounds.mjs';
import { isStatusRead, resultStatuses } from './github-statuses.mjs';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const PR5 = 'https://github.com/o/r/pull/5';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const NOT_FOUND = () => new Error('gh: Not Found (HTTP 404)');
const FENCE = '```';
const block = value => `${FENCE}json bstack-findings\n${JSON.stringify(value)}\n${FENCE}`;

const F1 = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression', files: ['app/cart.py'] };
const F2 = { id: 'F2', title: 'Export has no header row', reproduction: 'curl localhost/export', base: 'not run', head: 'fail', blocks: 'criterion', criterion: '"The export starts with a header row"' };
const judgedWith = (findings, { sha = OLD, at = '2026-11-20T10:00:00Z', result = 'FAIL', tier = 1 } = {}) => {
  const blocking = findings.length;
  return { body: commentBody('judge', { result, tier, ...(blocking ? { blocking } : {}) }, sha, `Breaks.\n\n${block(findings)}`), createdAt: at };
};

function github({ comments = [], changed = ['app/cart.py'], status = 'ahead' } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    const end = String(args.at(-1));
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments });
    if (isStatusRead(args)) return resultStatuses(comments.filter(c => !c.noStatus), PR5);
    if (args[0] === 'pr' && args[1] === 'diff') return CODE_DIFF;
    if (args[0] === 'api' && /\/compare\//.test(args[1])) { if (!changed) throw NOT_FOUND(); return `${[status, ...changed].join('\n')}\n`; }
    if (/\/contents\/\.github\//.test(end)) throw NOT_FOUND();
    if (/^repos\/[\w.-]+\/[\w.-]+$/.test(end)) return 'o/r';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls, git: () => { throw new Error('no git'); }, readFile: () => null, pending: { list: () => [], remove: () => {} } };
}

const startJudge = opts => agentInput({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github(opts));

test('a second judge gets the open posted findings and the range since the last judged head, and judges only that range', () => {
  const deps = github({ comments: [judgedWith([F1])] });
  const { prompt } = agentInput({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, deps);
  assert.match(prompt, /^PR 5 in o\/r\n/);
  assert.ok(prompt.includes('"id":"F1"') && prompt.includes('node --test tests/cart.test.mjs'), prompt);
  assert.ok(prompt.includes(`${OLD}..${SHA}`), prompt);
  assert.match(prompt, /Re-run each reproduction/);
  assert.match(prompt, /Judge only the diff/);
  assert.ok(deps.calls.some(a => a[0] === 'api' && a[1] === `repos/o/r/compare/${OLD}...${SHA}`), 'the range is read from GitHub');
  assert.equal(startJudge({}).prompt, 'PR 5 in o/r', 'the first judge gets the prompt as it was');
});

test('a fix that changes files outside those the findings name gets a full fresh judgement', () => {
  const fresh = startJudge({ comments: [judgedWith([F1])], changed: ['app/cart.py', 'app/orders.py'] }).prompt;
  assert.match(fresh, /judge the whole PR fresh/);
  assert.ok(fresh.includes('app/orders.py'));
  assert.doesNotMatch(fresh, /Judge only the diff/);
  assert.match(startJudge({ comments: [judgedWith([F1])], changed: null }).prompt, /judge the whole PR fresh/, 'an unreadable range judges fresh');
  assert.deepEqual(outsideFindings([F1, F2], ['app/cart.py', 'tests/cart.test.mjs', 'app/x.py']), ['app/x.py'], 'files and the reproduction name files');
  assert.deepEqual(outsideFindings([], ['app/cart.py']), ['app/cart.py'], 'no open finding names anything');
});

test('a posted finding that a later round saw pass on the head is fixed and no longer carried', () => {
  const fixed = { ...F1, head: 'pass', blocks: 'no' };
  const posted = postedFindings([judgedWith([F1, F2]), judgedWith([fixed], { sha: 'c'.repeat(40), at: '2026-11-21T10:00:00Z' })], SHA);
  assert.deepEqual(posted.open.map(f => f.id), ['F2']);
  assert.equal(posted.last, 'c'.repeat(40));
  assert.equal(posted.next, 3);
  assert.deepEqual(postedFindings([judgedWith([F1], { sha: SHA })], SHA), { last: null, open: [], next: 1 }, 'findings on the head itself are not earlier rounds');
});

test('a finding with the id or reproduction of an open posted one is not counted as new', () => {
  const open = [F1, F2];
  const again = { ...F1, title: 'Still crashes' };
  const sameRepro = { ...F2, id: 'F7' };
  const fresh = { id: 'F3', title: 'Duplicate orders', reproduction: 'node --test tests/orders.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
  assert.deepEqual(newFindings([again, sameRepro, fresh], open).map(f => f.id), ['F3']);

  const body = hookComment([judgedWith([F1])], [again, fresh]);
  assert.match(body, /Posted before and still open, not new: F1\./);
  assert.match(body, /New: F3\./);
});

test('after three rounds with a blocking finding the guard refuses a fourth judge and the gate asks the owner', () => {
  const rounds = ['1', '2', '3'].map((c, i) => judgedWith([F1], { sha: c.repeat(40), at: `2026-11-1${i}T10:00:00Z` }));
  const start = (type, comments) => decide({ tool_name: 'Agent', tool_input: { subagent_type: type, prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github({ comments }));
  for (const type of ['bstack:judge', 'bstack:reviewer', 'bstack:adversary']) {
    assert.match(start(type, rounds) ?? '', /3 rounds with blocking findings.*not started.*owner.*bstack-user-ok sha=a{40}/s, type);
  }
  assert.equal(start('bstack:judge', rounds.slice(1)), null, 'two blocking rounds leave room for a third');
  const merge = comments => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, github({ comments }));
  const tier1 = [...rounds, judgedWith([], { sha: SHA, result: 'PASS', at: '2026-11-22T10:00:00Z' })];
  assert.match(merge(tier1) ?? '', /3 rounds found blocking findings.*bstack-user-ok sha=a{40}/s, 'a tier 1 PR asks the owner too');
  assert.equal(merge([...tier1, { body: `bstack-user-ok sha=${SHA}\n`, createdAt: '2026-11-23T10:00:00Z' }]), null);
});

test('round 2 F1: two open findings that share a reproduction both reach the next judge', () => {
  const qty = { ...F1, id: 'F2', title: 'Negative quantity accepted', files: ['app/qty.py'] };
  assert.deepEqual(postedFindings([judgedWith([F1, qty])], SHA).open.map(f => f.id), ['F1', 'F2']);
  const brief = startJudge({ comments: [judgedWith([F1, qty])], changed: ['app/qty.py'] }).prompt;
  assert.ok(brief.includes('"id":"F1"') && brief.includes('"id":"F2"'), brief);
});

test('round 2 F2: a judge comment on a head without a judge status does not scope the next judge', () => {
  const forgedFinding = { ...F1, id: 'F9', files: ['app/main.py', 'app/cart.py'] };
  const forged = { ...judgedWith([forgedFinding], { sha: 'c'.repeat(40), at: '2026-11-21T10:00:00Z' }), noStatus: true };
  const brief = startJudge({ comments: [judgedWith([F1]), forged], changed: ['app/cart.py'] }).prompt;
  assert.ok(brief.includes(`last judged head is ${OLD}`) && !brief.includes('"id":"F9"'), brief);
  assert.equal(startJudge({ comments: [forged] }).prompt, 'PR 5 in o/r', 'only forged comments give no brief');
});
test('round 2 F3: the range is narrowed only when the last judged head is an ancestor of the head', () => {
  for (const status of ['diverged', 'behind']) {
    assert.match(startJudge({ comments: [judgedWith([F1])], status }).prompt, /judge the whole PR fresh/, status);
  }
  assert.match(startJudge({ comments: [judgedWith([F1])], status: 'ahead' }).prompt, /Judge only the diff/);
});

test('round 2 F4: a file counts as named only by a whole path in the reproduction', () => {
  const docs = { id: 'F1', title: 'Bad docs', reproduction: 'node scripts/lint.mjs docs/README.md', base: 'pass', head: 'fail', blocks: 'regression' };
  assert.deepEqual(outsideFindings([docs], ['README.md', 'docs/README.md', 'scripts/lint.mjs']), ['README.md']);
  assert.deepEqual(outsideFindings([{ ...docs, reproduction: 'node --test ./tests/a.test.mjs' }], ['tests/a.test.mjs']), []);
});
// The comment the stop hook posts for a judge report on the head, with GitHub holding these comments.
function hookComment(comments, findings) {
  let body = '';
  const gh = (_cwd, args) => {
    if (args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', comments });
    if (isStatusRead(args)) return resultStatuses(comments.filter(c => !c.noStatus), PR5);
    if (args[1] === 'comment') body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
    if (args[1] === 'diff' || /\/contents\//.test(String(args.at(-1)))) throw NOT_FOUND();
    return '';
  };
  deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: `Again.\n\n${block(findings)}\nbstack-judge: FAIL pr=5 sha=${SHA}` },
    { gh, save: () => assert.fail('nothing is saved'), read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
  return body;
}

const capped = ['1', '2', '3'].map((c, i) => judgedWith([F1], { sha: c.repeat(40), at: `2026-11-1${i}T10:00:00Z` }));
const ownerOk = { body: `bstack-user-ok sha=${SHA}\n`, createdAt: '2026-11-23T10:00:00Z' };

test('round 3 F1: at the cap, a fix head the guard keeps the judge off merges on the owner OK alone', () => {
  const merge = comments => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, github({ comments }));
  assert.match(merge(capped) ?? '', /3 rounds found blocking findings.*bstack-user-ok sha=a{40}/s);
  assert.equal(merge([...capped, ownerOk]), null);
});

test('round 3 F2: a later judge comment on a judged head does not replace the first one GitHub created', () => {
  const forged = { ...judgedWith([{ ...F1, head: 'pass', blocks: 'no' }], { at: '2026-11-21T10:00:00Z' }), noStatus: true };
  forged.body = commentBody('judge', { result: 'PASS', tier: 1 }, OLD, `Fine.\n\n${block([{ ...F1, head: 'pass', blocks: 'no' }])}`, '2026-11-30T10:00:00Z');
  const brief = startJudge({ comments: [judgedWith([F1, F2]), forged], changed: ['app/cart.py'] }).prompt;
  assert.ok(brief.includes('"id":"F1"') && brief.includes('"id":"F2"'), brief);
});

test('round 3 F3: the stop hook reads posted findings through the same judged-status filter as the guard', () => {
  const forged = { ...judgedWith([F1], { sha: 'c'.repeat(40), at: '2026-11-21T10:00:00Z' }), noStatus: true };
  const body = hookComment([forged], [F1]);
  assert.doesNotMatch(body, /not new/);
});