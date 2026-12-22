// #349: a merge goes through only for a head that contains the tip of its base branch, a fast check
// stands in for the full list only on a head whose new commits are merges of the base, and merges run one
// at a time per repo. The real case: a PR checked and judged on a head without the PR merged just before
// it was merged as clean, and the base branch stopped compiling.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decide, mergeCheck } from '../plugins/bstack/scripts/guard.mjs';
import { checks } from '../plugins/bstack/scripts/checks.mjs';
import { LOCK_TTL_MS, mergeLock } from '../plugins/bstack/scripts/lib/merge-lock.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, isAccountRead, resultStatuses } from './github-statuses.mjs';

const sha = c => c.repeat(40);
const [BASE_OLD, PR_COMMIT, JUDGED, MAIN_TIP, MERGE, FIX, MAIN_TIP2] = ['0', '1', '2', '4', '5', '3', '7'].map(sha);
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const checksRun = fullOn => ({ __typename: 'StatusContext', context: 'bstack/checks', state: 'SUCCESS', targetUrl: fullOn ? `https://github.com/o/r/commit/${fullOn}` : '' });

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
const verdict = (at = JUDGED) => ({ body: commentBody('verdict', 'PASS', at, 'report'), createdAt: '2026-12-07T10:00:00Z' });

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
const lockDir = () => { const dir = tempFolder('bstack-merge-lock-test-'); tempDirs.push(dir); return dir; };

// GitHub for repo o/r: PRs by number, each { head, commits, behind, rollup, comments }; diffs and the
// latest bstack/checks per commit.
function github({ prs, diffs = {}, checksOn = {}, lock = mergeLock(lockDir()), state = {} }) {
  const calls = [];
  const view = n => ({ number: n, url: `https://github.com/o/r/pull/${n}`, headRefOid: prs[n].head, baseRefName: 'main', state: state[n] ?? 'OPEN', statusCheckRollup: prs[n].rollup ?? GREEN, comments: prs[n].comments ?? [] });
  const byHead = h => Object.keys(prs).find(n => prs[n].head === h);
  const deps = {
    mergeLock: lock,
    git: () => { throw new Error('no git'); },
    pending: { list: () => [], remove: () => {} },
    readFile: () => null,
    postComment: () => {},
    postStatus: () => {},
    gh: (_cwd, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'pr' && args[1] === 'view') {
        const n = Number(/pull\/(\d+)$/.exec(args[2])?.[1] ?? args[2]);
        return JSON.stringify(view(n));
      }
      if (args[0] === 'pr' && args[1] === 'diff') return diffs[prs[/pull\/(\d+)$/.exec(args[2])[1]].head];
      if (args[0] !== 'api') throw new Error(`unexpected gh ${args.join(' ')}`);
      if (isAccountRead(args)) return ACCOUNT;
      if (args[1] === 'graphql') {
        const n = args.find(a => a.startsWith('number='))?.slice(7);
        return resultStatuses(prs[n].comments, `https://github.com/o/r/pull/${n}`);
      }
      const endpoint = args.find(a => a.startsWith('repos/'));
      if (endpoint === 'repos/o/r') return 'o/r';
      if (/\/contents\/\.github\//.test(endpoint)) throw new Error('gh: Not Found (HTTP 404)');
      if (/^repos\/o\/r\/statuses\//.test(endpoint)) return '{}';
      const commits = /\/pulls\/(\d+)\/commits/.exec(endpoint);
      if (commits) return prs[commits[1]].commits.map(c => [c.sha, ...c.parents].join(' ')).join('\n');
      const status = /\/commits\/([0-9a-f]{40})\/status$/.exec(endpoint);
      if (status) return checksOn[status[1]] ? `${checksOn[status[1]].join('\t')}\n` : '';
      const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(endpoint);
      if (compared && args.includes('--jq')) return `${prs[byHead(compared[1])].behind ?? 0}\t${MAIN_TIP}\n`;
      if (compared) return diffs[compared[1]];
      throw new Error(`gh: Not Found (HTTP 404): ${endpoint}`);
    },
  };
  return { deps, calls };
}

const merge = (g, n = 5) => decide({ tool_name: 'Bash', tool_input: { command: `gh pr merge ${n} --squash --delete-branch` }, cwd: '/repo' }, g.deps);

test('#349: a head behind its base is refused, with the fetch, merge-in and fast check to run, even when GitHub calls it clean', () => {
  const g = github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), behind: 1, comments: [verdict()] } }, diffs: { [JUDGED]: JUDGED_DIFF } });
  const reason = merge(g);
  assert.match(reason, /^Head 2222222 lacks 1 commit of main \(tip 4444444\)/);
  assert.match(reason, /git fetch origin main, merge origin\/main into the branch, push/);
  assert.match(reason, /runs only its fast tier when the merge left the PR diff unchanged/);
  assert.ok(g.calls.includes(`api repos/o/r/compare/main...${JUDGED} --jq [.behind_by, .base_commit.sha] | @tsv`));
});

