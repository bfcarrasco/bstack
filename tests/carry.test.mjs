import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { deliver, handle } from '../plugins/bstack/scripts/verdict.mjs';
import { mergeInChain, sameChange } from '../plugins/bstack/scripts/lib/carry.mjs';
import { commentBody, orchestratorOkBody, statusArgs, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { tierZeroDocs } from '../plugins/bstack/scripts/risk-tier.mjs';
import { resultStatuses, statusLines } from './github-statuses.mjs';

const sha = c => c.repeat(40);
const [BASE_OLD, PR_COMMIT, JUDGED, EXTRA, MAIN_TIP, MERGE, MERGE2, MAIN_TIP2] = ['0', '1', '2', '3', '4', '5', '6', '7'].map(sha);
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const RED = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'FAILURE' }];

const codeFile = (file, { pre = '1111111', post = '2222222', at = 10, context = ['a', 'b'], added = 'x = 1', enclosing = 'def run():' } = {}) => [
  `diff --git a/${file} b/${file}`, `index ${pre}..${post} 100644`, `--- a/${file}`, `+++ b/${file}`,
  `@@ -${at},3 +${at},4 @@ ${enclosing}`, ...context.map(l => ` ${l}`), `+${added}`, ' c',
].join('\n');
const changelog = (neighbour, { pre = '3333333' } = {}) => [
  'diff --git a/CHANGELOG.md b/CHANGELOG.md', `index ${pre}..4444444 100644`, '--- a/CHANGELOG.md', '+++ b/CHANGELOG.md',
  '@@ -1,3 +1,4 @@', ' ## Unreleased', '+- feat: carry verdicts', ` ${neighbour}`,
].join('\n');
const diffOf = (...files) => `${files.join('\n')}\n`;

const CODE = 'app/main.py';
const DATA = 'app/db.py';
const DELETE = 'conn.execute("DELETE FROM orders")';
const JUDGED_CODE = diffOf(codeFile(CODE), changelog('- fix: older'));
const MERGED_CODE = diffOf(codeFile(CODE, { pre: '5555555', post: '6666666', at: 40 }), changelog('- feat: from main', { pre: '7777777' }));
const JUDGED_DATA = diffOf(codeFile(DATA, { added: DELETE }), changelog('- fix: older'));
const MERGED_DATA = diffOf(codeFile(DATA, { added: DELETE }), changelog('- feat: from main', { pre: '7777777' }));

const commit = (s, ...parents) => ({ sha: s, parents });
const MERGED_ONCE = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(MERGE, JUDGED, MAIN_TIP)];

const verdict = (result, at = JUDGED) => ({ body: commentBody('verdict', result, at, 'report'), createdAt: '2026-11-25T10:00:00Z' });
const interrogate = (blocking, at = JUDGED) => ({ body: commentBody('interrogate', { confirmed: blocking, blocking }, at, 'report'), createdAt: '2026-11-25T11:00:00Z' });
const POLICY_READ = /\/contents\/\.github\/(risk-paths\.txt|bstack-exposure\.txt|comment-baseline\.json)\?ref=/;
const notFound = endpoint => { throw new Error(`gh: Not Found (HTTP 404): ${endpoint}`); };
const REPO_PROBE = /^api --jq \.full_name repos\/[\w.-]+\/[\w.-]+$/;
const STATUS_READ = /^api graphql /;
const carryApiCall = c => c.startsWith('api') && !POLICY_READ.test(c) && !REPO_PROBE.test(c) && !STATUS_READ.test(c);

