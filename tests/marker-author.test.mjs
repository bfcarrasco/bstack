// #109: a marker comment (a judge report, the owner's or the orchestrator's OK) counts only from the
// account gh is logged in as. Anyone who can comment on a PR can write one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide as guardDecide, saveJudgeBrief } from '../plugins/bstack/scripts/guard.mjs';
import { runCapOk } from '../plugins/bstack/scripts/cap-ok.mjs';
import { commentBody, orchestratorOkBody, ownerOkBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { BASE_TIP, FREE_LOCK, commentRead, isAccountRead, isBaseRead, isStatusRead, resultStatuses } from './github-statuses.mjs';

const HEAD = 'a'.repeat(40);
const PR = 'https://github.com/o/r/pull/5';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const DOCS_DIFF = 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n+x\n';
const OWN = 'poster';
const STRANGER = 'stranger';
const F1 = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
const report = findings => `Report.\n\n\`\`\`json bstack-findings\n${JSON.stringify(findings)}\n\`\`\``;

let ids = 70;
const judged = (result, { sha = HEAD, login = OWN, kind = 'judge', at = '2026-12-01T10:00:00Z' } = {}) =>
  ({ id: ids++, author: { login }, createdAt: at, body: commentBody(kind, result, sha, report(result.blocking ? [F1] : [])) });
const comment = (login, body) => ({ author: login && { login }, body, createdAt: '2026-12-05T10:00:00Z' });
const userOk = login => comment(login, ownerOkBody(HEAD, 'yes'));
const orchestratorOk = login => comment(login, orchestratorOkBody(HEAD, ['checked']));

const PASS = { result: 'PASS', tier: 1 };
const FAIL = { result: 'FAIL', tier: 1, blocking: 1 };
const UNPROVEN = { result: 'UNPROVEN', tier: 1, missing: 'a phone' };
const roundsBy = login => ['1', '2', 'a'].map((c, i) => judged(FAIL, { sha: c.repeat(40), login, at: `2026-12-0${i + 1}T10:00:00Z` }));

// GitHub for PR 5 in o/r. `statused` are the result comments whose status the hook posted too; account is
// the answer to `gh api user`, or an Error.
function github({ statused = [], comments = [], account = OWN, diff = DIFF } = {}) {
  const all = [...statused, ...comments];
  const posted = [];
  const gh = (_cwd, args) => {
    if (isBaseRead(args)) return `0\t${BASE_TIP}\n`;
    if (isAccountRead(args)) { if (account instanceof Error) throw account; return `${account}\n`; }
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR, state: 'OPEN', headRefOid: HEAD, headRefName: 'fix/cart', baseRefName: 'main', statusCheckRollup: GREEN, comments: all });
    if (isStatusRead(args)) return resultStatuses(statused, PR);
    if (args[0] === 'pr' && args[1] === 'diff') return diff;
    const one = /\/issues\/comments\/(\d+)$/.exec(args[1] ?? '');
    if (one) return commentRead(all.find(c => String(c.id) === one[1]));
    if (/\/compare\//.test(args[1] ?? '')) return 'ahead\napp/main.py\n';
    if (args[0] === 'issue') return JSON.stringify({ number: 12, state: 'OPEN', body: `Follow-up of ${PR} F1.` });
    if (/\/statuses\//.test(args[1] ?? '')) return '{}';
    if (args.at(-1) === 'repos/o/r') return 'o/r';
    throw new Error('gh: Not Found (HTTP 404)');
  };
  return { gh, posted, mergeLock: FREE_LOCK, git: () => { throw new Error('no git'); }, readFile: () => null, pending: { list: () => [], remove: () => {} }, postComment: (_cwd, _url, body) => posted.push(body), postStatus: () => {} };
}

const merge = opts => guardDecide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 -R o/r --squash --delete-branch' }, cwd: '/repo' }, github(opts));

test("#109: the owner's OK counts from the posting account, whatever the case GitHub writes its login in, and from no other", () => {
  const unproven = login => merge({ statused: [judged(UNPROVEN)], comments: [userOk(login)] });
  assert.equal(unproven(OWN), null);
  assert.equal(unproven('Poster'), null);
  const absent = merge({ statused: [judged(UNPROVEN)] });
  assert.match(absent, /is UNPROVEN\. Report this to the owner/);
  for (const login of [STRANGER, `${OWN}2`, '', null]) assert.equal(unproven(login), absent, `by ${login}`);
});

test("#109: the orchestrator's and the owner's OK at the round cap count only from the posting account", () => {
  const capped = ok => merge({ statused: roundsBy(OWN), comments: ok ? [ok] : [] });
  const absent = capped(null);
  assert.match(absent, /3 rounds found blocking findings/);
  for (const ok of [orchestratorOk, userOk]) {
    assert.equal(capped(ok(OWN)), null);
    assert.equal(capped(ok(STRANGER)), absent);
  }
});

test('#109: a verdict, interrogate or judge marker another account posted neither lets a merge through nor stops one', () => {
  const markers = [judged(PASS, { login: STRANGER }), judged({ result: 'PASS' }, { login: STRANGER, kind: 'verdict' }), judged({ confirmed: 0, blocking: 0 }, { login: STRANGER, kind: 'interrogate' })];
  assert.match(merge({ comments: markers }), /no verdict for head aaaaaaa/);
  assert.equal(merge({ comments: markers }), merge({}));
  assert.equal(merge({ statused: [judged(PASS)] }), null);
  assert.equal(merge({ statused: [judged(PASS)], comments: roundsBy(STRANGER) }), null);
});

test('#109: the merge is refused when the account cannot be read, whatever the PR carries', () => {
  const unread = [new Error('Command failed: gh api user\ngh: Bad credentials (HTTP 401)'), '', 'null or so'];
  for (const account of unread) {
    for (const opts of [{ statused: [judged(PASS)] }, { statused: [judged(UNPROVEN)], comments: [userOk(OWN)] }, { statused: [judged(UNPROVEN)], comments: [userOk('')] }, { diff: DOCS_DIFF }]) {
      assert.match(merge({ ...opts, account }), /bstack could not check it, because the account gh is logged in as could not be read \(.*\)\..*the gate fails closed/);
    }
  }
  assert.match(merge({ account: unread[0] }), /\(gh: Bad credentials \(HTTP 401\)\)/);
});

test('#109: a judge report another account wrote is not read as the findings of its head', () => {
  const OLD = 'b'.repeat(40);
  const prompt = opts => {
    let saved;
    saveJudgeBrief({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, { ...github(opts), briefs: { save: (_session, _pr, text) => { saved = text; } } });
    return saved;
  };
  const own = prompt({ statused: [judged(FAIL, { sha: OLD })] });
  assert.match(own, /"id":"F1"/);
  const stranger = prompt({ statused: [judged(FAIL, { sha: OLD, login: STRANGER })] });
  assert.doesNotMatch(stranger, /Empty cart/);
  assert.match(stranger, /judge the whole PR fresh/);
});

test("#109: cap-ok refuses a judge report another account wrote, and an account it cannot read", () => {
  const capOk = opts => { const deps = github(opts); return { run: () => runCapOk(['5', '-R', 'o/r', '--follow-up', 'F1=12'], deps, '/orchestrator'), posted: deps.posted }; };
  assert.equal(capOk({ statused: roundsBy(OWN) }).run().code, 0);
  const stranger = capOk({ statused: roundsBy(STRANGER) });
  assert.match(stranger.run().out, /^refused: the judge findings can be read:/);
  assert.deepEqual(stranger.posted, []);
  const unread = capOk({ statused: roundsBy(OWN), account: new Error('gh: Bad credentials (HTTP 401)') });
  assert.throws(unread.run, /Bad credentials/);
  assert.deepEqual(unread.posted, []);
});
