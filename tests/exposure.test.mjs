import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { commentBody, ownerOkBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { exposureOf, gatePlan } from '../plugins/bstack/scripts/risk-tier.mjs';
import { isStatusRead, statusLines, statusOf } from './github-statuses.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/risk-tier.mjs', import.meta.url));
const HEAD = 'a'.repeat(40);
const EARLIER = 'c'.repeat(40);
const FIRST = 'e'.repeat(40);
const FOREIGN = 'd'.repeat(40);
const BASE = 'f'.repeat(40);
const MAIN_TIP = '1'.repeat(40);
const MERGE_IN = '2'.repeat(40);
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const DATA_DIFF = 'diff --git a/app/db.py b/app/db.py\n--- a/app/db.py\n+++ b/app/db.py\n+conn.execute("DELETE FROM orders")\n';
const OUTBOUND_DIFF = 'diff --git a/app/notify.py b/app/notify.py\n--- a/app/notify.py\n+++ b/app/notify.py\n+httpx.post(url, json=payload)\n';
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const fileDiff = (p, line) => `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n+${line}\n`;
const EXPOSURE_ON_HEAD = fileDiff('.github/bstack-exposure.txt', 'internal') + DATA_DIFF;
const RISK_PATHS_CHANGED = fileDiff('.github/risk-paths.txt', 'docs/**') + DATA_DIFF;

const at = minute => `2026-11-25T10:${String(minute).padStart(2, '0')}:00Z`;
const OWN = { viewerDidAuthor: true };
const verdict = (sha, minute, result = 'PASS') => ({ body: commentBody('verdict', result, sha, 'report'), createdAt: at(minute), ...OWN });
const interrogate = (sha, minute, blocking = 0) => ({ body: commentBody('interrogate', { confirmed: blocking, blocking }, sha, 'report'), createdAt: at(minute), ...OWN });
const userOk = (sha, minute) => ({ body: ownerOkBody(sha, 'yes'), createdAt: at(minute), ...OWN });

// GitHub's GraphQL answer has only the newest status per context of a commit; its REST list has them all.
function newestStatuses(comments, prUrl) {
  const all = comments.map(c => statusOf(c, prUrl)).filter(Boolean).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return statusLines([...new Map(all.map(s => [`${s.sha} ${s.context}`, s])).values()]);
}

const POLICY = /^repos\/([\w.-]+\/[\w.-]+)\/contents\/\.github\/(risk-paths|bstack-exposure)\.txt\?ref=(.+)$/;
const notFound = () => { throw new Error('gh: Not Found (HTTP 404)'); };

// policy: { 'o/r': { exposure, riskPaths } }, a value that is a function throws.
function github({ policy = {}, diff = DATA_DIFF, comments = [], commits = [FIRST, EARLIER, HEAD], pr = {}, failCommits = false, failHistory = false, diffs = {} } = {}) {
  const calls = [];
  const deps = {
    git: () => { throw new Error('no git'); },
    readFile: () => null,
    pending: { list: () => [], remove: () => {} },
    postComment: () => {},
    postStatus: () => {},
    gh: (_cwd, args) => {
      calls.push(args);
      if (args[1] === 'view') return JSON.stringify({ number: 5, url: 'https://github.com/o/r/pull/5', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments, ...pr });
      if (args[1] === 'diff') return diff;
      if (isStatusRead(args)) return newestStatuses(comments, pr.url ?? 'https://github.com/o/r/pull/5');
      const endpoint = args.find(a => String(a).startsWith('repos/')) ?? '';
      const read = POLICY.exec(endpoint);
      if (read) {
        const value = policy[read[1]]?.[read[2] === 'risk-paths' ? 'riskPaths' : 'exposure'];
        if (typeof value === 'function') return value();
        return value ?? notFound();
      }
      if (/^repos\/[\w.-]+\/[\w.-]+$/.test(endpoint)) return endpoint.slice('repos/'.length);
      const history = /\/commits\/([0-9a-f]{40})\/statuses/.exec(endpoint)?.[1];
      if (history) {
        if (failHistory) throw new Error('HTTP 502: bad gateway');
        return statusLines(comments.map(c => statusOf(c, pr.url ?? 'https://github.com/o/r/pull/5')).filter(s => s?.sha === history));
      }
      const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(endpoint)?.[1];
      if (compared) return diffs[compared] ?? diff;
      if (/\/pulls\/\d+\/commits/.test(endpoint)) {
        if (failCommits) throw new Error('HTTP 502: bad gateway');
        return commits.map((c, i) => (Array.isArray(c) ? c : [c, i ? [].concat(commits[i - 1])[0] : BASE]).join(' ')).join('\n');
      }
      return notFound();
    },
  };
  return { deps, calls };
}