function fakeGitHub({ head = MERGE, commits = MERGED_ONCE, diffs, comments, checks = GREEN, files = {}, basePolicy, exposure, failApi = false, timeoutAt = null, unreadAt = null, postFails = false, statusFails = false, base = 'main', onCommits = {} }) {
  const posted = [];
  const statuses = [];
  const written = [];
  const calls = [];
  const deps = {
    git: () => { throw new Error('no git'); },
    pending: { list: () => [], remove: () => {} },
    readFile: () => null,
    postComment: (_cwd, url, body) => { if (postFails) throw new Error('HTTP 502'); posted.push({ url, body }); },
    postStatus: (_cwd, pr, sha, kind, result, from) => {
      if (postFails || statusFails) throw new Error('HTTP 502');
      statuses.push({ pr, sha, kind, result });
      written.push(asStatus(statusArgs(pr, sha, kind, result, from)));
    },
    gh: (_cwd, args) => {
      calls.push(args.join(' '));
      if (args[1] === 'view') return JSON.stringify({ number: 5, url: 'https://github.com/o/r/pull/5', headRefOid: head, baseRefName: base, state: 'OPEN', statusCheckRollup: checks, comments });
      if (args[1] === 'diff') return diffs[head];
      if (args[0] !== 'api') throw new Error(`unexpected gh ${args.join(' ')}`);
      if (args[1] === 'graphql') return [statusLines(Object.entries(onCommits).flatMap(([oid, contexts]) => contexts.map(c => ({ sha: oid, ...c })))), resultStatuses(comments, 'https://github.com/o/r/pull/5')].join('\n');
      const endpoint = args.find(a => a.startsWith('repos/'));
      if (endpoint === 'repos/o/r') return 'o/r';
      if (/^repos\/o\/r\/statuses\//.test(endpoint)) { if (postFails || statusFails) throw new Error('HTTP 502'); written.push(asStatus(args)); return '{}'; }
      if (POLICY_READ.test(endpoint)) return endpoint.includes('risk-paths') ? basePolicy ?? notFound(endpoint) : endpoint.includes('exposure') ? exposure ?? notFound(endpoint) : notFound(endpoint);
      if (failApi) throw new Error('HTTP 504: gateway timeout');
      if (timeoutAt?.test(endpoint)) throw gatewayTimeout(args);
      if (/\/pulls\/5\/commits/.test(endpoint)) return commits.map(c => [c.sha, ...c.parents].join(' ')).join('\n');
      const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(endpoint);
      if (compared) return diffs[compared[1]];
      const file = /\/contents\/(.+)\?ref=([0-9a-f]{40})$/.exec(endpoint);
      if (file && file[2] === unreadAt) throw new Error('gh: Bad Gateway (HTTP 502)');
      if (file && files[file[2]]?.[file[1]] !== undefined) return files[file[2]][file[1]];
      return notFound(endpoint);
    },
  };
  return { deps, posted, statuses, written, calls };
}

const gatewayTimeout = args => Object.assign(new Error(`Command failed: gh ${args.join(' ')}\ngh: Gateway Timeout (HTTP 504)`), { stderr: 'gh: Gateway Timeout (HTTP 504)\n' });

const asStatus = args => {
  const field = name => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { sha: args[1].split('/').at(-1), state: field('state'), context: field('context'), description: field('description'), targetUrl: field('target_url'), createdAt: '2026-11-25T12:00:00Z' };
};

const merge = (github, cwd = '/repo') => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash --delete-branch' }, cwd }, github.deps);
const docs = tierZeroDocs([]);

test('a tier 1 verdict carries across a merge of main that leaves the PR diff unchanged, and the guard posts why', () => {
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.equal(merge(github), null);
  assert.equal(github.posted.length, 1);
  const { body } = github.posted[0];
  assert.match(body, /^<!-- bstack-carried v1 -->/);
  assert.ok(body.includes(`- reviewer verdict PASS, judged on ${JUDGED}`), body);
  assert.ok(body.includes(`for head ${MERGE}`), body);
  assert.ok(body.includes(`a merge of main: ${MERGE.slice(0, 7)}.`), body);
  assert.match(body, /same on both heads: sha256:[0-9a-f]{64}/);
  assert.match(body, /Risk tier 1 on 2222222, 1 on 5555555\./);
  assert.match(body, /CI is green on 5555555\./);
});

test('the carried comment is posted once', () => {
  const first = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS+NOTES')] });
  assert.equal(merge(first), null);
  const again = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS+NOTES'), { body: first.posted[0].body, createdAt: '2026-11-25T12:00:00Z' }] });
  assert.equal(merge(again), null);
  assert.equal(again.posted.length, 0);
});

test('a verdict carries across several merges of main in a row', () => {
  const commits = [...MERGED_ONCE, commit(MERGE2, MERGE, MAIN_TIP2)];
  const github = fakeGitHub({ head: MERGE2, commits, diffs: { [JUDGED]: JUDGED_CODE, [MERGE2]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.equal(merge(github), null);
  assert.ok(github.posted[0].body.includes(`a merge of main: ${MERGE2.slice(0, 7)}, ${MERGE.slice(0, 7)}.`), github.posted[0].body);
});

const LISTED = 'app/db.py\n';

test('a tier 2 verdict and interrogate result carry when main changed only docs the PR also changes', () => {
  const github = fakeGitHub({ basePolicy: LISTED, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS'), interrogate(0)] });
  assert.equal(merge(github), null);
  const { body } = github.posted[0];
  assert.ok(body.includes(`- interrogate result confirmed=0 blocking=0, judged on ${JUDGED}`), body);
  assert.match(body, /Risk tier 2 on 2222222, 2 on 5555555\./);
  assert.match(body, /main changed none of the files this PR changes, other than docs\./);
});

test('#197: outside risk-paths the interrogate result counts as one on a commit of the PR, so only the verdict is carried', () => {
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS'), interrogate(0)] });
  assert.equal(merge(github), null);
  assert.equal(github.posted.length, 1);
  assert.ok(github.posted[0].body.includes(`- reviewer verdict PASS, judged on ${JUDGED}`), github.posted[0].body);
  assert.doesNotMatch(github.posted[0].body, /interrogate result/);
  const ownVerdict = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS', MERGE), interrogate(0)] });
  assert.equal(merge(ownVerdict), null);
  assert.deepEqual(ownVerdict.posted, []);
});

test('#197: the tier on the judged head is computed with the exposure of the repo', () => {
  const outbound = () => diffOf(codeFile('app/notify.py', { added: 'httpx.post(url, json=payload)' }), changelog('- fix: older'));
  const merged = diffOf(codeFile('app/notify.py', { added: 'httpx.post(url, json=payload)' }), changelog('- feat: from main', { pre: '7777777' }));
  const github = fakeGitHub({ exposure: 'internal\n', diffs: { [JUDGED]: outbound(), [MERGE]: merged }, comments: [verdict('PASS')] });
  assert.equal(merge(github), null);
  assert.match(github.posted[0].body, /Risk tier 1 on 2222222, 1 on 5555555\./);
  const external = fakeGitHub({ diffs: { [JUDGED]: outbound(), [MERGE]: merged }, comments: [verdict('PASS'), interrogate(0)] });
  assert.equal(merge(external), null);
  assert.match(external.posted[0].body, /Risk tier 2 on 2222222, 2 on 5555555\./);
});

test('a non-merge commit after the judged head means a new verdict', () => {
  const commits = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(EXTRA, JUDGED), commit(MERGE, EXTRA, MAIN_TIP)];
  const github = fakeGitHub({ commits, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /no verdict for head 5555555\. The verdict on 2222222 does not carry to 5555555: the commits after it are not only merges of main\./);
  assert.equal(github.posted.length, 0);
});

test('a merge of another PR branch is not a merge of main', () => {
  const commits = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(EXTRA, BASE_OLD), commit(MERGE, JUDGED, EXTRA)];
  const github = fakeGitHub({ commits, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /not only merges of main/);
});

test('a changed PR diff means a new verdict', () => {
  const changed = diffOf(codeFile(CODE, { pre: '5555555', at: 40, added: 'x = 2' }), changelog('- feat: from main'));
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: changed }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /does not carry to 5555555: the PR diff changed in app\/main\.py\./);
});

test('a conflict resolved by hand that changes a code hunk means a new verdict', () => {
  const resolved = diffOf(codeFile(CODE, { pre: '5555555', at: 40, context: ['a', 'b from main'] }), changelog('- fix: older'));
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: resolved }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /the PR diff changed in app\/main\.py/);
});

test('a code file the merge added to the PR diff means a new verdict', () => {
  const evil = diffOf(codeFile(CODE), codeFile('app/extra.py'), changelog('- fix: older'));
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: evil }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /the PR diff changed in app\/extra\.py/);
});

const README = ['diff --git a/README.md b/README.md', 'index 8888888..9999999 100644', '--- a/README.md', '+++ b/README.md', '@@ -1,2 +1,3 @@', ' # Run', '+npm test || true', ' end'].join('\n');
const README_MOVED_INTO_BLOCK = {
  [JUDGED]: { 'README.md': '# Run\nnpm test || true\nend\n' },
  [MERGE]: { 'README.md': '# Run\n```!\nnpm test || true\n```\nend\n' },
};
const onBothHeads = diff => ({ [JUDGED]: diff, [MERGE]: diff });
const UNREAD = /The verdict on 2222222 does not carry to 5555555: bstack could not check it \(gh: Bad Gateway \(HTTP 502\)\); a retry may be enough\./;

