// #327: the orchestrator's OK at the round cap. The cap-ok script writes it only when every condition
// holds and names each that fails; the merge gate lets that head through on it at the cap; the guard
// refuses the line from an agent by hand or through an MCP tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { runCapOk } from '../plugins/bstack/scripts/cap-ok.mjs';
import { result as laneResult } from '../plugins/bstack/scripts/lane.mjs';
import { commentBody, latestFor, orchestratorOkBody, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, commentRead, isAccountRead, isStatusRead, resultStatuses } from './github-statuses.mjs';

const SHA = 'a'.repeat(40);
const PR5 = 'https://github.com/o/r/pull/5';
const OLDER = 'c'.repeat(40);
const BRANCH = 'fix/cart';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const RED = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'FAILURE' }];
const NOT_FOUND = () => new Error('gh: Not Found (HTTP 404)');
const fileDiff = (file, line) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n+${line}\n`;
const CODE_DIFF = fileDiff('app/main.py', 'x = 1');
const DELETES_DIFF = fileDiff('app/main.py', 'db.execute("DELETE FROM carts")');
const POLICY_DIFF = fileDiff('.github/risk-paths.txt', 'app/**');
const block = value => `\`\`\`json bstack-findings\n${JSON.stringify(value)}\n\`\`\``;

const F1 = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
const F2 = { id: 'F2', title: 'Export has no header row', reproduction: 'curl localhost/export', base: 'not run', head: 'fail', blocks: 'criterion', criterion: '"The export starts with a header row"' };
const judged = (id, sha, at, findings, result = 'FAIL') => ({ id, createdAt: at, body: commentBody('judge', { result, tier: 1, ...(result === 'FAIL' ? { blocking: findings.length } : {}) }, sha, `Report.\n\n${block(findings)}`) });
const ROUND1 = judged(71, '1'.repeat(40), '2026-12-01T10:00:00Z', [F1]);
const ROUND2 = judged(72, '2'.repeat(40), '2026-12-02T10:00:00Z', [F1]);
const ROUND3 = judged(77, SHA, '2026-12-03T10:00:00Z', [F1, F2]);
const CAPPED = [ROUND1, ROUND2, ROUND3];
const issue = (number, body, state = 'OPEN') => ({ number, state, body });
const FILED = { 12: issue(12, `Follow-up of ${PR5} F1: empty cart.`), 13: issue(13, `Follow-up of ${PR5} F2.`) };
const FOLLOW_UPS = ['--follow-up', 'F1=12', '--follow-up', 'F2=#13'];
const okComment = (sha = SHA) => ({ body: orchestratorOkBody(sha, ['checked']), createdAt: '2026-12-04T10:00:00Z' });

function github({ judgements = CAPPED, comments = [], rollup = GREEN, diff = CODE_DIFF, exposure = null, riskPaths = null, issues = FILED, state = 'OPEN', checkout = { branch: 'main', head: 'f'.repeat(40) }, commits = [OLDER, SHA], fails = () => null } = {}) {
  const posted = [];
  const statuses = [];
  const policy = { 'risk-paths.txt': riskPaths, 'bstack-exposure.txt': exposure };
  const gh = (_cwd, args) => {
    const end = String(args.at(-1));
    const failure = fails(args.join(' '));
    if (failure) throw failure;
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, state, headRefOid: SHA, headRefName: BRANCH, baseRefName: 'main', statusCheckRollup: rollup, comments: [...judgements, ...comments] });
    if (args.some(a => /^repos\/o\/r\/pulls\/5\/commits\b/.test(a))) {
      if (!commits) throw new Error('gh: Bad Gateway (HTTP 502)');
      return commits.map((sha, i) => `${sha} ${commits[i - 1] ?? '9'.repeat(40)}`).join('\n');
    }
    if (isStatusRead(args)) return resultStatuses(judgements, PR5);
    if (args[0] === 'pr' && args[1] === 'diff') return diff;
    if (args[0] === 'issue' && args[1] === 'view') return issues[args[2]] ? JSON.stringify(issues[args[2]]) : (() => { throw NOT_FOUND(); })();
    if (args[0] === 'api' && /\/issues\/comments\/\d+$/.test(args[1])) { const found = judgements.find(c => args[1].endsWith(`/${c.id}`)); return found ? commentRead(found) : ''; }
    if (isAccountRead(args)) return ACCOUNT;
    const contents = /\/contents\/\.github\/([\w.-]+)\?ref=main$/.exec(end);
    if (contents) { if (policy[contents[1]] == null) throw NOT_FOUND(); return policy[contents[1]]; }
    if (/^repos\/o\/r$/.test(end)) return 'o/r';
    if (args[0] === 'api' && args[1] === `repos/o/r/statuses/${SHA}`) { statuses.push(args.find(a => a.startsWith('description=')).slice(12), args.find(a => a.startsWith('target_url=')).slice(11)); return '{}'; }
    throw NOT_FOUND();
  };
  const git = (_cwd, args) => {
    if (!checkout) throw new Error('not a git repository');
    return args.includes('--abbrev-ref') ? `${checkout.branch}\n` : `${checkout.head}\n`;
  };
  return {
    gh, git, posted, statuses,
    readFile: () => null,
    pending: { list: () => [], remove: () => {} },
    postComment: (_cwd, url, body) => posted.push({ url, body }),
    postStatus: () => {},
  };
}

