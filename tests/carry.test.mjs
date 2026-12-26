import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { handle } from '../plugins/bstack/scripts/verdict.mjs';
import { mergeInChain, sameChange } from '../plugins/bstack/scripts/lib/carry.mjs';
import { commentBody, orchestratorOkBody, ownerOkBody, statusArgs, statusResults } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { tierZeroDocs } from '../plugins/bstack/scripts/risk-tier.mjs';
import { isStatusRead, resultStatuses, statusLines } from './github-statuses.mjs';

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

const judgedAt = (result, at = JUDGED, when = '2026-11-25T12:30:00Z') => ({ body: commentBody({ tier: 2, ...result }, at, 'report'), createdAt: when });
const verdict = (result, at = JUDGED) => judgedAt({ result, ...(result === 'FAIL' ? { blocking: 1 } : {}) }, at, '2026-11-25T10:00:00Z');
const okFor = head => ({ body: ownerOkBody(head, 'yes'), createdAt: '2026-11-25T13:00:00Z' });
const POLICY_READ = /\/contents\/\.github\/(risk-paths\.txt|bstack-exposure\.txt)\?ref=/;
const notFound = endpoint => { throw new Error(`gh: Not Found (HTTP 404): ${endpoint}`); };
const REPO_PROBE = /^api --jq \.full_name repos\/[\w.-]+\/[\w.-]+$/;
const STATUS_READ = /^api graphql /;
const carryApiCall = c => c.startsWith('api') && !POLICY_READ.test(c) && !REPO_PROBE.test(c) && !STATUS_READ.test(c);