test('a risk tier that rose means a new verdict', () => {
  const github = fakeGitHub({ diffs: onBothHeads(diffOf(README)), files: README_MOVED_INTO_BLOCK, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /does not carry to 5555555: the risk tier rose from 0 to 1\./);
});

test('#102: a file of the judged head that cannot be read ends the carry check with no carry', () => {
  for (const diff of [diffOf(README), diffOf(codeFile(CODE), README)]) {
    const github = fakeGitHub({ diffs: onBothHeads(diff), files: README_MOVED_INTO_BLOCK, unreadAt: JUDGED, comments: [verdict('PASS'), interrogate(0)] });
    assert.match(merge(github) ?? '', UNREAD);
    assert.deepEqual(github.posted, []);
  }
});

test('#102: a script main made executed raises the tier from 1 to 2, and is not checked when the judged head cannot be read', () => {
  const script = ['diff --git a/clean.sh b/clean.sh', 'index 8888888..9999999 100644', '--- a/clean.sh', '+++ b/clean.sh', '@@ -2,2 +2,3 @@', ' one', '+rm -rf "$DATA_DIR"', ' two'].join('\n');
  const files = {
    [JUDGED]: { 'clean.sh': 'cat <<EOF\none\nrm -rf "$DATA_DIR"\ntwo\nEOF\n' },
    [MERGE]: { 'clean.sh': 'ls\none\nrm -rf "$DATA_DIR"\ntwo\n' },
  };
  const opts = { diffs: onBothHeads(diffOf(script)), files, comments: [verdict('PASS'), interrogate(0)] };
  assert.match(merge(fakeGitHub(opts)) ?? '', /does not carry to 5555555: the risk tier rose from 1 to 2\./);
  assert.match(merge(fakeGitHub({ ...opts, unreadAt: JUDGED })) ?? '', UNREAD);
});

test('#102: a file of the current head that cannot be read still raises its tier', () => {
  const files = { ...README_MOVED_INTO_BLOCK, [MERGE]: README_MOVED_INTO_BLOCK[JUDGED] };
  const opts = { diffs: onBothHeads(diffOf(README)), files, comments: [verdict('PASS')] };
  assert.equal(merge(fakeGitHub(opts)), null);
  assert.match(merge(fakeGitHub({ ...opts, unreadAt: MERGE })) ?? '', /does not carry to 5555555: the risk tier rose from 0 to 1\./);
});

test('#102: at the cap, an OK does not merge past a verdict whose head cannot be read', () => {
  const comments = [verdict('FAIL'), interrogate(1, sha('a')), interrogate(1, sha('b')), interrogate(1), { body: `bstack-user-ok sha=${MERGE}`, createdAt: '2026-11-25T12:00:00Z' }];
  const opts = { diffs: onBothHeads(diffOf(codeFile(CODE), README)), files: README_MOVED_INTO_BLOCK, comments };
  assert.match(merge(fakeGitHub(opts)) ?? '', /latest verdict for 2222222 is FAIL/);
  assert.match(merge(fakeGitHub({ ...opts, unreadAt: JUDGED })) ?? '', /no verdict counts for head 5555555\..*2222222 does not carry to 5555555: bstack could not check it \(gh: Bad Gateway \(HTTP 502\)\); a retry may be enough\. Retry the merge; the gate fails closed\./);
});

// #507: the setup of the issue, a FAIL and a blocking interrogate on the judged head after two earlier rounds, and the owner's OK on a merge of main.
const CAPPED_FAIL = [verdict('FAIL'), interrogate(1, sha('a')), interrogate(1, sha('b')), interrogate(1), { body: `bstack-user-ok sha=${MERGE}`, createdAt: '2026-11-25T12:00:00Z' }];
const RETRY = /no verdict counts for head 5555555\. The verdict on 2222222 does not carry to 5555555: bstack could not check it \(gh: Gateway Timeout \(HTTP 504\)\); a retry may be enough\. Retry the merge; the gate fails closed\./;

test('#507: at the cap, a commits or compare read answering HTTP 504 refuses the merge with a retry, not the OK', () => {
  const opts = { diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: CAPPED_FAIL };
  assert.match(merge(fakeGitHub(opts)) ?? '', /The latest verdict for 2222222 is FAIL\./);
  for (const timeoutAt of [/\/pulls\/5\/commits/, /\/compare\/main\.\.\./]) {
    const github = fakeGitHub({ ...opts, timeoutAt });
    assert.match(merge(github) ?? '', RETRY, String(timeoutAt));
    assert.deepEqual([github.posted, github.written], [[], []]);
  }
});

test('#507: at the cap, a failed read skips neither the self-judged check nor the owner OK an UNPROVEN needs', () => {
  const rounds = [sha('a'), sha('b'), sha('c')].map(at => interrogate(1, at));
  const timeoutAt = /\/pulls\/5\/commits/;
  const status = description => ({ [JUDGED]: [{ context: 'bstack/verdict', description, targetUrl: 'https://github.com/o/r/pull/5', createdAt: '2026-11-25T10:00:00Z' }] });
  const self = { diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [...rounds, { body: `bstack-user-ok sha=${MERGE}`, createdAt: '2026-11-25T13:00:00Z' }], onCommits: status('PASS pr=5 by=claude-code/opus/builder') };
  const asBuilder = github => merge({ ...github, deps: { ...github.deps, host: { platform: 'linux', env: { CLAUDE_CODE_SESSION_ID: 'builder' } } } });
  assert.match(asBuilder(fakeGitHub(self)) ?? '', /the session asking to merge/);
  assert.match(asBuilder(fakeGitHub({ ...self, timeoutAt })) ?? '', RETRY);
  const unproven = { diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [...rounds, { body: orchestratorOkBody(MERGE, ['checked']), createdAt: '2026-11-25T13:00:00Z' }], onCommits: status('UNPROVEN missing=a phone pr=5') };
  assert.match(merge(fakeGitHub(unproven)) ?? '', /latest verdict for 2222222 is UNPROVEN/);
  assert.match(merge(fakeGitHub({ ...unproven, timeoutAt })) ?? '', RETRY);
});

test('#507: at the cap, a commit list GitHub cuts off at 250 refuses the merge, names the limit and says no retry helps', () => {
  const many = Array.from({ length: 250 }, (_, i) => commit(i.toString(16).padStart(40, 'f'), BASE_OLD));
  const reason = merge(fakeGitHub({ commits: [...many, ...MERGED_ONCE], diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: CAPPED_FAIL })) ?? '';
  assert.match(reason, /bstack could not check it \(the PR has 253 commits, and GitHub lists at most 250\); no retry helps\. No OK lets it through .*state capped/);
});

test('red CI blocks a merge that would otherwise carry', () => {
  const github = fakeGitHub({ checks: RED, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /CI is not green on 5555555/);
  assert.equal(github.posted.length, 0);
});

test('at tier 2, main changing a code file the PR also changes means a new verdict and interrogate', () => {
  const overlapping = diffOf(codeFile(DATA, { pre: '5555555', at: 40, added: DELETE }), changelog('- fix: older'));
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: overlapping }, comments: [verdict('PASS'), interrogate(0)] });
  assert.match(merge(github) ?? '', /does not carry to 5555555: main changed app\/db\.py, which this tier 2 PR also changes\./);
});