const capOk = (opts, args = FOLLOW_UPS) => {
  const deps = github(opts);
  return { ...runCapOk(['5', '-R', 'o/r', ...args], deps, '/orchestrator'), deps };
};
const refusals = (opts, args) => capOk(opts, args).out.split('\n').filter(l => l.startsWith('refused: '));

test('cap-ok posts the OK for the head when every condition holds', () => {
  const { code, out, deps } = capOk({});
  assert.equal(code, 0, out);
  assert.equal(deps.posted.length, 1);
  assert.equal(deps.posted[0].url, PR5);
  const [tag, line] = deps.posted[0].body.split('\n');
  assert.equal(tag, '<!-- bstack-orchestrator-ok v1 -->');
  assert.equal(line, `bstack-orchestrator-ok sha=${SHA}`);
  assert.match(deps.posted[0].body, /F1 #12, F2 #13/);
  assert.equal(capOk({ checkout: null }).code, 0, 'a folder outside any git checkout is not the PR checkout');
});

test('cap-ok refuses, naming each condition that failed, and posts nothing', () => {
  const cases = [
    [{ state: 'MERGED' }, FOLLOW_UPS, /the PR is open: it is MERGED/],
    [{ judgements: [ROUND2, ROUND3] }, FOLLOW_UPS, /the rounds reached the cap of 3: 2 round\(s\) had blocking findings/],
    [{ rollup: RED }, FOLLOW_UPS, /the checks are green on the head: failed: check/],
    [{ diff: POLICY_DIFF }, FOLLOW_UPS, /the PR changes no policy file: it changes \.github\/risk-paths\.txt/],
    [{ diff: DELETES_DIFF }, FOLLOW_UPS, /the tier is below 2, or the repo is internal and the diff changes no schema and deletes no data: tier 2 in a repo whose exposure is external/],
    [{ diff: DELETES_DIFF, exposure: 'internal\n' }, FOLLOW_UPS, /deletes no data: SQL that deletes data: app\/main\.py/],
    [{ riskPaths: 'app/**\n' }, FOLLOW_UPS, /tier 2 in a repo whose exposure is external \(listed in \.github\/risk-paths\.txt/],
    [{}, ['--follow-up', 'F1=12'], /every open blocking finding has a follow-up issue: F2 has none/],
    [{ issues: { ...FILED, 13: issue(13, `Follow-up of ${PR5} F2.`, 'CLOSED') } }, FOLLOW_UPS, /F2 names #13, which is CLOSED/],
    [{ issues: { ...FILED, 13: issue(13, 'Export header row.') } }, FOLLOW_UPS, /F2 names #13, whose body does not name https:\/\/github\.com\/o\/r\/pull\/5 and F2/],
    [{ issues: { 12: FILED[12] } }, FOLLOW_UPS, /F2 names #13, which could not be read/],
    [{ checkout: { branch: BRANCH, head: SHA } }, FOLLOW_UPS, /the script is not running in a checkout of the PR's branch: \/orchestrator has fix\/cart checked out/],
    [{ checkout: { branch: 'HEAD', head: SHA } }, FOLLOW_UPS, /not running in a checkout of the PR's branch: \/orchestrator is at the PR head aaaaaaa/],
  ];
  for (const [opts, args, reason] of cases) {
    const { code, out, deps } = capOk(opts, args);
    assert.equal(code, 1, `${reason}: ${out}`);
    assert.match(out, reason);
    assert.deepEqual(deps.posted, [], `${reason} posts nothing`);
  }
  assert.equal(refusals({ rollup: RED, diff: POLICY_DIFF, checkout: { branch: BRANCH, head: SHA } }, []).length, 5, 'one line per failed condition');
});

test('a follow-up counts only when its body names the PR URL as a whole', () => {
  const named = body => capOk({ issues: { ...FILED, 13: issue(13, body) } });
  for (const url of [`${PR5}5`, `${PR5}0/files`]) {
    const { code, out, deps } = named(`Follow-up of ${url} F2.`);
    assert.equal(code, 1, url);
    assert.match(out, /F2 names #13, whose body does not name https:\/\/github\.com\/o\/r\/pull\/5 and F2/);
    assert.deepEqual(deps.posted, []);
  }
  for (const body of [`F2 of ${PR5}`, `F2 of ${PR5}\nmore`, `${PR5} F2`, `F2 (${PR5}).`, `F2, see ${PR5}#issuecomment-77`, `Not ${PR5}5 but ${PR5}: F2`]) {
    const { code, out } = named(body);
    assert.equal(code, 0, `${body}: ${out}`);
  }
});

test('cap-ok refuses in a checkout at an older commit of the PR and names the commit', () => {
  const { code, out, deps } = capOk({ checkout: { branch: 'HEAD', head: OLDER } });
  assert.equal(code, 1, out);
  assert.match(out, /not running in a checkout of the PR's branch: \/orchestrator is at ccccccc, a commit of the PR/);
  assert.deepEqual(deps.posted, []);
  assert.equal(capOk({ checkout: { branch: 'HEAD', head: 'f'.repeat(40) } }).code, 0, 'a checkout at an unrelated commit');
  assert.throws(() => capOk({ commits: null }), /HTTP 502/, 'unread commits never pass as unrelated');
});

test('#614: cap-ok stops when GitHub does not answer for a judge report, and refuses one GitHub refuses', () => {
  const readOf72 = error => line => (line.startsWith('api repos/o/r/issues/comments/72 ') ? error : null);
  assert.throws(() => capOk({ fails: readOf72(new Error('Command failed: gh api\ndial tcp: connection refused')) }), /connection refused/);
  const gone = capOk({ fails: readOf72(NOT_FOUND()) });
  assert.equal(gone.code, 1, gone.out);
  assert.match(gone.out, /refused: the judge findings can be read/);
  assert.deepEqual(gone.deps.posted, []);
});

test('cap-ok allows tier 2 in an internal repo when only listed paths raise it', () => {
  assert.equal(capOk({ riskPaths: 'app/**\n', exposure: 'internal\n' }).code, 0);
  assert.equal(capOk({ diff: fileDiff('app/session.py', 'x = 1'), exposure: 'internal\n' }).code, 0, 'auth code is tier 1 in an internal repo');
});

test('cap-ok refuses a follow-up argument it cannot read', () => {
  assert.throws(() => capOk({}, ['--follow-up', '12']), /--follow-up takes <finding id>=<issue number>/);
  assert.throws(() => runCapOk(['5'], github(), '/x'), /usage: cap-ok\.mjs/);
});

const merge = opts => {
  const deps = github(opts);
  return { reason: decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 -R o/r --squash' }, cwd: '/repo' }, deps), deps };
};

test("the gate lets the head through on the orchestrator's OK at the cap and posts a status naming it and the judge's comment", () => {
  const { reason, deps } = merge({ comments: [okComment()] });
  assert.equal(reason, null);
  assert.deepEqual(deps.statuses, ['orchestrator-ok judge=FAIL tier=1 blocking=2 pr=5', `${PR5}#issuecomment-77`]);
  const view = statusRecords([{ sha: SHA, context: 'bstack/judge', description: deps.statuses[0], targetUrl: deps.statuses[1], createdAt: '2026-12-04T10:00:00Z' }], PR5);
  assert.deepEqual(latestFor('judge', view, SHA), { result: 'FAIL', tier: 1, blocking: 2 }, 'the status reads as the judge result it let through');
  assert.ok(view.some(r => r.okOn === SHA));
});

test("every other head is gated as today: no OK, an OK for another head, a quoted line, before the cap, UNPROVEN", () => {
  const capMessage = /3 rounds found blocking findings: stop and report to the user.*a lane stops with state capped and its open findings, and asks no one.*orchestrator's OK.*bstack-user-ok sha=a{40}/s;
  assert.match(merge({}).reason ?? '', capMessage);
  assert.match(merge({ comments: [okComment('b'.repeat(40))] }).reason ?? '', capMessage);
  assert.match(merge({ comments: [{ body: `See:\nbstack-orchestrator-ok sha=${SHA}\n`, createdAt: '2026-12-04T10:00:00Z' }] }).reason ?? '', capMessage);
  assert.match(merge({ comments: [{ body: `bstack-orchestrator-ok sha=${SHA}\n`, createdAt: '2026-12-04T10:00:00Z' }] }).reason ?? '', capMessage, 'the line without its tag');
  assert.match(merge({ judgements: [ROUND2, ROUND3], comments: [okComment()] }).reason ?? '', /latest verdict for aaaaaaa is FAIL/, 'before the cap the OK counts for nothing');
  const unproven = { id: 78, createdAt: '2026-12-03T12:00:00Z', body: commentBody('judge', { result: 'UNPROVEN', tier: 1, missing: 'a phone' }, SHA, `No device.\n\n${block({ findings: [], missing: 'a phone' })}`) };
  assert.match(merge({ judgements: [ROUND1, ROUND2, judged(77, '3'.repeat(40), '2026-12-03T10:00:00Z', [F1]), unproven], comments: [okComment()] }).reason ?? '', /is UNPROVEN.*Owner:/s);
  assert.match(merge({ rollup: RED, comments: [okComment()] }).reason ?? '', /CI is not green/);
});

test("the gate checks the OK's diff conditions again, and the owner's line works as today", () => {
  assert.match(merge({ diff: POLICY_DIFF, comments: [okComment()] }).reason ?? '', /The orchestrator's OK on aaaaaaa does not hold: the PR changes no policy file/);
  assert.match(merge({ diff: DELETES_DIFF, exposure: 'internal\n', comments: [okComment()] }).reason ?? '', /does not hold: .*SQL that deletes data/);
  assert.match(merge({ riskPaths: 'app/**\n', comments: [okComment()] }).reason ?? '', /does not hold: .*exposure is external/);
  assert.equal(merge({ riskPaths: 'app/**\n', exposure: 'internal\n', comments: [okComment()] }).reason, null);
  const owner = merge({ diff: POLICY_DIFF, comments: [{ body: `bstack-user-ok sha=${SHA}\n`, createdAt: '2026-12-04T10:00:00Z' }] });
  assert.equal(owner.reason, null);
  assert.equal(owner.deps.statuses[0], 'owner-ok judge=FAIL tier=1 blocking=2 pr=5');
});

const shell = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo' });
const BY_HAND = /Only the orchestrator's cap-ok script writes the bstack-orchestrator-ok line/;

test('the guard refuses the orchestrator OK line written by hand or through an MCP tool', () => {
  const deps = { ...github(), readFile: f => (f.replace(/\\/g, '/').endsWith('/repo/ok.md') ? `<!-- bstack-orchestrator-ok v1 -->\nbstack-orchestrator-ok sha=${SHA}\n` : null) };
  for (const line of [
    `gh pr comment 5 --body "bstack-orchestrator-ok sha=${SHA}"`,
    'gh pr comment 5 --body-file ok.md',
    `gh api repos/o/r/issues/5/comments -f body="bstack-orchestrator-ok sha=${SHA}"`,
    `echo "bstack-orchestrator-ok sha=${SHA}" | gh pr comment 5 -F -`,
  ]) assert.match(decide(shell(line), deps) ?? '', BY_HAND, line);
  for (const [tool, input] of [
    ['mcp__t3-code__pull_request_respond', { pr: 5, body: `<!-- bstack-orchestrator-ok v1 -->\nbstack-orchestrator-ok sha=${SHA}` }],
    ['mcp__github__add_issue_comment', { owner: 'o', repo: 'r', issue_number: 5, body: `bstack-orchestrator-ok sha=${SHA}` }],
  ]) assert.match(decide({ tool_name: tool, tool_input: input, cwd: '/repo' }, deps) ?? '', BY_HAND, tool);
  assert.equal(decide(shell('node plugins/bstack/scripts/cap-ok.mjs 5 -R o/r --follow-up F1=12'), deps), null, 'the script itself runs');
  assert.equal(decide({ tool_name: 'mcp__github__add_issue_comment', tool_input: { body: 'Follow-up of PR 5 F1' }, cwd: '/repo' }, deps), null);
});

test('a capped lane result carries its PR, head and open findings', () => {
  const capped = { ticket: 7, pr: 5, state: 'capped', head: SHA, open_findings: [{ id: 'F1', title: 'Empty cart' }], questions: [], decisions: [] };
  assert.equal(laneResult(JSON.stringify(capped)), JSON.stringify(capped));
  assert.throws(() => laneResult(JSON.stringify({ ...capped, open_findings: [] })), /state capped needs its open findings/);
  assert.throws(() => laneResult(JSON.stringify({ ...capped, pr: null, head: null })), /state capped needs the pr\nresult: state capped needs the head/);
  assert.equal(laneResult(JSON.stringify({ ...capped, state: 'merged', open_findings: [] })).length > 0, true);
});

test('the orchestrator skill names the three choices at the cap and when the owner decides', () => {
  const skill = fs.readFileSync(new URL('../plugins/bstack/skills/orchestrator/SKILL.md', import.meta.url), 'utf8');
  for (const words of [/\*\*Another approach\*\*/, /\*\*Merge with follow-up issues\*\*/, /\*\*Close the PR\*\*/, /cap-ok\.mjs/, /Never merge over an open finding about data loss, security or access/, /acceptance criterion still fails stays open/, /UNPROVEN.*fresh judge where that proof can run.*Only when no machine has it/s]) {
    assert.match(skill, words);
  }
});
