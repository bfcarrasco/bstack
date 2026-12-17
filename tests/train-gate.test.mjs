// #600: the merge gate lets a head without the base tip merge on a merge train's record, and only when the record fits: this
// head, this base tree, a passed check, posted by the account bstack posts with. GitHub is held in memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../plugins/bstack/scripts/guard.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { GREEN } from './fast-lane-github.mjs';
import { ACCOUNT, FREE_LOCK, isAccountRead, isBaseRead, isStatusRead, statusLines, statusOf } from './github-statuses.mjs';

const sha = c => c.repeat(40);
const TIP = sha('f');
const RECORD = sha('d');
const HEADS = { 5: sha('5'), 6: sha('6'), 7: sha('7') };
const TREES = ['a', 'b', 'c', 'e'].map(sha);
const NEWER = sha('9');
const urlOf = n => `https://github.com/o/r/pull/${n}`;
const linkTo = (commit, repo = 'o/r') => `https://github.com/${repo}/commit/${commit}`;
const diffOf = file => `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\n`;
const down = () => { throw new Error('HTTP 502: bad gateway'); };

const greenRecord = (over = {}) => ({
  version: 1, state: 'green', tier: 'fast', base: { branch: 'main', tip: sha('0'), tree: TREES[0] },
  members: [5, 6, 7].map((pr, i) => ({ pr, head: HEADS[pr], before: TREES[i], after: TREES[i + 1] })), ...over,
});

// PRs 5, 6 and 7 rode one train in that order. landed: how many of them have merged, so the tree main has.
function github({ landed = 1, tree = TREES[landed], behind = landed, record = greenRecord(), newest = RECORD, trainStatus = {}, posted = true, heads = HEADS, rollup = [GREEN], verdict = 'PASS', by = '', file = 'src/a.rs', exposure, base = 'main', env = {} } = {}) {
  const status = { context: 'bstack/train', state: 'success', creator: { login: ACCOUNT }, target_url: linkTo(RECORD), ...trainStatus };
  const answer = value => (typeof value === 'function' ? value() : value);
  const gh = (_cwd, args) => {
    const endpoint = args.find(a => String(a).startsWith('repos/')) ?? '';
    const n = args[0] === 'pr' && Number(args[2].split('/').at(-1));
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: n, url: urlOf(n), headRefOid: heads[n], baseRefName: base, state: 'OPEN', statusCheckRollup: rollup, comments: [], labels: [] });
    if (args[0] === 'pr' && args[1] === 'diff') return diffOf(file);
    if (isAccountRead(args)) return ACCOUNT;
    if (isStatusRead(args)) {
      const of = args.find(a => a.startsWith('number=')).slice('number='.length);
      const judged = verdict && statusOf({ body: commentBody('judge', { result: verdict, tier: 1, ...(verdict === 'FAIL' ? { blocking: 1 } : {}) }, heads[of], 'report'), createdAt: '2026-12-16T10:00:00Z' }, urlOf(of));
      return judged ? statusLines([{ ...judged, description: judged.description + by }]) : '';
    }
    if (isBaseRead(args)) return `${behind}\t${TIP}\n`;
    const statuses = /\/commits\/([0-9a-f]{40})\/statuses/.exec(endpoint);
    if (statuses) return JSON.stringify(posted && Object.values(HEADS).includes(statuses[1]) ? [{ context: 'bstack/checks', state: 'success' }, status] : []);
    if (endpoint === `repos/o/r/git/ref/bstack/train-record/${encodeURIComponent(encodeURIComponent(base))}`) return `${answer(newest)}\n`;
    if (endpoint === `repos/o/r/git/commits/${RECORD}`) return `${typeof record === 'string' ? record : JSON.stringify(record)}\n`;
    if (endpoint === `repos/o/r/git/commits/${TIP}`) return `${tree}\n`;
    if (exposure && endpoint.startsWith('repos/o/r/contents/.github/bstack-exposure.txt')) return exposure;
    if (endpoint === 'repos/o/r') return args.includes('.default_branch') ? 'main\n' : 'o/r';
    if (args.includes('POST') || endpoint.includes('/statuses/')) return '["fast-lane"]';
    throw new Error(`gh: Not Found (HTTP 404): ${endpoint}`);
  };
  return { gh, host: { platform: 'linux', env, tmpdir: () => '/tmp' }, git: () => { throw new Error('no git'); }, mergeLock: FREE_LOCK, readFile: () => null, postComment: () => {}, postStatus: () => {}, pending: { list: () => [], remove: () => {} } };
}

