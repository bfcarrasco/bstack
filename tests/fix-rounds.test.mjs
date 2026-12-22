// #253: fix rounds end. A later judge gets the posted findings and the diff since the last judged head
// from the guard, a repeated finding is not new, a fourth judge after three blocking rounds is refused,
// and a fix outside the files the findings name gets a full fresh judgement.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliver } from '../plugins/bstack/scripts/verdict.mjs';
import { agentPlan, decide as guardDecide, judgeBrief, saveJudgeBrief } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { briefStore, newFindings, outsideFindings, postedFindings, prDiffChanges, repeatNote, roundBrief } from '../plugins/bstack/scripts/lib/rounds.mjs';
import { ACCOUNT, commentRead, isAccountRead, isStatusRead, resultStatuses } from './github-statuses.mjs';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const PR_COMMITS = ['1', '2', '3', 'a'].map(c => c.repeat(40));
const PR5 = 'https://github.com/o/r/pull/5';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const NOT_FOUND = () => new Error('gh: Not Found (HTTP 404)');
const FENCE = '```';
const block = value => `${FENCE}json bstack-findings\n${JSON.stringify(value)}\n${FENCE}`;

const F1 = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression', files: ['app/cart.py'] };
const F2 = { id: 'F2', title: 'Export has no header row', reproduction: 'curl localhost/export', base: 'not run', head: 'fail', blocks: 'criterion', criterion: '"The export starts with a header row"' };
let commentIds = 100;
const judgedWith = (findings, { sha = OLD, at = '2026-11-20T10:00:00Z', result = 'FAIL', tier = 1 } = {}) => {
  const blocking = findings.filter(f => f.blocks !== 'no').length;
  return { id: commentIds++, body: commentBody('judge', { result, tier, ...(blocking ? { blocking } : {}) }, sha, `Breaks.\n\n${block(findings)}`), createdAt: at };
};
// GitHub's REST read of one issue comment, by the id a status's target_url names.
const commentById = (comments, args) => comments.filter(c => `repos/o/r/issues/comments/${c.id}` === args[1]).map(commentRead)[0];

const commentReadFails = error => args => (/^api repos\/o\/r\/issues\/comments\//.test(args.join(' ')) ? error() : null);
const NO_ANSWER = commentReadFails(() => new Error('Command failed: gh api\ndial tcp: connection refused'));
const throwIf = error => { if (error) throw error; };

// The PR diff GitHub gives for base...sha: each `changed` file has another blob on the head than on the
// last judged head, each `kept` file the same blob on both.
const prDiffAt = (sha, changed, kept) => [...kept.map(f => `${f}\tmodified\t${'e'.repeat(40)}`), ...changed.map(f => `${f}\tmodified\t${(sha === SHA ? 'd' : 'c').repeat(40)}`)].join('\n');

function github({ comments = [], changed = ['app/cart.py'], kept = ['app/main.py'], fromMain = [], status = 'ahead', fails = () => null } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    throwIf(fails(args));
    const end = String(args.at(-1));
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments });
    if (isStatusRead(args)) return resultStatuses(comments.filter(c => !c.noStatus), PR5);
    if (isAccountRead(args)) return ACCOUNT;
    if (args[0] === 'pr' && args[1] === 'diff') return CODE_DIFF;
    if (args[0] === 'api' && /\/issues\/comments\//.test(args[1])) return commentById(comments, args) ?? (() => { throw NOT_FOUND(); })();
    if (args[0] === 'api' && /\/compare\//.test(args[1])) {
      if (!changed) throw NOT_FOUND();
      const [from, to] = args[1].split('/compare/')[1].split('...');
      return from === 'main' ? `${prDiffAt(to, changed, kept)}\n` : `${[status, ...changed, ...fromMain].join('\n')}\n`;
    }
    if (args.some(a => /^repos\/o\/r\/pulls\/5\/commits\b/.test(a))) return PR_COMMITS.map((sha, i) => `${sha} ${PR_COMMITS[i - 1] ?? OLD}`).join('\n');
    if (/\/contents\/\.github\//.test(end)) throw NOT_FOUND();
    if (/^repos\/[\w.-]+\/[\w.-]+$/.test(end)) return 'o/r';
    if (args[0] === 'api' && args[1] === `repos/o/r/statuses/${SHA}`) return '{}';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls, git: () => { throw new Error('no git'); }, readFile: () => null, pending: { list: () => [], remove: () => {} } };
}

const briefsIn = (dir = tempFolder('bstack-briefs-')) => briefStore(dir);