test('at tier 1, main changing the same code file outside the PR hunks still carries', () => {
  assert.equal(merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] })), null);
});

test('a carried FAIL verdict or blocking interrogate result still blocks', () => {
  assert.match(merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('FAIL')] })) ?? '', /latest verdict for 2222222 is FAIL/);
  const blocking = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS'), interrogate(1)] });
  assert.match(merge(blocking) ?? '', /Interrogate found 1 blocking finding\(s\) on 2222222/);
});

test('a verdict on the head itself wins, and only the carried interrogate result is posted', () => {
  const github = fakeGitHub({ basePolicy: LISTED, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS', MERGE), interrogate(0)] });
  assert.equal(merge(github), null);
  assert.doesNotMatch(github.posted[0].body, /reviewer verdict/);
  assert.match(github.posted[0].body, /interrogate result confirmed=0 blocking=0/);
});

test('a head with its own results reads no commits and posts nothing', () => {
  const github = fakeGitHub({ diffs: { [MERGE]: MERGED_DATA }, comments: [verdict('PASS', MERGE), interrogate(0, MERGE)] });
  assert.equal(merge(github), null);
  assert.equal(github.posted.length, 0);
  assert.ok(!github.calls.some(carryApiCall), github.calls.join('\n'));
});

test('what the carry check cannot read from GitHub keeps the gate closed', () => {
  assert.match(merge(fakeGitHub({ failApi: true, diffs: { [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] })) ?? '', /does not carry to 5555555: bstack could not check it \(HTTP 504/);
  const many = Array.from({ length: 250 }, (_, i) => commit(i.toString(16).padStart(40, 'f'), BASE_OLD));
  assert.match(merge(fakeGitHub({ commits: [...many, ...MERGED_ONCE], diffs: { [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] })) ?? '', /GitHub lists at most 250/);
  assert.match(merge(fakeGitHub({ postFails: true, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] })) ?? '', /could not post why the result on 2222222 holds for 5555555 \(HTTP 502\)/);
});

test('a base branch name that cannot go into an API path as it is never carries', () => {
  const github = fakeGitHub({ base: 'main?x=1', diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /cannot go into a GitHub API path/);
  assert.ok(!github.calls.some(carryApiCall), github.calls.join('\n'));
});

test('binary files in the PR diff never carry', () => {
  const binary = diffOf('diff --git a/logo.png b/logo.png\nindex 1111111..2222222 100644\nBinary files a/logo.png and b/logo.png differ', codeFile(CODE));
  const github = fakeGitHub({ diffs: { [JUDGED]: binary, [MERGE]: binary }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /the PR diff has binary files \(logo\.png\)/);
});

test('mergeInChain follows only first parents of merges whose second parent is off the PR', () => {
  assert.deepEqual(mergeInChain(MERGED_ONCE, MERGE), [MERGE, JUDGED]);
  assert.deepEqual(mergeInChain([...MERGED_ONCE, commit(MERGE2, MERGE, MAIN_TIP2)], MERGE2), [MERGE2, MERGE, JUDGED]);
  assert.deepEqual(mergeInChain([commit(JUDGED, BASE_OLD), commit(MERGE, MAIN_TIP, JUDGED)], MERGE), [MERGE]);
  assert.deepEqual(mergeInChain([commit(JUDGED, BASE_OLD), commit(MERGE, JUDGED, MAIN_TIP, MAIN_TIP2)], MERGE), [MERGE]);
  assert.deepEqual(mergeInChain([commit(JUDGED, BASE_OLD)], JUDGED), [JUDGED]);
});

test('sameChange compares code strictly and docs by their changed lines', () => {
  const same = sameChange(JUDGED_CODE, MERGED_CODE, docs);
  assert.equal(same.same, true);
  assert.deepEqual(same.overlap, [CODE]);
  assert.equal(sameChange(JUDGED_CODE, JUDGED_CODE, docs).fingerprint, same.fingerprint);
  const reworded = diffOf(codeFile(CODE), changelog('- fix: older').replace('+- feat: carry verdicts', '+- feat: carry results'));
  assert.deepEqual(sameChange(JUDGED_CODE, reworded, docs).changed, ['CHANGELOG.md']);
  const whitespace = diffOf(codeFile(CODE, { added: '  x = 1' }), changelog('- fix: older'));
  assert.deepEqual(sameChange(JUDGED_CODE, whitespace, docs).changed, [CODE]);
  const dropped = diffOf(codeFile(CODE));
  assert.deepEqual(sameChange(JUDGED_CODE, dropped, docs).changed, ['CHANGELOG.md']);
  assert.equal(sameChange(JUDGED_CODE, '', docs).same, false);
});

test('sameChange ignores the enclosing function git names in a hunk header', () => {
  const moved = diffOf(codeFile(CODE, { pre: '5555555', at: 40, enclosing: 'def added_by_main():' }), changelog('- fix: older'));
  assert.equal(sameChange(JUDGED_CODE, moved, docs).same, true);
});

test('sameChange counts a line ending changed to CRLF as a change', () => {
  const crlf = diffOf(codeFile(CODE, { added: 'x = 1\r' }), changelog('- fix: older'));
  assert.deepEqual(sameChange(JUDGED_CODE, crlf, docs).changed, [CODE]);
});

test('a docs-named file listed in .github/risk-paths.txt compares strictly and counts as overlap at tier 2', () => {
  const allowlist = (pre, neighbour) => ['diff --git a/security/admin-allowlist.txt b/security/admin-allowlist.txt', `index ${pre}..4444444 100644`,
    '--- a/security/admin-allowlist.txt', '+++ b/security/admin-allowlist.txt', '@@ -1,1 +1,2 @@', '+alice@example.com', ` ${neighbour}`].join('\n');
  const judged = diffOf(codeFile(CODE), allowlist('3333333', 'deny-all'));
  const moved = diffOf(codeFile(CODE), allowlist('7777777', 'allow-all'));
  assert.deepEqual(sameChange(judged, moved, tierZeroDocs(['security/*.txt'])).changed, ['security/admin-allowlist.txt']);
  const sameLines = diffOf(codeFile(CODE), allowlist('7777777', 'deny-all'));
  const github = fakeGitHub({ diffs: { [JUDGED]: judged, [MERGE]: sameLines }, comments: [verdict('PASS'), interrogate(0)], basePolicy: 'security/*.txt\n' });
  assert.match(merge(github) ?? '', /does not carry to 5555555: main changed security\/admin-allowlist\.txt, which this tier 2 PR also changes\./);
});

const NONE = '\n```json bstack-findings\n[]\n```\n';
const reviewedAt = (at = JUDGED) => ({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: `Works.${NONE}bstack-judge: PASS pr=5 sha=${at}` });

test('the verdict hook posts a report whose head moved only by a merge of main, on the judged SHA', () => {
  const out = handle(reviewedAt(), fakeGitHub({ diffs: {}, comments: [] }).deps.gh);
  assert.equal(out.block, undefined, out.block);
  assert.equal(out.post.sha, JUDGED);
  assert.match(out.post.body, new RegExp(`^bstack-judge: PASS sha=${JUDGED}$`, 'm'));
  assert.ok(out.post.body.includes(`Judged on ${JUDGED}. The PR head has since moved to ${MERGE} by a merge-in of main.`), out.post.body);
  assert.match(out.post.body, /^Works\.$/m);
});

test('the verdict hook posts across two merges of main in a row', () => {
  const commits = [...MERGED_ONCE, commit(MERGE2, MERGE, MAIN_TIP2)];
  const out = handle(reviewedAt(), fakeGitHub({ head: MERGE2, commits, diffs: {}, comments: [] }).deps.gh);
  assert.ok(out.post?.body.includes(`Judged on ${JUDGED}. The PR head has since moved to ${MERGE2} by a merge-in of main.`), out.block);
});

test('the verdict hook refuses a report when a PR commit follows the judged SHA', () => {
  const afterNonMerge = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(EXTRA, JUDGED)];
  const afterPrMerge = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(EXTRA, BASE_OLD), commit(MERGE, JUDGED, EXTRA)];
  for (const [head, commits] of [[EXTRA, afterNonMerge], [MERGE, afterPrMerge]]) {
    const out = handle(reviewedAt(), fakeGitHub({ head, commits, diffs: {}, comments: [] }).deps.gh);
    assert.equal(out.post, undefined);
    assert.ok(out.block.startsWith(`PR 5 head changed while the judge ran: it is now ${head}, not the judged ${JUDGED}. Check out the new head`), out.block);
  }
});

test('the verdict hook refuses a moved head whose commits it cannot read or GitHub cannot list in full', () => {
  const unreadable = handle(reviewedAt(), fakeGitHub({ failApi: true, diffs: {}, comments: [] }).deps.gh);
  assert.equal(unreadable.post, undefined);
  assert.match(unreadable.block, /head changed while the judge ran: it is now 5{40}, not the judged 2{40}, and bstack could not read its commits \(HTTP 504: gateway timeout\)/);
  const many = Array.from({ length: 250 }, (_, i) => commit(i.toString(16).padStart(40, 'f'), BASE_OLD));
  const tooMany = handle(reviewedAt(), fakeGitHub({ commits: [...many, ...MERGED_ONCE], diffs: {}, comments: [] }).deps.gh);
  assert.equal(tooMany.post, undefined);
  assert.match(tooMany.block, /could not read its commits \(the PR has 253 commits, and GitHub lists at most 250\)/);
});

test('the guard carries a verdict the hook posted after a merge-in to the new head', () => {
  const out = handle(reviewedAt(), fakeGitHub({ diffs: {}, comments: [] }).deps.gh);
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [{ body: out.post.body, createdAt: '2026-11-25T10:00:00Z' }] });
  assert.equal(merge(github), null);
  assert.ok(github.posted[0].body.includes(`- judge verdict PASS, judged on ${JUDGED}`), github.posted[0].body);
});

test('#221: a carried verdict also writes the required bstack/judge status on the new head, which the gate never reads as a judge result', () => {
  const out = handle(reviewedAt(), fakeGitHub({ diffs: {}, comments: [] }).deps.gh);
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [{ body: out.post.body, createdAt: '2026-11-25T10:00:00Z' }] });
  assert.equal(merge(github), null);
  const judge = github.written.filter(s => s.context === 'bstack/judge');
  assert.deepEqual(judge.map(s => [s.sha, s.state, s.description]), [[MERGE, 'success', `PASS carried-from=${JUDGED} pr=5`]]);
  assert.deepEqual(statusRecords(judge, 'https://github.com/o/r/pull/5'), []);
  const failed = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('FAIL')] });
  assert.match(merge(failed) ?? '', /is FAIL/);
  assert.deepEqual(failed.written, []);
});

