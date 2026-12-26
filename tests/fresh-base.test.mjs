// #349, #901: the base branch is merged in only when it changed something that matters for the PR, a verdict follows a merge-in
// that leaves the PR diff unchanged, and merges run one at a time per repo.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decide } from '../plugins/bstack/scripts/guard.mjs';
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

const merge = (g, n = 5) => decide({ tool_name: 'Bash', tool_input: { command: `gh pr merge ${n} --squash --delete-branch` }, cwd: '/repo' }, g.deps);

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
  assert.equal(merge(g, 5), null, 'the holder retrying its own merge keeps the lock');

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

const twoReady = lock => github({
  prs: {
    5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), comments: [verdict()] },
    7: { head: PR_COMMIT, commits: [commit(PR_COMMIT, BASE_OLD)], comments: [verdict(PR_COMMIT)] },
  },
  diffs: { [JUDGED]: JUDGED_DIFF, [PR_COMMIT]: JUDGED_DIFF },
  lock,
});
const LOCK_HELD = /^Another merge in o\/r holds the merge lock \(https:\/\/github\.com\/o\/r\/pull\/5,/;
const MERGE_5 = 'gh pr merge 5 --squash --delete-branch';

test('#351: a line refused for another command gives back the merge lock it took', () => {
  for (const refused of ['git push origin main', 'gh pr merge 7 --squash --delete-branch']) {
    const g = twoReady(mergeLock(lockDir()));
    assert.ok(decide({ tool_name: 'Bash', tool_input: { command: `${MERGE_5} && ${refused}` }, cwd: '/repo' }, g.deps), refused);
    assert.equal(merge(g, 7), null, refused);
  }
});

test('#351: a guard that crashes on a later command of the line gives back the merge lock too', () => {
  const lock = mergeLock(lockDir());
  let taken = false;
  const g = twoReady({ ...lock, take: (...merge) => { taken = true; return lock.take(...merge); } });
  const env = new Proxy({}, { ownKeys: () => { if (taken) throw new Error('env gone'); return []; } });
  g.deps.host = { platform: 'linux', env, tmpdir: () => '/tmp' };
  assert.throws(() => decide({ tool_name: 'Bash', tool_input: { command: `${MERGE_5} && cargo build` }, cwd: '/repo' }, g.deps), /env gone/);
  delete g.deps.host;
  assert.equal(merge(g, 7), null);
});

// The payloads Claude Code 2.1.347 sends: a command that exits non-zero fires PostToolUseFailure, and one
// that moved to the background, asked for or on its timeout, fires PostToolUse while it still runs.
const CALL = 'toolu_01';
const FAILED = { hook_event_name: 'PostToolUseFailure', tool_use_id: CALL, error: 'Exit code 1', is_interrupt: false };
const ENDED = { hook_event_name: 'PostToolUse', tool_use_id: CALL, tool_response: { stdout: '', stderr: '', interrupted: false } };
const IN_BACKGROUND = { ...ENDED, tool_response: { ...ENDED.tool_response, backgroundTaskId: 'b1' } };
const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const { hooks: HOOKS } = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8'));

// One shell call on its own home: the guard lets it through, then the hooks of hooks.json get the payload.
function shellCall(command, payload, tool = 'Bash') {
  const home = lockDir();
  const g = twoReady(mergeLock(path.join(home, '.claude', 'bstack', 'merge-locks')));
  assert.equal(decide({ tool_name: tool, tool_input: { command }, cwd: '/repo', tool_use_id: CALL }, g.deps), null, command);
  assert.match(merge(g, 7), LOCK_HELD, 'another PR waits while the call runs');
  const hooks = (HOOKS[payload.hook_event_name] ?? []).filter(group => new RegExp(`^(?:${group.matcher})$`).test(tool)).flatMap(group => group.hooks);
  for (const hook of hooks) {
    const args = hook.args.map(a => a.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN));
    const res = spawnSync(process.execPath, args, { input: JSON.stringify({ tool_name: tool, ...payload }), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.equal(res.status, 0, res.stderr);
  }
  return g;
}

test('#351: a merge call that failed or ended frees the lock through the post hooks', () => {
  for (const payload of [FAILED, ENDED]) assert.equal(merge(shellCall(MERGE_5, payload), 7), null, payload.hook_event_name);
});

test('#351: the lock stays while the merge may still run: another call ended, or this one runs in the background', () => {
  for (const [command, payload] of [
    [MERGE_5, { ...FAILED, tool_use_id: 'toolu_02' }],
    [MERGE_5, { ...ENDED, tool_use_id: undefined }],
    [MERGE_5, IN_BACKGROUND],
    [`${MERGE_5} &`, ENDED],
    [`(${MERGE_5}) & echo started`, ENDED],
  ]) {
    assert.match(merge(shellCall(command, payload), 7), LOCK_HELD, `${command} ${JSON.stringify(payload)}`);
  }
});
test('#351: a second call for the same PR ends without freeing the lock of the first, whichever ends first', () => {
  const lock = mergeLock(lockDir());
  const g = twoReady(lock);
  const ask = (command, id) => decide({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo', tool_use_id: id }, g.deps);
  assert.equal(ask(MERGE_5, 'A'), null);
  assert.ok(ask(`${MERGE_5} && git push origin main`, 'B'));
  assert.match(merge(g, 7), LOCK_HELD, 'B was refused, A still merges');
  assert.equal(ask(MERGE_5, 'C'), null);
  assert.equal(ask(MERGE_5, 'D'), null);
  lock.releaseCall('A');
  assert.match(merge(g, 7), LOCK_HELD, 'C and D still merge');
  lock.releaseCall('D');
  assert.match(merge(g, 7), LOCK_HELD, 'C still merges');
  lock.releaseCall('C');
  assert.equal(merge(g, 7), null);
});

test('#351: calls on one lock at the same moment each leave it, and none is lost', async () => {
  const dir = lockDir();
  const script = `import { mergeLock } from ${JSON.stringify(new URL('../plugins/bstack/scripts/lib/merge-lock.mjs', import.meta.url).href)};
    const lock = mergeLock(${JSON.stringify(dir)});
    for (let i = 0; i < 150; i++) {
      const call = process.pid + '-' + i;
      while (!lock.take('o/r', { pr: 'p5', head: 'h', call }, () => false).held);
      if (lock.take('o/r', { pr: 'p7', head: 'h' }, () => false).held) throw new Error('another PR got in');
      lock.releaseCall(call);
    }`;
  const results = await Promise.all(Array.from({ length: 4 }, () => new Promise(done => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 60000 }, (error, _out, stderr) => done(error ? stderr || String(error) : ''));
  })));
  assert.deepEqual(results, ['', '', '', '']);
  assert.deepEqual(fs.readdirSync(dir), ['repos']);
});

test('#495: a call frees its lock when the folder listing misses it, as it can while another call replaces the record', t => {
  const lock = mergeLock(lockDir());
  for (const call of ['A', 'B']) assert.ok(lock.take('o/r', { pr: 'p5', head: 'h', call }, () => false).held);
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (...args) => list(...args).filter(name => name !== 'o_r.lock'));
  lock.releaseCall('A');
  assert.equal(lock.take('o/r', { pr: 'p7', head: 'h' }, () => false).busy?.pr, 'p5', 'B still merges');
  lock.releaseCall('B');
  assert.ok(lock.take('o/r', { pr: 'p7', head: 'h' }, () => false).held);
});