test('#760: a head behind its base is refused also with a green bstack/train status on it, and no train record is read', () => {
  const train = { context: 'bstack/train', state: 'success', creator: { login: ACCOUNT }, target_url: `https://github.com/o/r/commit/${sha('d')}` };
  const g = github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), behind: 1, comments: [verdict()], rollup: [...GREEN, { __typename: 'StatusContext', context: 'bstack/train', state: 'SUCCESS' }] } }, diffs: { [JUDGED]: JUDGED_DIFF } });
  const gh = g.deps.gh;
  g.deps.gh = (cwd, args) => (/\/commits\/[0-9a-f]{40}\/statuses/.test(String(args[1])) ? JSON.stringify([train]) : gh(cwd, args));
  assert.match(merge(g), /^Head 2222222 lacks 1 commit of main \(tip 4444444\)/);
  assert.deepEqual(g.calls.filter(c => /\/statuses\?|train/.test(c)), []);
});

test('#349: a base read GitHub does not answer keeps the gate closed', () => {
  const g = github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), comments: [verdict()] } }, diffs: { [JUDGED]: JUDGED_DIFF } });
  const gh = g.deps.gh;
  g.deps.gh = (cwd, args) => (String(args[1]).includes('/compare/') ? (() => { throw new Error('HTTP 502: bad gateway'); })() : gh(cwd, args));
  assert.match(merge(g), /could not read whether 2222222 contains the tip of main \(HTTP 502: bad gateway\).*fails closed/);
});

test('#349: a head with the base merged in, a green fast check and the carried verdict merges', () => {
  const g = github({
    prs: { 5: { head: MERGE, commits: MERGED_IN, comments: [verdict()], rollup: [...GREEN, checksRun(JUDGED)] } },
    diffs: { [JUDGED]: JUDGED_DIFF, [MERGE]: MERGED_DIFF },
    checksOn: { [JUDGED]: ['success', ''] },
  });
  assert.equal(merge(g), null);
});

test('#349: a fast check does not stand in for a full run that failed, or one on a different PR diff', () => {
  const failed = github({
    prs: { 5: { head: MERGE, commits: MERGED_IN, comments: [verdict()], rollup: [...GREEN, checksRun(JUDGED)] } },
    diffs: { [JUDGED]: JUDGED_DIFF, [MERGE]: MERGED_DIFF },
    checksOn: { [JUDGED]: ['failure', ''] },
  });
  assert.match(merge(failed), /ran only the fast tier.*the full bstack\/checks run on 2222222 is failure.*--full/);
  const changed = github({
    prs: { 5: { head: MERGE, commits: MERGED_IN, comments: [verdict(MERGE)], rollup: [...GREEN, checksRun(JUDGED)] } },
    diffs: { [JUDGED]: JUDGED_DIFF, [MERGE]: CHANGED_DIFF },
    checksOn: { [JUDGED]: ['success', ''] },
  });
  assert.match(merge(changed), /ran only the fast tier.*the PR diff changed since the full run on 2222222/);
});

