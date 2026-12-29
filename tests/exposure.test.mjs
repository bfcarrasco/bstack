import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateAnswer } from './github-statuses.mjs';
import { commentBody, ownerOkBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { exposureOf, gatePlan } from '../plugins/bstack/scripts/risk-tier.mjs';
import { FINDING, WITHDRAWN, commentAt, reportWith, statusLines, statusOf } from './github-statuses.mjs';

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
const WRITE_DIFF = 'diff --git a/app/store.py b/app/store.py\n--- a/app/store.py\n+++ b/app/store.py\n+conn.execute("UPDATE rows SET a = 1")\n';
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const fileDiff = (p, line) => `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n+${line}\n`;
const EXPOSURE_ON_HEAD = fileDiff('.github/bstack-exposure.txt', 'internal') + DATA_DIFF;
const RISK_PATHS_CHANGED = fileDiff('.github/risk-paths.txt', 'docs/**') + DATA_DIFF;

const at = minute => `2026-11-25T10:${String(minute).padStart(2, '0')}:00Z`;
const OWN = { viewerDidAuthor: true };
let ids = 100;
const judge = (sha, minute, { findings = [], ...result } = {}) => ({ id: ids++, body: commentBody({ result: 'PASS', tier: 2, ...result }, sha, reportWith(result.result === 'FAIL' ? [FINDING] : findings)), createdAt: at(minute), ...OWN });
const RULED = { findings: [WITHDRAWN] };
const FAIL = { result: 'FAIL', blocking: 1 };
const UNPROVEN = { result: 'UNPROVEN', missing: 'a phone' };
const userOk = (sha, minute) => ({ body: ownerOkBody(sha, 'yes'), createdAt: at(minute), ...OWN });

// GitHub's GraphQL answer has only the newest status per context of a commit; its REST list has them all.
function newestStatuses(comments, prUrl) {
  const all = comments.map(c => statusOf(c, prUrl)).filter(Boolean).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return statusLines([...new Map(all.map(s => [`${s.sha} ${s.context}`, s])).values()]);
}

const POLICY = /^repos\/([\w.-]+\/[\w.-]+)\/contents\/\.github\/(risk-paths|bstack-exposure)\.txt\?ref=(.+)$/;
const notFound = () => { throw new Error('gh: Not Found (HTTP 404)'); };

// policy: { 'o/r': { exposure, riskPaths } }, a value that is a function throws.
function github({ policy = {}, diff = DATA_DIFF, comments = [], commits = [FIRST, EARLIER, HEAD], pr = {}, failCommits = false, failHistory = false, diffs = {}, statuses = comments, raw = [] } = {}) {
  const calls = [];
  const deps = {
    git: () => { throw new Error('no git'); },
    readFile: () => null,
    postComment: () => {},
    gh: (_cwd, args) => {
      calls.push(args);
      if (/\/statuses\/[0-9a-f]{40}$/.test(args[1])) return '{}';
      if (args[1] === 'view') return JSON.stringify({ number: 5, url: 'https://github.com/o/r/pull/5', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments, ...pr });
      if (args[1] === 'diff') return diff;
      const comment = commentAt([...comments, ...statuses], args);
      if (comment) return comment;
      if (args[1] === 'graphql') return [newestStatuses(statuses, pr.url ?? 'https://github.com/o/r/pull/5'), statusLines(raw)].join('\n');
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
        return statusLines(statuses.map(c => statusOf(c, pr.url ?? 'https://github.com/o/r/pull/5')).filter(s => s?.sha === history));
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

const merge = (g, at) => gateAnswer(g.deps, at);
const internal = { 'o/r': { exposure: 'internal\n' } };
const mergeIn = (opts, command) => {
  const [external, inInternal] = [{}, internal].map(policy => merge(github({ policy, ...opts }), command));
  assert.equal(inInternal?.replace(/ It does not take the fast lane: tier 2: .*?(?= Run the bstack:judge)/, '') ?? null, external);
  return external;
};
const NOT_TIER_2 = /Tier 2.*the verdict for aaaaaaa did not judge it at tier 2.*Run bstack:judge/;
const OPEN_FAIL = sha => new RegExp(`The verdict for ${sha.slice(0, 7)} is FAIL, and it stays open`);

test('tier 2 merges with a result for the head that judged it at tier 2, and with no other', () => {
  assert.equal(mergeIn({ comments: [judge(HEAD, 1)] }), null);
  assert.match(mergeIn({ comments: [] }) ?? '', /no verdict for head aaaaaaa/);
  assert.match(mergeIn({ comments: [judge(EARLIER, 1)] }) ?? '', /no verdict for head aaaaaaa/);
  for (const tier of [1, undefined]) assert.match(mergeIn({ comments: [judge(HEAD, 1, { tier })] }) ?? '', NOT_TIER_2, String(tier));
});

test('#900: a FAIL on the same PR diff stays open after an UNPROVEN, whatever the owner said, until a later judge passes it and names its finding', () => {
  const mergedMain = [FIRST, EARLIER, [HEAD, EARLIER, MAIN_TIP]];
  const cases = { 'on the same commit': [HEAD], 'after a merge of main': [EARLIER, mergedMain], 'after an empty commit': [EARLIER] };
  for (const [name, [failed, commits]] of Object.entries(cases)) {
    for (const diff of [DATA_DIFF, CODE_DIFF]) {
      const gate = (...later) => merge(github({ diff, ...(commits ? { commits } : {}), comments: [judge(failed, 1, FAIL), judge(HEAD, 2, UNPROVEN), ...later] }));
      assert.match(gate() ?? '', OPEN_FAIL(failed), name);
      assert.match(gate(userOk(HEAD, 3)) ?? '', OPEN_FAIL(failed), `${name}, with the owner's yes`);
      assert.match(gate(judge(HEAD, 3)) ?? '', OPEN_FAIL(failed), `${name}, then a PASS that names no finding`);
      assert.equal(gate(judge(HEAD, 3, RULED)), null, `${name}, then a PASS that names it`);
    }
  }
  const changed = { [EARLIER]: CODE_DIFF };
  assert.match(merge(github({ diffs: changed, comments: [judge(EARLIER, 1, FAIL), judge(HEAD, 2, UNPROVEN)] })) ?? '', /latest verdict for aaaaaaa is UNPROVEN/);
  assert.equal(merge(github({ diffs: changed, comments: [judge(EARLIER, 1, FAIL), judge(HEAD, 2)] })), null);
});

test('#900: a FAIL given after a PASS of the same PR diff is open, on whichever commit it was given', () => {
  assert.match(merge(github({ comments: [judge(HEAD, 1), judge(EARLIER, 2, FAIL)] })) ?? '', OPEN_FAIL(EARLIER));
  assert.match(merge(github({ comments: [judge(HEAD, 1, FAIL), judge(EARLIER, 2)] })) ?? '', OPEN_FAIL(HEAD));
});

test('#900: a FAIL whose status GitHub refused blocks from its comment alone; a PASS without its status counts for nothing', () => {
  const only = (comments, statuses) => merge(github({ comments, statuses }));
  assert.match(only([judge(HEAD, 1, FAIL)], []) ?? '', OPEN_FAIL(HEAD));
  const pass = judge(HEAD, 1);
  assert.match(only([pass, judge(HEAD, 2, FAIL)], [pass]) ?? '', OPEN_FAIL(HEAD));
  assert.match(only([pass], []) ?? '', /no verdict for head aaaaaaa/);
});

// Statuses as bstack wrote them before one judge gave the whole result, and later ones that name their judge.
test('#900: old statuses are read as the one result they stand for', () => {
  const old = (context, description, minute = 1, sha = HEAD) => ({ sha, context: `bstack/${context}`, description: `${description} pr=5`, targetUrl: 'https://github.com/o/r/pull/5', createdAt: at(minute) });
  const gate = (diff, ...onHead) => merge(github({ diff, raw: onHead }));
  const [pass, clean] = [old('verdict', 'PASS'), old('interrogate', 'confirmed=2 blocking=0', 2)];
  assert.equal(gate(CODE_DIFF, pass), null);
  assert.equal(gate(DATA_DIFF, pass, clean), null);
  assert.match(gate(DATA_DIFF, pass) ?? '', NOT_TIER_2);
  assert.match(gate(DATA_DIFF, clean) ?? '', /no verdict for head/);
  for (const found of ['confirmed=2 blocking=1', 'confirmed=1']) assert.match(gate(CODE_DIFF, pass, old('interrogate', found, 2)) ?? '', OPEN_FAIL(HEAD), found);
  assert.match(gate(CODE_DIFF, old('verdict', 'FAIL')) ?? '', OPEN_FAIL(HEAD));
  assert.match(gate(CODE_DIFF, old('verdict', 'UNPROVEN missing=a phone')) ?? '', /UNPROVEN.*a phone/);
  assert.match(gate(CODE_DIFF, old('verdict', `PASS carried-from=${EARLIER}`)) ?? '', /no verdict for head/);
  const signed = { ...old('judge', 'PASS tier=2'), description: 'PASS tier=2 pr=5 by=claude-code/claude-opus-5-5/a1' };
  assert.equal(gate(DATA_DIFF, signed), null);
  const late = { ...old('judge', '', 9), description: `at=${at(1)} PASS tier=2 pr=5 by=claude-code/?/a1` };
  assert.match(merge(github({ comments: [judge(EARLIER, 5, FAIL)], raw: [late] })) ?? '', OPEN_FAIL(EARLIER), 'a PASS posted late does not clear a FAIL judged after it');
});

test('#197: internal exposure lowers a tier 2 PR without schema or deletions to tier 1: a verdict is enough', () => {
  const comments = [judge(HEAD, 1, { tier: 1 })];
  for (const value of ['', 'external\n', 'Internal\n', 'internal junk\n', 'internal # note\n', 'internal\ninternal\n', 'internal\nexternal\n', 'internally\n']) {
    assert.match(merge(github({ diff: WRITE_DIFF, policy: { 'o/r': { exposure: value } }, comments })) ?? '', NOT_TIER_2, JSON.stringify(value));
  }
  for (const value of ['internal', '  internal  \r\n', '# exposure of this repo\n\ninternal\n']) {
    assert.equal(merge(github({ diff: WRITE_DIFF, policy: { 'o/r': { exposure: value } }, comments })), null, JSON.stringify(value));
    assert.match(merge(github({ diff: WRITE_DIFF, policy: { 'o/r': { exposure: value } }, comments: [] })) ?? '', /Tier 1: no verdict/, JSON.stringify(value));
    assert.match(merge(github({ policy: { 'o/r': { exposure: value } }, comments })) ?? '', NOT_TIER_2, JSON.stringify(value));
  }
});

test('a missing exposure file is external and an unreadable one fails closed', () => {
  assert.match(merge(github({ diff: WRITE_DIFF, comments: [judge(HEAD, 1, { tier: 1 })] })) ?? '', NOT_TIER_2);
  const unreadable = { 'o/r': { exposure: () => { throw new Error('gh: Server Error (HTTP 502)'); } } };
  for (const diff of [DATA_DIFF, WRITE_DIFF]) {
    assert.match(merge(github({ diff, policy: unreadable, comments: [judge(HEAD, 1)] })) ?? '', /could not read \.github\/bstack-exposure\.txt from main in o\/r/);
  }
});

test('#197: the exposure is read only for a PR that is tier 2 as external', () => {
  const unreadable = { 'o/r': { exposure: () => { throw new Error('gh: Server Error (HTTP 502)'); } } };
  const g = github({ diff: CODE_DIFF, policy: unreadable, comments: [judge(HEAD, 1, { tier: 1 })] });
  assert.equal(merge(g), null);
  assert.ok(!g.calls.some(a => /bstack-exposure/.test(String(a.at(-1)))), JSON.stringify(g.calls));
});

test('#197: a path listed in risk-paths.txt still needs a clean result for the head, in both exposures', () => {
  for (const exposure of [undefined, 'internal\n']) {
    for (const [diff, riskPaths] of [[DATA_DIFF, 'app/db.py\n'], [WRITE_DIFF, 'app/*.py\n'], [CODE_DIFF, 'app/**\n']]) {
      const policy = { 'o/r': { exposure, riskPaths } };
      assert.match(merge(github({ diff, policy, comments: [judge(EARLIER, 1)] })) ?? '', /no verdict for head aaaaaaa/);
      assert.match(merge(github({ diff, policy, comments: [judge(HEAD, 1, { tier: 1 })] })) ?? '', NOT_TIER_2);
      assert.match(merge(github({ diff, policy, comments: [judge(HEAD, 1, FAIL)] })) ?? '', OPEN_FAIL(HEAD));
      assert.equal(merge(github({ diff, policy, comments: [judge(HEAD, 1)] })), null);
    }
  }
});

test('an exposure file only on the PR head is never read: the base decides', () => {
  const g = github({ diff: EXPOSURE_ON_HEAD + WRITE_DIFF, comments: [judge(HEAD, 2), userOk(HEAD, 4)] });
  assert.equal(merge(g), null);
  const reads = g.calls.map(a => String(a.at(-1))).filter(e => /bstack-exposure/.test(e));
  assert.ok(reads.length > 0 && reads.every(e => e.endsWith('?ref=main')), reads.join('\n'));
  assert.ok(!g.calls.some(a => a[1] !== 'graphql' && !a.some(x => /\/statuses[?/]/.test(x)) && a.some(x => String(x).includes(HEAD))), JSON.stringify(g.calls));
});

test('a PR that changes a policy file needs a judge of the head and the owner OK for the head', () => {
  for (const diff of [EXPOSURE_ON_HEAD, RISK_PATHS_CHANGED]) {
    for (const policy of [{}, internal]) {
      const clean = [judge(HEAD, 1)];
      assert.match(merge(github({ policy, diff, comments: [judge(EARLIER, 1), userOk(HEAD, 3)] })) ?? '', /no verdict for head aaaaaaa/);
      assert.match(merge(github({ policy, diff, comments: clean })) ?? '', /land\.mjs --owner-said/);
      assert.match(merge(github({ policy, diff, comments: [...clean, userOk(EARLIER, 3)] })) ?? '', /land\.mjs --owner-said/);
      assert.equal(merge(github({ policy, diff, comments: [...clean, userOk(HEAD, 3)] })), null);
    }
  }
});

// #881: the owner is asked only when a judge of the head says a policy change loosens a check, or does not say.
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
  const mergeIn = [FIRST, [EARLIER, FIRST], [HEAD, EARLIER, MAIN_TIP]];
  for (const loosens of ['yes', undefined]) {
    assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(HEAD, 1, { ...UNPROVEN, loosens }), later] })) ?? '', NEEDS_OK, 'another judge on the same commit');
    assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, commits: mergeIn, comments: [judge(EARLIER, 1, { loosens }), later] })) ?? '', NEEDS_OK, 'after a merge of main');
    assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(EARLIER, 1, { loosens }), later] })) ?? '', NEEDS_OK, 'after an empty commit');
    const fixed = github({ diff: EXPOSURE_ON_HEAD, diffs: { [EARLIER]: RISK_PATHS_CHANGED }, comments: [judge(EARLIER, 1, { loosens }), later] });
    assert.equal(merge(fixed), null, 'a commit that changes the PR diff gets a fresh answer');
  }
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, failHistory: true, comments: [later] })) ?? '', /could not read the verdict statuses.*fails closed/);
});