function fakeGitHub({ head = MERGE, commits = MERGED_ONCE, diffs, comments, checks = GREEN, files = {}, basePolicy, exposure, failApi = false, timeoutAt = null, unreadAt = null, statusFails = false, base = 'main', onCommits = {} }) {
  const posted = [];
  const written = [];
  const calls = [];
  const warnings = [];
  const deps = {
    git: () => { throw new Error('no git'); },
    readFile: () => null,
    postComment: (_cwd, url, body) => posted.push({ url, body }),
    warn: text => warnings.push(text),
    gh: (_cwd, args) => {
      calls.push(args.join(' '));
      if (args[1] === 'view') return JSON.stringify({ number: 5, url: 'https://github.com/o/r/pull/5', headRefOid: head, baseRefName: base, state: 'OPEN', statusCheckRollup: checks, comments });
      if (args[1] === 'diff') return diffs[head];
      if (args[0] !== 'api') throw new Error(`unexpected gh ${args.join(' ')}`);
      if (isStatusRead(args)) return [statusLines(Object.entries(onCommits).flatMap(([oid, contexts]) => contexts.filter(() => args[1] === 'graphql' || args[2].includes(oid)).map(c => ({ sha: oid, ...c })))), resultStatuses(comments, 'https://github.com/o/r/pull/5', args)].join('\n');
      const endpoint = args.find(a => a.startsWith('repos/'));
      if (endpoint === 'repos/o/r') return 'o/r';
      if (/^repos\/o\/r\/statuses\//.test(endpoint)) { if (statusFails) throw new Error('HTTP 502'); written.push(asStatus(args)); return '{}'; }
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
  return { deps, posted, written, calls, warnings };
}

const gatewayTimeout = args => Object.assign(new Error(`Command failed: gh ${args.join(' ')}\ngh: Gateway Timeout (HTTP 504)`), { stderr: 'gh: Gateway Timeout (HTTP 504)\n' });

const asStatus = args => {
  const field = name => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { sha: args[1].split('/').at(-1), state: field('state'), context: field('context'), description: field('description'), targetUrl: field('target_url'), createdAt: '2026-11-25T12:00:00Z' };
};

const merge = (github, cwd = '/repo') => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash --delete-branch' }, cwd }, github.deps);
const docs = tierZeroDocs([]);

const carriedTo = (head, github) => {
  assert.deepEqual(github.written.map(s => [s.sha, s.context, s.state, s.description]), [[head, 'bstack/judge', 'success', `PASS tier=2 carried-from=${JUDGED} pr=5`]]);
  assert.deepEqual(github.posted, []);
};

test('a verdict carries across a merge of main that leaves the PR diff unchanged, and the head gets its status', () => {
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.equal(merge(github), null);
  carriedTo(MERGE, github);
  assert.deepEqual(github.warnings, []);
});

test('#900: a carried status GitHub refuses is told and stops nothing', () => {
  const github = fakeGitHub({ statusFails: true, diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.equal(merge(github), null);
  assert.equal(github.warnings.length, 1);
  assert.match(github.warnings[0], /could not post the bstack\/judge status carried from 2222222 on 5555555 \(HTTP 502\)/);
});

test('a verdict carries across several merges of main in a row', () => {
  const commits = [...MERGED_ONCE, commit(MERGE2, MERGE, MAIN_TIP2)];
  const github = fakeGitHub({ head: MERGE2, commits, diffs: { [JUDGED]: JUDGED_CODE, [MERGE2]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.equal(merge(github), null);
  carriedTo(MERGE2, github);
});

test('a tier 2 verdict carries when main changed only docs the PR also changes', () => {
  for (const basePolicy of [undefined, 'app/db.py\n']) {
    const github = fakeGitHub({ basePolicy, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments: [verdict('PASS')] });
    assert.equal(merge(github), null);
    carriedTo(MERGE, github);
  }
});

test('#197: the tier on the judged head is computed with the exposure of the repo', () => {
  const outbound = entry => diffOf(codeFile('app/notify.py', { added: 'httpx.post(url, json=payload)' }), changelog(entry));
  const diffs = { [JUDGED]: outbound('- fix: older'), [MERGE]: outbound('- feat: from main') };
  const comments = [judgedAt({ result: 'PASS', tier: 1 })];
  assert.equal(merge(fakeGitHub({ exposure: 'internal\n', diffs, comments })), null);
  assert.match(merge(fakeGitHub({ diffs, comments })) ?? '', /did not judge it at tier 2/);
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
    const github = fakeGitHub({ diffs: onBothHeads(diff), files: README_MOVED_INTO_BLOCK, unreadAt: JUDGED, comments: [verdict('PASS')] });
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
  const opts = { diffs: onBothHeads(diffOf(script)), files, comments: [verdict('PASS')] };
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
  const comments = [verdict('FAIL'), verdict('FAIL', sha('a')), verdict('FAIL', sha('b')), { body: ownerOkBody(MERGE, 'yes'), createdAt: '2026-11-25T12:00:00Z' }];
  const opts = { diffs: onBothHeads(diffOf(codeFile(CODE), README)), files: README_MOVED_INTO_BLOCK, comments };
  assert.equal(merge(fakeGitHub(opts)), null);
  assert.match(merge(fakeGitHub({ ...opts, unreadAt: JUDGED })) ?? '', /no verdict counts for head 5555555\. The verdict on 2222222, .* does not carry to 5555555: bstack could not check it \(gh: Bad Gateway \(HTTP 502\)\); a retry may be enough\. Retry the merge; the gate fails closed\./);
});

// #507: the setup of the issue, a FAIL on the judged head after two earlier rounds, and the owner's OK on a merge of main.
const CAPPED_FAIL = [verdict('FAIL'), verdict('FAIL', sha('a')), verdict('FAIL', sha('b')), { body: ownerOkBody(MERGE, 'yes'), createdAt: '2026-11-25T12:00:00Z' }];
const RETRY = /no verdict counts for head 5555555\. The verdict on .*2222222.* does not carry to 5555555: bstack could not check it \(gh: Gateway Timeout \(HTTP 504\)\); a retry may be enough\. Retry the merge; the gate fails closed\./;

test('#507: at the cap, a commits or compare read answering HTTP 504 refuses the merge with a retry, not the OK', () => {
  const opts = { diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: CAPPED_FAIL };
  assert.equal(merge(fakeGitHub(opts)), null);
  for (const timeoutAt of [/\/pulls\/5\/commits/, /\/compare\/main\.\.\./]) {
    const github = fakeGitHub({ ...opts, timeoutAt });
    assert.match(merge(github) ?? '', RETRY, String(timeoutAt));
    assert.deepEqual([github.posted, github.written], [[], []]);
  }
});

test('#507: at the cap, a failed read does not skip the owner OK an UNPROVEN needs', () => {
  const rounds = [sha('a'), sha('b'), sha('c')].map(at => verdict('FAIL', at));
  const timeoutAt = /\/pulls\/5\/commits/;
  const status = description => ({ [JUDGED]: [{ context: 'bstack/verdict', description, targetUrl: 'https://github.com/o/r/pull/5', createdAt: '2026-11-25T10:00:00Z' }] });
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

test('at tier 2, main changing a code file the PR also changes means a new verdict', () => {
  const overlapping = diffOf(codeFile(DATA, { pre: '5555555', at: 40, added: DELETE }), changelog('- fix: older'));
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: overlapping }, comments: [verdict('PASS')] });
  assert.match(merge(github) ?? '', /does not carry to 5555555: main changed app\/db\.py, which this tier 2 PR also changes\./);
});

test('at tier 1, main changing the same code file outside the PR hunks still carries', () => {
  assert.equal(merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] })), null);
});

test('a carried FAIL still blocks', () => {
  assert.match(merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('FAIL')] })) ?? '', /verdict for 2222222 is FAIL/);
});