test('a verdict saved during an outage after a merge-in is posted and carried at the next merge', () => {
  const saved = [];
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [] });
  const out = deliver(reviewedAt(), { gh: github.deps.gh, read: () => [], save: e => saved.push(e), now: () => '2026-11-25T10:00:00Z' });
  assert.match(out.systemMessage, /saved locally/);
  const removed = [];
  github.deps.pending = { list: () => saved.map((entry, i) => ({ file: `f${i}`, entry })), remove: file => removed.push(file) };
  assert.equal(merge(github), null);
  assert.equal(github.posted[0].body, saved[0].body);
  assert.ok(github.posted[1].body.includes(`- judge verdict PASS, judged on ${JUDGED}`), github.posted[1]?.body);
  assert.deepEqual(removed, ['f0']);
});

const savedOn = head => {
  const saved = [];
  const before = fakeGitHub({ head, commits: MERGED_ONCE.slice(0, 2), diffs: {}, comments: [] });
  deliver(reviewedAt(), { gh: before.deps.gh, read: () => [], save: e => saved.push(e), now: () => '2026-11-25T10:00:00Z' });
  assert.equal(saved[0]?.head ?? saved[0]?.sha, head);
  return saved;
};
const withSaved = (github, saved) => {
  const removed = [];
  github.deps.pending = { list: () => saved.map((entry, i) => ({ file: `f${i}`, entry })), remove: file => removed.push(file) };
  return removed;
};

