// #253, #901: rounds of findings and fixes. What is still open is read from the posted reports, a PASS merges whatever the count
// of failed rounds, and a FAIL clears only when a later judge rules on its finding by number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver } from '../plugins/bstack/scripts/verdict.mjs';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { commentBody, orchestratorOkBody, ownerOkBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { postedFindings } from '../plugins/bstack/scripts/lib/rounds.mjs';
import { FINDING as F1, WITHDRAWN, commentAt, freshBase, isStatusRead, reportWith, resultStatuses } from './github-statuses.mjs';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const PR5 = 'https://github.com/o/r/pull/5';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const diffWith = line => `diff --git a/app/main.py b/app/main.py\nindex 1111111..2222222 100644\n--- a/app/main.py\n+++ b/app/main.py\n@@ -1 +1,2 @@\n a\n+${line}\n`;
const NOT_FOUND = () => { throw new Error('gh: Not Found (HTTP 404)'); };
const F2 = { id: 'F2', title: 'Export has no header row', reproduction: 'curl localhost/export', base: 'not run', head: 'fail', blocks: 'criterion', criterion: '"The export starts with a header row"' };

let ids = 100;
const day = n => `2026-11-${String(n).padStart(2, '0')}T10:00:00Z`;
const report = (result, findings, sha, at) => {
  const blocking = findings.filter(f => f.blocks !== 'no').length;
  return { id: ids++, body: commentBody({ result, tier: 1, ...(blocking ? { blocking } : {}) }, sha, reportWith(findings)), createdAt: at };
};

// changed: the commits whose PR diff differs from the head's.
function github({ comments, changed = [], commits = [OLD, HEAD], unread = null }) {
  const posted = [];
  const gh = (_cwd, args) => {
    const end = String(args.at(-1));
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments });
    if (args[0] === 'pr' && args[1] === 'diff') return diffWith('x = 1');
    if (isStatusRead(args)) return resultStatuses(comments, PR5, args);
    if (unread && args[1].endsWith(`/issues/comments/${unread.id}`)) return unread.answer();
    if (/\/issues\/comments\//.test(args[1])) return commentAt(comments, args) ?? NOT_FOUND();
    const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(end)?.[1];
    if (compared) return diffWith(changed.includes(compared) ? `was = "${compared[0]}"` : 'x = 1');
    if (args.some(a => /\/pulls\/5\/commits/.test(a))) return commits.map((sha, i) => `${sha} ${commits[i - 1] ?? 'f'.repeat(40)}`).join('\n');
    if (args[1] === `repos/o/r/statuses/${HEAD}`) { posted.push(args.find(a => a.startsWith('description=')).slice(12)); return '{}'; }
    if (end === 'repos/o/r') return 'o/r';
    return NOT_FOUND();
  };
  return { posted, deps: freshBase({ gh, git: NOT_FOUND, readFile: () => null }) };
}
const start = opts => guardDecide({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github(opts).deps);
const merge = opts => guardDecide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, github(opts).deps);

const FAILED_HEADS = ['1', '2', '3'].map(c => c.repeat(40));
const THREE_FAILS = FAILED_HEADS.map((sha, i) => report('FAIL', [F1], sha, day(10 + i)));
const FIXED = { ...F1, head: 'pass', blocks: 'no' };

test('#901: after three FAILs and a fix a fourth judge starts, and its PASS merges without an OK', () => {
  const world = { comments: THREE_FAILS, changed: FAILED_HEADS, commits: [...FAILED_HEADS, HEAD] };
  assert.equal(start(world), null);
  assert.match(merge(world) ?? '', /no verdict for head aaaaaaa.*Run the bstack:judge agent/);
  assert.equal(merge({ ...world, comments: [...THREE_FAILS, report('PASS', [FIXED], HEAD, day(20))] }), null);
});