const shell = (command, deps) => decide({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo' }, deps);
const merge = (n, options) => shell(`gh pr merge ${n} -R o/r --squash --delete-branch`, github(options));

test('each member merges without the base tip while main has the tree the record expects before it', () => {
  for (const [landed, n] of [5, 6, 7].entries()) assert.equal(merge(n, { landed, behind: 2 }), null, `#${n}`);
  assert.equal(merge(6, { base: 'release/1', record: greenRecord({ base: { branch: 'release/1', tree: TREES[0] } }) }), null);
});

test('a head no train took, also one pushed after the record, is refused as without trains', () => {
  for (const options of [{ posted: false }, { heads: { ...HEADS, 6: sha('8') } }]) {
    const reason = merge(6, options);
    assert.match(reason, /^Head \d{7} lacks 1 commit of main \(tip fffffff\)/);
    assert.doesNotMatch(reason, /merge train/);
  }
});

const { members } = greenRecord();
for (const [what, options, differs] of [
  ['a status another account posted', { trainStatus: { creator: { login: 'stranger' } } }, /status is from stranger, not from poster/],
  ['a status without an author', { trainStatus: { creator: null } }, /from an unknown account/],
  ['a red train', { trainStatus: { state: 'failure' } }, /status is failure/],
  ['a status that links no commit', { trainStatus: { target_url: '' } }, /links no record in o\/r/],
  ['a record in another repo', { trainStatus: { target_url: linkTo(RECORD, 'x/r') } }, /links no record in o\/r/],
  ['a commit that is not on the record ref', { newest: NEWER }, /record ddddddd is not the newest train record of main/],
  ['a record of a failed check behind a green status', { record: greenRecord({ state: 'red' }) }, /not the record of a passed check/],
  ['a green record that names failures', { record: greenRecord({ failures: [{ command: 'x' }] }) }, /not the record of a passed check/],
  ['a record of another version', { record: greenRecord({ version: 2 }) }, /not the record of a passed check/],
  ['text that is no record', { record: 'land #5' }, /could not read its record/],
  ['a record for another base branch', { record: greenRecord({ base: { branch: 'dev', tree: TREES[0] } }) }, /record is for dev, not main/],
  ['a record for another head', { record: greenRecord({ members: members.map(m => ({ ...m, head: m.pr === 6 ? sha('8') : m.head })) }) }, /record covers head 8888888 of #6/],
  ['a record without this PR', { record: greenRecord({ members: members.slice(0, 1) }) }, /record names #6 0 times/],
  ['a record that names the PR twice', { record: greenRecord({ members: [...members, { pr: 6, head: HEADS[6], before: TREES[3], after: TREES[1] }] }) }, /record names #6 2 times/],
  ['a record in another order', { record: greenRecord({ members: [members[1], members[0], members[2]] }) }, /trees in its record do not follow each other/],
  ['a record from another base tip', { record: greenRecord({ base: { branch: 'main', tree: sha('1') } }) }, /trees in its record do not follow each other/],
  ['a record without trees', { record: greenRecord({ base: { branch: 'main' }, members: members.map(({ pr, head }) => ({ pr, head })) }) }, /trees in its record do not follow each other/],
  ['a base that moved outside the train', { tree: sha('1') }, /main has the tree 1111111, and the record expects bbbbbbb before #6, member 2 of 3/],
  ['a member before the one ahead of it', { landed: 0, behind: 1 }, /main has the tree aaaaaaa, and the record expects bbbbbbb before #6/],
  ['a member after the one behind it', { landed: 2 }, /main has the tree ccccccc, and the record expects bbbbbbb before #6/],
  ['a record GitHub does not give', { newest: down }, /could not read its record \(HTTP 502/],
]) {
  test(`${what} lets nothing merge, and the reason names it`, () => {
    const reason = merge(6, options);
    assert.match(reason, /^Head 6666666 lacks \d commits? of main \(tip fffffff\).*Get a fresh base/);
    assert.match(reason, /A merge train took this head, but it does not merge on that: /);
    assert.match(reason, differs);
  });
}

test('on a record that fits, the head still needs its green checks and its verdict', () => {
  const red = { ...GREEN, conclusion: 'FAILURE' };
  assert.match(merge(6, { rollup: [red] }), /CI is not green on 6666666/);
  assert.match(merge(6, { rollup: [red], file: 'README.md' }), /CI is not green on 6666666/);
  assert.match(merge(6, { verdict: null }), /no verdict for head 6666666/);
  assert.match(merge(6, { verdict: 'FAIL' }), /is FAIL/);
  assert.match(merge(6, { by: ' by=x/y/builder', env: { CLAUDE_CODE_SESSION_ID: 'builder' } }), /the session asking to merge/);
  const ui = { file: 'app/static/app.css', exposure: 'internal\n', verdict: null, rollup: [GREEN, { __typename: 'StatusContext', context: 'bstack/browser', state: 'SUCCESS' }] };
  assert.equal(merge(6, { ...ui, behind: 0 }), null);
  assert.match(merge(6, ui), /no verdict for head 6666666/);
});

test('a member of a train still merges through no side door, and no agent writes a train status', () => {
  const deps = github();
  assert.equal(shell('gh pr merge 6 -R o/r --squash', deps), null);
  for (const command of [
    'gh pr merge 6 -R o/r --squash --admin', 'gh pr merge 6 -R o/r --squash --auto', 'gh pr merge 6 -R o/r --merge',
    'gh api -X PUT repos/o/r/pulls/6/merge', 'gh api repos/o/r/merges -f base=main -f head=x', "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
    `gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=${HEADS[6]}`, `gh api repos/o/r/statuses/${HEADS[6]} -f state=success -f context=bstack/train`,
  ]) assert.ok(shell(command, deps), command);
  assert.ok(decide({ tool_name: 'mcp__github__merge_pull_request', tool_input: { pull_number: 6 }, cwd: '/repo' }, deps));
});