test('#349: a head with a new commit that is not a merge of the base needs the full list and a fresh judge', () => {
  const fastOnly = github({
    prs: { 5: { head: FIX, commits: FIXED_AFTER, comments: [verdict(FIX)], rollup: [...GREEN, checksRun(JUDGED)] } },
    diffs: { [JUDGED]: JUDGED_DIFF, [FIX]: CHANGED_DIFF },
    checksOn: { [JUDGED]: ['success', ''] },
  });
  assert.match(merge(fastOnly), /ran only the fast tier.*3333333 is not a merge of main into an earlier head of the PR/);
  const oldVerdict = github({
    prs: { 5: { head: FIX, commits: FIXED_AFTER, comments: [verdict()], rollup: [...GREEN, checksRun()] } },
    diffs: { [JUDGED]: JUDGED_DIFF, [FIX]: CHANGED_DIFF },
  });
  assert.match(merge(oldVerdict), /no verdict for head 3333333.*not only merges of main.*Run the bstack:judge agent/s);
  const full = github({
    prs: { 5: { head: FIX, commits: FIXED_AFTER, comments: [verdict(FIX)], rollup: [...GREEN, checksRun()] } },
    diffs: { [FIX]: CHANGED_DIFF },
  });
  assert.equal(merge(full), null);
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
  assert.match(waiting, /Wait a minute and retry\. Once it has merged, main has a new tip: git fetch origin main, merge origin\/main/);
  assert.equal(merge(g, 5), null, 'the holder retrying its own merge keeps the lock');

  state[5] = 'MERGED';
  prs[6].behind = 1;
  assert.match(merge(g, 6), /^Head 7777777 lacks 1 commit of main/, 'the first merge has ended, and the second head lacks it');
  assert.equal(merge(g, 7), null, 'a refused merge gives the lock back');

  state[7] = 'MERGED';
  prs[6].behind = 0;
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
  const g = twoReady(mergeLock(lockDir()));
  g.deps.readFile = () => { throw new Error('disk gone'); };
  assert.throws(() => decide({ tool_name: 'Bash', tool_input: { command: `${MERGE_5} && gh pr comment 5 --body-file x.md` }, cwd: '/repo' }, g.deps), /disk gone/);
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

test('#351: a merge call that failed or ended frees the lock through the post hooks, on both shells', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    for (const payload of [FAILED, ENDED]) assert.equal(merge(shellCall(MERGE_5, payload, tool), 7), null, `${tool} ${payload.hook_event_name}`);
  }
  for (const command of [`& ${MERGE_5} 2>&1`, `if ($true) { echo ready }\n& ${MERGE_5}`]) assert.equal(merge(shellCall(command, FAILED, 'PowerShell'), 7), null, 'the call operator and a redirect run in the foreground');
});