test('#917: the gate takes a yes for a loosened check only when a judge had passed the change as looser before it', () => {
  const gate = (...comments) => merge(github({ diff: EXPOSURE_ON_HEAD, comments }));
  const [unproven, looser] = [judge(HEAD, 1, { ...UNPROVEN, loosens: 'no' }), judge(HEAD, 3, { loosens: 'yes' })];
  for (const loosens of ['no', 'yes', undefined]) assert.equal(gate(judge(HEAD, 1, { ...UNPROVEN, loosens }), userOk(HEAD, 2)), null, 'a yes to the unproven change merges it');
  assert.match(gate(unproven, userOk(HEAD, 2), looser) ?? '', /a judge says it loosens a check.*land\.mjs --owner-said/);
  assert.equal(gate(unproven, userOk(HEAD, 2), looser, userOk(HEAD, 4)), null);
  assert.equal(gate(looser, userOk(HEAD, 4), judge(HEAD, 5, { loosens: 'yes' })), null);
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
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(HEAD, 1, { ...no, ...UNPROVEN })] })) ?? '', /UNPROVEN.*a phone.*land\.mjs --owner-said/);
  assert.match(merge(github({ diff: EXPOSURE_ON_HEAD, comments: [judge(HEAD, 1, { ...no, ...FAIL })] })) ?? '', /is FAIL/);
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
  const comments = [judge(HEAD, 2, { tier: 1 })];
  const other = github({ diff: WRITE_DIFF, policy: internal, pr, comments });
  assert.match(merge(other, { pr: 7, repo: 'x/y' }) ?? '', NOT_TIER_2);
  assert.ok(other.calls.some(a => a.at(-1) === 'repos/x/y/contents/.github/bstack-exposure.txt?ref=release%2F1.0'), JSON.stringify(other.calls));
  assert.ok(!other.calls.some(a => String(a.at(-1)).startsWith('repos/o/r/')), JSON.stringify(other.calls));
  assert.equal(merge(github({ diff: WRITE_DIFF, policy: { 'x/y': { exposure: 'internal' } }, pr, comments }), { pr: 7, repo: 'x/y' }), null);
});