const merge = (g, command = 'gh pr merge 5 --squash') => decide({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo' }, g.deps);
const internal = { 'o/r': { exposure: 'internal\n' } };
const mergeIn = (opts, command) => {
  const [external, inInternal] = [{}, internal].map(policy => merge(github({ policy, ...opts }), command));
  assert.equal(inInternal?.replace(/ It does not take the fast lane: tier 2: .*?(?= Run the bstack:judge)/, '') ?? null, external);
  return external;
};
const HEAD_INTERROGATE = /run bstack:judge on head aaaaaaa/;

test('tier 2 merges with a verdict for the head and an interrogate result for the head', () => {
  assert.equal(mergeIn({ comments: [verdict(HEAD, 1), interrogate(HEAD, 2)] }), null);
});

test('tier 2 accepts an interrogate result for an earlier commit of the same PR', () => {
  assert.equal(mergeIn({ comments: [interrogate(EARLIER, 1), verdict(HEAD, 2)] }), null);
});

test('tier 2 refuses an interrogate result for a commit outside the PR', () => {
  assert.match(mergeIn({ comments: [interrogate(FOREIGN, 1), verdict(HEAD, 2)] }) ?? '', /Tier 2.*run bstack:judge on head/);
});

test('tier 2 still needs a verdict for the head and an interrogate result', () => {
  assert.match(mergeIn({ comments: [interrogate(HEAD, 1)] }) ?? '', /no verdict/);
  assert.match(mergeIn({ comments: [verdict(HEAD, 1)] }) ?? '', /Tier 2.*run bstack:judge on head/);
});

test('tier 2 with blocking findings needs them on an earlier commit and a newer verdict', () => {
  assert.equal(mergeIn({ comments: [interrogate(EARLIER, 1, 2), verdict(HEAD, 2)] }), null);
  assert.match(mergeIn({ comments: [verdict(HEAD, 1), interrogate(EARLIER, 2, 2)] }) ?? '', /blocking/);
  assert.match(mergeIn({ comments: [verdict(HEAD, 1), interrogate(HEAD, 2, 1)] }) ?? '', /blocking/);
  assert.match(mergeIn({ comments: [interrogate(HEAD, 1, 1), verdict(HEAD, 2)] }) ?? '', /blocking/);
});

test('tier 2 does not let a merge-in of main stand in for a fix of blocking findings', () => {
  const findings = [interrogate(EARLIER, 1, 2), verdict(HEAD, 2)];
  const mergedOnly = [FIRST, EARLIER, [HEAD, EARLIER, MAIN_TIP]];
  assert.match(mergeIn({ commits: mergedOnly, comments: findings }) ?? '', /blocking/);
  const carried = [interrogate(EARLIER, 1, 2), verdict(EARLIER, 2)];
  const sameBase = DATA_DIFF.replace('\n---', '\nindex 1111111..2222222 100644\n---');
  assert.match(mergeIn({ diff: sameBase, commits: mergedOnly, comments: carried }) ?? '', /blocking/);
  const mergedTwice = [FIRST, EARLIER, [MERGE_IN, EARLIER, MAIN_TIP], [HEAD, MERGE_IN, BASE]];
  assert.match(mergeIn({ commits: mergedTwice, comments: findings }) ?? '', /blocking/);
  const fixedAfterMerge = [FIRST, EARLIER, [MERGE_IN, EARLIER, MAIN_TIP], [HEAD, MERGE_IN]];
  assert.equal(mergeIn({ commits: fixedAfterMerge, comments: findings }), null);
});

test('tier 2 does not let a later clean result on an older commit hide blocking findings', () => {
  const headBlockedThenOldClean = [verdict(HEAD, 1), interrogate(HEAD, 2, 2), interrogate(EARLIER, 3)];
  const mergedOnly = [FIRST, EARLIER, [HEAD, EARLIER, MAIN_TIP]];
  for (const commits of [[FIRST, EARLIER, HEAD], mergedOnly]) {
    assert.match(mergeIn({ commits, comments: headBlockedThenOldClean }) ?? '', /blocking/);
  }
  const fix = [FIRST, EARLIER, HEAD];
  assert.equal(mergeIn({ commits: fix, comments: [interrogate(EARLIER, 1, 2), interrogate(FIRST, 2), verdict(HEAD, 3)] }), null);
  const sideCommit = [FIRST, [EARLIER, FIRST], [HEAD, FIRST, EARLIER]];
  assert.equal(mergeIn({ commits: sideCommit, comments: [interrogate(EARLIER, 1), verdict(HEAD, 2)] }), null);
  assert.equal(mergeIn({ commits: fix, comments: [interrogate(FIRST, 1, 2), interrogate(EARLIER, 2), verdict(HEAD, 3)] }), null);
  assert.equal(mergeIn({ commits: fix, comments: [interrogate(EARLIER, 1), interrogate(FIRST, 2, 2), verdict(HEAD, 3)] }), null);
});

test('tier 2 judges the newest interrogate result, not an older clean one', () => {
  assert.match(mergeIn({ comments: [interrogate(FIRST, 1), verdict(HEAD, 2), interrogate(EARLIER, 3, 1)] }) ?? '', /blocking/);
  assert.equal(mergeIn({ comments: [interrogate(FIRST, 1, 1), interrogate(EARLIER, 2), verdict(HEAD, 3)] }), null);
});

test('tier 2 refuses a blocking result on a commit no longer in the PR', () => {
  const GONE = '3'.repeat(40);
  const amended = [FIRST, HEAD];
  const comments = [interrogate(FIRST, 1), verdict(HEAD, 2), interrogate(GONE, 3, 2)];
  assert.match(mergeIn({ commits: amended, comments }) ?? '', /blocking/);
  assert.match(mergeIn({ commits: amended, comments: [interrogate(GONE, 1, 2), verdict(HEAD, 2)] }) ?? '', /blocking/);
  assert.equal(mergeIn({ commits: amended, comments: [...comments, interrogate(HEAD, 4)] }), null);
});

test('tier 2 refuses a blocking result on a side-branch commit of the PR without a newer verdict', () => {
  const sideBranch = [FIRST, [EARLIER, FIRST], [HEAD, FIRST, EARLIER]];
  const comments = [interrogate(FIRST, 1), verdict(HEAD, 2), interrogate(EARLIER, 3, 2)];
  assert.match(mergeIn({ commits: sideBranch, comments }) ?? '', /blocking/);
  assert.match(mergeIn({ comments }) ?? '', /blocking/);
});

test('tier 2 fails closed when the commits of the PR cannot be read', () => {
  assert.match(mergeIn({ failCommits: true, comments: [interrogate(EARLIER, 1), verdict(HEAD, 2)] }) ?? '', /could not read the commits/);
});

test('#197: an external tier 2 PR merges with one clean interrogate result on an earlier PR commit', () => {
  assert.equal(merge(github({ comments: [interrogate(EARLIER, 1), verdict(HEAD, 2)] })), null);
  assert.equal(merge(github({ diff: OUTBOUND_DIFF, comments: [interrogate(FIRST, 1), verdict(HEAD, 2)] })), null);
  assert.match(merge(github({ diff: OUTBOUND_DIFF, comments: [verdict(HEAD, 1)] })) ?? '', HEAD_INTERROGATE);
});

test('#197: a blocking result needs a later commit and a newer verdict, in an external repo too', () => {
  for (const diff of [DATA_DIFF, OUTBOUND_DIFF]) {
    assert.equal(merge(github({ diff, comments: [interrogate(EARLIER, 1, 2), verdict(HEAD, 2)] })), null);
    assert.match(merge(github({ diff, comments: [verdict(HEAD, 1), interrogate(EARLIER, 2, 2)] })) ?? '', /blocking/);
    assert.match(merge(github({ diff, comments: [interrogate(HEAD, 1, 1), verdict(HEAD, 2)] })) ?? '', /blocking/);
    assert.match(merge(github({ diff, commits: [FIRST, EARLIER, [HEAD, EARLIER, MAIN_TIP]], comments: [interrogate(EARLIER, 1, 2), verdict(HEAD, 2)] })) ?? '', /blocking/);
  }
});

test('#197: internal exposure lowers a tier 2 PR without schema or deletions to tier 1: a verdict is enough', () => {
  const comments = [verdict(HEAD, 1)];
  for (const value of ['', 'external\n', 'Internal\n', 'internal junk\n', 'internal # note\n', 'internal\ninternal\n', 'internal\nexternal\n', 'internally\n']) {
    assert.match(merge(github({ diff: OUTBOUND_DIFF, policy: { 'o/r': { exposure: value } }, comments })) ?? '', HEAD_INTERROGATE, JSON.stringify(value));
  }
  for (const value of ['internal', '  internal  \r\n', '# exposure of this repo\n\ninternal\n']) {
    assert.equal(merge(github({ diff: OUTBOUND_DIFF, policy: { 'o/r': { exposure: value } }, comments })), null, JSON.stringify(value));
    assert.match(merge(github({ diff: OUTBOUND_DIFF, policy: { 'o/r': { exposure: value } }, comments: [] })) ?? '', /Tier 1 \(outbound call with side effects: app\/notify\.py\): no verdict/, JSON.stringify(value));
    assert.match(merge(github({ policy: { 'o/r': { exposure: value } }, comments })) ?? '', HEAD_INTERROGATE, JSON.stringify(value));
  }
});

test('a missing exposure file is external and an unreadable one fails closed', () => {
  assert.match(merge(github({ diff: OUTBOUND_DIFF, comments: [verdict(HEAD, 1)] })) ?? '', HEAD_INTERROGATE);
  const unreadable = { 'o/r': { exposure: () => { throw new Error('gh: Server Error (HTTP 502)'); } } };
  for (const diff of [DATA_DIFF, OUTBOUND_DIFF]) {
    assert.match(merge(github({ diff, policy: unreadable, comments: [verdict(HEAD, 1), interrogate(HEAD, 2)] })) ?? '', /could not read \.github\/bstack-exposure\.txt from main in o\/r/);
  }
});

test('#197: the exposure is read only for a PR that is tier 2 as external', () => {
  const unreadable = { 'o/r': { exposure: () => { throw new Error('gh: Server Error (HTTP 502)'); } } };
  const g = github({ diff: CODE_DIFF, policy: unreadable, comments: [verdict(HEAD, 1)] });
  assert.equal(merge(g), null);
  assert.ok(!g.calls.some(a => /bstack-exposure/.test(String(a.at(-1)))), JSON.stringify(g.calls));
});

test('#197: a path listed in risk-paths.txt still needs a clean result for the head, in both exposures', () => {
  for (const exposure of [undefined, 'internal\n']) {
    for (const [diff, riskPaths] of [[DATA_DIFF, 'app/db.py\n'], [OUTBOUND_DIFF, 'app/*.py\n'], [CODE_DIFF, 'app/**\n']]) {
      const policy = { 'o/r': { exposure, riskPaths } };
      assert.match(merge(github({ diff, policy, comments: [interrogate(EARLIER, 1), verdict(HEAD, 2)] })) ?? '', HEAD_INTERROGATE);
      assert.match(merge(github({ diff, policy, comments: [interrogate(EARLIER, 1, 2), verdict(HEAD, 2)] })) ?? '', HEAD_INTERROGATE);
      assert.match(merge(github({ diff, policy, comments: [verdict(HEAD, 1), interrogate(HEAD, 2, 1)] })) ?? '', /1 blocking finding\(s\) on aaaaaaa/);
      assert.equal(merge(github({ diff, policy, comments: [verdict(HEAD, 1), interrogate(HEAD, 2)] })), null);
    }
  }
});

test('an exposure file only on the PR head is never read: the base decides', () => {
  const g = github({ diff: EXPOSURE_ON_HEAD + OUTBOUND_DIFF, comments: [verdict(HEAD, 2), interrogate(HEAD, 3), userOk(HEAD, 4)] });
  assert.equal(merge(g), null);
  const reads = g.calls.map(a => String(a.at(-1))).filter(e => /bstack-exposure/.test(e));
  assert.ok(reads.length > 0 && reads.every(e => e.endsWith('?ref=main')), reads.join('\n'));
  assert.ok(!g.calls.some(a => !isStatusRead(a) && !a.some(x => /\/statuses\?/.test(x)) && a.some(x => String(x).includes(HEAD))), JSON.stringify(g.calls));
});

test('a PR that changes a policy file keeps rounds until clean and needs the owner OK for the head', () => {
  for (const diff of [EXPOSURE_ON_HEAD, RISK_PATHS_CHANGED]) {
    for (const policy of [{}, internal]) {
      const clean = [verdict(HEAD, 1), interrogate(HEAD, 2)];
      assert.match(merge(github({ policy, diff, comments: [interrogate(EARLIER, 1), verdict(HEAD, 2), userOk(HEAD, 3)] })) ?? '', HEAD_INTERROGATE);
      assert.match(merge(github({ policy, diff, comments: clean })) ?? '', /land\.mjs --owner-said/);
      assert.match(merge(github({ policy, diff, comments: [...clean, userOk(EARLIER, 3)] })) ?? '', /land\.mjs --owner-said/);
      assert.equal(merge(github({ policy, diff, comments: [...clean, userOk(HEAD, 3)] })), null);
    }
  }
});

// #881: the owner is asked only when a judge of the head says a policy change loosens a check, or does not say.
const judge = (sha, minute, result) => ({ body: commentBody('judge', { result: 'PASS', tier: 2, ...result }, sha, 'report'), createdAt: at(minute), ...OWN });
const JUDGE_DIFF = fileDiff('plugins/bstack/agents/judge.md', 'words');
const NEEDS_OK = /land\.mjs --owner-said/;

test('#881: a policy change every judge of the head calls not looser merges without the owner; any other answer waits for the OK', () => {
  for (const diff of [EXPOSURE_ON_HEAD, RISK_PATHS_CHANGED]) {
    for (const policy of [{}, internal]) {
      const gate = (...comments) => merge(github({ policy, diff, comments }));
      assert.equal(gate(judge(HEAD, 1, { loosens: 'no' })), null);
      assert.match(gate(judge(HEAD, 1, { loosens: 'yes' })) ?? '', /a judge says it loosens a check.*land\.mjs --owner-said/);
      assert.match(gate(judge(HEAD, 1)) ?? '', /a judge did not say whether it loosens a check.*land\.mjs --owner-said/);
      assert.match(gate(judge(HEAD, 1, { loosens: 'yes' }), judge(HEAD, 2, { loosens: 'no' })) ?? '', NEEDS_OK, 'a second judge does not clear the first');
      assert.match(gate(judge(HEAD, 1), judge(HEAD, 2, { loosens: 'no' })) ?? '', NEEDS_OK);
      for (const loosens of ['yes', undefined]) assert.equal(gate(judge(HEAD, 1, { loosens }), userOk(HEAD, 2)), null);
    }
  }
});

test('#881: a later no never erases the yes or the silence of an earlier judge of the same PR diff', () => {
  const later = judge(HEAD, 5, { loosens: 'no' });
  const unproven = { result: 'UNPROVEN', missing: 'a phone' };
  const mergeIn = [FIRST, [EARLIER, FIRST], [HEAD, EARLIER, MAIN_TIP]];
  for (const loosens of ['yes', undefined]) {
    assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(HEAD, 1, { ...unproven, loosens }), later] })) ?? '', NEEDS_OK, 'another judge on the same commit');
    assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, commits: mergeIn, comments: [judge(EARLIER, 1, { loosens }), later] })) ?? '', NEEDS_OK, 'after a merge of main');
    assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(EARLIER, 1, { loosens }), later] })) ?? '', NEEDS_OK, 'after an empty commit');
    const fixed = github({ diff: EXPOSURE_ON_HEAD, diffs: { [EARLIER]: RISK_PATHS_CHANGED }, comments: [judge(EARLIER, 1, { loosens }), later] });
    assert.equal(merge(fixed), null, 'a commit that changes the PR diff gets a fresh answer');
  }
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, failHistory: true, comments: [later] })) ?? '', /could not read what the judges said.*fails closed/);
});