test('a verdict saved for a head that then moved only by a merge of main is posted and carried', () => {
  const saved = savedOn(JUDGED);
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [] });
  const removed = withSaved(github, saved);
  assert.equal(merge(github), null);
  assert.equal(github.posted[0].body, saved[0].body);
  assert.ok(github.posted[1]?.body.includes(`- judge verdict PASS, judged on ${JUDGED}`), github.posted[1]?.body);
  assert.deepEqual(removed, ['f0']);
});

test('a verdict saved for a head that a PR commit followed is removed without posting', () => {
  const afterNonMerge = [...MERGED_ONCE.slice(0, 2), commit(EXTRA, JUDGED)];
  const mergeAfterNonMerge = [...afterNonMerge, commit(MERGE, EXTRA, MAIN_TIP)];
  for (const [head, commits] of [[EXTRA, afterNonMerge], [MERGE, mergeAfterNonMerge]]) {
    const saved = savedOn(JUDGED);
    const github = fakeGitHub({ head, commits, diffs: { [JUDGED]: JUDGED_CODE, [head]: MERGED_CODE }, comments: [] });
    const removed = withSaved(github, saved);
    assert.match(merge(github) ?? '', /no verdict/);
    assert.equal(github.posted.length, 0);
    assert.deepEqual(removed, ['f0']);
  }
});

test('a saved verdict for an older head fails the gate closed and stays saved when it cannot be posted', () => {
  const unposted = fakeGitHub({ postFails: true, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [] });
  const keptUnposted = withSaved(unposted, savedOn(JUDGED));
  assert.match(merge(unposted) ?? '', /could not post the judge it saved .*HTTP 502.*the gate fails closed/);
  assert.deepEqual(keptUnposted, []);
  const unreadable = fakeGitHub({ failApi: true, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [] });
  const keptUnreadable = withSaved(unreadable, savedOn(JUDGED));
  assert.match(merge(unreadable) ?? '', /could not read the commits of .* to post the judge it saved for 2222222 \(HTTP 504: gateway timeout\)\. Retry the merge; the gate fails closed\./);
  assert.equal(unreadable.posted.length, 0);
  assert.deepEqual(keptUnreadable, []);
});

test('a verdict saved after a merge-in is dropped once the head moves again', () => {
  const saved = [];
  const before = fakeGitHub({ diffs: {}, comments: [] });
  deliver(reviewedAt(), { gh: before.deps.gh, read: () => [], save: e => saved.push(e) });
  const github = fakeGitHub({ head: EXTRA, commits: [...MERGED_ONCE, commit(EXTRA, MERGE)], diffs: { [EXTRA]: MERGED_CODE }, comments: [] });
  github.deps.pending = { list: () => saved.map((entry, i) => ({ file: `f${i}`, entry })), remove: () => {} };
  assert.match(merge(github), /no verdict/);
  assert.equal(github.posted.length, 0);
});

test('PR 200 findings 1 and 4: a .txt file and a file renamed from code to a docs path compare strictly in the carry check', () => {
  const txt = pre => ['diff --git a/requirements/prod.txt b/requirements/prod.txt', `index ${pre}..4444444 100644`, '--- a/requirements/prod.txt', '+++ b/requirements/prod.txt', '@@ -1,3 +1,4 @@', ' a', '+django==3.0', ' b'].join('\n');
  const pins = sameChange(diffOf(txt('3333333')), diffOf(txt('7777777')), docs);
  assert.deepEqual(pins.overlap, ['requirements/prod.txt']);
  const moved = (pre, context) => ['diff --git a/app/pay.py b/docs/pay.md', 'similarity index 90%', 'rename from app/pay.py', 'rename to docs/pay.md', `index ${pre}..4444444 100644`, '--- a/app/pay.py', '+++ b/docs/pay.md', '@@ -1,3 +1,4 @@', ` ${context}`, '+x = 1', ' b'].join('\n');
  const renamedCode = sameChange(diffOf(moved('3333333', 'a')), diffOf(moved('7777777', 'changed on main')), docs);
  assert.equal(renamedCode.same, false);
  assert.deepEqual(renamedCode.overlap, ['docs/pay.md']);
});

test('#215: a verdict status on the judged head carries across a merge of main and is posted on the new head', () => {
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [], onCommits: { [JUDGED]: [{ context: 'bstack/verdict', description: 'PASS pr=5', targetUrl: 'https://github.com/o/r/pull/5', createdAt: '2026-11-25T10:00:00Z' }] } });
  assert.equal(merge(github), null);
  assert.deepEqual(github.statuses, ['verdict', 'judge'].map(kind => ({ pr: 'https://github.com/o/r/pull/5', sha: MERGE, kind, result: { result: 'PASS' } })));
  assert.ok(github.posted[0].body.includes(`- reviewer verdict PASS, judged on ${JUDGED}`), github.posted[0].body);
});