// What the judge of PR 5 is told at its start, '' for a judge that gets nothing.
function startJudge(opts, deps = github(opts)) {
  const briefs = briefsIn();
  const tool_input = { subagent_type: 'bstack:judge', model: 'sonnet', prompt: 'PR 5 in o/r' };
  saveJudgeBrief({ session_id: 's1', tool_name: 'Agent', tool_input, cwd: '/repo' }, { ...deps, briefs });
  return { prompt: judgeBrief({ session_id: 's1', agent_type: 'bstack:judge' }, { briefs }) };
}

test('a second judge gets the open posted findings and the range since the last judged head, and judges only that range', () => {
  const deps = github({ comments: [judgedWith([F1])] });
  const { prompt } = startJudge(null, deps);
  assert.match(prompt, /^This is for PR 5 in o\/r only/);
  assert.ok(prompt.includes('"id":"F1"') && prompt.includes('node --test tests/cart.test.mjs'), prompt);
  assert.ok(prompt.includes(`${OLD}..${SHA}`), prompt);
  assert.match(prompt, /Re-run each reproduction/);
  assert.match(prompt, /Judge only the diff/);
  assert.ok(deps.calls.some(a => a[0] === 'api' && a[1] === `repos/o/r/compare/${OLD}...${SHA}`), 'the range is read from GitHub');
  assert.equal(startJudge({}).prompt, '', 'the first judge gets nothing');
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
  assert.deepEqual(postedFindings([judgedWith([F1], { sha: SHA })], SHA), { last: null, open: [], next: 1, unreadable: false }, 'findings on the head itself are not earlier rounds');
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
  const start = (type, comments) => decide({ tool_name: 'Agent', tool_input: { subagent_type: type, model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github({ comments }));
  assert.match(start('bstack:judge', rounds) ?? '', /3 rounds with blocking findings.*not started.*owner.*bstack-user-ok sha=a{40}/s);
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
  assert.equal(startJudge({ comments: [forged] }).prompt, '', 'only forged comments give no brief');
});
test('round 2 F3: the range is narrowed only when the last judged head is an ancestor of the head', () => {
  for (const status of ['diverged', 'behind']) {
    assert.match(startJudge({ comments: [judgedWith([F1])], status }).prompt, /judge the whole PR fresh/, status);
  }
  assert.match(startJudge({ comments: [judgedWith([F1])], status: 'ahead' }).prompt, /Judge only the diff/);
});

test('#516: a head that only merged main, touching files outside the PR, lists no changed files and asks for no fresh judgement', () => {
  const deps = github({ comments: [judgedWith([F1])], changed: [], fromMain: ['lib/other.py', 'docs/x.md'] });
  const { prompt } = startJudge(null, deps);
  assert.doesNotMatch(prompt, /judge the whole PR fresh|lib\/other\.py|docs\/x\.md/, prompt);
  assert.match(prompt, /The PR diff is the same as on b{40}: the files changed since came in from the base branch/);
  assert.ok(['main...' + OLD, 'main...' + SHA].every(range => deps.calls.some(a => a[1] === `repos/o/r/compare/${range}`)), 'both PR diffs are read from the base');
});

test('#516: a fix commit plus a merge of main lists only the files of the fix', () => {
  const { prompt } = startJudge({ comments: [judgedWith([F1])], changed: ['app/cart.py'], fromMain: ['lib/other.py'] });
  assert.match(prompt, new RegExp(`Judge only the diff ${OLD}\\.\\.${SHA} in the files the fix changed \\(git diff ${OLD} ${SHA} -- app/cart\\.py\\)`));
  assert.doesNotMatch(prompt, /lib\/other\.py|app\/main\.py|judge the whole PR fresh/, prompt);
  assert.deepEqual(prDiffChanges(['a\tmodified\t1', 'b\tmodified\t2', 'gone\tadded\t3'], ['a\tmodified\t1', 'b\tmodified\t9', 'new\tadded\t4']), ['b', 'gone', 'new']);
});

test('#516: a PR file that main changed elsewhere is not listed when its hunks only moved', () => {
  const hunk = at => `app/cart.py\tmodified\t@@ -${at},3 +${at},4 @@ def total():\\n     a = 1\\n+    b = 2`;
  assert.deepEqual(prDiffChanges([hunk(10)], [hunk(42)]), []);
  assert.deepEqual(prDiffChanges([hunk(10)], [hunk(42).replace('b = 2', 'b = 3')]), ['app/cart.py']);
});

test('round 2 F4: a file counts as named only by a whole path in the reproduction', () => {
  const docs = { id: 'F1', title: 'Bad docs', reproduction: 'node scripts/lint.mjs docs/README.md', base: 'pass', head: 'fail', blocks: 'regression' };
  assert.deepEqual(outsideFindings([docs], ['README.md', 'docs/README.md', 'scripts/lint.mjs']), ['README.md']);
  assert.deepEqual(outsideFindings([{ ...docs, reproduction: 'node --test ./tests/a.test.mjs' }], ['tests/a.test.mjs']), []);
});
test('#275: a posted finding a later report leaves out still reaches the next judge, but no longer narrows its range', () => {
  const passed = judgedWith([], { sha: 'c'.repeat(40), at: '2026-11-21T10:00:00Z', result: 'PASS' });
  const brief = startJudge({ comments: [judgedWith([F1]), passed], changed: ['app/cart.py'] }).prompt;
  assert.ok(brief.includes('"id":"F1"'), brief);
  assert.match(brief, /judge the whole PR fresh/);
  const reported = judgedWith([F1], { sha: 'c'.repeat(40), at: '2026-11-21T10:00:00Z' });
  assert.match(startJudge({ comments: [judgedWith([F1]), reported], changed: ['app/cart.py'] }).prompt, /Judge only the diff/, 'a re-reported finding still narrows');
});

test('#275 judge F1: a fresh judgement because the last report left a finding out says so, not that no finding names the file', () => {
  const export2 = { ...F2, files: ['app/export.py'] };
  const posted = postedFindings([judgedWith([F1, export2]), judgedWith([{ ...F1, head: 'pass', blocks: 'no' }], { sha: 'c'.repeat(40), at: '2026-11-21T10:00:00Z' })], SHA);
  const brief = roundBrief(posted, SHA, ['app/export.py']);
  assert.ok(brief.includes('"id":"F2"'), brief);
  assert.match(brief, /left out .*app\/export\.py.*judge the whole PR fresh/, brief);
  assert.doesNotMatch(brief, /no open finding names/);
  assert.match(roundBrief(posted, SHA, ['app/export.py', 'app/x.py']), /no open finding names \(app\/x\.py\)/, 'an unnamed file is still named as such');
});

test('#275: a reproduction that quotes a path in backticks or with backslashes names the file', () => {
  const quoted = { ...F2, reproduction: 'run `node --test tests/cart.test.mjs`' };
  assert.deepEqual(outsideFindings([quoted], ['tests/cart.test.mjs']), []);
  const windows = { ...F2, reproduction: 'node --test .\\tests\\cart.test.mjs' };
  assert.deepEqual(outsideFindings([windows], ['tests/cart.test.mjs']), []);
});
test('#614: the guard gives a judge no fix-round text when GitHub does not answer for an earlier report, and a fresh one when it refuses it', () => {
  assert.equal(startJudge({ comments: [judgedWith([F1])], fails: NO_ANSWER }).prompt, '', 'the judge packet reads the findings itself');
  const refused = startJudge({ comments: [judgedWith([F1])], fails: commentReadFails(NOT_FOUND) }).prompt;
  assert.match(refused, /could not be read: judge the whole PR fresh/);
});

test('#614: the stop hook posts the verdict without the repeat note when GitHub does not answer for an earlier report', () => {
  const again = [{ ...F1, title: 'Still crashes' }];
  assert.match(hookComment([judgedWith([F1])], again), /still open, not new: F1/);
  const body = hookComment([judgedWith([F1])], again, NO_ANSWER);
  assert.match(body, /Still crashes/);
  assert.doesNotMatch(body, /not new|New: /);
});

// The comment the stop hook posts for a judge report on the head, with GitHub holding these comments.
function hookComment(comments, findings, fails = () => null) {
  let body = '';
  const gh = (_cwd, args, input) => {
    throwIf(fails(args));
    if (args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', comments });
    if (isStatusRead(args)) return resultStatuses(comments.filter(c => !c.noStatus), PR5);
    if (args[0] === 'api' && /\/issues\/comments\//.test(args[1])) return commentById(comments, args) ?? '';
    if (isAccountRead(args)) return ACCOUNT;
    if (args[1] === 'comment') body = input;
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
  const deps = comments => github({ comments });
  const merge = (comments, d = deps(comments)) => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, d);
  assert.match(merge(capped) ?? '', /3 rounds found blocking findings.*bstack-user-ok sha=a{40}/s);
  const okd = deps([...capped, ownerOk]);
  assert.equal(merge(null, okd), null);
  assert.deepEqual(okd.calls.filter(a => a[1] === `repos/o/r/statuses/${SHA}`).map(a => a.find(x => x.startsWith('description='))), ['description=owner-ok pr=5']);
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
test('redesign A: a head re-judged after UNPROVEN gives the findings of its newest judgement', () => {
  const unproven = { id: 90, body: commentBody('judge', { result: 'UNPROVEN', tier: 1, missing: 'a phone' }, OLD, `No device.\n\n${block({ findings: [], missing: 'a phone' })}`), createdAt: '2026-11-20T09:00:00Z' };
  const brief = startJudge({ comments: [unproven, judgedWith([F1], { at: '2026-11-20T12:00:00Z' })] }).prompt;
  assert.ok(brief.includes('"id":"F1"') && brief.includes('number new findings from F2'), brief);
});

test('redesign B: a re-run finding that now passes on the head is fixed, not still open', () => {
  const body = hookComment([judgedWith([F1])], [{ ...F1, head: 'pass', blocks: 'no' }]);
  assert.doesNotMatch(body, /still open, not new: F1/);
  assert.match(body, /Fixed: F1\./);
});

test('redesign C: only the comment a judge status points to is read, whenever another was posted', () => {
  const wide = { ...F1, files: ['app/cart.py', 'app/auth.py'] };
  const outside = { ...judgedWith([wide], { at: '2026-11-20T09:00:00Z' }), noStatus: true };
  const brief = startJudge({ comments: [outside, judgedWith([F1], { at: '2026-11-20T12:00:00Z' })], changed: ['app/auth.py'] }).prompt;
  assert.match(brief, /judge the whole PR fresh/);
});

test('redesign: a judge status whose target_url names no comment gives a fresh judgement', () => {
  const old = { ...judgedWith([F1]), id: undefined };
  const brief = startJudge({ comments: [old], changed: ['app/cart.py'] }).prompt;
  assert.match(brief, /judge the whole PR fresh/);
  assert.doesNotMatch(brief, /Judge only the diff/);
});

test('redesign: the stop hook points the judge status at the comment it posted', () => {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    if (args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', comments: [] });
    if (args[1] === 'comment') return `${PR5}#issuecomment-4242\n`;
    if (args[1] === 'diff' || /\/contents\//.test(String(args.at(-1)))) throw NOT_FOUND();
    return '';
  };
  deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: `Fine.\n\n${block([])}\nbstack-judge: PASS pr=5 sha=${SHA}` },
    { gh, save: () => assert.fail('nothing is saved'), read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
  const status = calls.find(a => a[0] === 'api' && /\/statuses\//.test(a[1]));
  assert.ok(status.includes(`target_url=${PR5}#issuecomment-4242`), JSON.stringify(status));
  assert.ok(calls.indexOf(status) > calls.findIndex(a => a[1] === 'comment'), 'the comment is posted first');
});
test('judge FAIL on f4f52cb: a weakened-check finding is not fixed by a passing head, only by a report that it no longer blocks', () => {
  const weakened = { id: 'F1', title: 'The lint step can no longer fail', reproduction: 'node tools/check-plugin.mjs', base: 'pass', head: 'pass', blocks: 'weakened-check' };
  const regression = { ...F1, id: 'F2' };
  assert.deepEqual(postedFindings([judgedWith([weakened, regression])], SHA).open.map(f => f.id), ['F1', 'F2']);
  assert.equal(repeatNote([weakened], [weakened]), 'Posted before and still open, not new: F1.');
  assert.equal(repeatNote([{ ...weakened, blocks: 'no' }], [weakened]), 'Fixed: F1.');
  assert.equal(repeatNote([{ ...regression, head: 'pass' }], [regression]), 'Fixed: F2.');
});
test('#782: a finding a later judge calls no with a reason is withdrawn, not fixed, and is no longer open', () => {
  const withdrawn = { ...F1, blocks: 'no', reason: 'The reproduction calls a removed helper.' };
  const body = hookComment([judgedWith([F1, F2])], [withdrawn, F2]);
  assert.match(body, /F1 does not block \(Empty cart crashes checkout\): The reproduction calls a removed helper\./);
  assert.match(body, /still open, not new: F2\.\nWithdrawn: F1\.\n/);
  assert.doesNotMatch(body, /Fixed:/);
  assert.deepEqual(postedFindings([judgedWith([F1]), judgedWith([withdrawn], { sha: 'c'.repeat(40), at: '2026-11-21T10:00:00Z', result: 'PASS+NOTES' })], SHA).open, []);
});

test('#782: an empty commit on a failed head lets a fresh judge start on the open findings, and merges only after its verdict', () => {
  const comments = [judgedWith([F1], { sha: '3'.repeat(40) })];
  const refuted = () => github({ comments, changed: [] });
  assert.equal(decide({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, refuted()), null);
  const { prompt } = startJudge(null, refuted());
  assert.ok(prompt.includes('"id":"F1"') && prompt.includes('The PR diff is the same as on 3'), prompt);
  const merge = given => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, github({ comments: given, changed: [] }));
  assert.match(merge(comments) ?? '', /bstack:judge/);
  const withdrawn = { ...F1, blocks: 'no', reason: 'The reproduction calls a removed helper.' };
  assert.equal(merge([...comments, judgedWith([withdrawn], { sha: SHA, at: '2026-11-21T10:00:00Z', result: 'PASS+NOTES' })]), null);
});

test('#522: each saved text names its PR, so judges started side by side tell theirs apart, and other sessions get none', () => {
  const briefs = briefsIn();
  briefs.save('s1', { pr: '5', repo: 'o/r' }, 'five');
  briefs.save('s1', { pr: '6', repo: 'o/r' }, 'six');
  briefs.save('s2', { pr: '7', repo: 'o/r' }, 'seven');
  const told = session_id => judgeBrief({ session_id, agent_type: 'bstack:judge' }, { briefs });
  assert.match(told('s1'), /PR 5 in o\/r only[^\n]*\nfive\n\n[^\n]*PR 6 in o\/r only[^\n]*\nsix$/);
  briefs.save('s1', { pr: '5', repo: 'o/r' }, '');
  assert.doesNotMatch(told('s1'), /five/, 'a start without a text takes away the earlier one');
  assert.equal(told('s3'), '');
  assert.equal(judgeBrief({ session_id: 's1', agent_type: 'bstack:worker' }, { briefs }), '');
});

test('#568: a fix-round text whose rename Windows refuses twice as in use is saved on the third try', t => {
  const briefs = briefsIn();
  const rename = fs.renameSync;
  const inUse = () => Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
  let tries = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (++tries <= 2) throw inUse();
    return rename(...args);
  });
  briefs.save('s1', { pr: '5', repo: 'o/r' }, 'five');
  assert.equal(tries, 3);
  assert.deepEqual(briefs.list('s1'), [{ pr: '5', repo: 'o/r', text: 'five' }]);
});

test('#522: agent.plan still adds the fix-round text to the task, for agents without a start hook', () => {
  const { task } = agentPlan({ agent: 'bstack:judge', task: 'PR 5 in o/r', cwd: '/repo' }, github({ comments: [judgedWith([F1])] }));
  assert.match(task, /^PR 5 in o\/r\n\nbstack fix round: /);
});

test('#522: the hook hands the saved text to the judge when it starts, and never prints a changed input', () => {
  const home = tempFolder('bstack-home-');
  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: home, Path: home };
  const script = fileURLToPath(new URL('../plugins/bstack/scripts/guard.mjs', import.meta.url));
  const hook = input => spawnSync(process.execPath, [script], { input: JSON.stringify({ session_id: 's1', cwd: home, ...input }), encoding: 'utf8', env });
  const call = given => hook({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', prompt: 'PR 5 in o/r', ...given } });
  const refused = call({});
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /model: "opus"/);
  const started = call({ model: 'opus' });
  assert.deepEqual([started.status, started.stdout], [0, ''], started.stderr);

  const starts = () => hook({ hook_event_name: 'SubagentStart', agent_type: 'bstack:judge', agent_id: 'a1' });
  const silent = starts();
  assert.deepEqual([silent.status, silent.stdout], [0, ''], 'nothing saved, nothing said');
  briefsIn(path.join(home, '.claude', 'bstack', 'judge-briefs')).save('s1', { pr: '5', repo: 'o/r' }, 'bstack fix round: x');
  const told = JSON.parse(starts().stdout).hookSpecificOutput;
  assert.equal(told.hookEventName, 'SubagentStart');
  assert.match(told.additionalContext, /bstack fix round: x$/);
});

test('#522: hooks.json runs the guard at the start of a bstack:judge only', () => {
  const groups = JSON.parse(fs.readFileSync(new URL('../plugins/bstack/hooks/hooks.json', import.meta.url), 'utf8')).hooks.SubagentStart;
  const [judge] = groups.filter(g => g.hooks.some(h => h.args[0].endsWith('/guard.mjs')));
  assert.ok(new RegExp(judge.matcher).test('bstack:judge'));
  assert.ok(!new RegExp(judge.matcher).test('bstack:worker'));
});