test('#881: the answer of an earlier head does not count after a commit of the PR itself', () => {
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(EARLIER, 1, { loosens: 'no' })] })) ?? '', /no verdict for head aaaaaaa/);
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(EARLIER, 1, { loosens: 'no' }), judge(HEAD, 2)] })) ?? '', NEEDS_OK);
});

test('#881: the answer carries over a merge of main with the verdict', () => {
  const commits = [FIRST, [EARLIER, FIRST], [HEAD, EARLIER, MAIN_TIP]];
  const diff = `diff --git a/.github/risk-paths.txt b/.github/risk-paths.txt\nindex 1111111..2222222 100644\n--- a/.github/risk-paths.txt\n+++ b/.github/risk-paths.txt\n@@ -1 +1,2 @@\n a/**\n+docs/**\n`;
  const gate = loosens => merge(github({ diff, commits, comments: [judge(EARLIER, 1, { loosens })] }));
  assert.equal(gate('no'), null);
  assert.match(gate('yes') ?? '', NEEDS_OK);
});

test('#881: nobody but the judge gives the answer, and it lifts nothing else', () => {
  const words = body => ({ body, createdAt: at(3), ...OWN });
  for (const body of ['loosens=no', `bstack-judge: PASS tier=2 loosens=no sha=${HEAD}`]) {
    assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(HEAD, 1), words(body)] })) ?? '', NEEDS_OK, body);
  }
  const no = { loosens: 'no' };
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(HEAD, 1, { ...no, result: 'UNPROVEN', missing: 'a phone' })] })) ?? '', /UNPROVEN.*a phone.*land\.mjs --owner-said/);
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(HEAD, 1, { ...no, result: 'FAIL', blocking: 1 })] })) ?? '', /is FAIL/);
});