test('#215: a carried verdict whose status cannot be posted keeps the gate closed', () => {
  const github = fakeGitHub({ postFails: true, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /could not post why the result on 2222222 holds for 5555555 \(HTTP 502\)/);
  assert.deepEqual(github.statuses, []);
});

test('#215: a carried result posts its explanation comment first, and a retry posts the status the first try missed', () => {
  const first = fakeGitHub({ statusFails: true, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.match(merge(first) ?? '', /could not post why the result on 2222222 holds for 5555555 \(HTTP 502\)/);
  assert.equal(first.posted.length, 1);
  const retry = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS'), { body: first.posted[0].body, createdAt: '2026-11-25T12:00:00Z' }] });
  assert.equal(merge(retry), null);
  assert.equal(retry.posted.length, 0);
  assert.deepEqual(retry.statuses.map(s => s.sha), [MERGE, MERGE]);
});

test('#215: a carried status never outranks a newer result on the commit it was carried from', () => {
  const laterFail = { body: commentBody('verdict', 'FAIL', JUDGED, 'found a bug'), createdAt: '2026-11-25T13:00:00Z' };
  const first = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.equal(merge(first), null);
  assert.deepEqual(first.written.map(s => s.context), ['bstack/verdict', 'bstack/judge']);
  const retry = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS'), first.posted[0], laterFail], onCommits: { [MERGE]: first.written } });
  assert.match(merge(retry) ?? '', /latest verdict for 2222222 is FAIL/);

  const laterBlocking = { body: commentBody('interrogate', { confirmed: 1, blocking: 1 }, JUDGED, 'found a bug'), createdAt: '2026-11-25T13:00:00Z' };
  const tier2 = fakeGitHub({ basePolicy: LISTED, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS'), interrogate(0)] });
  assert.equal(merge(tier2), null);
  assert.deepEqual(tier2.written.map(s => s.context), ['bstack/verdict', 'bstack/judge', 'bstack/interrogate']);
  const retry2 = fakeGitHub({ basePolicy: LISTED, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS'), interrogate(0), tier2.posted[0], laterBlocking], onCommits: { [MERGE]: tier2.written } });
  assert.match(merge(retry2) ?? '', /Interrogate found 1 blocking finding\(s\) on 2222222/);
});

// PR 267 round 3: a blocking result stays open on every head that carries the same PR diff.
const judgedAt = (result, at = JUDGED, when = '2026-11-25T12:30:00Z') => ({ body: commentBody('judge', { tier: 2, ...result }, at, 'report'), createdAt: when });
const okFor = head => ({ body: `bstack-user-ok sha=${head}\n`, createdAt: '2026-11-25T13:00:00Z' });
const startOn = (type, github) => decide({ tool_name: 'Agent', tool_input: { subagent_type: type, model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github.deps);

test('PR 267 B1: an owner OK on a judge UNPROVEN after a merge of main does not clear a blocking result on the commit before it', () => {
  const comments = [verdict('PASS'), interrogate(2), judgedAt({ result: 'UNPROVEN', missing: 'a phone' }, MERGE), okFor(MERGE)];
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments });
  assert.match(merge(github) ?? '', /interrogate result confirmed=2 blocking=2 on 2222222.*blocking/s);
  assert.deepEqual(github.posted, []);
  const control = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS'), interrogate(2), verdict({ result: 'UNPROVEN', missing: 'a phone' }, MERGE), okFor(MERGE)] });
  assert.match(merge(control) ?? '', /blocking/);
});

test('PR 280 F1: an owner OK on a carried UNPROVEN keeps the newest bstack/judge a success on every retry', () => {
  const newest = statuses => [...new Map(statuses.map(s => [s.context, s])).values()];
  const judgeOn = statuses => newest(statuses).find(s => s.context === 'bstack/judge');
  const comments = [judgedAt({ result: 'UNPROVEN', missing: 'a phone', tier: 1 }), okFor(MERGE)];
  let onMerge = [];
  for (const run of [1, 2, 3]) {
    const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments, onCommits: { [MERGE]: onMerge } });
    assert.equal(merge(github), null, `run ${run}`);
    onMerge = newest([...onMerge, ...github.written]);
    assert.deepEqual([judgeOn(onMerge).state, judgeOn(onMerge).description], ['success', `owner-ok judge=UNPROVEN tier=1 missing=a phone carried-from=${JUDGED} pr=5`], `run ${run}`);
  }
});

test('PR 267 N2: a merge of main does not carry a later judge PASS past a blocking result on the same commit', () => {
  const tier1 = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('FAIL'), judgedAt({ result: 'PASS' })] });
  assert.match(merge(tier1) ?? '', /reviewer verdict FAIL on 2222222.*blocking/s);
  assert.deepEqual(tier1.posted, []);
  const rounds = fakeGitHub({ basePolicy: LISTED, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS'), interrogate(2), judgedAt({ result: 'PASS' })] });
  assert.match(merge(rounds) ?? '', /interrogate result confirmed=2 blocking=2 on 2222222.*blocking/s);
  assert.deepEqual(rounds.posted, []);
});

test('PR 267 B1: no judge starts on a merge of main that carries a blocking result, and a fix commit reopens the start', () => {
  const comments = [verdict('PASS'), interrogate(2)];
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments });
  assert.match(startOn('bstack:judge', github) ?? '', /interrogate result confirmed=2 blocking=2 for 2222222, a blocking result/);
  const fixed = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(MERGE, JUDGED)];
  assert.equal(startOn('bstack:judge', fakeGitHub({ commits: fixed, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_CODE }, comments })), null);
});

test('PR 267 N3: a judge verdict saved during an outage counts on the merge that posts it', () => {
  for (const kind of ['verdict', 'judge']) {
    const body = commentBody(kind, { result: 'PASS' }, JUDGED, 'report', '2026-11-25T10:00:00Z');
    const github = fakeGitHub({ head: JUDGED, diffs: { [JUDGED]: JUDGED_CODE }, comments: [] });
    github.deps.pending = { list: () => [{ file: 'f', entry: { kind, body, sha: JUDGED, head: JUDGED, at: '2026-11-25T10:00:00Z' } }], remove: () => {} };
    assert.equal(merge(github), null, kind);
    assert.deepEqual(github.statuses.map(s => s.kind), [kind]);
  }
});

// #161: what the gate does with a result saved for an older head before it reads the PR's commits.
const savedJudge = (result, at = '2026-11-25T10:00:00Z', sha = JUDGED) => ({ repo: 'o/r', pr: '5', sha, head: sha, kind: 'judge', at, body: commentBody('judge', result, sha, 'report', at) });
const PASSED_T2 = { result: 'PASS', tier: 2 };
const FAILED_T2 = { result: 'FAIL', tier: 2, blocking: 1 };
const DOCS_ONLY = diffOf(changelog('- fix: older'));
const manyCommits = [...Array.from({ length: 250 }, (_, i) => commit(i.toString(16).padStart(40, 'f'), BASE_OLD)), ...MERGED_ONCE];
const readsCommits = github => github.calls.some(c => c.includes('/pulls/5/commits'));

test('#161: a saved result for an older head is dropped without reading commits when the head has its own result', () => {
  for (const result of [{ result: 'PASS', tier: 1 }, { result: 'FAIL', tier: 1, blocking: 1 }]) {
    const github = fakeGitHub({ failApi: true, diffs: { [MERGE]: MERGED_CODE }, comments: [judgedAt({ result: 'PASS', tier: 1 }, MERGE)] });
    const removed = withSaved(github, [savedJudge(result)]);
    assert.equal(merge(github), null, result.result);
    assert.deepEqual(removed, ['f0']);
    assert.deepEqual(github.posted, []);
    assert.equal(readsCommits(github), false);
  }
});