test('#495: a call frees a lock that a version without repos/ took', () => {
  const dir = lockDir();
  fs.writeFileSync(path.join(dir, 'o_r.lock'), JSON.stringify({ repo: 'o/r', pr: 'p5', head: 'h', call: 'A', at: Date.now(), token: 't' }));
  mergeLock(dir).releaseCall('A');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('#351: text that only looks like a background merge does not keep a failed one locked, and a real one after a line break does', () => {
  for (const command of [
    `${MERGE_5} --subject "feat: search & filter"`,
    `${MERGE_5} --body 'Q & A, setsid and Start-Job'`,
    `${MERGE_5} --body-file - <<'EOF'\nQ & A\nEOF`,
  ]) assert.equal(merge(shellCall(command, FAILED), 7), null, command);
  for (const command of [`${MERGE_5} \\\n&`, `{ ${MERGE_5}; } &`, `bash -c '${MERGE_5} &'`, `bash -c '${MERGE_5}' &`, `coproc { ${MERGE_5}; }`]) {
    assert.match(merge(shellCall(command, ENDED), 7), LOCK_HELD, command);
  }
});
test('#351: an & in a heredoc body, a comment or a closed descriptor is no background merge', () => {
  for (const command of [
    `${MERGE_5} --body "$(cat <<'EOF'\nSearch & filter (a) "b"\nEOF\n)"`,
    `${MERGE_5} --body "$(cat <<EOF\nSearch & filter\nEOF\n)" --subject "a & b"`,
    `${MERGE_5} <&-`,
  ]) assert.equal(merge(shellCall(command, FAILED), 7), null, command);
  assert.equal(merge(shellCall(`# squash & delete\n${MERGE_5} # a & b`, FAILED), 7), null, 'a comment');
  assert.match(merge(shellCall(`echo "$(cat <<'EOF'\na\nEOF\n)"; ${MERGE_5} &`, ENDED), 7), LOCK_HELD, 'the line after the heredoc is still read');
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

test('#349: an agent cannot write or remove a merge lock', () => {
  const lockFile = path.join(os.homedir(), '.claude', 'bstack', 'merge-locks', 'o_r.lock');
  for (const command of [`rm -f "${lockFile}"`, `echo {} > "${lockFile}"`]) {
    assert.match(decide({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo' }, {}) ?? '', /merge locks are taken and freed only by the bstack guard/, command);
  }
  assert.match(decide({ tool_name: 'Write', tool_input: { file_path: lockFile, content: '{}' }, cwd: '/repo' }, {}) ?? '', /merge locks/);
  assert.equal(decide({ tool_name: 'Bash', tool_input: { command: `cat "${lockFile}"` }, cwd: '/repo' }, {}), null);
});