test('#881: a change to what decides this waits for the owner whatever the judge says', () => {
  const policy = { 'o/r': { riskPaths: 'plugins/bstack/agents/judge.md\n' } };
  for (const loosens of ['no', 'yes', undefined]) {
    assert.match(merge(github({ policy, diff: JUDGE_DIFF, comments: [judge(HEAD, 1, { loosens })] })) ?? '', /always counts as looser.*land\.mjs --owner-said/);
    assert.equal(merge(github({ policy, diff: JUDGE_DIFF, comments: [judge(HEAD, 1, { loosens }), userOk(HEAD, 2)] })), null);
  }
});

test('the exposure comes from the repo the merge names, not the checkout', () => {
  const pr = { number: 7, url: 'https://github.com/x/y/pull/7', baseRefName: 'release/1.0' };
  const comments = [verdict(HEAD, 2)];
  const other = github({ diff: OUTBOUND_DIFF, policy: internal, pr, comments });
  assert.match(merge(other, 'gh pr merge 7 -R x/y --squash') ?? '', HEAD_INTERROGATE);
  assert.ok(other.calls.some(a => a.at(-1) === 'repos/x/y/contents/.github/bstack-exposure.txt?ref=release%2F1.0'), JSON.stringify(other.calls));
  assert.ok(!other.calls.some(a => String(a.at(-1)).startsWith('repos/o/r/')), JSON.stringify(other.calls));
  assert.equal(merge(github({ diff: OUTBOUND_DIFF, policy: { 'x/y': { exposure: 'internal' } }, pr, comments }), 'gh pr merge 7 -R x/y --squash'), null);
});

