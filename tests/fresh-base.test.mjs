// #349, #901: the base branch is merged in only when it changed something that matters for the PR, a verdict follows a merge-in
// that leaves the PR diff unchanged, and merges run one at a time per repo.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { mergeCheck } from '../plugins/bstack/scripts/lib/merge-gate.mjs';
import { LOCK_TTL_MS, mergeLock } from '../plugins/bstack/scripts/lib/merge-lock.mjs';
import { whyMergeBase } from '../plugins/bstack/scripts/lib/carry.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, isAccountRead, isBaseRead, isStatusRead, resultStatuses } from './github-statuses.mjs';

const sha = c => c.repeat(40);
const [BASE_OLD, PR_COMMIT, JUDGED, MAIN_TIP, MERGE, FIX, MAIN_TIP2] = ['0', '1', '2', '4', '5', '3', '7'].map(sha);
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];

const code = ({ pre, post, at, added = 'x = 1' }) => [
  'diff --git a/src/assets.rs b/src/assets.rs', `index ${pre}..${post} 100644`, '--- a/src/assets.rs', '+++ b/src/assets.rs',
  `@@ -${at},3 +${at},4 @@`, ' a', ' b', `+${added}`, ' c',
].join('\n') + '\n';
const JUDGED_DIFF = code({ pre: '1111111', post: '2222222', at: 10 });
const MERGED_DIFF = code({ pre: '5555555', post: '6666666', at: 40 });
const CHANGED_DIFF = code({ pre: '5555555', post: '6666666', at: 40, added: 'x = 2' });

const commit = (s, ...parents) => ({ sha: s, parents });
const MERGED_IN = [commit(PR_COMMIT, BASE_OLD), commit(JUDGED, PR_COMMIT), commit(MERGE, JUDGED, MAIN_TIP)];
const FIXED_AFTER = [...MERGED_IN, commit(FIX, MERGE)];
const SAME_FILE = 'src/assets.rs';
const verdict = (at = JUDGED) => ({ body: commentBody({ result: 'PASS', tier: 1 }, at, 'report'), createdAt: '2026-12-07T10:00:00Z' });

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
const lockDir = () => { const dir = tempFolder('bstack-merge-lock-test-'); tempDirs.push(dir); return dir; };

// GitHub for repo o/r: PRs by number, each { head, commits, main, rollup, comments }, main the files that main changed since the
// PR left it, absent when the head has the tip of main; and the diffs per commit.
function github({ prs, diffs = {}, lock = mergeLock(lockDir()), state = {} }) {
  const calls = [];
  const view = n => ({ number: n, url: `https://github.com/o/r/pull/${n}`, headRefOid: prs[n].head, baseRefName: 'main', state: state[n] ?? 'OPEN', statusCheckRollup: prs[n].rollup ?? GREEN, comments: prs[n].comments ?? [] });
  const byHead = h => Object.keys(prs).find(n => prs[n].head === h);
  const deps = {
    mergeLock: lock,
    git: () => { throw new Error('no git'); },
    readFile: () => null,
    postComment: () => {},
    gh: (_cwd, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'pr' && args[1] === 'view') {
        const n = Number(/pull\/(\d+)$/.exec(args[2])?.[1] ?? args[2]);
        return JSON.stringify(view(n));
      }
      if (args[0] === 'pr' && args[1] === 'diff') return diffs[prs[/pull\/(\d+)$/.exec(args[2])[1]].head];
      if (args[0] !== 'api') throw new Error(`unexpected gh ${args.join(' ')}`);
      if (isAccountRead(args)) return ACCOUNT;
      if (isBaseRead(args)) {
        const { main } = prs[byHead(/\/compare\/([0-9a-f]{40})\.\.\.main$/.exec(args[1])[1])];
        return JSON.stringify({ ahead: main ? 1 : 0, paths: main ?? [] });
      }
      if (isStatusRead(args)) return Object.keys(prs).filter(n => args[1] !== 'graphql' || args.includes(`number=${n}`)).map(n => resultStatuses(prs[n].comments, `https://github.com/o/r/pull/${n}`, args)).join('\n');
      const endpoint = args.find(a => a.startsWith('repos/'));
      if (endpoint === 'repos/o/r') return 'o/r';
      if (/\/contents\/\.github\//.test(endpoint)) throw new Error('gh: Not Found (HTTP 404)');
      if (/^repos\/o\/r\/statuses\//.test(endpoint)) return '{}';
      const commits = /\/pulls\/(\d+)\/commits/.exec(endpoint);
      if (commits) return prs[commits[1]].commits.map(c => [c.sha, ...c.parents].join(' ')).join('\n');
      const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(endpoint);
      if (compared) return diffs[compared[1]];
      throw new Error(`gh: Not Found (HTTP 404): ${endpoint}`);
    },
  };
  return { deps, calls };
}

const merge = (g, n = 5) => mergeCheck({ pr: n, repo: 'o/r', cwd: '/repo' }, g.deps);

const PR_FILES = ['src/assets.rs', 'src/old.rs'];
const MERGED_FIRST = [
  ['a file the PR also changes', ['docs/x.md', SAME_FILE], /it changed src\/assets\.rs, which the PR also changes/],
  ['a lockfile', ['Cargo.lock'], /it changed Cargo\.lock, a lockfile or manifest/],
  ['a manifest in a folder', ['web/package.json'], /it changed web\/package\.json, a lockfile or manifest/],
  ['a file list that may be cut off', Array.from({ length: 300 }, (_, i) => `docs/${i}.md`), /300 files or more/],
];

test('#901: main is merged in first when it changed a file of the PR, a lockfile or a manifest, or its file list may be cut off', () => {
  for (const [name, main, why] of MERGED_FIRST) {
    const g = github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), main, comments: [verdict()] } }, diffs: { [JUDGED]: JUDGED_DIFF } });
    const reason = merge(g) ?? '';
    assert.match(reason, /^Head 2222222 lacks 1 commit of main, and main has to be merged in first/, name);
    assert.match(reason, why, name);
    assert.match(reason, /git fetch origin main, merge origin\/main into the branch, push.*The verdict carries when the PR diff stays the same/);
  }
});