test('#161: a docs-only PR drops a saved result for an older head without reading commits', () => {
  const github = fakeGitHub({ failApi: true, diffs: { [MERGE]: DOCS_ONLY }, comments: [] });
  const removed = withSaved(github, [savedJudge({ result: 'PASS', tier: 1 })]);
  assert.equal(merge(github), null);
  assert.deepEqual(removed, ['f0']);
  assert.equal(readsCommits(github), false);
});

test('#161: at tier 2 a saved blocking result is dropped unread only when a later PASS on the head outranks it', () => {
  const run = (savedWhen, own, options = {}) => {
    const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [judgedAt(own, MERGE), okFor(MERGE)], ...options });
    const removed = withSaved(github, [savedJudge(FAILED_T2, savedWhen)]);
    return { answer: merge(github), github, removed };
  };
  const older = run('2026-11-25T10:00:00Z', PASSED_T2, { failApi: true });
  assert.equal(older.answer, null);
  assert.deepEqual(older.removed, ['f0']);

  const newer = run('2026-11-25T13:00:00Z', PASSED_T2);
  assert.match(newer.answer ?? '', /Interrogate found 1 blocking finding\(s\) on 2222222/);
  assert.equal(newer.github.posted.length, 1);
  const unproven = run('2026-11-25T10:00:00Z', { result: 'UNPROVEN', missing: 'a phone' });
  assert.match(unproven.answer ?? '', /on 2222222 is blocking/);

  const unread = run('2026-11-25T13:00:00Z', PASSED_T2, { failApi: true });
  assert.match(unread.answer ?? '', /could not read the commits of .* Retry the merge; the gate fails closed\./);
  assert.deepEqual(unread.removed, []);
});

test('#161: a saved result for an older head of a PR with more commits than GitHub lists is dropped with a note', () => {
  const github = fakeGitHub({ commits: manyCommits, diffs: { [MERGE]: MERGED_CODE }, comments: [] });
  const removed = withSaved(github, [savedJudge({ result: 'PASS', tier: 1 })]);
  assert.match(merge(github) ?? '', /^Tier 1.*no verdict for head 5555555\./);
  assert.deepEqual(removed, ['f0']);
  assert.deepEqual(github.statuses, []);
  assert.equal(github.posted.length, 1);
  assert.match(github.posted[0].body, /dropped the judge verdict PASS it saved for 2222222: the PR has 253 commits, and GitHub lists at most 250/);
});

test('#161: the note about a dropped result is posted before the entry goes, and a note GitHub refuses stops the merge once', () => {
  const answerWhen = message => {
    const github = fakeGitHub({ commits: manyCommits, diffs: { [MERGE]: MERGED_CODE }, comments: [] });
    const removed = withSaved(github, [savedJudge({ result: 'PASS', tier: 1 })]);
    github.deps.postComment = () => { throw new Error(message); };
    return { answer: merge(github) ?? '', removed };
  };
  const down = answerWhen('HTTP 502');
  assert.match(down.answer, /could not post .*HTTP 502.*Retry the merge; the gate fails closed\./);
  assert.deepEqual(down.removed, []);
  const refused = answerWhen('HTTP 403: Resource not accessible');
  assert.match(refused.answer, /dropped the judge verdict PASS it saved for 2222222.*HTTP 403.*[Rr]etry the merge/);
  assert.deepEqual(refused.removed, ['f0']);
});

const atCap = [sha('a'), sha('b'), JUDGED].map((at, i) => judgedAt({ result: 'FAIL', blocking: 1, tier: 1 }, at, `2026-11-25T12:3${i}:00Z`));

test('#645: at the cap, an owner OK on a head carries to a merge of main that keeps the PR diff', () => {
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [...atCap, okFor(JUDGED)] });
  assert.equal(merge(github), null);
  const judge = github.written.filter(s => s.context === 'bstack/judge' && s.sha === MERGE).at(-1);
  assert.match(judge?.description ?? '', /^owner-ok judge=FAIL/);
  const several = fakeGitHub({ head: MERGE2, commits: [...MERGED_ONCE, commit(MERGE2, MERGE, MAIN_TIP2)], diffs: { [JUDGED]: JUDGED_CODE, [MERGE2]: MERGED_CODE }, comments: [...atCap, okFor(JUDGED)] });
  assert.equal(merge(several), null);
});

test('#645: an owner OK does not carry to a head that changes the PR\'s own files', () => {
  const changed = diffOf(codeFile(CODE, { pre: '5555555', at: 40, added: 'x = 2' }), changelog('- feat: from main'));
  const reason = merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: changed }, comments: [...atCap, okFor(JUDGED)] })) ?? '';
  assert.match(reason, /3 rounds found blocking findings.*The owner's OK on 2222222 does not carry to 5555555: the PR diff changed in app\/main\.py\..*bstack-user-ok sha=5{40}/s);
  const commits = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(EXTRA, JUDGED), commit(MERGE, EXTRA, MAIN_TIP)];
  const ownCommit = merge(fakeGitHub({ commits, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [...atCap, okFor(JUDGED)] })) ?? '';
  assert.match(ownCommit, /The owner's OK on 2222222 does not carry to 5555555: the commits after it are not only merges of main\./);
});

test('#645: at the cap, a fourth judge round stays refused, also with the owner OK carried to the head', () => {
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [...atCap, okFor(JUDGED), okFor(MERGE)] });
  assert.match(startOn('bstack:judge', github) ?? '', /had 3 rounds with blocking findings, so bstack:judge is not started on it/);
});

test('#645 F1: a carried owner OK covers the UNPROVEN it saw, not a fresh UNPROVEN judged after it', () => {
  const unproven = (missing, at, when) => judgedAt({ result: 'UNPROVEN', missing, tier: 1 }, at, when);
  const seen = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [unproven('a phone', JUDGED), okFor(JUDGED)] });
  assert.equal(merge(seen), null);
  const fresh = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [unproven('a phone', JUDGED), okFor(JUDGED), unproven('a car', MERGE, '2026-11-25T14:00:00Z')] });
  assert.match(merge(fresh) ?? '', /latest verdict for 5555555 is UNPROVEN\. The owner's OK on 2222222 came before this verdict\..*a car.*bstack-user-ok sha=5{40}/s);
});