test('exposureOf reads exactly one internal line, everything else is external', () => {
  assert.equal(exposureOf('internal\n'), 'internal');
  assert.equal(exposureOf('# note\n\n internal \n'), 'internal');
  for (const v of [undefined, '', 'external', 'internal x', 'internal\ninternal', 'INTERNAL']) assert.equal(exposureOf(v), 'external', String(v));
});

test('#197: gatePlan gives rounds to policy files and risk-paths, once to every other tier 2 PR, and no flow below tier 2', () => {
  const once = gatePlan(DATA_DIFF, 2);
  assert.equal(once.flow, 'once');
  assert.deepEqual(once.steps.slice(0, 2), ['checks green', 'judge verdict for the head']);
  assert.match(once.steps[2], /^one tier 2 judge result on a commit of this PR/);
  assert.deepEqual(gatePlan(DATA_DIFF, 2, { extraPaths: ['docs/**'] }), once);
  const listed = gatePlan(DATA_DIFF, 2, { extraPaths: ['app/**'] });
  assert.equal(listed.flow, 'rounds');
  assert.match(listed.steps[2], /^tier 2 judge result for the head without blocking findings/);
  assert.equal(listed.steps.length, 3);
  for (const diff of [EXPOSURE_ON_HEAD, RISK_PATHS_CHANGED]) {
    const policy = gatePlan(diff, 2);
    assert.equal(policy.flow, 'rounds');
    assert.equal(policy.policyChange, true);
    assert.deepEqual(policy.steps, [...listed.steps, 'the owner\'s OK, recorded with land.mjs --owner-said "<their words>", unless the judge says the change loosens no check']);
  }
  const decides = gatePlan(JUDGE_DIFF + EXPOSURE_ON_HEAD, 2);
  assert.deepEqual([decides.flow, decides.alwaysLooser, decides.steps.at(-1)], ['rounds', true, 'the owner\'s OK, recorded with land.mjs --owner-said "<their words>"']);
  assert.deepEqual(gatePlan(DATA_DIFF, 1, { extraPaths: ['app/**'] }), { flow: null, policyChange: false, alwaysLooser: false, steps: ['checks green', 'judge verdict for the head'] });
  assert.deepEqual(gatePlan('', 0), { flow: null, policyChange: false, alwaysLooser: false, steps: [] });
});