test('#901: main is not merged in for a change of other files, and the head merges as it was judged', () => {
  const g = github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), main: ['src/other.rs', 'docs/x.md', 'db/migrations/2.sql'], comments: [verdict()] } }, diffs: { [JUDGED]: JUDGED_DIFF } });
  assert.equal(merge(g), null);
});

test('#901: main is merged in when it and the PR both change a migration, and not when one of them does', () => {
  assert.match(whyMergeBase(['db/migrations/2.sql'], ['db/migrations/1.sql']), /it changed db\/migrations\/1\.sql, and the PR also has a migration/);
  assert.equal(whyMergeBase(['db/migrations/2.sql'], ['src/a.rs']), null);
  assert.equal(whyMergeBase(PR_FILES, ['db/migrations/1.sql']), null);
  assert.match(whyMergeBase(PR_FILES, ['src/old.rs']), /src\/old\.rs, which the PR also changes/, 'the old name of a renamed file counts');
});

test('#901: a documents-only PR never needs main merged in, and nothing of main is read for it', () => {
  const docs = 'diff --git a/README.md b/README.md\nindex 1111111..2222222 100644\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n a\n+b\n';
  const g = github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), main: ['README.md', 'package.json'] } }, diffs: { [JUDGED]: docs } });
  assert.equal(merge(g), null);
  assert.ok(!g.calls.some(c => c.includes('/compare/')), g.calls.join('\n'));
});

test('#349: a base read GitHub does not answer, or answers with something else, keeps the gate closed', () => {
  const read = answer => {
    const g = github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), comments: [verdict()] } }, diffs: { [JUDGED]: JUDGED_DIFF } });
    const gh = g.deps.gh;
    g.deps.gh = (cwd, args) => (isBaseRead(args) ? answer() : gh(cwd, args));
    return merge(g) ?? '';
  };
  assert.match(read(() => { throw new Error('HTTP 502: bad gateway'); }), /could not read what main changed that 2222222 lacks \(HTTP 502: bad gateway\).*fails closed/);
  for (const answer of ['{}', '{"ahead":1}', 'null', '']) assert.match(read(() => answer), /could not read what main changed that 2222222 lacks.*fails closed/, answer);
});

test('#901: a verdict follows a merge of main that left the PR diff unchanged, also where main changed the same file, and the checks run on the new head', () => {
  const merged = rollup => merge(github({ prs: { 5: { head: MERGE, commits: MERGED_IN, comments: [verdict()], rollup } }, diffs: { [JUDGED]: JUDGED_DIFF, [MERGE]: MERGED_DIFF } }));
  assert.equal(merged(GREEN), null);
  assert.match(merged([]) ?? '', /CI is not green on 5555555/);
});

test('#349: a head with a new commit that is not a merge of the base needs a fresh judge', () => {
  const gate = at => merge(github({ prs: { 5: { head: FIX, commits: FIXED_AFTER, comments: [verdict(at)] } }, diffs: { [JUDGED]: JUDGED_DIFF, [FIX]: CHANGED_DIFF } }));
  assert.match(gate(JUDGED), /no verdict for head 3333333.*not only merges of main.*Run the bstack:judge agent/s);
  assert.equal(gate(FIX), null);
});