test('#351: the lock stays while the merge may still run: another call ended, or this one runs in the background', () => {
  for (const [command, payload] of [
    [MERGE_5, { ...FAILED, tool_use_id: 'toolu_02' }],
    [MERGE_5, { ...ENDED, tool_use_id: undefined }],
    [MERGE_5, IN_BACKGROUND],
    [`${MERGE_5} &`, ENDED],
    [`(${MERGE_5}) & echo started`, ENDED],
    [`Start-Job { ${MERGE_5} }`, ENDED],
  ]) {
    const tool = command.startsWith('Start-Job') ? 'PowerShell' : 'Bash';
    assert.match(merge(shellCall(command, payload, tool), 7), LOCK_HELD, `${command} ${JSON.stringify(payload)}`);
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
    `cmd /c "${MERGE_5} & echo done"`,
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
  for (const command of [`# squash & delete\n${MERGE_5}`, `<# squash & delete #>\n${MERGE_5} # a & b`, `Write-Output 'Start-Job'; ${MERGE_5}`]) {
    assert.equal(merge(shellCall(command, FAILED, 'PowerShell'), 7), null, command);
  }
  assert.match(merge(shellCall(`echo "$(cat <<'EOF'\na\nEOF\n)"; ${MERGE_5} &`, ENDED), 7), LOCK_HELD, 'the line after the heredoc is still read');
});

test('#351: a merge in a PowerShell job keeps the lock, however the job is started', () => {
  for (const command of [
    `$job = Start-Job { ${MERGE_5} }`, `$job=Start-ThreadJob { ${MERGE_5} }`, `$null = Start-Job -ScriptBlock { ${MERGE_5} }`,
    `[void](Start-Job { ${MERGE_5} })`, `$jobs += @(sajb { ${MERGE_5} })`, `$j = Invoke-Command -ComputerName . -ScriptBlock { ${MERGE_5} } -AsJob`,
  ]) assert.match(merge(shellCall(command, ENDED, 'PowerShell'), 7), LOCK_HELD, command);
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

// checks.mjs on the merged-in head: the fast list runs and its status links the full run it builds on.
function checksWorld({ head = MERGE, commits = MERGED_IN, checksOn = { [JUDGED]: ['success', ''] }, fast = 'cargo check --workspace --all-targets --locked\n', argv = [] } = {}) {
  const ran = [];
  const posts = [];
  const log = [];
  const pr = { number: 5, url: 'https://github.com/o/r/pull/5', title: 'feat: x', headRefOid: head, baseRefName: 'main', state: 'OPEN' };
  const code = checks(argv, {
    env: {},
    readFile: f => {
      if (f.endsWith('bstack-checks.txt')) return 'cargo fmt --all -- --check\ncargo test --workspace --locked\n';
      if (f.endsWith('bstack-checks-fast.txt') && fast !== null) return fast;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    git: args => {
      const call = args.join(' ');
      if (call === 'rev-parse --show-toplevel') return '/repo\n';
      if (call === 'rev-parse HEAD') return `${head}\n`;
      if (call === 'status --porcelain') return '';
      if (call.startsWith('merge-base')) return `${MAIN_TIP}\n`;
      if (call.startsWith('cat-file')) throw new Error('missing');
      throw new Error(`unexpected git ${call}`);
    },
    gh: args => {
      if (args[0] === 'pr') return JSON.stringify(pr);
      const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/o/r') return 'o/r';
      if (/\/contents\/\.github\//.test(endpoint)) throw new Error('gh: Not Found (HTTP 404)');
      if (/\/pulls\/5\/commits/.test(endpoint)) return commits.map(c => [c.sha, ...c.parents].join(' ')).join('\n');
      const status = /\/commits\/([0-9a-f]{40})\/status$/.exec(endpoint);
      if (status) return checksOn[status[1]] ? `${checksOn[status[1]].join('\t')}\n` : '';
      const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(endpoint);
      if (compared) return { [JUDGED]: JUDGED_DIFF, [MERGE]: MERGED_DIFF, [FIX]: CHANGED_DIFF }[compared[1]];
      if (/\/statuses\//.test(endpoint)) { posts.push(args); return '{}'; }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
    run: command => { ran.push(command); return 0; },
    log: line => log.push(line),
  });
  const field = name => posts[0]?.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { code, ran, log: log.join('\n'), state: field('state'), description: field('description'), targetUrl: field('target_url') };
}

test('#349: checks.mjs runs only the fast tier on a head whose new commits are merges of the base, and links the full run', () => {
  const run = checksWorld();
  assert.equal(run.code, 0);
  assert.deepEqual(run.ran, ['cargo check --workspace --all-targets --locked']);
  assert.equal(run.state, 'success');
  assert.equal(run.description, 'fast tier, full list on 2222222: 1 command passed');
  assert.equal(run.targetUrl, `https://github.com/o/r/commit/${JUDGED}`);
  assert.match(run.log, /fast tier: only merges of main since the full run on 2222222, and the PR diff is the same/);
});

test('#349: checks.mjs runs the full list without a fast file, with --full, after a non-merge commit, or on a full run that failed', () => {
  const full = ['cargo fmt --all -- --check', 'cargo test --workspace --locked'];
  for (const [why, world] of [
    ['no fast file', { fast: null }],
    ['--full', { argv: ['--full'] }],
    ['a non-merge commit', { head: FIX, commits: FIXED_AFTER }],
    ['a failed full run', { checksOn: { [JUDGED]: ['failure', ''] } }],
    ['no full run, only a fast one', { checksOn: { [JUDGED]: ['success', `https://github.com/o/r/commit/${PR_COMMIT}`] } }],
  ]) {
    const run = checksWorld(world);
    assert.deepEqual(run.ran, full, why);
    assert.equal(run.targetUrl, undefined, why);
    assert.equal(run.description, '2 commands passed', why);
  }
  assert.match(checksWorld({ head: FIX, commits: FIXED_AFTER }).log, /full list: 3333333 is not a merge of main into an earlier head of the PR/);
});

test('#397: merge.check takes { pr, repo, cwd } and allows or denies as the guard does on gh pr merge', () => {
  const passing = () => github({
    prs: { 5: { head: MERGE, commits: MERGED_IN, comments: [verdict()], rollup: [...GREEN, checksRun(JUDGED)] } },
    diffs: { [JUDGED]: JUDGED_DIFF, [MERGE]: MERGED_DIFF },
    checksOn: { [JUDGED]: ['success', ''] },
  });
  assert.deepEqual(mergeCheck({ pr: 5, repo: 'o/r', cwd: '/repo' }, passing().deps), { decision: 'allow' });
  const behind = () => github({ prs: { 5: { head: JUDGED, commits: MERGED_IN.slice(0, 2), behind: 1, comments: [verdict()] } }, diffs: { [JUDGED]: JUDGED_DIFF } });
  const denied = mergeCheck({ pr: 5, repo: 'o/r', cwd: '/repo' }, behind().deps);
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.reason, merge(behind()));
});