test('risk-tier.mjs prints the exposure of the base ref, the tier it gives and the steps the gate requires', () => {
  const repo = tempFolder('bstack-exposure-cli-');
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  const cli = () => JSON.parse(execFileSync(process.execPath, [SCRIPT, '--base', 'main'], { cwd: repo, encoding: 'utf8' }));
  try {
    git('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(repo, 'app'));
    fs.writeFileSync(path.join(repo, 'app', 'notify.py'), 'x = 0\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feat');
    fs.writeFileSync(path.join(repo, 'app', 'notify.py'), 'httpx.post(url, json=payload)\n');
    const external = cli();
    assert.deepEqual([external.exposure, external.tier, external.flow, external.steps.length, external.fastLane], ['external', 2, 'once', 3, false]);
    git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(repo, '.github'));
    fs.writeFileSync(path.join(repo, '.github', 'bstack-exposure.txt'), 'internal\n');
    git('add', '.github');
    git('commit', '-q', '-m', 'internal');
    git('checkout', '-q', 'feat');
    git('merge', '-q', 'main');
    const plain = cli();
    assert.deepEqual(plain, { tier: 1, reasons: ['outbound call with side effects: app/notify.py'], exposure: 'internal', flow: null, steps: ['checks green', 'no verdict: the batch judges it after the merge into the default branch'], fastLane: true, notFastLane: null });
    fs.writeFileSync(path.join(repo, 'app', 'auth.py'), 'x = 1\n');
    git('add', '.');
    const auth = cli();
    assert.deepEqual([auth.steps, auth.fastLane, auth.notFastLane], [['checks green', 'judge verdict for the head'], false, 'auth or secrets code: app/auth.py']);
    git('rm', '-q', '-f', 'app/auth.py');
    fs.writeFileSync(path.join(repo, 'app', 'notify.py'), 'conn.execute("DELETE FROM orders")\n');
    assert.deepEqual([cli().tier, cli().flow], [2, 'once']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