test('a head with its own results reads no commits and posts nothing', () => {
  const github = fakeGitHub({ diffs: { [MERGE]: MERGED_DATA }, comments: [verdict('PASS', MERGE)] });
  assert.equal(merge(github), null);
  assert.equal(github.posted.length, 0);
  assert.ok(!github.calls.some(carryApiCall), github.calls.join('\n'));
});

test('what the carry check cannot read from GitHub keeps the gate closed', () => {
  assert.match(merge(fakeGitHub({ failApi: true, diffs: { [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] })) ?? '', /does not carry to 5555555: bstack could not check it \(HTTP 504/);
  const many = Array.from({ length: 250 }, (_, i) => commit(i.toString(16).padStart(40, 'f'), BASE_OLD));
  assert.match(merge(fakeGitHub({ commits: [...many, ...MERGED_ONCE], diffs: { [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] })) ?? '', /GitHub lists at most 250/);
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
  const github = fakeGitHub({ diffs: { [JUDGED]: judged, [MERGE]: sameLines }, comments: [verdict('PASS')], basePolicy: 'security/*.txt\n' });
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
  assert.equal(unreadable.unread, 'PR 5');
  const many = Array.from({ length: 250 }, (_, i) => commit(i.toString(16).padStart(40, 'f'), BASE_OLD));
  const tooMany = handle(reviewedAt(), fakeGitHub({ commits: [...many, ...MERGED_ONCE], diffs: {}, comments: [] }).deps.gh);
  assert.equal(tooMany.post, undefined);
  assert.match(tooMany.block, /could not read its commits \(the PR has 253 commits, and GitHub lists at most 250\)/);
});

test('#221: a verdict the hook posted after a merge-in is carried to the new head, whose status the gate never reads as a judge result', () => {
  const out = handle(reviewedAt(), fakeGitHub({ diffs: {}, comments: [] }).deps.gh);
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [{ body: out.post.body, createdAt: '2026-11-25T10:00:00Z' }] });
  assert.equal(merge(github), null);
  const judge = github.written.filter(s => s.context === 'bstack/judge');
  assert.deepEqual(judge.map(s => [s.sha, s.state, s.description]), [[MERGE, 'success', `PASS carried-from=${JUDGED} pr=5`]]);
  assert.deepEqual(statusResults(judge, 'https://github.com/o/r/pull/5'), []);
  const failed = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('FAIL')] });
  assert.match(merge(failed) ?? '', /is FAIL/);
  assert.deepEqual(failed.written, []);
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
  assert.deepEqual(github.written.map(s => [s.sha, s.context, s.description]), [[MERGE, 'bstack/judge', `PASS carried-from=${JUDGED} pr=5`]]);
});