test('#901: a third FAIL that stands on the head stops as capped, with the choices, until an OK for that head', () => {
  const comments = [...THREE_FAILS.slice(1), report('FAIL', [F1], HEAD, day(20))];
  const world = more => ({ comments: [...comments, ...more], changed: FAILED_HEADS });
  assert.match(merge(world([])) ?? '', /verdict for aaaaaaa is FAIL, and 3 rounds found blocking findings: stop and report.*state capped.*one more round, a smaller change, or closing the PR/s);
  for (const [by, body] of [['owner', ownerOkBody(HEAD, 'yes')], ['orchestrator', orchestratorOkBody(HEAD, ['checked'])]]) {
    const g = github(world([{ body, createdAt: day(21) }]));
    assert.equal(guardDecide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, g.deps), null, by);
    assert.deepEqual(g.posted, [`${by}-ok judge=FAIL tier=1 blocking=1 pr=5`]);
  }
});

test('PR 923 F1, F2: an UNPROVEN after three FAILs names the FAIL that is still open, and an owner OK from before it does not count', () => {
  const comments = [...THREE_FAILS.slice(1), report('FAIL', [F1], OLD, day(20)), { body: ownerOkBody(HEAD, 'yes'), createdAt: day(21) },
    { body: commentBody({ result: 'UNPROVEN', tier: 1, missing: 'a phone' }, HEAD, 'Report.'), createdAt: day(22) }];
  const world = { comments, changed: FAILED_HEADS };
  assert.match(merge(world) ?? '', /is UNPROVEN\..*The FAIL for bbbbbbb is also still open.*a phone/s);
  assert.equal(merge({ ...world, comments: [...comments, { body: ownerOkBody(HEAD, 'yes'), createdAt: day(23) }] }), null);
});

test('PR 923 F3: a ruling by number counts also in an UNPROVEN, so the gate and the list for the next judge agree on what is open', () => {
  const ruled = findings => ({ id: ids++, body: commentBody({ result: 'UNPROVEN', tier: 1, missing: 'a phone' }, HEAD, reportWith(findings)), createdAt: day(11) });
  const withdrawn2 = { ...F2, blocks: 'no', reason: 'The header row is there.' };
  const cases = [[[WITHDRAWN, withdrawn2], []], [[WITHDRAWN], ['F2']], [[], ['F1', 'F2']]];
  for (const [rulings, open, failedOn] of [OLD, HEAD].flatMap(sha => cases.map(c => [...c, sha]))) {
    const comments = [report('FAIL', [F1, F2], failedOn, day(10)), ruled(rulings)];
    assert.deepEqual(postedFindings(comments).open.map(f => f.id), open);
    assert.match(merge({ comments }) ?? '', open.length ? new RegExp(`verdict for ${failedOn.slice(0, 7)} is FAIL`) : /is UNPROVEN/);
    const passed = merge({ comments: [...comments, report('PASS', [], HEAD, day(12))] });
    assert.equal(passed === null, !open.length, `open: ${open}`);
  }
});

test('#901: after three FAILs the owner OK on a fix no judge has seen still merges it', () => {
  const g = github({ comments: [...THREE_FAILS, { body: ownerOkBody(HEAD, 'yes'), createdAt: day(20) }], changed: FAILED_HEADS });
  assert.equal(guardDecide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, g.deps), null);
  assert.deepEqual(g.posted, ['owner-ok pr=5']);
});

test('#901: on a disputed FAIL a second judge starts on the same version, and only a PASS that names the finding clears it', () => {
  const failed = report('FAIL', [F1, F2], HEAD, day(10));
  const upheldOut = { ...F2, blocks: 'no', head: 'pass' };
  const gate = (...later) => merge({ comments: [failed, ...later] });
  const OPEN = /verdict for aaaaaaa is FAIL, and it stays open.*names each of its findings.*dispute the finding in the PR text, with proof/s;
  assert.equal(start({ comments: [failed] }), null);
  assert.match(gate() ?? '', OPEN);
  assert.match(gate(report('PASS', [], HEAD, day(11))) ?? '', OPEN, 'a PASS that names no finding');
  assert.match(gate(report('PASS+NOTES', [WITHDRAWN], HEAD, day(11))) ?? '', OPEN, 'one of the two findings is not named');
  assert.equal(gate(report('PASS+NOTES', [WITHDRAWN, upheldOut], HEAD, day(11))), null);
  assert.equal(gate(report('PASS+NOTES', [WITHDRAWN], HEAD, day(11)), report('PASS', [upheldOut], HEAD, day(12))), null, 'two rulings together name both');
  assert.match(gate(report('PASS+NOTES', [WITHDRAWN, upheldOut], HEAD, day(11)), report('FAIL', [F1], HEAD, day(12))) ?? '', OPEN, 'a later FAIL opens it again');
});