test('exposureOf reads exactly one internal line, everything else is external', () => {
  assert.equal(exposureOf('internal\n'), 'internal');
  assert.equal(exposureOf('# note\n\n internal \n'), 'internal');
  for (const v of [undefined, '', 'external', 'internal x', 'internal\ninternal', 'INTERNAL']) assert.equal(exposureOf(v), 'external', String(v));
});

test('gatePlan asks tier 2 for a judge at tier 2, and a policy change also for the owner', () => {
  const plain = gatePlan(DATA_DIFF, 2);
  assert.deepEqual([plain.riskPath, plain.steps.length], [false, 2]);
  assert.match(plain.steps[1], /^judge verdict for the head that judged it at tier 2/);
  assert.deepEqual(gatePlan(DATA_DIFF, 2, { extraPaths: ['app/**'] }), { ...plain, riskPath: true });
  for (const diff of [EXPOSURE_ON_HEAD, RISK_PATHS_CHANGED]) {
    const policy = gatePlan(diff, 2);
    assert.deepEqual([policy.riskPath, policy.policyChange], [true, true]);
    assert.deepEqual(policy.steps, [...plain.steps, 'the owner\'s OK, recorded with land.mjs --owner-said "<their words>", unless the judge says the change loosens no check']);
  }
  const decides = gatePlan(JUDGE_DIFF + EXPOSURE_ON_HEAD, 2);
  assert.deepEqual([decides.riskPath, decides.alwaysLooser, decides.steps.at(-1)], [true, true, 'the owner\'s OK, recorded with land.mjs --owner-said "<their words>"']);
  assert.deepEqual(gatePlan(DATA_DIFF, 1, { extraPaths: ['app/**'] }), { riskPath: false, policyChange: false, alwaysLooser: false, steps: ['checks green', 'judge verdict for the head'] });
  assert.deepEqual(gatePlan('', 0), { riskPath: false, policyChange: false, alwaysLooser: false, steps: [] });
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
    fs.writeFileSync(path.join(repo, 'app', 'notify.py'), 'conn.execute("UPDATE rows SET a = 1")\n');
    const external = cli();
    assert.deepEqual([external.exposure, external.tier, external.steps.length, external.fastLane], ['external', 2, 2, false]);
    git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(repo, '.github'));
    fs.writeFileSync(path.join(repo, '.github', 'bstack-exposure.txt'), 'internal\n');
    git('add', '.github');
    git('commit', '-q', '-m', 'internal');
    git('checkout', '-q', 'feat');
    git('merge', '-q', 'main');
    const plain = cli();
    assert.deepEqual(plain, { tier: 1, reasons: [], exposure: 'internal', steps: ['checks green', 'no verdict: the batch judges it after the merge into the default branch'], fastLane: true, notFastLane: null });
    fs.writeFileSync(path.join(repo, 'app', 'auth.py'), 'x = 1\n');
    git('add', '.');
    const auth = cli();
    assert.deepEqual([auth.tier, auth.fastLane, auth.notFastLane], [2, false, 'tier 2: auth or secrets code: app/auth.py']);
    git('rm', '-q', '-f', 'app/auth.py');
    fs.writeFileSync(path.join(repo, 'app', 'notify.py'), 'conn.execute("DELETE FROM orders")\n');
    assert.equal(cli().tier, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