test('#215: a carried status never outranks a newer result on the commit it was carried from', () => {
  const laterFail = judgedAt({ result: 'FAIL', blocking: 1 }, JUDGED, '2026-11-25T13:00:00Z');
  const first = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS')] });
  assert.equal(merge(first), null);
  const retry = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [verdict('PASS'), laterFail], onCommits: { [MERGE]: first.written } });
  assert.match(merge(retry) ?? '', /verdict for 2222222 is FAIL/);
});

// PR 267 round 3: a blocking result stays open on every head that carries the same PR diff.
const startOn = (type, github) => decide({ tool_name: 'Agent', tool_input: { subagent_type: type, model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github.deps);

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

test('PR 267 B1: no judge starts on a merge of main that carries a blocking result, and a fix commit reopens the start', () => {
  const comments = [verdict('FAIL')];
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_DATA }, comments });
  assert.match(startOn('bstack:judge', github) ?? '', /judge verdict FAIL for 2222222, a blocking result/);
  const fixed = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(MERGE, JUDGED)];
  assert.equal(startOn('bstack:judge', fakeGitHub({ commits: fixed, diffs: { [JUDGED]: JUDGED_DATA, [MERGE]: MERGED_CODE }, comments })), null);
});

const atCap = [sha('a'), sha('b'), JUDGED].map((at, i) => judgedAt({ result: 'FAIL', blocking: 1, tier: 1 }, at, `2026-11-25T12:3${i}:00Z`));

test('#898: at the cap, an owner answer counts for the head it names only', () => {
  const at = head => merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [...atCap, okFor(head)] }));
  assert.match(at(JUDGED) ?? '', /3 rounds found blocking findings.*land\.mjs --owner-said/s);
  assert.equal(at(MERGE), null);
});

test('#645: at the cap, a fourth judge round stays refused, also with the owner OK on the head', () => {
  const github = fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [...atCap, okFor(JUDGED), okFor(MERGE)] });
  assert.match(startOn('bstack:judge', github) ?? '', /had 3 rounds with blocking findings, so bstack:judge is not started on it/);
});

test('#645 F1: an owner OK covers the UNPROVEN it saw, not one judged after it', () => {
  const unproven = (missing, at, when) => judgedAt({ result: 'UNPROVEN', missing, tier: 1 }, at, when);
  const run = more => merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [unproven('a phone', JUDGED), okFor(MERGE), ...more] }));
  assert.equal(run([]), null);
  assert.match(run([unproven('a car', MERGE, '2026-11-25T14:00:00Z')]) ?? '', /latest verdict for 5555555 is UNPROVEN\..*a car.*land\.mjs --owner-said/s);
});

test('PR 914 F1: at the cap, an owner OK does not cover a FAIL judged after it', () => {
  const fail = (sha, when) => judgedAt({ result: 'FAIL', tier: 1, blocking: 1 }, sha, when);
  const run = when => merge(fakeGitHub({ diffs: { [JUDGED]: JUDGED_CODE, [MERGE]: MERGED_CODE }, comments: [fail('8'.repeat(40), '2026-11-25T08:00:00Z'), fail('9'.repeat(40), '2026-11-25T09:00:00Z'), fail(MERGE, when), okFor(MERGE)] }));
  assert.equal(run('2026-11-25T10:00:00Z'), null);
  assert.match(run('2026-11-25T14:00:00Z') ?? '', /3 rounds found blocking findings.*land\.mjs --owner-said/s);
});