test('#349: two lanes merging at once: the second waits, then is refused until it has the first one\'s merge', () => {
  const lock = mergeLock(lockDir());
  const prs = {
    5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), comments: [verdict()] },
    6: { head: MAIN_TIP2, commits: [commit(MAIN_TIP2, BASE_OLD)], comments: [verdict(MAIN_TIP2)] },
    7: { head: PR_COMMIT, commits: [commit(PR_COMMIT, BASE_OLD)], comments: [verdict(PR_COMMIT)] },
  };
  const diffs = { [JUDGED]: JUDGED_DIFF, [MAIN_TIP2]: MERGED_DIFF, [PR_COMMIT]: JUDGED_DIFF };
  const state = {};
  const g = github({ prs, diffs, lock, state });
  assert.equal(merge(g, 5), null, 'the first lane passes and holds the lock while gh merges');
  const waiting = merge(g, 6);
  assert.match(waiting, /^Another merge in o\/r holds the merge lock \(https:\/\/github\.com\/o\/r\/pull\/5, head 2222222\)/);
  assert.match(waiting, /Wait a minute and retry\.$/);
  assert.match(merge(g, 5), /^Another merge/, 'a second merge of the same PR waits too');

  state[5] = 'MERGED';
  prs[6].main = [SAME_FILE];
  assert.match(merge(g, 6), /^Head 7777777 lacks 1 commit of main/, 'the first merge has ended, and it changed a file of the second PR');
  assert.equal(merge(g, 7), null, 'a refused merge gives the lock back');

  state[7] = 'MERGED';
  prs[6].main = null;
  assert.equal(merge(g, 6), null, 'with the base merged in, the second lane merges');
});

test('#349: a lock whose holder died frees itself after the timeout, and one GitHub cannot clear stays held', () => {
  let now = Date.parse('2026-12-07T12:00:00Z');
  const lock = mergeLock(lockDir(), () => now);
  assert.ok(lock.take('o/r', { pr: 'https://github.com/o/r/pull/5', head: JUDGED }, () => false).held);
  const unreadable = () => { throw new Error('HTTP 502'); };
  assert.equal(lock.take('o/r', { pr: 'https://github.com/o/r/pull/6', head: MERGE }, unreadable).busy.pr, 'https://github.com/o/r/pull/5');
  now += LOCK_TTL_MS + 1;
  const taken = lock.take('o/r', { pr: 'https://github.com/o/r/pull/6', head: MERGE }, unreadable);
  assert.equal(taken.held?.pr, 'https://github.com/o/r/pull/6');
  assert.ok(lock.take('o/other', { pr: 'https://github.com/o/other/pull/1', head: MERGE }, () => false).held, 'another repo has its own lock');
  lock.release('o/r', { token: 'not the holder' });
  assert.equal(lock.take('o/r', { pr: 'https://github.com/o/r/pull/8', head: MERGE }, () => false).busy.pr, 'https://github.com/o/r/pull/6');
  lock.release('o/r', taken.held);
  assert.ok(lock.take('o/r', { pr: 'https://github.com/o/r/pull/8', head: MERGE }, () => false).held);
});

test('#902: of merges that start at the same moment one runs at a time, also when each finds a lock whose PR is over', async () => {
  const dir = lockDir();
  const script = `import fs from 'node:fs';
    import { mergeLock } from ${JSON.stringify(new URL('../plugins/bstack/scripts/lib/merge-lock.mjs', import.meta.url).href)};
    const lock = mergeLock(${JSON.stringify(dir)});
    const merging = ${JSON.stringify(path.join(dir, 'merging'))};
    for (let i = 0; i < 100; i++) {
      let held;
      while (!(held = lock.take('o/r', { pr: 'p' + process.pid, head: 'h' }, holder => holder.pr === 'over').held));
      fs.mkdirSync(merging);
      fs.rmdirSync(merging);
      lock.release('o/r', held);
      if (i % 5 === 0) lock.take('o/r', { pr: 'over', head: 'h' }, () => false);
    }`;
  const results = await Promise.all(Array.from({ length: 4 }, () => new Promise(done => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 60000 }, (error, _out, stderr) => done(error ? stderr || String(error) : ''));
  })));
  assert.deepEqual(results, ['', '', '', '']);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name !== 'o_r.lock'), []);
});

test('#351: a takeover lock left by a crash, readable or not, is cleared after a few seconds', () => {
  for (const left of ['', JSON.stringify({ token: 'gone', at: 0 })]) {
    const dir = lockDir();
    const lock = mergeLock(dir);
    lock.take('o/r', { pr: 'p5', head: 'h' }, () => false);
    const takeover = path.join(dir, 'o_r.lock.takeover');
    fs.writeFileSync(takeover, left);
    fs.utimesSync(takeover, new Date(0), new Date(0));
    const script = `import { mergeLock } from ${JSON.stringify(new URL('../plugins/bstack/scripts/lib/merge-lock.mjs', import.meta.url).href)};
      process.exit(mergeLock(${JSON.stringify(dir)}).take('o/r', { pr: 'p7', head: 'h' }, () => true).held ? 0 : 3);`;
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 20000 }).status, 0, JSON.stringify(left));
  }
});