test('#901: a FAIL whose findings cannot be read stays open until the PR diff changes, and one GitHub does not answer for stops the merge', () => {
  const failed = report('FAIL', [F1], OLD, day(10));
  const comments = [failed, report('PASS+NOTES', [WITHDRAWN], HEAD, day(11))];
  assert.equal(merge({ comments }), null);
  assert.match(merge({ comments, unread: { id: failed.id, answer: NOT_FOUND } }) ?? '', /verdict for bbbbbbb is FAIL, and it stays open/);
  assert.equal(merge({ comments, changed: [OLD], unread: { id: failed.id, answer: NOT_FOUND } }), null);
  assert.match(merge({ comments, unread: { id: failed.id, answer: () => { throw new Error('dial tcp: connection refused'); } } }) ?? '', /could not check whether a FAIL .* is still open.*fails closed/);
});

test('a posted finding that a later round saw pass on the head is fixed and no longer open', () => {
  const posted = postedFindings([report('FAIL', [F1, F2], OLD, day(20)), report('FAIL', [FIXED], 'c'.repeat(40), day(21))]);
  assert.deepEqual([posted.open.map(f => f.id), posted.last, posted.next], [['F2'], 'c'.repeat(40), 3]);
});

test('round 2 F1: two open findings that share a reproduction are both open', () => {
  assert.deepEqual(postedFindings([report('FAIL', [F1, { ...F1, id: 'F2', title: 'Negative quantity accepted' }], OLD, day(20))]).open.map(f => f.id), ['F1', 'F2']);
});

test('judge FAIL on f4f52cb: a weakened-check finding is not fixed by a passing head, only by a report that it no longer blocks', () => {
  const weakened = { id: 'F1', title: 'The lint step can no longer fail', reproduction: 'node tools/check-plugin.mjs', base: 'pass', head: 'pass', blocks: 'weakened-check' };
  assert.deepEqual(postedFindings([report('FAIL', [weakened], OLD, day(20))]).open.map(f => f.id), ['F1']);
  assert.deepEqual(postedFindings([report('FAIL', [weakened], OLD, day(20)), report('PASS', [{ ...weakened, blocks: 'no' }], HEAD, day(21))]).open, []);
});

test('#782: a finding a later judge calls no with a reason is withdrawn and no longer open', () => {
  assert.deepEqual(postedFindings([report('FAIL', [F1], OLD, day(20)), report('PASS+NOTES', [WITHDRAWN], 'c'.repeat(40), day(21))]).open, []);
});

test('redesign: the stop hook points the judge status at the comment it posted', () => {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    if (args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: HEAD, baseRefName: 'main', comments: [] });
    if (args[1] === 'comment') return `${PR5}#issuecomment-4242\n`;
    if (args[1] === 'diff' || /\/contents\//.test(String(args.at(-1)))) return NOT_FOUND();
    return '';
  };
  deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: `${reportWith([])}\nbstack-judge: PASS pr=5 sha=${HEAD}` },
    { gh, read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
  const status = calls.find(a => a[0] === 'api' && /\/statuses\//.test(a[1]));
  assert.ok(status.includes(`target_url=${PR5}#issuecomment-4242`), JSON.stringify(status));
  assert.ok(calls.indexOf(status) > calls.findIndex(a => a[1] === 'comment'), 'the comment is posted first');
});
