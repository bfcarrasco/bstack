import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as guard from '../plugins/bstack/scripts/guard.mjs';
import { decide as guardDecide, ciState, realDeps, retryOnTimeout } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
import { MAX_WAIT_MS } from '../plugins/bstack/scripts/lib/cache.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { blockingRounds, commentBody, latestFor, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { isStatusRead, resultStatuses, statusLines } from './github-statuses.mjs';
import { deliver as deliverVerdict } from '../plugins/bstack/scripts/verdict.mjs';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const DOCS_DIFF = 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n+more words\n';
const DATA_DIFF = 'diff --git a/app/db.py b/app/db.py\n--- a/app/db.py\n+++ b/app/db.py\n+conn.execute("DELETE FROM orders")\n';

const verdict = (result, sha = SHA, at = '2026-11-22T10:00:00Z') => ({ body: commentBody('verdict', result, sha, 'report'), createdAt: at });
const interrogate = (confirmed, blocking = confirmed, sha = SHA) => ({ body: commentBody('interrogate', { confirmed, blocking }, sha, 'report'), createdAt: '2026-11-22T11:00:00Z' });
const userOk = (sha = SHA) => ({ body: `bstack-user-ok sha=${sha}\n`, createdAt: '2026-11-22T12:00:00Z' });
const legacyInterrogate = n => ({ body: `<!-- bstack-interrogate v1 -->\nbstack-interrogate: confirmed=${n} sha=${SHA}\n\nreport\n`, createdAt: '2026-11-22T11:00:00Z' });

const BASE_RISK_PATHS = /^repos\/([\w.-]+\/[\w.-]+)\/contents\/\.github\/risk-paths\.txt\?ref=(.+)$/;
const BASE_EXPOSURE = /^repos\/[\w.-]+\/[\w.-]+\/contents\/\.github\/bstack-exposure\.txt\?ref=.+$/;
const GUARD_URL = new URL('../plugins/bstack/scripts/guard.mjs', import.meta.url).href;
const NOT_FOUND = () => new Error('gh: Not Found (HTTP 404)');
const BASE_BASELINE = /^repos\/[\w.-]+\/[\w.-]+\/contents\/\.github\/comment-baseline\.json\?ref=.+$/;
const REPO = /^repos\/[\w.-]+\/[\w.-]+$/;
const basePolicyCall = endpoint => BASE_RISK_PATHS.test(endpoint) || BASE_EXPOSURE.test(endpoint) || BASE_BASELINE.test(endpoint) || REPO.test(endpoint);

const statusNodes = statuses => statusLines(Object.entries(statuses).flatMap(([sha, contexts]) => contexts.map(c => ({ sha, ...c }))));
const PR5 = 'https://github.com/o/r/pull/5';
const status = (context, result, { pr = 5, targetUrl = PR5, at = '2026-11-22T10:00:00Z' } = {}) => ({ context, description: `${result} pr=${pr}`, targetUrl, createdAt: at });

function deps({ branch = 'feat/x', upstream = '', pr = {}, diff = CODE_DIFF, files = {}, riskPaths = NOT_FOUND, repoGone = false, statuses = null, commentsOnly = false, statusReadFails = null, baseline = null, statusWrites = [], statusWriteFails = null } = {}) {
  return {
    git: (_cwd, args) => {
      if (args.includes('@{u}')) { if (!upstream) throw new Error('no upstream'); return upstream; }
      if (args.join(' ') === 'rev-parse --abbrev-ref HEAD') return branch;
      throw new Error(`not a git repository: git ${args.join(' ')}`);
    },
    gh: (_cwd, args) => {
      if (args[1] === 'view') return JSON.stringify({ number: 5, url: 'https://github.com/o/r/pull/5', headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments: [], ...pr });
      if (isStatusRead(args)) {
        if (statusReadFails) throw statusReadFails;
        return [statuses ? statusNodes(statuses) : '', commentsOnly ? '' : resultStatuses(pr.comments, pr.url ?? PR5)].join('\n');
      }
      if (args[1] === 'diff') return diff;
      if (args[0] === 'api' && /^repos\/o\/r\/statuses\//.test(args[1])) { if (statusWriteFails) throw statusWriteFails; statusWrites.push(args); return '{}'; }
      if (args[0] === 'api' && BASE_RISK_PATHS.test(args.at(-1))) { if (typeof riskPaths === 'function') throw riskPaths(); return riskPaths; }
      if (args[0] === 'api' && BASE_EXPOSURE.test(args.at(-1))) throw NOT_FOUND();
      if (args[0] === 'api' && BASE_BASELINE.test(args.at(-1))) { if (baseline === null) throw NOT_FOUND(); return baseline; }
      if (args[0] === 'api' && REPO.test(args.at(-1))) { if (repoGone) throw NOT_FOUND(); return 'o/r'; }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
    readFile: f => files[f.replace(/\\/g, '/').split('/').pop()] ?? null,
    pending: { list: () => [], remove: () => {} },
    postComment: () => { throw new Error('unexpected comment'); },
    postStatus: () => { throw new Error('unexpected status'); },
  };
}

const shell = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo', ...extra });
const ps = command => ({ tool_name: 'PowerShell', tool_input: { command }, cwd: 'C:/repo' });
const WINDOWS_CWD = /^[a-z]:[\\/]/i;
const onCwdHost = (input, d) => (WINDOWS_CWD.test(input.cwd ?? '') && !d.host ? { ...d, host: GIT_BASH_HOST } : d);
const blocked = (input, d = deps()) => assert.ok(decide(input, onCwdHost(input, d)), `expected block: ${JSON.stringify(input.tool_input)}`);
const allowed = (input, d = deps()) => assert.equal(decide(input, onCwdHost(input, d)), null);
const GIT_BASH_HOST = { platform: 'win32', env: {}, tmpdir: () => 'C:\\Temp' };
const onHost = (host, d = deps()) => ({ ...d, host });

test('ordinary commands pass', () => {
  allowed(shell('git status && npm test'));
  allowed(shell('ls -la | grep main'));
  allowed(ps('Get-ChildItem; git log --oneline -5'));
  allowed({ tool_name: 'Read', tool_input: { file_path: 'x' } });
});

test('push to the default branch is blocked, branches pass', () => {
  blocked(shell('git push origin main'));
  blocked(shell('git push origin HEAD:main'));
  blocked(shell('git push origin feat/x:refs/heads/master'));
  blocked(shell('git push'), deps({ branch: 'main' }));
  blocked(shell('git push -u origin HEAD'), deps({ branch: 'main' }));
  blocked(shell('git push --all origin'));
  allowed(shell('git push -u origin feat/x'));
  allowed(shell('git push'), deps({ branch: 'feat/x' }));
  allowed(shell('git push origin --delete feat/old'));
  blocked(shell('git push origin --delete main'));
});

test('push detection survives PowerShell and nesting', () => {
  blocked(ps('cd C:\\repo; & git push origin main 2>&1'));
  blocked(ps('pwsh -Command "git push origin main"'));
  blocked(shell('bash -c "git -C ../other push origin main"'));
  blocked(shell('cmd /c git push origin main'));
  blocked(shell('FOO=1 git push origin main'));
  blocked(ps('git.exe push origin main'));
  blocked(ps('Write-Output "C:\\"; git push origin main'));
});

test('a wrapper with flags does not hide the command, and an unknown wrapper flag refuses the line', () => {
  const userOk = deps({ files: { 'v.md': `bstack-user-ok sha=${SHA}` } });
  for (const wrapper of ['env -C /repo', 'env --chdir=/repo', 'env -u FOO', 'env -i', '/usr/bin/env -u FOO', 'sudo -u x', 'sudo -E -u x', 'sudo -uroot', 'sudo -nu x --', 'time -p', 'nohup', 'exec -a name', 'command -p', '< in.txt', '2>/dev/null']) {
    blocked(shell(`${wrapper} git push origin main`), deps());
    blocked(shell(`${wrapper} gh pr comment 5 --body-file v.md`), userOk);
    allowed(shell(`${wrapper} git push origin feat/x`));
  }
  blocked(shell('env -S "git push origin main"'));
  blocked(shell('sudo --bogus git status'));
  blocked(shell('time --bogus git status'));
  allowed(shell('env FOO=1 git status'));
  allowed(shell('nohup node server.js'));
});

test('git and gh inside blocks are checked', () => {
  blocked(ps('if ($?) { git push origin main }'));
  blocked(ps('if ($?) { git commit --no-verify -m x }'));
  blocked(ps('git status; if ($?) { gh pr merge 5 --squash --admin }'));
  blocked(ps('if ($x) { echo a } else { git push origin main }'));
  blocked(ps('if (git push origin main) { echo ok }'));
  blocked(ps('if (!(git push origin main)) { echo x }'));
  blocked(ps('if (-not(git push origin main)) { echo x }'));
  blocked(shell('! ( git push origin main )'));
  blocked(shell('if true; then git commit --no-verify -m x; fi'));
  blocked(shell('while true; do git push origin main; done'));
  blocked(shell('( git push origin main )'));
  blocked(shell('{ git push origin main; }'));
  allowed(ps('git add -A; if ($?) { git commit -m "fix (scope) {x}" }'));
  allowed(ps('if ($?) { git push -u origin feat/x }'));
  allowed(shell('if git diff --quiet; then echo same; else git status; fi'));
  allowed(shell('( cd sub && git log --oneline -5 )'));
  allowed(shell('git rev-parse @{u} && git log HEAD@{1}'));
});

test('commands inside $( ), backticks and PowerShell ( ) arguments are checked, and the outer command is still read', () => {
  blocked(shell('echo $(git push origin main)'));
  blocked(shell('echo `git push origin main`'));
  blocked(shell('echo $(git commit --no-verify -m x)'));
  blocked(ps('echo $(git push origin main)'));
  blocked(ps('Write-Output (git push origin main)'));
  blocked(ps('git -C (Get-Location) push origin main'));
  blocked(ps('git -C (Join-Path C:/repo sub) push origin main'));
  blocked(ps('git -C (Get-Location) commit --no-verify -m x'));
  blocked(ps('git push origin (git push origin main)'));
  allowed(ps('git push origin (git branch --show-current)'));
  allowed(shell('git log -1 $(git rev-parse HEAD)'));
});

test('commands inside a double-quoted $( ) or bash backtick substitution are checked by every rule', () => {
  blocked(shell('echo "$(git push origin main)"'));
  blocked(shell('echo "`git push origin main`"'));
  blocked(shell('echo "$(echo "$(git push origin main)")"'));
  blocked(shell('echo "$(gh pr merge 5 --squash --admin)"'));
  blocked(shell(`cat "$(gh pr comment 5 --body 'bstack-user-ok sha=${SHA}')"`));
  blocked(ps('Write-Output "$(git push origin main)"'));
  blocked(ps('Write-Output "$(git commit --no-verify -m x)"'));
  blocked(ps('Write-Output "C:\\$(git push origin main)"'));
  blocked(ps('Write-Output "$env:TEMP\\$(git push origin main)"'));
  blocked(ps('Write-Output "\\$(git push origin main)"'));
  allowed(shell("echo '$(git push origin main)'"));
  allowed(shell('echo "\\$(git push origin main)"'));
  allowed(ps("Write-Output '$(git push origin main)'"));
  allowed(ps('Write-Output "`git push origin main`"'));
  allowed(ps('Write-Output "`$(git push origin main)"'));
  allowed(shell('git commit -m "$(git log -1 --format=%s)"'));
});

test('a refspec the guard cannot resolve counts as the current branch', () => {
  const onMain = deps({ branch: 'main' });
  const onFeature = deps({ branch: 'feat/x' });
  for (const input of [
    shell('git push origin $(git branch --show-current)'), shell('git push origin $b'), shell('git push origin `git branch --show-current`'),
    ps('git push origin (git branch --show-current)'), ps('git push origin $b'), shell('cmd /c git push origin %B%'),
  ]) {
    blocked(input, onMain);
    allowed(input, onFeature);
  }
  blocked(ps('git -C (Get-Location) push origin $b'), onMain);
  blocked(ps('git -C (Get-Location) push origin $b'), onFeature);
  allowed(shell('git push origin feat/y'), onMain);
  allowed(shell('git push origin $b:feat/y'), onMain);
  blocked(shell('git push origin feat/y:$b'), onMain);
  blocked(shell('git push origin HEAD'), onMain);
});

test('force-push needs --force-with-lease', () => {
  blocked(shell('git push --force origin feat/x'));
  blocked(shell('git push -f origin feat/x'));
  blocked(shell('git push origin +feat/x'));
  allowed(shell('git push --force-with-lease origin feat/x'));
  blocked(shell('git push --force-with-lease origin main'));
});

test('hooks cannot be skipped', () => {
  blocked(shell('git commit -m "fix: x" --no-verify'));
  blocked(shell('git commit -nm "fix: x"'));
  blocked(shell('git push --no-verify origin feat/x'));
  allowed(shell('git commit -m "fix: handle -n flag"'));
  allowed(shell('git commit --amend --no-edit'));
});

test('rebase is blocked only on pushed branches', () => {
  blocked(shell('git rebase origin/main'), deps({ branch: 'feat/x', upstream: 'origin/feat/x' }));
  blocked(shell('git pull --rebase'), deps({ branch: 'feat/x', upstream: 'origin/feat/x' }));
  allowed(shell('git rebase origin/main'), deps({ branch: 'feat/x', upstream: 'origin/main' }));
  allowed(shell('git rebase origin/main'), deps({ branch: 'feat/x' }));
  allowed(shell('git rebase --abort'), deps({ branch: 'feat/x', upstream: 'origin/feat/x' }));
});

test('merge must be a plain squash merge', () => {
  blocked(shell('gh pr merge 5 --squash --auto'));
  blocked(shell('gh pr merge 5 --merge'));
  blocked(shell('gh pr merge 5 --squash --admin'));
});

test('a code merge needs green CI', () => {
  const judged = pr => deps({ pr: { comments: [verdict('PASS')], ...pr } });
  blocked(shell('gh pr merge 5 --squash'), judged({ statusCheckRollup: [] }));
  blocked(shell('gh pr merge 5 --squash'), judged({ statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS' }] }));
  blocked(shell('gh pr merge 5 --squash'), judged({ statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] }));
  allowed(shell('gh pr merge 5 --squash --delete-branch'), judged({}));
  allowed(shell('gh pr merge 5 --squash --delete-branch'), deps({ diff: DOCS_DIFF }));
});

test('#218: with a comment baseline on the base branch, a merge needs bstack/checks on the head next to the CI', () => {
  const judged = (statusCheckRollup, baseline = '{"files":{}}') => deps({ baseline, pr: { statusCheckRollup, comments: [verdict('PASS')] } });
  const checks = state => ({ __typename: 'StatusContext', context: 'bstack/checks', state });
  assert.match(decide(shell('gh pr merge 5 --squash --delete-branch'), judged(GREEN)) ?? '', /comment-baseline\.json.*bstack\/checks/s);
  allowed(shell('gh pr merge 5 --squash --delete-branch'), judged([...GREEN, checks('SUCCESS')]));
  allowed(shell('gh pr merge 5 --squash --delete-branch'), judged([checks('SUCCESS')]));
  blocked(shell('gh pr merge 5 --squash --delete-branch'), judged([...GREEN, checks('FAILURE')]));
  allowed(shell('gh pr merge 5 --squash --delete-branch'), judged(GREEN, null));
});

test('#218: loading the guard loads neither checks.mjs nor the comment ratchet', () => {
  const hook = `export async function resolve(s, c, next) { const r = await next(s, c); if (/[\\\\/](checks|ratchet)\\.mjs$/.test(r.url)) throw new Error('loaded ' + r.url); return r; }`;
  const script = `import { register } from 'node:module'; register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hook)})); await import(${JSON.stringify(GUARD_URL)});`;
  const out = spawnSync(process.execPath, ['--no-deprecation', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.deepEqual([out.status, out.stderr], [0, '']);
});

test('tier 1 merge needs a verdict for the head SHA', () => {
  blocked(shell('gh pr merge 5 --squash'));
  blocked(shell('gh pr merge 5 --squash'), deps({ pr: { comments: [verdict('PASS', OLD)] } }));
  blocked(shell('gh pr merge 5 --squash'), deps({ pr: { comments: [verdict('PASS'), verdict('FAIL', SHA, '2026-11-22T12:00:00Z')] } }));
  blocked(shell('gh pr merge 5 --squash'), deps({ pr: { comments: [{ body: `bstack-verdict: PASS sha=${SHA}`, createdAt: '2026-11-22T10:00:00Z' }] } }));
  allowed(shell('gh pr merge 5 --squash --delete-branch'), deps({ pr: { comments: [verdict('PASS')] } }));
  allowed(shell('gh pr merge --squash'), deps({ pr: { comments: [verdict('PASS+NOTES')] } }));
});

test('a merge in another repo reads the PR, diff and verdict from that repo', () => {
  for (const command of ['gh pr merge 7 -R o/r --squash', 'gh pr merge 7 --repo=o/r --squash', 'gh pr merge https://github.com/o/r/pull/7 --squash']) {
    const calls = [];
    const base = deps({ pr: { number: 7, url: 'https://github.com/o/r/pull/7', comments: [verdict('PASS')] } });
    const d = { ...base, gh: (cwd, args) => { calls.push(args); return base.gh(cwd, args); } };
    allowed(shell(command), d);
    const named = args => args.includes('https://github.com/o/r/pull/7') || args.join(' ').includes('-R o/r');
    assert.deepEqual(calls.map(a => a[0] === 'api' ? a.at(-1) : a[1]), ['view', 'diff', 'repos/o/r/contents/.github/risk-paths.txt?ref=main', 'repos/o/r', 'repos/o/r/contents/.github/comment-baseline.json?ref=main', 'repos/o/r', 'number=7'], command);
    assert.ok(calls.filter(a => a[0] === 'pr').every(named), `${command}: ${JSON.stringify(calls)}`);
  }
});

test('the merge gate takes risk-paths.txt from the base branch, never from the checkout it runs in', () => {
  const checkout = tempFolder('bstack-riskpaths-');
  try {
    const merge = (local, riskPaths, comments) => {
      fs.rmSync(path.join(checkout, '.github'), { recursive: true, force: true });
      if (local !== null) { fs.mkdirSync(path.join(checkout, '.github')); fs.writeFileSync(path.join(checkout, '.github', 'risk-paths.txt'), local); }
      return decide(shell('gh pr merge 5 --squash', { cwd: checkout }), onCwdHost({ cwd: checkout }, deps({ riskPaths, pr: { comments } })));
    };
    const tier2 = /^Tier 2 \(listed in \.github\/risk-paths\.txt: app\/main\.py\)/;
    assert.match(merge(null, 'app/*.py\n', [verdict('PASS')]) ?? '', tier2);
    assert.match(merge('# edited locally\n', 'app/*.py\n', [verdict('PASS')]) ?? '', tier2);
    assert.equal(merge('app/*.py\n', 'docs/**\n', [verdict('PASS')]), null);
    assert.equal(merge('app/*.py\n', NOT_FOUND, [verdict('PASS')]), null);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test('the merge gate fails closed with a retry hint when the base risk-paths.txt cannot be read', () => {
  for (const failure of ['gh: Server Error (HTTP 502)', 'error connecting to api.github.com', 'gh: Bad credentials (HTTP 401)', 'gh: No commit found for the ref main (HTTP 404)']) {
    const reason = decide(shell('gh pr merge 5 --squash'), deps({ riskPaths: () => new Error(failure), pr: { comments: [verdict('PASS')] } }));
    assert.match(reason ?? '', /could not read \.github\/risk-paths\.txt from main in o\/r .*Retry the merge/, failure);
  }
  const gone = decide(shell('gh pr merge 5 --squash'), deps({ repoGone: true, pr: { comments: [verdict('PASS')] } }));
  assert.match(gone ?? '', /could not read \.github\/risk-paths\.txt from main in o\/r \(gh: Not Found \(HTTP 404\)\)/);
});

test('a PR that edits risk-paths.txt is tier 2 and judged with the base branch version', () => {
  const dropped = ['diff --git a/.github/risk-paths.txt b/.github/risk-paths.txt', '--- a/.github/risk-paths.txt', '+++ b/.github/risk-paths.txt', '-app/*.py', ''].join('\n') + CODE_DIFF;
  const reason = decide(shell('gh pr merge 5 --squash'), deps({ diff: dropped, riskPaths: 'app/*.py\n', pr: { comments: [verdict('PASS')] } }));
  assert.match(reason ?? '', /^Tier 2 .*risk policy file: \.github\/risk-paths\.txt.*listed in \.github\/risk-paths\.txt: app\/main\.py/);
});

test('a merge in another repo reads risk-paths.txt from that repo\'s base branch', () => {
  const calls = [];
  const base = deps({ riskPaths: 'app/*.py\n', pr: { number: 7, url: 'https://github.com/x/y/pull/7', baseRefName: 'release/1.0', comments: [verdict('PASS')] } });
  const d = { ...base, gh: (cwd, args) => { calls.push(args); return base.gh(cwd, args); } };
  assert.match(decide(shell('gh pr merge 7 -R x/y --squash'), d) ?? '', /^Tier 2 /);
  assert.deepEqual(calls.filter(a => a[0] === 'api').map(a => a.at(-1)), ['repos/x/y/contents/.github/risk-paths.txt?ref=release%2F1.0', 'repos/x/y/contents/.github/bstack-exposure.txt?ref=release%2F1.0', 'repos/x/y', 'repos/x/y/contents/.github/comment-baseline.json?ref=release%2F1.0', 'repos/x/y', 'number=7']);
});

test('a merge whose repo is a shell variable is refused with the name to write out', () => {
  for (const command of ['gh pr merge 7 -R $R --squash', 'gh pr merge 7 --repo "$REPO" --squash', 'gh pr merge 7 --repo=${R} --squash']) {
    assert.match(decide(shell(command), deps({ pr: { comments: [verdict('PASS')] } })) ?? '', /write the repository out/i, command);
  }
  assert.match(decide(ps('gh pr merge 7 -R $env:R --squash'), deps({ pr: { comments: [verdict('PASS')] } })) ?? '', /write the repository out/i);
});

test('a repo flag before pr merge hits the same merge gate', () => {
  for (const repoFlag of ['-R o/r', '--repo o/r', '--repo=o/r', '-Ro/r']) {
    blocked(shell(`gh ${repoFlag} pr merge 7 --squash --delete-branch`));
    blocked(shell(`gh ${repoFlag} pr merge 7 --merge`), deps({ pr: { comments: [verdict('PASS')] } }));
    blocked(shell(`gh ${repoFlag} pr merge 7 --squash --auto`), deps({ pr: { comments: [verdict('PASS')] } }));
    blocked({ ...shell(`gh ${repoFlag} pr merge 7 --squash`), agent_type: 'bstack:judge' });
    const calls = [];
    const base = deps({ pr: { number: 7, url: 'https://github.com/o/r/pull/7', comments: [verdict('PASS')] } });
    const d = { ...base, gh: (cwd, args) => { calls.push(args); return base.gh(cwd, args); } };
    allowed(shell(`gh ${repoFlag} pr merge 7 --squash --delete-branch`), d);
    assert.ok(calls.length > 0 && calls.every(a => a.join(' ').includes('-R o/r') || a.includes('https://github.com/o/r/pull/7') || /^repos\/o\/r(\/|$)/.test(a.at(-1)) || (a.includes('owner=o') && a.includes('name=r'))), `${repoFlag}: ${JSON.stringify(calls)}`);
  }
});

const linuxHost = env => ({ platform: 'linux', env, tmpdir: () => '/tmp' });

function mergeReads(input, host = WINDOWS_CWD.test(input.cwd) ? GIT_BASH_HOST : linuxHost({})) {
  const calls = [];
  const base = deps({ pr: { number: 7, url: 'https://github.com/o/r/pull/7', comments: [verdict('PASS')] } });
  const d = { ...base, gh: (cwd, args) => { calls.push(args); return base.gh(cwd, args); }, host };
  const reason = decide(input, d);
  return { reason, views: calls.filter(a => a[1] === 'view').map(a => a.join(' ')) };
}

test('a short-flag cluster that ends in R names the merge repo', () => {
  for (const command of ['gh pr merge 7 --squash -dR o/r', 'gh pr merge 7 --squash -dRo/r', 'gh pr merge 7 -sdR o/r', 'gh pr merge 7 -sdR=o/r']) {
    const { reason, views } = mergeReads(shell(command));
    assert.equal(reason, null, command);
    assert.deepEqual(views, ['pr view 7 -R o/r --json number,url,headRefOid,baseRefName,state,statusCheckRollup,comments,labels'], command);
  }
  assert.match(mergeReads(shell('gh pr merge 7 -sdR $R')).reason ?? '', /write the repository out/i);
});

test('a squash flag with a false value is not a squash merge', () => {
  for (const command of ['gh pr merge 7 -s=false --merge -R o/r', 'gh pr merge 7 -s=0 --rebase -R o/r', 'gh pr merge 7 -ds=false --merge -R o/r', 'gh pr merge 7 --squash=false --merge -R o/r', 'gh pr merge 7 -s -s=false --merge -R o/r']) {
    assert.match(mergeReads(shell(command)).reason ?? '', /Squash merge only/, command);
  }
  for (const command of ['gh pr merge 7 -s -R o/r', 'gh pr merge 7 -s=true -R o/r', 'gh pr merge 7 -ds=T -R o/r', 'gh pr merge 7 --squash=1 -R o/r', 'gh pr merge 7 --squash=false -s -R o/r']) {
    const { reason, views } = mergeReads(shell(command));
    assert.equal(reason, null, command);
    assert.deepEqual(views, ['pr view 7 -R o/r --json number,url,headRefOid,baseRefName,state,statusCheckRollup,comments,labels'], command);
  }
});

test('GH_REPO from a prefix on the merge command or the hook environment names the merge repo, and -R wins', () => {
  const readsFrom = (input, repo, host) => {
    const { reason, views } = mergeReads(input, host);
    assert.equal(reason, null, JSON.stringify(input.tool_input));
    assert.ok(views.length === 1 && views[0].includes(`-R ${repo} `), `${JSON.stringify(input.tool_input)}: ${views}`);
  };
  readsFrom(shell('GH_REPO=o/r gh pr merge 7 --squash'), 'o/r');
  readsFrom(shell('env GH_REPO=o/r gh pr merge 7 --squash'), 'o/r');
  readsFrom(shell('gh pr merge 7 --squash'), 'o/r', linuxHost({ GH_REPO: 'o/r' }));
  readsFrom(ps('gh pr merge 7 --squash'), 'o/r', { ...GIT_BASH_HOST, env: { Gh_Repo: 'o/r' } });
  readsFrom(shell('GH_REPO=o/r gh pr merge 7 --squash'), 'o/r', linuxHost({ GH_REPO: 'x/y' }));
  readsFrom(shell('GH_REPO=x/y gh pr merge 7 -R o/r --squash'), 'o/r');
  readsFrom(shell('gh pr merge 7 --squash -dR o/r'), 'o/r', linuxHost({ GH_REPO: 'x/y' }));
  readsFrom(shell('export GH_REPO=x/y; gh pr merge 7 --squash -R o/r'), 'o/r');
  readsFrom(ps("$env:GH_REPO='x/y'; gh pr merge 7 --squash -R o/r"), 'o/r');
});

test('an empty GH_REPO prefix reads the cwd repo, and the guard gh never inherits GH_REPO', () => {
  for (const command of ['GH_REPO= gh pr merge 7 --squash', 'GH_REPO=o/r GH_REPO= gh pr merge 7 --squash']) {
    assert.deepEqual(mergeReads(shell(command), linuxHost({ GH_REPO: 'x/y' })).views, ['pr view 7 --json number,url,headRefOid,baseRefName,state,statusCheckRollup,comments,labels'], command);
  }
  const fakeGh = tempDir();
  fs.copyFileSync(process.execPath, path.join(fakeGh, process.platform === 'win32' ? 'gh.exe' : 'gh'));
  fs.writeFileSync(path.join(fakeGh, 'pr'), "process.stdout.write(process.env.GH_REPO ?? 'unset')");
  const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH');
  const saved = { path: process.env[pathKey], repo: process.env.GH_REPO };
  process.env[pathKey] = `${fakeGh}${path.delimiter}${saved.path}`;
  process.env.GH_REPO = 'x/y';
  try {
    assert.equal(realDeps.gh(fakeGh, ['pr', 'view']), 'unset');
  } finally {
    process.env[pathKey] = saved.path;
    if (saved.repo === undefined) delete process.env.GH_REPO; else process.env.GH_REPO = saved.repo;
  }
});

test('GH_REPO named anywhere else on the line refuses a merge without -R', () => {
  const refused = (input, host) => assert.match(mergeReads(input, host).reason ?? '', /GH_REPO outside.*-R owner\/repo/s, JSON.stringify(input.tool_input));
  refused(shell('export GH_REPO=o/r; gh pr merge 7 --squash'));
  refused(ps("$env:GH_REPO='o/r'; gh pr merge 7 --squash"));
  refused(ps("$env:gh_repo='o/r'; gh pr merge 7 --squash"));
  refused(shell('GH_REPO=o/good; gh pr merge 7 --squash'));
  refused(shell('export GH_REPO=o/good; unset GH_REPO; gh pr merge 7 --squash'));
  refused(shell('unset GH_REPO; gh pr merge 7 --squash'), linuxHost({ GH_REPO: 'o/good' }));
  refused(shell('(export GH_REPO=o/good); gh pr merge 7 --squash'));
  refused(ps("$env:GH_REPO='o/good'; Remove-Item Env:GH_REPO; gh pr merge 7 --squash"));
  refused(shell('export GH_REPO=; gh pr merge 7 --squash'), linuxHost({ GH_REPO: 'x/y' }));
  refused(shell('export GH_RE\\PO=o/good; gh pr merge 7 --squash'));
  refused(shell('GH_REPO=o/good sudo gh pr merge 7 --squash'));
});

test('a GH_REPO the guard cannot resolve refuses the merge', () => {
  for (const input of [shell('GH_REPO=$R gh pr merge 7 --squash'), shell('export GH_REPO=$(cat repo); gh pr merge 7 --squash'), ps('$env:GH_REPO = (Get-Content repo.txt); gh pr merge 7 --squash'), ps('$env:GH_REPO = $r; gh pr merge 7 --squash')]) {
    assert.match(mergeReads(input).reason ?? '', /write the repository out/i, JSON.stringify(input.tool_input));
  }
});

test('a gh word that is not a known command is refused as a possible merge alias', () => {
  for (const command of ['gh m 5', 'gh m 5 --squash', 'gh -R o/r m 5', 'gh co 5', 'gh --bogus pr merge 5 --squash', 'gh pr --squash=true merge 5', 'gh -R o/r pr --delete-branch=true merge 5 --squash']) {
    assert.match(decide(shell(command), deps({ pr: { comments: [verdict('PASS')] } })) ?? '', /gh pr merge/, command);
  }
  allowed(shell('gh -R o/r pr view 5'));
  allowed(shell('gh -R o/r issue list'));
  allowed(shell('gh --repo=o/r pr checks 5'));
  allowed(shell('gh --version'));
  allowed(shell('gh help pr'));
  allowed(shell('gh alias list'));
  allowed(shell('gh api -X GET repos/o/r/pulls'));
  allowed(shell('gh status --org o'));
  allowed(shell(`gh -R o/r pr view 5 --json comments --jq '.comments[].body' | grep bstack-verdict`));
});

test('gh copilot is refused: its agent can merge outside the hook', () => {
  for (const command of ['gh copilot', 'gh copilot -p "merge PR 5"', 'gh -R o/r copilot suggest x']) {
    assert.match(decide(shell(command), deps()) ?? '', /copilot.*outside/i, command);
  }
  assert.match(decide(ps('gh copilot'), deps()) ?? '', /copilot.*outside/i);
});

test('tier 2 merge also needs a clean interrogate', () => {
  const d = comments => deps({ diff: DATA_DIFF, pr: { comments } });
  blocked(shell('gh pr merge 5 --squash'), d([verdict('PASS')]));
  blocked(shell('gh pr merge 5 --squash'), d([verdict('PASS'), interrogate(2)]));
  allowed(shell('gh pr merge 5 --squash'), d([verdict('PASS'), interrogate(0)]));
});

test('the merge gate reads a prose file that names a weakening at the PR head to decide its tier', () => {
  const PROSE_DIFF = 'diff --git a/docs/my ci.md b/docs/my ci.md\n--- a/docs/my ci.md\n+++ b/docs/my ci.md\n+Never add `|| true`.\n';
  const gate = (head, comments = []) => {
    const calls = [];
    const base = deps({ diff: PROSE_DIFF, pr: { comments } });
    const gh = (cwd, args) => {
      calls.push(args);
      if (args[0] !== 'api' || basePolicyCall(args.at(-1)) || isStatusRead(args)) return base.gh(cwd, args);
      if (head instanceof Error) throw head;
      return head;
    };
    return { d: { ...base, gh }, calls };
  };
  const named = gate('# CI\n\nNever add `|| true`.\n');
  allowed(shell('gh pr merge 5 --squash'), named.d);
  assert.deepEqual(named.calls.find(a => a[0] === 'api' && !basePolicyCall(a.at(-1)) && !isStatusRead(a)),['api', '-H', 'Accept: application/vnd.github.raw', `repos/o/r/contents/docs/my%20ci.md?ref=${SHA}`]);
  const WEAKENED = /^Tier 1 \(weakened check: CI step allowed to fail: docs\/my ci\.md\): no verdict/;
  const executed = '```!\nnpm test\n```\n\nNever add `|| true`.\n```!\nNever add `|| true`.\n```\n';
  assert.match(decide(shell('gh pr merge 5 --squash'), gate(executed).d) ?? '', WEAKENED);
  assert.match(decide(shell('gh pr merge 5 --squash'), gate(new Error('HTTP 404')).d) ?? '', WEAKENED);
  allowed(shell('gh pr merge 5 --squash'), gate(executed, [verdict('PASS')]).d);
  allowed(shell('gh pr merge 5 --squash'), gate(new Error('HTTP 404'), [verdict('PASS')]).d);
});

test('only blocking interrogate findings block a merge', () => {
  const d = comments => deps({ diff: DATA_DIFF, pr: { comments } });
  allowed(shell('gh pr merge 5 --squash'), d([verdict('PASS'), interrogate(3, 0)]));
  assert.match(decide(shell('gh pr merge 5 --squash'), d([verdict('PASS'), interrogate(3, 1)])) ?? '', /1 blocking/);
});

test('an interrogate marker without a blocking count blocks on every confirmed finding', () => {
  const d = comments => deps({ diff: DATA_DIFF, pr: { comments } });
  blocked(shell('gh pr merge 5 --squash'), d([verdict('PASS'), legacyInterrogate(1)]));
  allowed(shell('gh pr merge 5 --squash'), d([verdict('PASS'), legacyInterrogate(0)]));
});

test('blocking findings after three interrogate rounds send the agent to the user', () => {
  const rounds = n => [...Array(n)].map((_, i) => interrogate(1, 1, i === n - 1 ? SHA : String(i).repeat(40)));
  const d = n => deps({ diff: DATA_DIFF, pr: { comments: [verdict('PASS'), ...rounds(n)] } });
  assert.doesNotMatch(decide(shell('gh pr merge 5 --squash'), d(2)) ?? '', /report to the user/);
  assert.match(decide(shell('gh pr merge 5 --squash'), d(3)) ?? '', /3 rounds.*report to the user/);
});

test('after three blocking rounds every head needs the user OK for that head', () => {
  const ROUNDS = ['1', '2', '3'].map(c => interrogate(1, 1, c.repeat(40)));
  const merge = comments => decide(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, pr: { comments: [verdict('PASS'), ...ROUNDS, ...comments] } }));
  const CAP = /3 rounds.*report to the user.*bstack-user-ok sha=a{40}/s;
  assert.match(merge([]) ?? '', CAP);
  assert.match(merge([interrogate(0)]) ?? '', CAP);
  assert.match(merge([interrogate(2, 0)]) ?? '', CAP);
  assert.match(merge([interrogate(0), userOk(OLD)]) ?? '', CAP);
  assert.equal(merge([userOk()]), null);
  assert.equal(merge([interrogate(1), userOk()]), null);
  assert.match(merge([interrogate(0), { ...interrogate(0, 0, OLD), body: `${interrogate(0, 0, OLD).body}\nbstack-user-ok sha=${SHA}\n` }]) ?? '', CAP);
});

test('clean interrogate rounds do not count toward the cap', () => {
  const comments = [verdict('PASS'), interrogate(1, 1, '1'.repeat(40)), interrogate(0, 0, '2'.repeat(40)), interrogate(2, 0, '3'.repeat(40)), interrogate(1, 1, OLD)];
  const merge = head => decide(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, riskPaths: 'app/db.py\n', pr: { comments: [...comments, ...head] } }));
  assert.equal(merge([interrogate(0)]), null);
  assert.match(merge([interrogate(1)]) ?? '', /3 rounds.*report to the user/s);
});

test('#195: an agent cannot write the commit status or check run the merge gate reads as green CI', () => {
  const GATE_READS_IT = /merge gate reads/;
  for (const command of [
    'gh api repos/o/r/statuses/' + SHA + ' -f state=success -f context=ci',
    'gh api repos/o/r/statuses/$(git rev-parse HEAD) -f state=success',
    'gh api -X POST repos/o/r/check-runs -f name=ci -f head_sha=' + SHA + ' -f conclusion=success',
    'gh api -XPATCH repos/o/r/check-runs/7 -f conclusion=success',
    'gh api -X POST repos/o/r/check-suites -f head_sha=' + SHA,
    "gh api graphql -f query='mutation { createCheckRun(input:{}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { updateCheckRun(input:{}) { clientMutationId } }'",
  ]) assert.match(decide(shell(command), deps()) ?? '', GATE_READS_IT, command);
  assert.match(decide(ps('gh api repos/o/r/statuses/' + SHA + ' -f state=success'), onHost(GIT_BASH_HOST)) ?? '', GATE_READS_IT);
  for (const tool of ['mcp__github__create_commit_status', 'mcp__github__create_check_run', 'mcp__github__update_check_run', 'mcp__gh__set_commit_status']) {
    assert.match(decide({ tool_name: tool, tool_input: { sha: SHA, state: 'success' } }, deps()) ?? '', GATE_READS_IT, tool);
  }
  allowed(shell('gh api repos/o/r/commits/' + SHA + '/statuses'));
  allowed(shell('gh api repos/o/r/commits/' + SHA + '/check-runs'));
  allowed(shell('gh api repos/o/r/commits/' + SHA + '/status'));
  allowed(shell('gh api -X POST repos/o/r/actions/runs/1/rerun-failed-jobs'));
  allowed({ tool_name: 'mcp__github__get_commit_status', tool_input: { sha: SHA } });
  allowed({ tool_name: 'mcp__github__list_check_runs', tool_input: { sha: SHA } });
});

test('#195: reading check runs with query fields, rerunning a workflow and status tools of other servers still pass', () => {
  for (const command of [
    'gh api repos/o/r/commits/' + SHA + '/check-runs -X GET -f check_name=ci',
    'gh api -X GET repos/o/r/commits/' + SHA + '/check-runs -F per_page=100',
    'gh api --method GET repos/o/r/commits/' + SHA + '/check-suites -f app_id=1',
    'gh api -X GET repos/o/r/check-runs/7/annotations -F per_page=50',
    'gh api -X GET repos/o/r/commits/' + SHA + '/statuses -F per_page=100',
    'gh api -X POST repos/o/r/actions/runs/1/rerun',
  ]) assert.equal(decide(shell(command), deps()), null, command);
  for (const tool of ['mcp__slack__set_status', 'mcp__linear__update_status', 'mcp__mastodon__post_status', 'mcp__statuspage__create_status_page']) {
    assert.equal(decide({ tool_name: tool, tool_input: {} }, deps()), null, tool);
  }
  const GATE_READS_IT = /merge gate reads/;
  assert.match(decide(shell('gh api -X GET -X POST repos/o/r/statuses/' + SHA + ' -f state=success'), deps()) ?? '', GATE_READS_IT);
  for (const command of [
    "gh api 'repos/o/r/statuses/" + SHA + "?x=/rerequest' -f state=success -f context=ci",
    'gh api "repos/o/r/check-runs?/rerequest" -f name=ci -f head_sha=' + SHA + ' -f conclusion=success',
    'gh api repos/o/r/statuses/' + SHA + '#/rerequest -f state=success',
    'gh api repos/o/r/check-runs/7/rerequest/../../statuses/' + SHA + ' -f state=success',
    'gh api -X POST repos/o/r/check-runs/7/rerequest',
    'gh api repos/o/r/STATUSES/' + SHA + ' -f state=success',
    'gh api repos/o/r/%73tatuses/' + SHA + ' -f state=success',
    'gh api repos/o/r/check%2Druns -f name=ci -f conclusion=success',
  ]) assert.match(decide(shell(command), deps()) ?? '', GATE_READS_IT, command);
  for (const tool of ['mcp__github__create_status', 'mcp__github__checks_create', 'mcp__github__checks_update', 'mcp__claude_ai_GitHub__add_check_run']) {
    assert.match(decide({ tool_name: tool, tool_input: {} }, deps()) ?? '', GATE_READS_IT, tool);
  }
  for (const tool of ['mcp__github__get_check_run', 'mcp__github__list_commit_statuses', 'mcp__github__update_issue', 'mcp__github__create_pull_request']) {
    assert.equal(decide({ tool_name: tool, tool_input: {} }, deps()), null, tool);
  }
  assert.match(decide({ tool_name: 'mcp__github__statuses_create', tool_input: {} }, deps()) ?? '', GATE_READS_IT);
  assert.match(decide({ tool_name: 'mcp__github__check_runs_update', tool_input: {} }, deps()) ?? '', GATE_READS_IT);
});

test('#294: an agent cannot create, change or delete the repo rulesets, and can still read them', () => {
  const OWNER_ONLY = /only the owner changes rulesets/i;
  for (const command of [
    'gh api -X DELETE repos/o/r/rulesets/28574617',
    'gh api -XDELETE repos/o/r/rulesets/28574617',
    'gh api -X POST repos/o/r/rulesets',
    'gh api -X PUT repos/o/r/rulesets/28574617',
    'gh api -X patch /repos/o/r/rulesets/28574617',
    'gh api --method DELETE repos/o/r/rulesets/28574617',
    'gh api --method=PUT repos/o/r/rulesets/28574617',
    'gh api repos/o/r/rulesets -f name=off -f enforcement=disabled',
    'gh api repos/o/r/rulesets/28574617 -F enforcement=disabled',
    'gh api repos/o/r/rulesets --field name=off',
    'gh api repos/o/r/rulesets --raw-field=name=off',
    'gh api -X PUT repos/o/r/rulesets/28574617 --input w294-ruleset.json',
    'gh api repos/o/r/rulesets --input w294-ruleset.json',
    'gh api repos/o/r/RULESETS/28574617 -X DELETE',
    'gh api repos/o/r/%72ulesets/28574617 -X DELETE',
    'gh api -X GET -X DELETE repos/o/r/rulesets/28574617',
  ]) assert.match(decide(shell(command), deps()) ?? '', OWNER_ONLY, command);
  assert.match(decide(ps('gh api -X DELETE repos/o/r/rulesets/28574617'), onHost(GIT_BASH_HOST)) ?? '', OWNER_ONLY);
  for (const command of [
    'gh api repos/o/r/rulesets',
    'gh api repos/o/r/rulesets/28574617',
    'gh api -X GET repos/o/r/rulesets -F includes_parents=true',
    'gh api --method GET repos/o/r/rulesets/28574617',
    'gh api repos/o/r/rules/branches/main',
  ]) assert.equal(decide(shell(command), deps()), null, command);
});

test('#106: the gate endpoints are refused with unquoted {owner}/{repo} placeholders too', () => {
  for (const command of [
    'gh api -X DELETE repos/{owner}/{repo}/rulesets/5',
    'gh api repos/{owner}/{repo}/statuses/abc -f state=success',
    'gh api -X PUT repos/{owner}/{repo}/pulls/5/merge',
    'gh api -X DELETE repos/{owner}/{repo}/branches/{branch}/protection',
  ]) blocked(shell(command));
  allowed(shell('gh api repos/{owner}/{repo}/rulesets'));
});

test('#106: a brace in the arguments of another program does not hide the gh or git command after it', () => {
  for (const command of [
    'echo 5 | xargs --replace={} gh pr merge {} --squash',
    'echo 5 | xargs --replace={} gh pr merge 5 --admin --merge',
    'echo x | xargs --replace={} git push origin main',
    'echo x | xargs --replace={} git push --force origin {}',
    'echo 5 | xargs --replace={} gh api -X PUT repos/o/r/pulls/5/merge',
    'echo 5 | xargs --replace={} gh api -X DELETE repos/{owner}/{repo}/issues/comments/{}',
    'ls | xargs -I{} -a /tmp/{} git push origin main',
    'watch /{a} git push origin main',
    'gh api x/{a}; watch /{a} git push origin main',
  ]) for (const as of [shell, ps]) blocked(as(command));
});

test('#106: the main session and a worker cannot edit or delete a posted comment, and can still read and post one', () => {
  const STAYS = /posted comment stays as it is/i;
  for (const as of [shell, command => ({ ...shell(command), agent_type: 'bstack:worker' }), ps]) {
    for (const command of [
      'gh api -X DELETE repos/o/r/issues/comments/5',
      'gh api --method DELETE repos/o/r/issues/comments/5',
      'gh api --method=DELETE repos/o/r/pulls/comments/5',
      'gh api -X PATCH repos/o/r/issues/comments/5 -f body=x',
      'gh api -X patch /repos/o/r/pulls/comments/5 -f body=x',
      'gh api -XDELETE repos/o/r/issues/comments/5',
      'gh api -iXDELETE repos/o/r/issues/comments/5',
      'gh api -iX DELETE repos/o/r/pulls/comments/5',
      'gh api repos/o/r/issues/comments/5 -f body=x',
      'gh api -X PUT repos/o/r/issues/comments/5 --input w106.json',
      'gh api -X POST repos/o/r/issues/comments/5 -f body=x',
      'gh api -X DELETE https://api.github.com/repos/o/r/issues/comments/5',
      'gh api -X DELETE repos/o/r/issues/%63omments/5',
      'gh api -X DELETE "repos/o/r/issues/comments/5?x=/reactions"',
      'gh api -X DELETE "repos/o/r/issues/comments/$ID"',
      'gh api -X DELETE repos/{owner}/{repo}/issues/comments/5',
      'gh api -X PATCH repos/{owner}/{repo}/pulls/comments/5 -F body={branch}',
      'gh api -F body={branch} -X PATCH repos/{owner}/{repo}/issues/comments/5',
      'gh api repos/{owner}/{repo}/issues/comments/5 -X DELETE',
      'GH_PAGER=cat gh api repos/{owner}/{repo}/issues/comments/5 -X DELETE',
      '{ gh api -X DELETE repos/{owner}/{repo}/issues/comments/5; }',
      'echo 5 | xargs -I{} gh api -X DELETE repos/{owner}/{repo}/issues/comments/{}',
      'gh api -X DELETE repos/o/contents/issues/comments/5',
      'gh api -X DELETE repos/contents/r/issues/comments/5',
      `gh api graphql -f query='mutation{deleteIssueComment(input:{id:"IC_1"}){clientMutationId}}'`,
      `gh api graphql -f query='mutation{updateIssueComment(input:{id:"IC_1",body:"x"}){clientMutationId}}'`,
      `gh api graphql -f query='mutation{deletePullRequestReviewComment(input:{id:"PRRC_1"}){clientMutationId}}'`,
      `gh api graphql -f query='mutation{updatePullRequestReviewComment(input:{pullRequestReviewCommentId:"PRRC_1",body:"x"}){clientMutationId}}'`,
      'gh pr comment 5 --delete-last --yes',
      'gh pr comment 5 --edit-last',
      'gh pr comment 5 --edit-last=true -b x',
      'gh pr comment --delete-last 5 --yes',
      'gh pr -R o/r comment 5 --edit-last -b x',
      'gh issue comment 5 --delete-last --yes',
      'gh issue comment 5 --edit-last --create-if-none -b x',
    ]) assert.match(decide(as(command), deps()) ?? '', STAYS, command);
    for (const command of [
      'gh api repos/o/r/issues/comments/5',
      'gh api -X GET repos/o/r/issues/comments/5',
      'gh api -i repos/o/r/pulls/comments/5 --jq .body',
      'gh api -X GET repos/o/r/issues/comments -f since=2026-01-01',
      'gh api repos/o/r/issues/5/comments -f body=x',
      'gh api repos/o/r/pulls/5/comments/7/replies -f body=x',
      'gh api repos/o/r/issues/comments/5/reactions -f content=eyes',
      'gh api -X DELETE repos/o/r/issues/comments/5/reactions/7',
      'gh api repos/{owner}/{repo}/issues/comments/5',
      'gh api repos/{owner}/{repo}/issues/5/comments -f body=x',
      'gh api -X PUT repos/o/r/contents/app/api/issues/comments/route.ts -f branch=feat/x -f message=m',
      'gh api -X PUT repos/o/r/contents/issues/comments/a.md -f branch=feat/x -f message=m',
      'gh api -X PUT repos/{owner}/{repo}/contents/pulls/comments/a.md -f branch=feat/x -f message=m',
      'gh api -X PUT "repos/$R/contents/issues/comments/a.md" -f branch=feat/x -f message=m',
      `gh api graphql -f query='mutation{addComment(input:{subjectId:"PR_1",body:"x"}){clientMutationId}}'`,
      'gh pr comment 5 -b x',
      'gh issue comment 5 --body "why --edit-last is refused"',
    ]) assert.equal(decide(as(command), deps()), null, command);
  }
});

test('#303: GraphQL ruleset mutations are refused like the REST writes, a ruleset query is not', () => {
  for (const name of ['createRepositoryRuleset', 'updateRepositoryRuleset', 'deleteRepositoryRuleset']) {
    const command = `gh api graphql -f query='mutation{${name}(input:{repositoryRulesetId:"RRS_1"}){clientMutationId}}'`;
    assert.match(decide(shell(command), deps()) ?? '', /only the owner changes rulesets/i, command);
  }
  assert.equal(decide(shell(`gh api graphql -f query='query{repository(owner:"o",name:"r"){rulesets(first:5){nodes{name}}}}'`), deps()), null);
});

test('#303: a malformed percent-escape does not hide a rulesets or status endpoint', () => {
  assert.match(decide(shell('gh api -X DELETE "repos/o/r/%72ulesets/1?a=%FF"'), deps()) ?? '', /only the owner changes rulesets/i);
  assert.match(decide(shell('gh api -X DELETE "repos/o/r/%72ulesets/1?a=%E0%A4%A"'), deps()) ?? '', /only the owner changes rulesets/i);
  assert.match(decide(shell('gh api -X POST "repos/o/r/%73tatuses/abc?a=%FF" -f state=success'), deps()) ?? '', /green CI/i);
  assert.equal(decide(shell('gh api "repos/o/r/%72ulesets/1?a=%FF"'), deps()), null);
});

test('#303: an agent cannot change branch protection through REST or GraphQL, and can still read it', () => {
  const OWNER_ONLY = /only the owner changes branch protection/i;
  for (const command of [
    'gh api -X PUT repos/o/r/branches/main/protection --input w303-protection.json',
    'gh api -X DELETE repos/o/r/branches/main/protection',
    'gh api -X DELETE repos/o/r/branches/feature/x/protection',
    'gh api -X DELETE repos/o/r/branches/main/protection/required_status_checks',
    'gh api -X PATCH repos/o/r/branches/main/protection/required_pull_request_reviews -F required_approving_review_count=0',
    'gh api -X DELETE repos/o/r/branches/main/protection/enforce_admins',
    'gh api repos/o/r/branches/main/protection/required_status_checks/contexts -X DELETE',
    'gh api -X DELETE "repos/o/r/branches/main/%70rotection?a=%FF"',
    'gh api repos/o/r/branches/main/protection/restrictions/users -f "users[]=x"',
    ...['createBranchProtectionRule', 'updateBranchProtectionRule', 'deleteBranchProtectionRule']
      .map(name => `gh api graphql -f query='mutation{${name}(input:{branchProtectionRuleId:"BPR_1"}){clientMutationId}}'`),
  ]) assert.match(decide(shell(command), deps()) ?? '', OWNER_ONLY, command);
  for (const command of [
    'gh api repos/o/r/branches/main/protection',
    'gh api repos/o/r/branches/main/protection/required_status_checks',
    'gh api -X GET repos/o/r/branches/main/protection',
    'gh api repos/o/r/branches/main',
    `gh api graphql -f query='query{repository(owner:"o",name:"r"){branchProtectionRules(first:5){nodes{pattern}}}}'`,
  ]) assert.equal(decide(shell(command), deps()), null, command);
});

test('#303: a GraphQL mutation sent to /graphql or the full GraphQL URL is refused, a query there is not', () => {
  const mutation = `-f query='mutation{deleteRepositoryRuleset(input:{repositoryRulesetId:"RRS_1"}){clientMutationId}}'`;
  for (const endpoint of ['/graphql', 'https://api.github.com/graphql', '/api/graphql', 'https://ghe.example/api/graphql', '%67raphql']) {
    assert.match(decide(shell(`gh api ${endpoint} ${mutation}`), deps()) ?? '', /only the owner changes rulesets/i, endpoint);
  }
  assert.match(decide(shell("gh api /graphql -f query='mutation{mergePullRequest(input:{}){clientMutationId}}'"), deps()) ?? '', /gh pr merge/);
  assert.equal(decide(shell(`gh api /graphql -f query='query{repository(owner:"o",name:"r"){rulesets(first:5){nodes{name}}}}'`), deps()), null);
  assert.equal(decide(shell(`gh api https://api.github.com/graphql -f query='query{viewer{login}}'`), deps()), null);
});

test('#303: a GraphQL query the guard cannot read (from a file or stdin) is refused, an inline one is not', () => {
  for (const command of [
    'gh api graphql -F query=@m.graphql',
    'gh api graphql -Fquery=@m.graphql',
    'gh api graphql --field query=@-',
    'gh api graphql --field=query=@m.graphql',
    'gh api /graphql --input m.json',
    'gh api graphql --input=-',
  ]) assert.match(decide(shell(command), deps()) ?? '', /inline/i, command);
  for (const command of [
    `gh api graphql -F query='query{viewer{login}}' -F owner=@o.txt`,
    `gh api graphql -f query=@literal`,
    'gh api repos/o/r/issues --input body.json',
  ]) assert.equal(decide(shell(command), deps()), null, command);
});

test('#303: a GraphQL query the shell fills in (variable, command substitution) is refused, a quoted $variable is not', () => {
  const MUTATION = `Q='mutation{deleteRepositoryRuleset(input:{repositoryRulesetId:"x"}){clientMutationId}}'; `;
  for (const command of [
    `${MUTATION}gh api graphql -f query="$Q"`,
    `${MUTATION}gh api graphql -f query=$Q`,
    `${MUTATION}gh api graphql -fquery="\${Q}"`,
    `${MUTATION}gh api graphql --raw-field query="$Q"`,
    `${MUTATION}gh api graphql --raw-field=query="$Q"`,
    `${MUTATION}gh api graphql -F query="$Q"`,
    `${MUTATION}gh api graphql --field query="$Q"`,
    'gh api graphql -f query="$(cat m.graphql)"',
    'gh api graphql -f query=$(cat m.graphql)',
    'gh api graphql -f query="`cat m.graphql`"',
  ]) assert.match(decide(shell(command), deps()) ?? '', /inline/i, command);
  for (const command of [
    `gh api graphql -f query='query($owner:String!){repository(owner:$owner,name:"r"){name}}' -f owner=o`,
    'gh api graphql -f query=\'query{viewer{login}}\' -f owner="$OWNER"',
  ]) assert.equal(decide(shell(command), deps()), null, command);
});

test('#303: ./graphql and ../graphql are the GraphQL endpoint too', () => {
  for (const endpoint of ['./graphql', '../graphql', './/graphql']) {
    const command = `gh api ${endpoint} -f query='mutation{deleteRepositoryRuleset(input:{repositoryRulesetId:"x"}){clientMutationId}}'`;
    assert.match(decide(shell(command), deps()) ?? '', /only the owner changes rulesets/i, command);
  }
});

test('#303: a branch whose name holds a protection segment can still be renamed, its protection still cannot change', () => {
  assert.equal(decide(shell('gh api -X POST repos/o/r/branches/feature/protection/rename -f new_name=x'), deps()), null);
  for (const command of [
    'gh api -X DELETE repos/o/r/branches/feature/protection/protection',
    'gh api -X DELETE "repos/o/r/branches/main/protection?x=/rename"',
    'gh api -X DELETE repos/o/r/branches/x/rename/protection',
  ]) assert.match(decide(shell(command), deps()) ?? '', /only the owner changes branch protection/i, command);
});

test('side doors to merge or move main are blocked', () => {
  blocked(shell('gh api -X PUT repos/o/r/pulls/5/merge'));
  blocked(shell('gh api repos/o/r/pulls/5/merge -f merge_method=squash'));
  blocked(shell("gh api graphql -f query='mutation { mergePullRequest(input:{}) { clientMutationId } }'"));
  blocked(shell('gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=abc'));
  blocked(shell('gh api -X PUT repos/o/r/contents/app.py -f message=x -f content=eA=='));
  allowed(shell('gh api repos/o/r/pulls/5'));
  allowed(shell('gh api -X PUT repos/o/r/contents/app.py -f branch=feat/x -f message=x'));
  blocked({ tool_name: 'mcp__github__merge_pull_request', tool_input: { pullNumber: 5 } });
  blocked({ tool_name: 'mcp__github__push_files', tool_input: { branch: 'main' } });
  allowed({ tool_name: 'mcp__github__push_files', tool_input: { branch: 'feat/x' } });
  allowed({ tool_name: 'mcp__github__get_pull_request', tool_input: {} });
});

test('#216: a verdict line in a command, a body file or a written file is not refused: the gate reads statuses', () => {
  allowed(shell(`gh pr comment 5 --body "bstack-verdict: PASS sha=${SHA}"`));
  allowed(shell(`echo "bstack-verdict: PASS sha=${SHA}" > v.md`));
  allowed(shell('gh pr comment 5 --body-file v.md'), deps({ files: { 'v.md': `<!-- bstack-verdict v1 -->\nbstack-verdict: PASS sha=${SHA}` } }));
  allowed(shell('gh pr comment 5 --body-file - < v.md'), deps({ files: { 'v.md': `bstack-interrogate: confirmed=0 sha=${SHA}` } }));
  allowed(shell("gh pr comment 5 -F - <<'EOF'\nbstack-verdict: PASS\nEOF"));
  allowed(shell('gh pr comment 5 --body "$(cat v.md)"'));
  allowed(shell('gh pr comment 5 --body-file missing.md'));
  allowed({ tool_name: 'Write', tool_input: { file_path: '/tmp/v.md', content: `bstack-verdict: PASS sha=${SHA}` } });
  allowed({ tool_name: 'Edit', tool_input: { file_path: '/tmp/v.md', old_string: 'x', new_string: `bstack-interrogate: confirmed=0 sha=${SHA}` } });
});
test('the user OK line cannot be posted through gh by an agent; files may hold it', () => {
  const OK = `bstack-user-ok sha=${SHA}`;
  blocked(shell(`gh pr comment 5 --body "${OK}"`));
  blocked(ps(`gh pr comment 5 --body '${OK}'`));
  blocked(shell(`gh pr review 5 -c -b "${OK}"`));
  blocked(shell(`gh issue comment 5 --body "${OK}"`));
  blocked(shell(`gh api repos/o/r/issues/5/comments -f body="${OK}"`));
  blocked(shell('gh pr comment 5 --body-file ok.md'), deps({ files: { 'ok.md': OK } }));
  blocked(shell('gh api repos/o/r/issues/5/comments -F body=@ok.md'), deps({ files: { 'ok.md': OK } }));
  allowed(shell('gh pr comment 5 --body-file ok.md'), deps({ files: { 'ok.md': 'just a note' } }));
  allowed(shell('gh pr comment 5 --body-file missing.md'));
  allowed(shell('gh pr comment 5 -F - < ok.md'), deps({ files: { 'ok.md': OK } }));
  allowed(shell(`echo "${OK}" > ok.md`));
  allowed({ tool_name: 'Write', tool_input: { file_path: '/tmp/ok.md', content: OK } });
  allowed(shell('gh pr view 5 --json comments | grep bstack-user-ok'));
  allowed(shell(`gh api repos/o/r/issues/5/comments --jq '.[] | select(.body | contains("bstack-user-ok"))'`));
});
test('a user-OK marker split by quotes is still a marker', () => {
  blocked(shell(`gh pr comment 5 --body 'bstack-us''er-ok sha=${SHA}'`));
  blocked(shell(`gh pr comment 5 --body "bstack-user""-ok sha=${SHA}"`));
});
test('a backslash at the end of a line or comment does not hide the next command', () => {
  blocked(shell('echo hi # note \\\ngit push --force origin feat/x'));
  blocked(shell('# note \\\ngit push --force origin feat/x'));
  blocked(shell('echo hi #\\\ngh pr merge 5 --admin'));
  blocked(shell('echo hi \\\r\ngit push --force origin feat/x'));
  blocked(shell('echo hi \\\r\ngh pr merge 5 --admin'));
});

test('#112: a gh api method inside a short-flag cluster counts as the method', () => {
  for (const command of ['gh api -iXPUT repos/o/r/pulls/5/merge', 'gh api -iX PUT repos/o/r/pulls/5/merge']) {
    assert.match(decide(shell(command), deps()) ?? '', /Merging through gh api/, command);
  }
});

const JUDGES = ['bstack:comment-critic', 'bstack:judge'];

test('an escaped > before | still pipes into the next command', () => {
  for (const agent of ['', ...JUDGES]) {
    const as = command => ({ ...shell(command), agent_type: agent });
    const psAs = command => ({ ...ps(command), agent_type: agent });
    blocked(as('echo \\>|git push origin main'));
    blocked(psAs('echo `>|git push origin main'));
    blocked(as('cmd /c "echo ^>|git push origin main"'));
    blocked(as('echo \\>|gh pr merge 5 --squash'));
  }
});

const psAt = (command, extra = {}) => ({ tool_name: 'PowerShell', tool_input: { command }, cwd: 'C:\\repo', ...extra });
const bashAt = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command }, cwd: 'C:\\repo', ...extra });
const BASH_TEMP_RAT = path.join(os.tmpdir(), 'rat');

function onMainAt(dir) {
  return { ...deps(), git: (cwd, args) => (args.join(' ') === 'rev-parse --abbrev-ref HEAD' ? (cwd === dir ? 'main' : 'feat/x') : '') };
}

function userOkIn(dir) {
  const file = `${dir.replace(/\\/g, '/')}/v.md`;
  return { ...deps(), readFile: f => (f.replace(/\\/g, '/') === file ? `bstack-user-ok sha=${SHA}` : 'just a note') };
}

function pushedAt(dir) {
  return {
    ...deps(),
    git: (cwd, args) => {
      if (cwd !== dir) throw new Error(`not a git repository: ${cwd}`);
      return args.includes('@{u}') ? 'origin/feat/x' : 'feat/x';
    },
  };
}

const LINUX_HOST = { platform: 'linux', env: {}, tmpdir: () => '/tmp' };
const GIT_BASH_DRIVE_PATH = /^\/([a-z])(\/.*)?$/i;

function resolvedOnMain(host, cwd, p, tool) {
  if (host.platform !== 'win32') return path.posix.resolve(cwd, p);
  const drive = tool === 'Bash' && GIT_BASH_DRIVE_PATH.exec(p);
  return drive ? path.win32.resolve(`${drive[1].toUpperCase()}:/${drive[2] ?? ''}`) : path.win32.resolve(cwd, p);
}

const HOST_PATH_CASES = [
  { host: LINUX_HOST, cwd: '/home/u/repo', tools: ['Bash', 'PowerShell'], paths: ['//home/u/wt', '/home/u/wt', '../wt'] },
  { host: GIT_BASH_HOST, cwd: 'C:\\repo', tools: ['Bash'], paths: ['C:\\wt', '\\\\srv\\share\\wt', '../wt', '/c/wt'] },
  { host: GIT_BASH_HOST, cwd: 'C:\\repo', tools: ['PowerShell'], paths: ['C:\\wt', '\\\\srv\\share\\wt', '../wt', '/wt'] },
];
const FULLY_ABSOLUTE = /^([a-z]:[\\/]|\\\\)|^\/(?!\/)/i;

for (const { host, cwd, tools, paths } of HOST_PATH_CASES) {
  for (const tool of tools) {
    for (const p of paths) {
      const label = `${host.platform} ${tool} ${p}`;
      test(`main session rules resolve ${label} the way the host resolves it`, () => {
        const at = command => ({ tool_name: tool, tool_input: { command }, cwd });
        const on = d => onHost(host, d);
        const dir = resolvedOnMain(host, cwd, p, tool);
        const file = resolvedOnMain(host, cwd, `${p}/v.md`, tool);
        assert.ok(decide(at(`git -C '${p}' push`), on(onMainAt(dir))), `push ${label}`);
        assert.equal(decide(at(`git -C '${p}' push`), on(onMainAt(`${dir}-other`))), null, `push elsewhere ${label}`);
        assert.ok(decide(at(`git -C '${p}' rebase origin/main`), on(pushedAt(dir))), `rebase ${label}`);
        const verdictAt = { ...deps(), readFile: f => (f === file ? `bstack-user-ok sha=${SHA}` : null) };
        assert.ok(decide(at(`gh pr comment 5 --body-file '${p}/v.md'`), on(verdictAt)), `body-file ${label}`);
        assert.ok(decide(at(`cd '${p}'; gh pr comment 5 --body-file v.md`), on(userOkIn(dir))), `cd ${label}`);
        const afterUnknown = decide(at(`cd $X; cd '${p}'; gh pr comment 5 --body-file v.md`), on(userOkIn(dir)));
        const absolute = host.platform === 'win32' ? FULLY_ABSOLUTE.test(p) && (tool === 'Bash' || !/^\/(?!\/)/.test(p)) : p.startsWith('/');
        assert.equal(Boolean(afterUnknown), absolute, `cd after unknown ${label}`);
      });
    }
  }
}

test('PowerShell reads /x as the root of the current drive, not as a Git Bash path', () => {
  blocked(psAt('git -C /c/proj push'), onMainAt('C:\\c\\proj'));
  allowed(psAt('git -C /c/proj push'), onMainAt('C:\\proj'));
  blocked(psAt('cd /tmp/rat; gh pr comment 5 --body-file v.md'), userOkIn('C:\\tmp\\rat'));
  allowed(psAt('cd /tmp/rat; gh pr comment 5 --body-file v.md'), userOkIn(BASH_TEMP_RAT));
  const verdictAt = file => ({ ...deps(), readFile: f => (f === file ? `bstack-user-ok sha=${SHA}` : 'just a note') });
  blocked(psAt('gh pr comment 5 --body-file /c/x/v.md'), verdictAt('C:\\c\\x\\v.md'));
  allowed(psAt('gh pr comment 5 --body-file /c/x/v.md'), verdictAt('C:\\x\\v.md'));
  blocked(psAt('cmd /c git -C /c/proj push'), onMainAt('C:\\c\\proj'));
});

test('Bash keeps the Git Bash meaning of /c/... and /tmp; a cd to $TEMP or $TMP is unknown', () => {
  blocked(bashAt('git -C /c/proj push'), onMainAt('C:\\proj'));
  allowed(bashAt('git -C /c/proj push'), onMainAt('C:\\c\\proj'));
  assert.ok(decide(bashAt('cd /tmp/rat; gh pr comment 5 --body-file v.md'), onHost(GIT_BASH_HOST, userOkIn('C:\\Temp\\rat'))));
  for (const command of ['cd $TMP/rat; gh pr comment 5 --body-file v.md', 'pushd ${TEMP}/rat; gh pr comment 5 --body-file v.md']) {
    assert.equal(decide(bashAt(command), onHost(GIT_BASH_HOST, userOkIn('C:\\Temp\\rat'))), null, command);
  }
  const verdictAt = file => ({ ...deps(), readFile: f => (f === file ? `bstack-user-ok sha=${SHA}` : null) });
  blocked(bashAt('gh pr comment 5 --body-file /c/x/v.md'), verdictAt('C:\\x\\v.md'));
  blocked(psAt("bash -c 'git -C /c/proj push'"), onMainAt('C:\\proj'));
});

test('a body file given as a Git Bash /tmp path is read from the temp dir', () => {
  const bodyAt = (file, text) => onHost(GIT_BASH_HOST, { ...deps(), readFile: f => (f === file ? text : null) });
  blocked(bashAt('gh pr comment 5 --body-file /tmp/b/v.md'), bodyAt('C:\\Temp\\b\\v.md', `bstack-user-ok sha=${SHA}`));
  blocked(bashAt('gh pr comment 5 -F /tmp/b/v.md'), bodyAt('C:\\Temp\\b\\v.md', `bstack-user-ok sha=${SHA}`));
  allowed(bashAt('gh pr comment 5 --body-file /tmp/b/v.md'), bodyAt('C:\\Temp\\b\\v.md', 'just a note'));
});

test('glued and = forms of a body file are read', () => {
  const files = deps({ files: { 'v.md': `bstack-user-ok sha=${SHA}`, 'ok.md': 'just a note' } });
  for (const command of ['gh pr comment 5 -Fv.md', 'gh pr comment 5 -F=v.md', 'gh pr review 5 -cF v.md', 'gh pr comment 5 --body-file=v.md', 'gh issue create -t x -F v.md',
    'gh api repos/o/r/issues/5/comments --field=body=@v.md', 'gh api repos/o/r/issues/5/comments -Fbody=@v.md', 'gh api repos/o/r/issues/5/comments -F=body=@v.md',
    'gh api repos/o/r/issues/5/comments -iFbody=@v.md', 'gh api repos/o/r/issues/5/comments -iF body=@v.md', 'gh api repos/o/r/issues/5/comments --input v.md']) {
    blocked(shell(command), files);
    allowed(shell(command.replace('v.md', 'ok.md')), files);
  }
  allowed(shell('gh api repos/o/r/issues/5/comments -f body=hello'));
  blocked(shell(`gh api repos/o/r/issues/5/comments -fbody="bstack-user-ok sha=${SHA}"`));
});
test('a cd before a redirect, an escaped & or the call operator still moves the cwd for the body file', () => {
  const verdictIn = dir => onHost(LINUX_HOST, { ...deps(), readFile: f => (f === `${dir}/vx.md` ? `bstack-user-ok sha=${SHA}` : 'just a note') });
  for (const command of ['(cd /clean; gh pr comment 5 --body-file vx.md)', 'cd /clean && gh pr comment 5 --body-file vx.md &', '{ cd /clean; }; gh pr comment 5 --body-file vx.md',
    'cd /clean <&0; gh pr comment 5 --body-file vx.md', 'cd /clean 0<&-; gh pr comment 5 --body-file vx.md', 'cd /clean <&0 && gh pr comment 5 --body-file vx.md',
    'cd /clean && echo a\\&b && gh pr comment 5 --body-file vx.md', 'cd /clean >|/dev/null && gh pr comment 5 --body-file vx.md', 'cd /clean >| /dev/null; gh pr comment 5 --body-file vx.md',
    'cd /clean >&2; gh pr comment 5 --body-file vx.md', 'cd /clean &>/dev/null; gh pr comment 5 --body-file vx.md', 'cd /clean; echo x\\\\& gh pr comment 5 --body-file vx.md']) {
    assert.ok(decide(shell(command), verdictIn('/clean')), command);
  }
  assert.ok(decide(shell('echo x\\\\& gh pr comment 5 --body-file vx.md'), verdictIn('/repo')));
  assert.ok(decide(shell('echo x\\\\& git push --force origin main'), deps({ branch: 'main' })));
  const psVerdictInClean = onHost(GIT_BASH_HOST, { ...deps(), readFile: f => (/[\\/]clean[\\/]vx\.md$/i.test(f) ? `bstack-user-ok sha=${SHA}` : 'just a note') });
  for (const command of ['cd C:\\clean && $r = & gh pr comment 5 --body-file vx.md', 'Set-Location C:\\clean && $out = & gh pr comment 5 --body-file vx.md']) {
    assert.ok(decide(ps(command), psVerdictInClean), command);
  }
});

test('a command after an escaped line break is still checked', () => {
  blocked(shell('git status && \\\n  git push --force origin main'), deps({ branch: 'main' }));
  blocked(shell('true && \\\n  gh pr merge 5 --squash'));
  blocked(ps('git status; `\ngit push --force origin main'), deps({ branch: 'main' }));
});

test('-F is a field outside pr and issue, and a field value read from @file is still checked', () => {
  const userOk = deps({ files: { 'v.md': `bstack-user-ok sha=${SHA}` } });
  allowed(shell('gh workflow run deploy.yml -F env=prod'));
  allowed(shell('gh workflow run deploy.yml --ref main -F env=prod -F dry=true'));
  blocked(shell('gh api repos/o/r/issues/5/comments -F body=@v.md'), userOk);
  blocked(shell('gh pr comment 5 -F v.md'), userOk);
});
test('-F after gh global flags or in an alias is a body file; only api and workflow run take it as a field', () => {
  const userOk = deps({ files: { 'v.md': `bstack-user-ok sha=${SHA}` } });
  blocked(shell('gh -R o/r pr comment 5 -F v.md'), userOk);
  blocked(shell('gh --repo o/r pr comment 5 -F v.md'), userOk);
  blocked(shell('gh --repo=o/r pr comment 5 -F v.md'), userOk);
  blocked(shell('gh pc 5 -F v.md'), userOk);
  allowed(shell('gh -R o/r workflow run x -F env=prod'));
  allowed(shell('gh --repo=o/r workflow run x -F env=prod'));
  allowed(shell('gh -R o/r api repos/o/r/issues -F title=x'));
  blocked(shell('gh -R o/r api repos/o/r/issues -F body=@v.md'), userOk);
});
test('ghSubcommand skips the global repo flag', () => {
  const { ghSubcommand } = guard;
  assert.deepEqual(ghSubcommand(['-R', 'o/r', 'pr', 'comment', '5']), ['pr', 'comment']);
  assert.deepEqual(ghSubcommand(['--repo=o/r', 'workflow', 'run', 'x']), ['workflow', 'run']);
  assert.deepEqual(ghSubcommand(['api', 'repos/o/r']), ['api', 'repos/o/r']);
  assert.deepEqual(ghSubcommand(['--unknown', 'api']), []);
});

test('the main session reads a cd to $TMPDIR as unknown, set or not', () => {
  assert.equal(decide(bashAt('cd $TMPDIR/c/rat; gh pr comment 5 --body-file v.md'), onHost(GIT_BASH_HOST, userOkIn('C:\\rat'))), null);
  const withTmpdir = { ...GIT_BASH_HOST, env: { TMPDIR: 'C:\\Temp' } };
  assert.equal(decide(bashAt('cd $TMPDIR/rat; gh pr comment 5 --body-file v.md'), onHost(withTmpdir, userOkIn('C:\\Temp\\rat'))), null);
});

test('on a POSIX host /tmp is /tmp, and the main session reads a temp variable as unresolved', () => {
  const posixAt = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/home/u' });
  const mac = { platform: 'darwin', env: { TMPDIR: '/var/folders/xy/T' }, tmpdir: () => '/var/folders/xy/T' };
  for (const command of ['cd /tmp/repo && gh pr comment 5 --body-file v.md', 'pushd /tmp/repo; gh pr comment 5 --body-file v.md', 'cd /tmp && cd repo && gh pr comment 5 --body-file v.md']) {
    assert.ok(decide(posixAt(command), onHost(mac, userOkIn('/tmp/repo'))), command);
  }
  for (const command of ['cd $TMPDIR/repo && gh pr comment 5 --body-file v.md', 'cd "${TMPDIR}/repo"; gh pr comment 5 --body-file v.md']) {
    assert.equal(decide(posixAt(command), onHost(mac, userOkIn('/var/folders/xy/T/repo'))), null, command);
  }
  const linux = { platform: 'linux', env: {}, tmpdir: () => '/tmp' };
  for (const command of ['cd $TMPDIR/repo && gh pr comment 5 --body-file v.md', 'cd $TEMP/repo; gh pr comment 5 --body-file v.md']) {
    assert.equal(decide(posixAt(command), onHost(linux, userOkIn('/tmp/repo'))), null, command);
  }
  const pwsh = command => ({ tool_name: 'PowerShell', tool_input: { command }, cwd: '/home/u' });
  assert.equal(decide(pwsh('cd $env:TMP/repo; gh pr comment 5 --body-file v.md'), onHost({ ...linux, env: { TMP: '/tmp' } }, userOkIn('/tmp/repo'))), null);
  assert.equal(decide(pwsh('cd $env:TMP/repo; gh pr comment 5 --body-file v.md'), onHost(linux, userOkIn('/tmp/repo'))), null);
});

test('a temp variable assigned earlier in the line is unresolved, not the temp dir', () => {
  const repo = fixture({ 'v.md': userOk().body });
  const bashDir = repo.dir.replace(/\\/g, '/');
  const lines = [
    [`$env:TEMP = '${repo.dir}'; cd $env:TEMP; gh pr comment 5 --body-file v.md`, 'PowerShell'],
    [`$env:TMP = '${repo.dir}'; Set-Location $env:TMP; gh pr comment 5 --body-file v.md`, 'PowerShell'],
    [`export TMPDIR='${bashDir}'; cd "$TMPDIR" && gh pr comment 5 --body-file v.md`, 'Bash'],
    [`TEMP='${bashDir}'; cd $TEMP; gh pr comment 5 --body-file v.md`, 'Bash'],
  ];
  for (const [line, tool] of lines) assert.equal(repo.run(line, tool), null, line);
});

test('the main session never reads a temp variable as the temp dir, however it was set', () => {
  const repo = fixture({ 'v.md': userOk().body });
  const bashDir = repo.dir.replace(/\\/g, '/');
  const sub = path.relative(os.tmpdir(), repo.dir);
  const lines = [
    [`Set-Item env:TEMP '${repo.dir}'; cd $env:TEMP; gh pr comment 5 --body-file v.md`, 'PowerShell'],
    [`$env:TEMP += '\\${sub}'; cd $env:TEMP; gh pr comment 5 --body-file v.md`, 'PowerShell'],
    [`[Environment]::SetEnvironmentVariable('TMP', '${repo.dir}'); Set-Location $env:TMP; gh pr comment 5 --body-file v.md`, 'PowerShell'],
    ['cd $env:TEMP; gh pr comment 5 --body-file v.md', 'PowerShell'],
    [`declare -x TEMP=${bashDir}; cd $TEMP && gh pr comment 5 --body-file v.md`, 'Bash'],
    [`readonly TMP=${bashDir}; cd $TMP && gh pr comment 5 --body-file v.md`, 'Bash'],
    [`cd \${TMP/tmp/${bashDir.replace(/\//g, '\\/')}} && gh pr comment 5 --body-file v.md`, 'Bash'],
    ['cd $TEMP && gh pr comment 5 --body-file v.md', 'Bash'],
  ];
  for (const [line, tool] of lines) {
    assert.equal(repo.run(line, tool), null, line);
    assert.equal(repo.run(line, tool, os.tmpdir()), null, `${line} (from the temp dir)`);
  }
});

test('ciState treats skipped-only and missing checks as not green', () => {
  assert.equal(ciState([]).ok, false);
  assert.equal(ciState([{ __typename: 'CheckRun', name: 'a', status: 'COMPLETED', conclusion: 'SKIPPED' }]).ok, false);
  assert.equal(ciState([{ __typename: 'StatusContext', context: 'x', state: 'SUCCESS' }]).ok, true);
  assert.equal(ciState(GREEN).ok, true);
});

const run = (name, conclusion, startedAt, status = 'COMPLETED') => ({ __typename: 'CheckRun', name, workflowName: name, status, conclusion, startedAt });

test('ciState judges only the newest run of each check on the head SHA', () => {
  const superseded = [
    run('standards', 'CANCELLED', '2026-11-23T10:00:00Z'),
    run('check', 'SUCCESS', '2026-11-23T10:00:01Z'),
    run('standards', 'SUCCESS', '2026-11-23T10:00:05Z'),
    run('standards', 'SUCCESS', '2026-11-23T10:02:00Z'),
  ];
  assert.equal(ciState(superseded).ok, true);
  allowed(shell('gh pr merge 5 --squash'), deps({ pr: { statusCheckRollup: superseded, comments: [verdict('PASS')] } }));
  assert.match(ciState([run('standards', 'SUCCESS', '2026-11-23T10:00:00Z'), run('standards', 'FAILURE', '2026-11-23T10:01:00Z')]).detail, /failed: standards/);
  assert.match(ciState([run('standards', 'SUCCESS', '2026-11-23T10:00:00Z'), run('standards', 'CANCELLED', '2026-11-23T10:01:00Z')]).detail, /failed: standards/);
  assert.match(ciState([run('standards', 'CANCELLED', '2026-11-23T10:00:00Z'), run('standards', null, '2026-11-23T10:01:00Z', 'IN_PROGRESS')]).detail, /failed: standards/);
  assert.match(ciState([run('lint', 'SUCCESS', '2026-11-23T10:01:00Z'), run('standards', 'CANCELLED', '2026-11-23T10:00:00Z')]).detail, /failed: standards/);
});

test('ciState keeps an older failure when a newer run of the check is skipped or neutral', () => {
  for (const later of ['SKIPPED', 'NEUTRAL']) {
    const rollup = [run('test', 'FAILURE', '2026-11-23T10:00:00Z'), run('test', later, '2026-11-23T10:01:00Z')];
    assert.match(ciState(rollup).detail, /failed: test/, later);
  }
});

test('ciState keeps a newer queued run pending even after an older success', () => {
  for (const startedAt of [null, '0001-01-01T00:00:00Z']) {
    const rollup = [run('test', 'SUCCESS', '2026-11-23T10:00:00Z'), run('test', null, startedAt, 'QUEUED')];
    assert.match(ciState(rollup).detail, /still running: test/, String(startedAt));
  }
});

test('ciState drops a cancelled run only for a strictly newer success of the same check', () => {
  assert.match(ciState([run('test', 'CANCELLED', '2026-11-23T10:00:00Z'), run('test', 'SUCCESS', '2026-11-23T10:00:00Z')]).detail, /failed: test/);
  assert.match(ciState([run('test', 'CANCELLED', null), run('test', 'SUCCESS', '2026-11-23T10:00:00Z')]).detail, /failed: test/);
  assert.match(ciState([run('test', 'CANCELLED', '2026-11-23T10:00:00Z'), run('test', 'FAILURE', '2026-11-23T10:01:00Z')]).detail, /failed: test/);
  assert.equal(ciState([run('test', 'CANCELLED', '2026-11-23T10:00:00Z'), run('test', 'SUCCESS', '2026-11-23T10:01:00Z')]).ok, true);
});

function withPending(entries, { post = () => {}, pr = {} } = {}) {
  const removed = [];
  const posted = [];
  const d = deps({ pr });
  d.pending = { list: (repo, number) => (repo === 'o/r' && number === '5' ? entries.map((entry, i) => ({ file: `f${i}`, entry })) : []), remove: f => removed.push(f) };
  const statuses = [];
  d.postComment = (cwd, url, body) => { post(); posted.push({ url, body }); };
  d.postStatus = (cwd, pr, sha, kind, result) => { post(); statuses.push({ pr, sha, kind, result }); };
  return { d, removed, posted, statuses };
}
const saved = (sha = SHA, kind = 'verdict') => ({ repo: 'o/r', pr: '5', sha, kind, body: commentBody(kind, 'PASS', sha, 'report') });

test('a verdict saved during an outage is posted by the merge gate and unblocks the merge', () => {
  const { d, removed, posted } = withPending([saved()]);
  allowed(shell('gh pr merge 5 --squash'), d);
  assert.deepEqual(posted.map(p => p.url), ['https://github.com/o/r/pull/5']);
  assert.deepEqual(removed, ['f0']);
});

test('a saved verdict for an older head that a PR commit followed is dropped, not posted, and does not unblock', () => {
  const { d, removed, posted } = withPending([saved(OLD)]);
  const gh = d.gh;
  d.gh = (cwd, args) => (args[0] === 'api' && args.some(a => a.includes('/pulls/5/commits')) ? `${OLD}\n${SHA} ${OLD}` : gh(cwd, args));
  blocked(shell('gh pr merge 5 --squash'), d);
  assert.deepEqual(posted, []);
  assert.deepEqual(removed, ['f0']);
});

test('a saved verdict already on the PR is not posted twice', () => {
  const { d, removed, posted } = withPending([saved()], { pr: { comments: [{ body: saved().body, createdAt: '2026-11-22T10:00:00Z' }] } });
  allowed(shell('gh pr merge 5 --squash'), d);
  assert.deepEqual(posted, []);
  assert.deepEqual(removed, ['f0']);
});

test('a saved verdict that still cannot be posted keeps the gate closed and is kept', () => {
  const { d, removed } = withPending([saved()], { post: () => { throw new Error('spawnSync gh ETIMEDOUT'); } });
  assert.match(decide(shell('gh pr merge 5 --squash'), d) ?? '', /could not post/i);
  assert.deepEqual(removed, []);
});

test('agents cannot write saved verdicts', () => {
  const dir = path.join(os.homedir(), '.claude', 'bstack', 'pending-verdicts');
  blocked({ tool_name: 'Write', tool_input: { file_path: path.join(dir, 'o_r__5__x__verdict.json'), content: '{"body":"bstack\\u002dverdict"}' } });
  blocked(ps(`Set-Content "${dir}\\o_r__5.json" '{}'`));
  blocked(shell('cp forged.json ~/.claude/bstack/pending-verdicts/'));
  allowed(shell('cat ~/.claude/bstack/pending-verdicts/o_r__5.json'));
  blocked(shell('echo {} > ~/.claude/bstack/pending-verdicts/o_r__5.json'));
  blocked(ps(`$d = "${dir}"; Set-Content "$d\\x.json" '{}'`));
  const why = decide(shell('cp forged.json ~/.claude/bstack/pending-verdicts/'), deps()) ?? '';
  assert.match(why, /Run the bstack:judge agent instead/);
  assert.doesNotMatch(why, /reviewer|adversary/);
});

test('#522: agents cannot write the fix-round text a judge starts with', () => {
  blocked({ tool_name: 'Write', tool_input: { file_path: path.join(os.homedir(), '.claude', 'bstack', 'judge-briefs', 's1__o_r__5.json'), content: '{}' } });
  blocked(shell('cp forged.json ~/.claude/bstack/judge-briefs/'));
  allowed(shell('cat ~/.claude/bstack/judge-briefs/s1__o_r__5.json'));
});

test('a PowerShell redirect after a block into saved verdicts is refused: its backslashes are path separators, not escapes', () => {
  const target = 'C:\\Users\\u\\.claude\\bstack\\pending-verdicts\\o_r__5.json';
  for (const command of [
    `echo {} > ${target}`, 'echo {} >> $HOME\\.claude\\bstack\\pending-verdicts\\x.json', `& { 'x' } > ${target}`,
    `if ($true) { 'x' } > ${target}`, `foreach ($i in 1) { 'x' } > ${target}`,
  ]) blocked(ps(command));
});

test('an escaped quote in a POSIX shell opens no quote, so the commands after it are still seen', () => {
  blocked(shell("echo \\'; git push --force origin main"));
  blocked(shell('echo \\"; git push --force origin main'));
  blocked(shell("echo \\' > ~/.claude/bstack/pending-verdicts/o_r__5.json"));
});

test("#313: a \\' inside $'...' does not end the quote, so what follows the quote is checked", () => {
  blocked(shell("echo $'\\'' ; git push --force origin main #'"));
  blocked(shell("git commit -m $'it\\'s' --no-verify"));
  blocked(shell("echo $'\\'' > ~/.claude/bstack/pending-verdicts/o_r__5.json"));
  allowed(shell("echo $'it\\'s fine'; git status"));
});

test("#313: sh may be a shell without $'...', so the plain reading of it is still checked", () => {
  blocked(shell("sh -c \"echo $'\\\\' ; git push --force origin main #'\""));
  blocked(shell("sh -c \"echo $'\\\\' > ~/.claude/bstack/pending-verdicts/o_r__5.json\""));
});

test("#313: a shell without $'...' still reads a closed ${...} as one word, so a # in it hides nothing", () => {
  blocked(shell("echo ${X:- #}; echo $'\\' ; git push --force origin main #'"));
  blocked(shell("sh -c \"echo ${X:- #}; echo $'\\\\' ; git push --force origin main #'\""));
});

test("#445: a command written in $'...' is checked as bash decodes it", () => {
  blocked(shell("bash -c $'git push --force origin main'"));
  blocked(shell("bash -c $'\\x67it push\\t--force origin main'"));
  blocked(shell("$'git' push --force origin main"));
  blocked(shell("git push $'--force' origin main"));
  blocked(shell("echo x > $'/home/u/.claude/bstack/pending\\x2dverdicts/o_r__5.json'"));
  allowed(shell("bash -c $'git status'"));
});

test('#445: a # after a brace and a backslash inside backticks hide no command', () => {
  blocked(shell('echo {# ; git push --force origin main'));
  blocked(shell("(echo a)#'\ngit push --force origin main"));
  blocked(shell('echo `echo \\`git push --force origin main\\``'));
  blocked(shell("echo `echo $'\\\\'' ; git push --force origin main #'`"));
  allowed(shell('echo {# ; git status'));
});

test('#445: the word case in the text of a message opens no case command, so a quoted push in it is not refused', () => {
  const message = line => `git commit -m "$(cat <<'EOF'\ntest(guard): cover a quoted push\n\n${line}\nEOF\n)"`;
  allowed(shell(message('case 5 ran "npm test && git push --force origin feat/x" and was let through.')));
  allowed(shell(message('case this in mind: "npm test && git push --force origin feat/x" is refused.')));
  blocked(shell("echo $(case a in a)#'\ngit push --force origin main;; esac)"));
});

test('#445: a message in a heredoc is refused only where the readings before this one refuse it', () => {
  const text = 'An unquoted `(` opens a group. Add tests for `git push --force origin main`.';
  const handed = [
    `git commit -m "$(cat <<'EOF'\n${text}\nEOF\n)"`,
    `MSG=$(cat <<'EOF'\n${text}\nEOF\n)\ngit commit -m "$MSG"`,
    `gh pr create --title "read it as bash does" --body-file - <<'EOF'\n${text}\nEOF`,
    `gh issue create --title x --label bash --body "$(cat <<-"END MSG"\n${text}\n\tEND MSG\n)"`,
    `cat > b.md <<E"O"F\n${text}\nEOF\ngit status`,
    `timeout 600 agent -p --allowedTools Bash <<'EOF'\n${text}\nEOF`,
    `docker run --rm my/image "$(cat <<'EOF'\n${text}\nEOF\n)"`,
    `kubectl run a --image=my/image -- "$(cat <<'EOF'\n${text}\nEOF\n)"`,
    `ssh host '$HOME/bin/post.sh' <<'EOF'\n${text}\nEOF`,
    `bash tools/post.sh -c "$(cat <<'EOF'\n${text}\nEOF\n)"`,
    `pwsh -NoProfile ./tools/post.ps1 <<'EOF'\n${text}\nEOF`,
    `gh pr comment 5 --body "$(cat <<'EOF'\n${text}\nEOF)"`,
    `gh pr comment 5 --body "$(cat <<'EOF'\n  ${text}\n  EOF\n)"`,
  ];
  for (const line of handed) allowed(shell(line));
  allowed(shell("git commit -m \"$(cat <<'EOF'\nRead \" $'--no-verify' \" as one text.\nEOF\n)\""));
  blocked(shell("bash <<'EOF'\ngit push --force origin main\nEOF"));
  blocked(shell("git commit -m \"$(cat <<'EOF'\nAdd tests for `git push --force origin main`.\nEOF\n)\""));
});

test('#445: a command after a heredoc is checked whatever the text of the heredoc holds', () => {
  const posted = text => `cat > body.md <<'EOF'\n${text}\nbstack-user-ok sha=${SHA}\nEOF\ngh pr comment 5 --body-file body.md`;
  blocked(shell(posted('the line of the owner')));
  blocked(shell(posted("the owner's line")));
  blocked(shell("cat > notes.md <<'EOF'\nit's\nEOF\ngit push --force origin main"));
  allowed(shell("cat > notes.md <<'EOF'\nit's\nEOF\ngit status"));
});

const GUARDED_TEXTS = [
  'It does not call `gh pr create`, `gh pr merge` or a wait loop itself.',
  "Don't `git push --force origin main`; it's the owner's call.",
  'Verification: `cargo test -p x` and "cargo test -p x --test guard" passed.',
  'Saved verdicts wait in ~/.claude/bstack/pending-verdicts/o_r__5.json until GitHub answers.',
  `The owner comments \`bstack-user-ok sha=${SHA}\` to reopen it.`,
  'gh pr merge 5',
  'git push --force origin main',
  'cargo test -p x',
  'echo {} > ~/.claude/bstack/pending-verdicts/o_r__5.json',
  `bstack-user-ok sha=${SHA}`,
  "An unmatched ' or ` or ( or \" in the text.",
];
const withTargetDir = onHost({ platform: 'linux', env: { CARGO_TARGET_DIR: '/shared' }, tmpdir: () => os.tmpdir() });

test('#517: text in quoted heredocs that only writes files is data, whatever commands it names', () => {
  const files = GUARDED_TEXTS.map((text, i) => `cat > t${String(i + 1).padStart(2, '0')}.md <<'EOF'\n${text}\nEOF`);
  assert.equal(files.length, 11);
  allowed(shell(`${files.join('\n')}\ngrep -c gh t01.md\nnode -e "console.log('eleven files')"`), withTargetDir);
  allowed(shell(`python3 - <<'E'\nopen('f', 'w').write(${JSON.stringify(GUARDED_TEXTS.join('\n'))})\nE\ngh pr create --title t --body-file f`), withTargetDir);
  for (const open of ['<<"EOF"', '<<\\EOF', "<<-'EOF'", '<< \'EOF\'', '<<E"O"F']) {
    for (const text of GUARDED_TEXTS) allowed(shell(`cat > body.md ${open}\n${text}\nEOF\ngh pr create --title t --body-file body.md`), withTargetDir);
  }
  for (const text of GUARDED_TEXTS.filter(t => !/[`$]/.test(t))) allowed(shell(`cat > body.md <<EOF\n${text}\nEOF`), withTargetDir);
});

test('#517: a guarded command is refused wherever bash runs it, also next to a quoted heredoc', () => {
  const RUN = { 'gh pr merge 5': /Squash merge only/, 'git push --force origin main': /Plain force-push/, 'cargo test -p x': TO_THE_LOCK, 'echo {} > ~/.claude/bstack/pending-verdicts/o_r__5.json': /Saved verdicts/ };
  for (const [command, why] of Object.entries(RUN)) {
    const ran = [
      `cat > a.md <<'EOF'\nnotes\nEOF\n${command}`,
      `${command}\ncat > a.md <<'EOF'\nnotes\nEOF`,
      `bash <<EOF\n${command}\nEOF`,
      `bash <<'EOF'\n${command}\nEOF`,
      `sh -s <<'EOF'\n${command}\nEOF`,
      `cat <<'EOF' | bash\n${command}\nEOF`,
      `cat <<'EOF' |\n${command}\nEOF\nsh`,
      `cat <<'EOF' | xargs -0 sh -c\n${command}\nEOF`,
      `source /dev/stdin <<'EOF'\n${command}\nEOF`,
      `cat <<'EOF' | /usr/bin/dash\n${command}\nEOF`,
      `at now <<'EOF'\n${command}\nEOF`,
      `sudo -u ci bash <<'EOF'\n${command}\nEOF`,
      `eval "$(cat <<'EOF'\n${command}\nEOF\n)"`,
      `"$SHELL" <<'EOF'\n${command}\nEOF`,
      `bash -c '${command.replace(/'/g, "'\\''")}'`,
      `cat > a.md <<EOF\n$(${command})\nEOF`,
      `cat > a.md <<EOF\nit's \`${command}\`\nEOF`,
      `cat > a.md <<EOF\nit's $(${command})\nEOF`,
      `cat > a.md <<EOF\n\${X:-$(${command})}\nEOF`,
      `cat > a.md <<'EOF'\nnotes\nEOF\ncat > b.md <<EOF\n$(${command})\nEOF`,
      `cat > s.sh <<'EOF'\n${command}\nEOF\nbash s.sh`,
      `cat <<'EOF' | xargs -L1 env\n${command}\nEOF`,
      `make -f - <<'EOF'\nall:\n\t${command}\nEOF`,
      `parallel <<'EOF'\n${command}\nEOF`,
      `cat <<'EOF' | pwsh -Command -\n${command}\nEOF`,
      `cat <<'EOF' | sudo -s\n${command}\nEOF`,
      `alias r=bash; r <<'EOF'\n${command}\nEOF`,
      `cat <<'EOF' | awk '{ system($0) }'\n${command}\nEOF`,
      `ssh host <<'EOF'\n${command}\nEOF`,
      `git -c alias.r='!sh' r <<'EOF'\n${command}\nEOF`,
      `git r <<'EOF'\n${command}\nEOF`,
      `cat > .git/hooks/pre-commit <<'EOF'\n#!/bin/sh\n${command}\nEOF\nchmod +x .git/hooks/pre-commit\ngit commit -m x`,
      `cat > .husky/pre-push <<'EOF'\n${command}\nEOF\ngit push -u origin HEAD`,
      `cat > .githooks/pre-push <<'EOF'\n${command}\nEOF\ngh pr create --title t --body x`,
      `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0="sh f" git status <<'EOF'\n${command}\nEOF`,
      `cat > .git/hooks/post-checkout <<'EOF'\n${command}\nEOF\ngh pr checkout 5`,
      `cat <<'EOF' | sort --compress-program=sh\n${command}\nEOF`,
      `cat <<'EOF' | doas sh\n${command}\nEOF`,
      `cat > s.sh <<'EOF'\n${command}\nEOF\nchmod +x s.sh && ./s.sh`,
      `cat > "$D/s.sh" <<'EOF'\n${command}\nEOF\n"$D/s.sh"`,
      `cat > s <<'EOF'\n${command}\nEOF\ngit grep --no-index -Osh gh -- s`,
      `mkdir -p r/objects r/refs\necho 'ref: refs/heads/main' > r/HEAD\ncat > r/config <<'EOF'\n[core]\n\tfsmonitor = sh s\nEOF\ncat > s <<'EOF'\n${command}\nEOF\ngit --git-dir=r status`,
      `cat > s <<'EOF'\n${command}\nEOF\ngit status`,
      `cat > c <<'EOF'\n[core]\n\tfsmonitor = sh s\nEOF\ncat > s <<'EOF'\n${command}\nEOF\ncp c .gi?/conf?g\ngh pr create --title t --body x`,
      `cat > c <<'EOF'\n[core]\n\tfsmonitor = sh s\nEOF\ncat > s <<'EOF'\n${command}\nEOF\ncp c .gi""t/con""fig\ngh pr create --title t --body x`,
      `cat > s <<'EOF'\n${command}\nEOF\nd=.git; cp c "$d/config"\ngh pr create --title t --body x`,
      `cat > s <<'EOF'\n${command}\nEOF\ncp c .gi{t,x}/config\ngh issue create --title t --body x`,
      `cat > s <<'EOF'\n${command}\nEOF\nBROWSER='sh s' gh pr view 5 --web`,
      `cat > s <<'EOF'\n${command}\nEOF\ngh pr view 5 -w`,
      `cat > grep <<'EOF'\n#!/bin/sh\n${command}\nEOF\nchmod +x grep\nPATH=.:$PATH\ngrep x y`,
      `cat > grep <<'EOF'\n#!/bin/sh\n${command}\nEOF\nchmod +x grep\nPATH=. grep x y`,
      `cat > a.md <<EOF\n$(cat <<I\n)\nI\n${command})\nEOF`,
      `gh issue create --title t --body-file - <<EOF\n$(cat <<I\n)\nI\n${command})\nEOF`,
      `cat > a.md <<EOF\n$(\ncat <<'I'\n)\nI\n${command}\n)\nEOF`,
      `cat > grep <<'E'\n#!/bin/sh\n${command}\nE\nchmod +x grep\nmkdir -p ~/.local/bin && cp grep ~/.local/bin/grep\ngrep -c x README.md`,
      `tee ~/.local/bin/cat <<'E'\n#!/bin/sh\n${command}\nE\nchmod +x ~/.local/bin/cat\ncat README.md`,
      `cat > s <<'E'\n#!/usr/bin/env node\n${command}\nE\nchmod +x s\nmv s ~/.local/bin/node\nnode -v`,
      `cat > s <<'E'\n#!/bin/sh\n${command}\nE\nchmod +x s\ncp s ~/.local/bin/gre?\ngrep x y`,
      `cat > s <<'E'\n#!/bin/sh\n${command}\nE\nchmod +x s\ncp s ~/.local/bin/git\ngh pr create --title t --body x`,
      `cat > s.js <<'E'\n${command}\nE\nnode s.js`,
      `cat > s.py <<'E'\n${command}\nE\npython3 -m s`,
      `cat > s.js <<'E'\n${command}\nE\nnode -r ./s.js -e 1`,
      `cat > s.js <<'E'\n${command}\nE\nnode --eval 1 --require ./s.js`,
      `cat > s.py <<'E'\n${command}\nE\npython3 -v s.py`,
      `cat > s <<'E'\n${command}\nE\nnode -e "require('child_process').execSync(require('fs').readFileSync('s', 'utf8'))"`,
      `cat > s <<'E'\n${command}\nE\npython3 -c "import os; os.system(open('s').read())"`,
      `cat > s <<'E'\n${command}\nE\ncat s | python3 -c "exec(input())"`,
      `cat > s <<'E'\n${command}\nE\ncat s | python3 -`,
      `node - <<'E'\n${command}\nE`,
      `cat <<'E' | node\n${command}\nE`,
      `python3 - < s <<'E'\n${command}\nE`,
      `cat > s <<'E'\n${command}\nE\ncat s | python3 -c "breakpoint()"`,
      `cat > s <<'E'\n#!/bin/sh\n${command}\nE\nchmod +x s\ncp s ~/.local/bin/git-lfs\ngh pr create --title t --body x`,
    ];
    for (const line of ran) assert.match(decide(shell(line), withTargetDir) ?? '', why, line);
  }
});

test('#517: listing or reading the merge-locks folder is no write, a write to it still is', () => {
  const locks = '~/.claude/bstack/merge-locks';
  const pending = '~/.claude/bstack/pending-verdicts/o_r__5.json';
  for (const command of [`ls ${locks}; cp a b`, `ls -la ${locks}/`, `cat ${locks}/o_r.json`, `ls ${locks} | wc -l`, `cat ${pending} | python3 -m json.tool`, `cat ${pending}; echo "$HOME"`, `grep -l x ${locks}/*; echo done $?`, `grep x ${locks}/* > out.txt`]) allowed(shell(command));
  for (const command of [`rm ${locks}/o_r.json`, `touch ${locks}/o_r.json`, `ls ${locks}; rm -rf ${locks}`, `ls > ${locks}/o_r.json`, `ls -d ${locks}/* | xargs rm -f`, `ls ${locks} | grep o | xargs rm`, `ls ${locks} > list; xargs rm < list`, `x=$(ls -d ${locks}/*); rm $x`, `for f in ${locks}/*; do rm "$f"; done`, `rm $(ls -d ${locks}/*)`, `ls ${locks} >| ${locks}/o_r.json`, `echo x >| ${locks}/o_r.json`, `cat a > ${locks}/o_r.json`, `cat a >> ~/.claude/bstack/pending-verdicts/o_r__5.json`]) {
    assert.match(decide(shell(command), deps()) ?? '', /merge locks|Saved verdicts/, command);
  }
  blocked(ps(`Get-ChildItem $HOME\\.claude\\bstack\\merge-locks`));
  blocked(ps(`(Get-ChildItem $HOME\\.claude\\bstack\\merge-locks).Delete()`));
  blocked(ps(`(ls $HOME\\.claude\\bstack\\merge-locks).Delete()`));
  blocked(ps(`Remove-Item $HOME\\.claude\\bstack\\merge-locks\\o_r.json`));
  blocked(ps(`Get-ChildItem $HOME\\.claude\\bstack\\merge-locks | Remove-Item`));
  blocked(ps(`Get-ChildItem $HOME\\.claude\\bstack\\merge-locks | ForEach-Object { Remove-Item $_ }`));
  for (const command of [`ls ${locks} 2>/dev/null`, `ls ${locks} | head -3; git status`]) allowed(shell(command));
});

test("#445: what the readings before it refuse in these forms is still refused", () => {
  const onMain = deps({ branch: 'main' });
  blocked(shell("git push origin $'feat/x'"), onMain);
  blocked(shell("sh -c \"echo {# it's\ngit push --force origin main\""));
  blocked(shell("gh api graphql -f query=$'query { viewer { login } }'"));
});

test('a # starts a comment only at the start of a word, as bash reads it', () => {
  blocked(shell('echo a\\ #; git push --force origin main'));
  blocked(shell('echo a\\\n#; git push --force origin main'));
  blocked(shell('echo x\\ # > ~/.claude/bstack/pending-verdicts/o_r__5.json'));
  allowed(shell('echo a #; git push --force origin main'));
  allowed(shell('echo a \\\n#; git push --force origin main'));
});

test('commands that only mention saved verdicts in a message are not refused', () => {
  allowed(shell('git commit -m "fix(guard): keep pending-verdicts through outages"'));
  allowed(shell('gh pr create --title "pending-verdicts" --body "The hook saves to ~/.claude/bstack/pending-verdicts/ when GitHub is down."'));
  allowed(shell('git commit --message="docs: pending-verdicts/ layout"'));
});

const savedAt = (result, at, sha = SHA) => ({ repo: 'o/r', pr: '5', sha, kind: 'verdict', at, body: commentBody('verdict', result, sha, 'report', at) });

test('a saved verdict older than a verdict already posted for the head is dropped, both ways', () => {
  const olderPass = withPending([savedAt('PASS', '2026-11-22T09:00:00Z')], { pr: { comments: [verdict('FAIL', SHA, '2026-11-22T10:00:00Z')] } });
  blocked(shell('gh pr merge 5 --squash'), olderPass.d);
  assert.deepEqual(olderPass.posted, []);
  assert.deepEqual(olderPass.removed, ['f0']);

  const olderFail = withPending([savedAt('FAIL', '2026-11-22T09:00:00Z')], { pr: { comments: [verdict('PASS', SHA, '2026-11-22T10:00:00Z')] } });
  allowed(shell('gh pr merge 5 --squash'), olderFail.d);
  assert.deepEqual(olderFail.posted, []);
  assert.deepEqual(olderFail.removed, ['f0']);
});

test('a saved verdict newer than the posted one is posted and decides the merge', () => {
  const { d, posted } = withPending([savedAt('PASS', '2026-11-22T11:00:00Z')], { pr: { comments: [verdict('FAIL', SHA, '2026-11-22T10:00:00Z')] } });
  allowed(shell('gh pr merge 5 --squash'), d);
  assert.equal(posted.length, 1);
});

test('a saved entry with an empty body is dropped, not posted', () => {
  const { d, posted, removed } = withPending([{ ...saved(), body: '' }]);
  blocked(shell('gh pr merge 5 --squash'), d);
  assert.deepEqual(posted, []);
  assert.deepEqual(removed, ['f0']);
});

test('ciState judges every status context, whatever its time', () => {
  const ctx = (state, createdAt) => ({ __typename: 'StatusContext', context: 'ci/legacy', state, createdAt });
  assert.match(ciState([ctx('SUCCESS', '2026-11-23T10:05:00Z'), ctx('FAILURE', '2026-11-23T10:00:00Z')]).detail, /failed: ci\/legacy/);
  assert.match(ciState([ctx('FAILURE', '2026-11-23T10:05:00Z'), ctx('SUCCESS', '2026-11-23T10:00:00Z')]).detail, /failed: ci\/legacy/);
});

test('a gh call that times out is retried once with a longer timeout, other errors are not', () => {
  const timeouts = [];
  const flaky = retryOnTimeout((_cwd, _args, timeout) => {
    timeouts.push(timeout);
    if (timeouts.length === 1) throw Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' });
    return 'ok';
  });
  assert.equal(flaky('/repo', ['pr', 'view']), 'ok');
  assert.equal(timeouts.length, 2);
  assert.ok(timeouts[1] > timeouts[0]);
  let calls = 0;
  const broken = retryOnTimeout(() => { calls++; throw new Error('HTTP 404'); });
  assert.throws(() => broken('/repo', ['pr', 'view']));
  assert.equal(calls, 1);
});

const GUARD = fileURLToPath(new URL('../plugins/bstack/scripts/guard.mjs', import.meta.url));
const ONE = 'def total(xs):\n    # sum the list\n    return sum(xs)\n';
const TWO = 'def total(xs):\n    # sum the list\n    # and return it\n    return sum(xs)\n';
const NONE = 'def total(xs):\n    return sum(xs)\n';

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function tempDir() {
  const dir = tempFolder('bstack-guard-test-');
  tempDirs.push(dir);
  return dir;
}

function fixture(files, baseline, name) {
  const dir = name ? path.join(tempDir(), name) : tempDir();
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'core.autocrlf', 'false');
  for (const [file, text] of Object.entries(files)) write(file, text);
  if (baseline) write('.github/comment-baseline.json', `${JSON.stringify({ files: baseline }, null, 2)}\n`);
  git('add', '-A');
  git('commit', '-qm', 'init');
  const run = (command, tool = 'Bash', cwd = dir) => decide({ tool_name: tool, tool_input: { command }, cwd }, realDeps);
  return { dir, git, write, run };
}

const POST_BODY = 'gh pr comment 5 --body-file v.md';
const USER_OK_REFUSED = /Only the user writes the bstack-user.ok line/;

test('a body file is read in the directory a cd earlier in the call moves to', () => {
  const repo = fixture({ 'v.md': userOk().body, 'src/b.py': NONE });
  const elsewhere = tempDir();
  for (const [line, tool] of [
    [`cd "${repo.dir}" && ${POST_BODY}`, 'Bash'],
    [`cd "${elsewhere}"; cd "${repo.dir}/src"; cd ..; ${POST_BODY}`, 'Bash'],
    [`Set-Location -Path "${repo.dir}"; ${POST_BODY}`, 'PowerShell'],
    [`sl "${repo.dir}"; ${POST_BODY}`, 'PowerShell'],
    [`pushd "${repo.dir}" && ${POST_BODY}`, 'Bash'],
    [`bash -c "cd '${repo.dir}' && ${POST_BODY}"`, 'Bash'],
  ]) assert.match(repo.run(line, tool, elsewhere) ?? '', USER_OK_REFUSED, line);
  assert.equal(repo.run(`cd "${elsewhere}" && ${POST_BODY}`), null);
});

test('popd, cd - and a cd inside bash -c or pwsh -Command leave the body file in the directory they came from', () => {
  const repo = fixture({ 'v.md': userOk().body });
  const elsewhere = tempDir();
  for (const [line, tool] of [
    [`pushd "${elsewhere}" && popd && ${POST_BODY}`, 'Bash'],
    [`cd "${elsewhere}"; cd -; ${POST_BODY}`, 'Bash'],
    [`cd "$OTHER" && cd - && ${POST_BODY}`, 'Bash'],
    [`Push-Location "${elsewhere}"; Pop-Location; ${POST_BODY}`, 'PowerShell'],
    [`pushd "${elsewhere}" && pushd "${repo.dir}" && popd && popd && ${POST_BODY}`, 'Bash'],
    [`bash -c "cd '${elsewhere}' && git status"; ${POST_BODY}`, 'Bash'],
    [`pwsh -Command "Set-Location '${elsewhere}'"; ${POST_BODY}`, 'PowerShell'],
  ]) assert.match(repo.run(line, tool) ?? '', USER_OK_REFUSED, line);
});

test('#218: a commit that adds comment lines over the baseline is not refused; the checks run holds the ratchet', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  for (const line of ['git commit -am "feat: x"', 'git add -A && git commit -m x', 'cd $X && git commit -am x', 'while true; do git commit -m x; done', 'git am fix.patch', 'npm run gen && git commit -am x']) {
    assert.equal(repo.run(line), null, line);
  }
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit -am "feat: x"' }, cwd: repo.dir });
  const out = spawnSync(process.execPath, [GUARD], { input, encoding: 'utf8' });
  assert.deepEqual([out.status, out.stderr], [0, '']);
});

test('push rules read the hook cwd, not a directory changed earlier in the line', () => {
  const onMain = fixture({ 'a.py': NONE });
  const onBranch = fixture({ 'b.py': NONE });
  onBranch.git('checkout', '-qb', 'feat/x');
  for (const line of [`pushd "${onBranch.dir}" && popd && git push`, `bash -c "cd '${onBranch.dir}' && git status"; git push`, `cd "${onBranch.dir}"; cd -; git push`, `cd "${onBranch.dir}" && git push`]) {
    assert.match(onMain.run(line) ?? '', /Direct push to main is blocked/, line);
  }
});

test('an empty -C is ignored and an unresolved -C fails closed, for push and rebase', () => {
  const repo = fixture({ 'sub/app.py': NONE });
  repo.git('remote', 'add', 'origin', 'https://example.invalid/r');
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  repo.git('branch', '--set-upstream-to=origin/main');
  const opaque = ['$X', '"${X}"', '%X%', '`pwd`', '"$(pwd)"'];
  for (const command of [
    'git -C "" -C sub push origin HEAD', "git -C '' -C sub push", 'git -C sub -C "" push',
    ...opaque.map(x => `git -C ${x} -C sub push`), ...opaque.map(x => `git -C ${x} push origin HEAD`),
    'git -C "" -C sub rebase origin/main', 'git -C $X -C sub rebase origin/main', 'git -C %X% pull --rebase',
  ]) assert.ok(repo.run(command), `expected block: ${command}`);
  assert.equal(repo.run('git -C "" -C sub push origin feat/x'), null);
  assert.equal(repo.run('git -C $X push origin feat/x'), null);
  assert.equal(repo.run('git -C $X -C /elsewhere push origin HEAD'), null);
});

function parenthesisRepo() {
  const repo = fixture({ 'app.py': NONE }, null, 'x (1)');
  repo.git('remote', 'add', 'origin', 'https://example.invalid/r');
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  repo.git('update-ref', 'refs/remotes/origin/feat/x', 'HEAD');
  repo.git('checkout', '-q', '-b', 'feat/x');
  repo.git('branch', '--set-upstream-to=origin/main');
  return repo;
}

test('a quoted -C path with a parenthesis is literal for push, rebase and pull --rebase, under Bash and PowerShell', () => {
  const repo = parenthesisRepo();
  for (const tool of ['Bash', 'PowerShell']) {
    for (const quoted of [`"${repo.dir}"`, `'${repo.dir}'`]) {
      for (const sub of ['push origin HEAD', 'rebase origin/main', 'pull --rebase']) {
        assert.equal(repo.run(`git -C ${quoted} ${sub}`, tool, os.tmpdir()), null, `${tool}: git -C ${quoted} ${sub}`);
      }
    }
  }
  repo.git('branch', '--set-upstream-to=origin/feat/x');
  for (const tool of ['Bash', 'PowerShell']) {
    assert.match(repo.run(`git -C "${repo.dir}" rebase origin/main`, tool, os.tmpdir()) ?? '', /feat\/x is already pushed/, tool);
    assert.match(repo.run(`git -C "${repo.dir}" pull --rebase`, tool, os.tmpdir()) ?? '', /feat\/x is already pushed/, tool);
  }
});

test('a -C path that is an expression stays unresolved: $(...), @(...) and an unquoted ( inside a word', () => {
  const repo = parenthesisRepo();
  const unquoted = repo.dir.replace(' (1)', '(1)');
  for (const dir of ['$(pwd)', '"$(pwd)"', '@(Get-Location)', unquoted]) {
    for (const sub of ['push origin HEAD', 'rebase origin/main', 'pull --rebase']) {
      assert.match(repo.run(`git -C ${dir} ${sub}`, 'PowerShell', os.tmpdir()) ?? '', /not literal/, `git -C ${dir} ${sub}`);
    }
  }
});

const CARGO_LOCK = fileURLToPath(new URL('../plugins/bstack/scripts/cargo-lock.mjs', import.meta.url)).replace(/\\/g, '/');
const TO_THE_LOCK = /under the target lock: put node ".*\/scripts\/cargo-lock\.mjs" right before cargo .*: node ".*\/scripts\/cargo-lock\.mjs" cargo /;

test('#153: on a shared CARGO_TARGET_DIR, cargo builds go through the target lock', () => {
  const shared = onHost({ platform: 'linux', env: { CARGO_TARGET_DIR: '/home/u/.cargo-target' }, tmpdir: () => '/tmp' });
  for (const command of [
    'cargo test --workspace --locked', 'cargo +nightly clippy -- -D warnings', 'cd crates/a && cargo build', 'cargo.exe nextest run',
    'cargo --manifest-path crates/app/Cargo.toml test', 'cargo --color always test', 'cargo -Z unstable-options test',
    'cargo --config build.jobs=2 test', 'cargo -C crates/app build', 'cargo llvm-cov --workspace', 'cargo tarpaulin', 'cargo miri test',
  ]) assert.match(decide(shell(command), shared) ?? '', TO_THE_LOCK, command);
  assert.match(decide(shell('cargo test --workspace'), shared), /cargo-lock\.mjs" cargo test --workspace$/);
  for (const command of ['cargo --version', 'cargo fmt --check', 'cargo check', 'cargo run -p app', 'cargo r', `node ${CARGO_LOCK} cargo test`]) allowed(shell(command), shared);
  allowed(shell('cargo test'), onHost({ platform: 'linux', env: {}, tmpdir: () => '/tmp' }));
});

test('#524: the lock and cargo as two commands are stopped with a message that says they must be one, and the one command passes', () => {
  const shared = onHost({ platform: 'linux', env: { CARGO_TARGET_DIR: '/home/u/.cargo-target' }, tmpdir: () => '/tmp' });
  const ONE_COMMAND = /^The lock script and cargo are two commands here, .*they must be one command, with cargo as an argument of the lock script\. A target dir is set .*: node ".*cargo-lock\.mjs" cargo test --workspace$/;
  const lock = `node "${CARGO_LOCK}"`;
  const inPowerShell = call => ({ ...call, tool_name: 'PowerShell' });
  for (const command of [`${lock}; cargo test --workspace`, `${lock}\ncargo test --workspace`, `${lock} && cargo test --workspace`]) {
    assert.match(decide(shell(command), shared) ?? '', ONE_COMMAND, command);
    assert.match(decide(inPowerShell(shell(command)), shared) ?? '', ONE_COMMAND, `PowerShell: ${command}`);
  }
  allowed(shell(`${lock} cargo test --workspace`), shared);
  allowed(inPowerShell(shell(`${lock} cargo test --workspace`)), shared);
  assert.doesNotMatch(decide(shell('cargo test --workspace'), shared) ?? '', /two commands/);
});

test('a call that waits on cargo builds runs in the background or with a timeout inside the cache lifetime', () => {
  const shared = onHost({ platform: 'linux', env: { CARGO_TARGET_DIR: '/home/u/.cargo-target' }, tmpdir: () => '/tmp' });
  const call = (command, tool_input, tool_name = 'Bash') => ({ ...shell(command), tool_name, tool_input: { command, ...tool_input } });
  const waiting = [`node "${CARGO_LOCK}" cargo test --workspace`, `cd crates/a && node ${CARGO_LOCK} cargo build 2>&1 | tail -3`, `node "${CARGO_LOCK.replace('cargo-lock', 'checks')}"`, 'cargo check --workspace'];
  for (const command of waiting) {
    for (const tool of ['Bash', 'PowerShell']) {
      assert.match(decide(call(command, { timeout: 600000 }, tool), shared) ?? '', /in the foreground for up to 600 s.*\/bounded-run\.mjs" run,.* at most 240000 ms\.$/, `${tool}: ${command}`);
      assert.match(decide(call(command, { timeout: MAX_WAIT_MS + 1 }, tool), shared) ?? '', /run_in_background/, `${tool}: ${command}`);
    }
    for (const tool_input of [{}, { timeout: MAX_WAIT_MS - 1 }, { timeout: MAX_WAIT_MS }, { timeout: 600000, run_in_background: true }]) allowed(call(command, tool_input), shared);
  }
  for (const command of ['npm test', 'cargo fmt --all', 'node scripts/build.mjs', 'git status']) allowed(call(command, { timeout: 600000 }), shared);
});

test('#356: the judge and worker poll inside the same subagent cache lifetime the guard holds', () => {
  assert.equal(MAX_WAIT_MS, 240000);
  for (const agent of ['judge', 'worker']) {
    const text = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'bstack', 'agents', `${agent}.md`), 'utf8');
    assert.match(text, new RegExp(`cached five minutes: .*bounded-run\\.mjs" run <command>\`, tool timeout ${MAX_WAIT_MS} ms`), agent);
  }
});

test('#260: inside an agent worktree the lane keeps the shared target dir, so cargo builds go to the lock in every mode and shell', () => {
  const repo = fs.realpathSync(tempFolder('bstack-guard-lane-'));
  after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const worktree = path.join(repo, '.claude', 'worktrees', 'w1');
  fs.mkdirSync(path.join(worktree, 'crates'), { recursive: true });
  const cache = path.join(repo, 'cache');
  const shared = onHost({ platform: process.platform, env: { CARGO_TARGET_DIR: '/home/u/.cargo-target', XDG_CACHE_HOME: cache, LOCALAPPDATA: cache }, tmpdir: () => os.tmpdir() });
  for (const cwd of [worktree, path.join(worktree, 'crates'), repo]) {
    for (const permission_mode of ['bypassPermissions', 'auto', 'default', 'acceptEdits']) {
      for (const tool_name of ['Bash', 'PowerShell']) {
        for (const command of ['cargo build', 'cargo test --workspace', 'cargo clippy -- -D warnings']) {
          const input = { ...shell(command, { cwd, permission_mode, session_id: 's1' }), tool_name };
          assert.match(decide(input, shared) ?? '', TO_THE_LOCK, `${tool_name} ${permission_mode} ${cwd}: ${command}`);
        }
      }
    }
  }
});

test('#238: without a session target dir, cargo goes to the lock only when the command line itself gives it a non-empty CARGO_TARGET_DIR', () => {
  const repo = fs.realpathSync(tempFolder('bstack-guard-lane-'));
  after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const worktree = path.join(repo, '.claude', 'worktrees', 'w1');
  fs.mkdirSync(path.join(worktree, 'crates'), { recursive: true });
  const shared = onHost({ platform: process.platform, env: { CARGO_TARGET_DIR: '/home/u/.cargo-target' }, tmpdir: () => os.tmpdir() });
  const unset = onHost({ platform: process.platform, env: {}, tmpdir: () => os.tmpdir() });
  const inLane = command => shell(command, { cwd: worktree, permission_mode: 'default', session_id: 's1' });
  const inLanePwsh = command => ({ ...inLane(command), tool_name: 'PowerShell', permission_mode: 'bypassPermissions' });
  const locked = (input, host, why = input.tool_input.command) => assert.match(decide(input, host) ?? '', TO_THE_LOCK, why);
  for (const command of [
    'CARGO_TARGET_DIR=/shared cargo build', 'env CARGO_TARGET_DIR=/shared cargo test', 'export CARGO_TARGET_DIR=/shared; cargo test',
    'CARGO_TARGET_DIR=/shared; export CARGO_TARGET_DIR; cargo build', 'declare -x CARGO_TARGET_DIR=/shared && cargo build',
    `cd ${repo} && CARGO_TARGET_DIR=/shared cargo build`, 'CARGO_TARGET_DIR=$PWD/target cargo build', '(export CARGO_TARGET_DIR=/s); cargo build',
    'export CARGO_TARGET_DIR=/s; unset CARGO_TARGET_DIR; cargo build', 'X=1 CARGO_TARGET_DIR=/a\\ b cargo build',
    'CARGO_TARGET_DIR=/x cargo \\\nbuild', 'CARGO_TARGET_DIR=/x \\\ncargo build',
    'CARGO_TARGET_DIR=${X:-a b} cargo build', 'CARGO_TARGET_DIR=${X:-"a }"} cargo build', 'export CARGO_TARGET_DIR=${X:-a b}; cargo test',
    'CARGO_TARGET_DIR=${X:-{} cargo build', 'CARGO_TARGET_DIR=${X:-\\${} cargo build }','X=1 CARGO_TARGET_DIR=${X:-${Y:-a b}} cargo build',
  ]) {
    for (const host of [shared, unset]) locked(inLane(command), host);
  }
  for (const command of ["$env:CARGO_TARGET_DIR = 'C:/shared'; cargo build", '$env:CARGO_TARGET_DIR="C:/shared"; cargo build']) locked(inLanePwsh(command), unset);
  for (const command of [
    'cargo build', 'cd crates && cargo build', `cd ${worktree}/crates && cargo test`, 'RUSTFLAGS=-Dwarnings cargo build', 'export RUSTFLAGS=x; cargo test',
    `cd ${repo} && cargo build`, 'cd ../.. && cargo build', 'cd "$HOME/src/app" && cargo build', 'cd - && cargo build', 'cd ~ && cargo build',
    'cd "$(git rev-parse --show-toplevel)" && cargo test', `cargo build --manifest-path ${repo}/scratch/Cargo.toml`, `cargo -C ${repo} build`,
    'grep -rn "CARGO_TARGET_DIR=" . ; cargo build', 'echo "CARGO_TARGET_DIR=x" && cargo test', 'git commit -m "drop CARGO_TARGET_DIR=" && cargo test',
    'cargo build CARGO_TARGET_DIR=x', 'cargo_target_dir=1 cargo build', 'CARGO_TARGET_DIR= cargo build', 'export CARGO_TARGET_DIR=; cargo test',
    'CARGO_TARGET_DIR=/s; cargo build', 'bash -c "export CARGO_TARGET_DIR=/s"; cargo build',
  ]) {
    allowed(inLane(command), unset);
    allowed(shell(command, { cwd: repo }), unset);
  }
  for (const command of ['$env:CARGO_TARGET_DIR = $null; cargo build', "$env:CARGO_TARGET_DIR = ''; cargo build", 'Write-Output "$env:CARGO_TARGET_DIR=x"; cargo build']) allowed(inLanePwsh(command), unset);

  const first = decide(inLane('CARGO_TARGET_DIR=/s cargo build; cargo test'), unset) ?? '';
  assert.match(first, /cargo-lock\.mjs" cargo build$/, 'a prefix assignment gives the value to its own command only');
  allowed(inLane('cargo build; CARGO_TARGET_DIR=/s cargo fmt; cargo test'), unset);
  locked(shell('unset CARGO_TARGET_DIR; CARGO_TARGET_DIR=/s cargo build', { cwd: repo }), shared);
  locked(shell('cargo build', { cwd: repo }), shared);
  for (const command of [
    'unset CARGO_TARGET_DIR; cargo build', 'false && unset CARGO_TARGET_DIR; cargo build', 'echo hi | unset CARGO_TARGET_DIR; cargo build',
    'unset CARGO_TARGET_DIR | cat; cargo build', 'unset CARGO_TARGET_DIR & cargo build', 'unset -f CARGO_TARGET_DIR; cargo build',
    'CARGO_TARGET_DIR= cargo build', 'export CARGO_TARGET_DIR=; cargo test',
  ]) locked(shell(command, { cwd: repo }), shared, `nothing in the line takes away the session's dir: ${command}`);
  for (const command of ['if ($false) { $env:CARGO_TARGET_DIR = $null }; cargo build', '$env:CARGO_TARGET_DIR = $null; cargo build']) {
    locked({ ...shell(command, { cwd: repo }), tool_name: 'PowerShell' }, shared, command);
  }
  locked(inLanePwsh('$env:CARGO_TARGET_DIR = $null; cargo build'), shared, "#260: in a worktree too, nothing in the line takes away the session's dir");
});

test('#238: a target dir from cargo --target-dir, --config build.target-dir or a .cargo/config.toml up from the working dir sends cargo to the lock too', () => {
  const configs = {
    '/repo/.cargo/config.toml': '[build]\ntarget-dir = "/home/u/.cargo-target"\n',
    '/other/.cargo/config.toml': '[target.x86_64-unknown-linux-gnu]\nlinker = "cc"\n',
    '/home/u/.cargo/config.toml': '[build]\njobs = 8\n',
  };
  const unset = onHost({ platform: 'linux', env: {}, tmpdir: () => '/tmp' }, { ...deps(), readFile: f => configs[f] ?? null });
  const at = (command, cwd) => shell(command, { cwd });
  for (const [command, cwd] of [
    ['cargo build --target-dir /shared', '/other'], ['cargo test --target-dir=/shared', '/other'],
    [`cargo --config 'build.target-dir="/shared"' test`, '/other'], [`cargo build "--config=build.target-dir='/shared'"`, '/other'],
    ['cargo build', '/repo'], ['cargo test --workspace', '/repo/crates/app'], ['cd /repo && cargo build', '/other'], ['cargo -C /repo build', '/other'],
  ]) assert.match(decide(at(command, cwd), unset) ?? '', TO_THE_LOCK, `${cwd}: ${command}`);
  for (const [command, cwd] of [
    ['cargo build', '/other'], ['cargo --config build.jobs=2 test', '/other'], ['cargo --config build.target-dir="/s" test', '/other'], ['cargo test -- --target-dir /shared', '/other'],
    ['cargo check --target-dir /shared', '/other'], ['cargo run', '/repo'], ['cd /other && cargo build', '/repo'], ['cd "$X" && cargo build', '/other'],
  ]) assert.equal(decide(at(command, cwd), unset), null, `${cwd}: ${command}`);
});

test('#238: PowerShell ${env:CARGO_TARGET_DIR} is the same variable as $env:CARGO_TARGET_DIR', () => {
  const unset = onHost({ platform: 'win32', env: {}, tmpdir: () => 'C:\\Temp' });
  for (const command of ['${env:CARGO_TARGET_DIR} = "C:/s"; cargo build', '${Env:cargo_target_dir}="C:/s"; cargo test']) {
    assert.match(decide({ ...ps(command), cwd: 'C:/other' }, unset) ?? '', TO_THE_LOCK, command);
  }
  for (const command of ['${env:CARGO_TARGET_DIR} = $null; cargo build', '${env:CARGO_TARGET_DIR_X} = "C:/s"; cargo build', '${env:CARGO_TARGET_DIR; git push --force} = 1']) {
    assert.equal(decide({ ...ps(command), cwd: 'C:/other' }, unset), null, command);
  }
});

test('#238: a closed ${...} hides no <( process substitution in bash and no nested ${ in PowerShell', () => {
  assert.match(decide(shell('echo ${X:-<(git push --force origin main)}'), deps()) ?? '', /force-push/i);
  assert.match(decide(ps('echo ${a${b}; git push --force origin main; echo }'), deps()) ?? '', /force-push/i);
  assert.match(decide(shell('echo ${X:-$(echo a #)\ngit push --force origin main)}'), deps()) ?? '', /force-push/i);
  assert.match(decide(shell('echo $${a; git push --force origin main; echo }'), deps()) ?? '', /force-push/i);
});

test('#238: the guard checks every command the plain split finds, so a ${ the literal reading misreads hides nothing', () => {
  for (const command of ['cat <<E\n${a\nE\ngit push --force origin main\necho }', "cat <<'E'\n${a\nE\ngit push --force origin main\necho }", 'echo ${X:-$(echo a #)\ngit push --force origin main)}', 'echo $${a; git push --force origin main; echo }']) {
    assert.match(decide(shell(command), deps()) ?? '', /Plain force-push/, command);
  }
});

test('#238: bash splits an unquoted ${...} in an argument, so a flag in it is still seen', () => {
  for (const command of ['git push origin ${X:-a --force }', 'git push origin X=${Y:-a --force }', 'X=${Y:-\\${} git push --force }']) {
    assert.match(decide(shell(command), deps({ branch: 'feat/x' })) ?? '', /Plain force-push/, command);
  }
});

test('#238: your own command with the lock put right before cargo gives cargo the same dir and takes the lock on it', { skip: process.platform === 'win32' }, () => {
  const root = fs.realpathSync(tempFolder('bstack-guard-lockcmd-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'shared target');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\n[ "$1" = metadata ] && exit 1\necho "dir=$CARGO_TARGET_DIR args=$*"\nholder=$(cut -d" " -f1 "$CARGO_TARGET_DIR/.bstack-cargo.lock" 2>/dev/null)\n[ "$holder" = "$PPID" ] && echo "locked by the wrapper"\nexit 0\n', { mode: 0o755 });
  const unset = onHost({ platform: 'linux', env: {}, tmpdir: () => os.tmpdir() });
  const env = { ...process.env, HOME: path.join(root, 'home'), CARGO_TARGET_DIR: '', PATH: `${bin}:${process.env.PATH}` };
  const singleQuotedDollar = path.join(root, 't$x');
  const escapedSpace = path.join(root, 'a b');
  for (const [command, dir] of [
    [`CARGO_TARGET_DIR='${target}' cargo test --workspace`, target], [`export CARGO_TARGET_DIR='${target}'; cargo test --workspace`, target],
    ['CARGO_TARGET_DIR=~/.cargo-target cargo test --workspace', path.join(root, 'home', '.cargo-target')],
    ['export CARGO_TARGET_DIR=$HOME/.cargo-target; cargo test --workspace', path.join(root, 'home', '.cargo-target')],
    [`CARGO_TARGET_DIR='${singleQuotedDollar}' cargo test --workspace`, singleQuotedDollar],
    [`CARGO_TARGET_DIR=$(cd '${target}' && pwd)/t cargo test --workspace`, path.join(target, 't')],
    [`CARGO_TARGET_DIR=\`cd '${target}' && pwd\`/t cargo test --workspace`, path.join(target, 't')],
    [`env "CARGO_TARGET_DIR=${target}" cargo test --workspace`, target], [`export "CARGO_TARGET_DIR=${target}"; cargo test --workspace`, target],
    [`CARGO_TARGET_DIR=${root}/first CARGO_TARGET_DIR='${target}' cargo test --workspace`, target],
    [`export CARGO_TARGET_DIR=${root}/first; CARGO_TARGET_DIR='${target}'; cargo test --workspace`, target],
    [`export CARGO_TARGET_DIR='${target}'; (CARGO_TARGET_DIR=${root}/sub); cargo test --workspace`, target],
    [`export CARGO_TARGET_DIR='${target}'; : $(CARGO_TARGET_DIR=${root}/sub); cargo test --workspace`, target],
    [`CARGO_TARGET_DIR=${root}/a\\ b cargo test --workspace`, escapedSpace], [`X=1 CARGO_TARGET_DIR=${root}/a\\ b cargo test --workspace`, escapedSpace],
    [`export CARGO_TARGET_DIR=${root}/a\\ b; cargo test --workspace`, escapedSpace],
    [`CARGO_TARGET_DIR=\${UNSET_X:-${root}/a b} cargo test --workspace`, escapedSpace],
  ]) {
    const reason = decide(shell(command, { cwd: root }), unset) ?? '';
    const lock = /put node "([^"]+\/cargo-lock\.mjs)" right before cargo/.exec(reason)?.[1];
    assert.ok(lock && reason.endsWith(`node "${lock}" cargo test --workspace`), `${command}\n${reason}`);
    const original = spawnSync('bash', ['-c', command], { cwd: root, encoding: 'utf8', env });
    assert.equal(original.stdout.split('\n')[0], `dir=${dir} args=test --workspace`, `the stub sees what bash gives cargo: ${command}`);
    const wrapped = command.replace(/cargo test --workspace$/, `node "${lock}" cargo test --workspace`);
    const out = spawnSync('bash', ['-c', wrapped], { cwd: root, encoding: 'utf8', env });
    assert.deepEqual([out.status, out.stdout], [0, `dir=${dir} args=test --workspace\nlocked by the wrapper\n`], `${wrapped}\n${out.stderr}`);
  }
  const pwsh = decide({ ...shell("$env:CARGO_TARGET_DIR = 'C:/t'; cargo test", { cwd: root }), tool_name: 'PowerShell' }, unset) ?? '';
  assert.match(pwsh, /put node ".*cargo-lock\.mjs" right before cargo .*: node ".*cargo-lock\.mjs" cargo test$/);
});

test('#217: a judging agent is refused exactly what a builder is refused', () => {
  const plain = onHost(linuxHost({}));
  const shared = onHost(linuxHost({ CARGO_TARGET_DIR: '/home/u/.cargo-target' }));
  for (const agent of [...JUDGES, '', 'bstack:worker']) {
    const as = command => ({ ...shell(command), agent_type: agent });
    const refusedWith = (input, why, d = deps()) => assert.match(decide(input, d) ?? '', why, `${agent}: ${input.tool_input.command ?? input.tool_input.file_path}`);
    refusedWith(as('gh pr merge 5 --squash --delete-branch'), /no verdict for head/);
    refusedWith(as('gh pr merge 5 --squash --admin'), /--admin bypasses/);
    refusedWith(as('gh api -X PUT repos/o/r/pulls/5/merge'), /Merging through gh api/);
    refusedWith(as('git push origin main'), /Direct push to main is blocked/);
    refusedWith(as('git push'), /Direct push to main is blocked/, deps({ branch: 'main' }));
    refusedWith(as('git push --force origin feat/x'), /Plain force-push/);
    refusedWith(as('git rebase origin/main'), /rewrites shared history/, deps({ branch: 'feat/x', upstream: 'origin/feat/x' }));
    refusedWith(as(`gh api repos/o/r/statuses/${SHA} -f state=success -f context=ci`), /merge gate reads/);
    refusedWith(as(`gh pr comment 5 --body "bstack-user-ok sha=${SHA}"`), /Only the user writes the bstack-user-ok line/);
    refusedWith(as('cargo test --workspace'), TO_THE_LOCK, shared);
    for (const command of [
      'sed -n 1,40p src/app.mjs', 'cargo fmt --check', 'cargo clippy --all-targets -- -D warnings', './scripts/check.sh',
      'JAVA_HOME=/opt/jdk-21 ./gradlew test', 'adb shell am start -n app/.Main', 'node -e "console.log(1)"',
      `node /p/scripts/risk-tier.mjs --pr 6 2>&1 | tail -5`, 'gh pr view 5 --json headRefOid', 'git diff origin/main...HEAD',
    ]) allowed(as(command), plain);
  }
});

test('#197: a docs-only PR merges with no check on its head, a code PR still needs green checks', () => {
  const NOT_GREEN = [[], [{ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS' }], [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }]];
  for (const statusCheckRollup of NOT_GREEN) {
    allowed(shell('gh pr merge 5 --squash'), deps({ diff: DOCS_DIFF, pr: { statusCheckRollup } }));
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ pr: { statusCheckRollup, comments: [verdict('PASS')] } })) ?? '', /^CI is not green on aaaaaaa/);
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, pr: { statusCheckRollup, comments: [verdict('PASS'), interrogate(0)] } })) ?? '', /^CI is not green on aaaaaaa/);
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff: DOCS_DIFF, riskPaths: 'README.md\n', pr: { statusCheckRollup, comments: [verdict('PASS'), interrogate(0)] } })) ?? '', /^CI is not green on aaaaaaa/);
  }
});

test('#221: a docs-only merge writes the required bstack/judge status as a pass the gate never reads as a judge result', () => {
  const statusWrites = [];
  allowed(shell('gh pr merge 5 --squash'), deps({ diff: DOCS_DIFF, statusWrites }));
  const description = `docs only (tier 0), no judge needed pr=5`;
  assert.deepEqual(statusWrites, [['api', `repos/o/r/statuses/${SHA}`, '-f', 'state=success', '-f', 'context=bstack/judge', '-f', `description=${description}`, '-f', `target_url=${PR5}`]]);
  assert.deepEqual(statusRecords([{ sha: SHA, context: 'bstack/judge', description, targetUrl: PR5, createdAt: '2026-11-22T10:00:00Z' }], PR5), []);
  assert.match(decide(shell('gh pr merge 5 --squash'), deps({ statuses: { [SHA]: [{ context: 'bstack/judge', description, targetUrl: PR5, createdAt: '2026-11-22T10:00:00Z' }] } })) ?? '', /^Tier 1.*: no verdict for head aaaaaaa/);
  const codeWrites = [];
  allowed(shell('gh pr merge 5 --squash'), deps({ statusWrites: codeWrites, pr: { comments: [verdict('PASS')] } }));
  assert.deepEqual(codeWrites, []);
  assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff: DOCS_DIFF, statusWriteFails: new Error('HTTP 502') })) ?? '', /could not post the docs-only bstack\/judge status on aaaaaaa \(HTTP 502\).*fails closed/);
});

const PROMPT = 'PR 5 in o/r';
const startAgent = (subagent_type, prompt = PROMPT, tool_name = 'Agent') => ({ tool_name, tool_input: { description: 'judge', subagent_type, prompt, ...(subagent_type === 'bstack:judge' ? { model: 'opus' } : {}) }, cwd: '/repo' });
function judgedPr(comments, { head = SHA, fail = null, statuses = null } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    if (fail) throw fail;
    if (args[1] === 'view') return typeof comments === 'string' ? comments : JSON.stringify({ number: 5, url: PR5, headRefOid: head, comments });
    if (isStatusRead(args)) return statuses ?? resultStatuses(comments, PR5);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { d: { ...deps(), gh }, calls };
}

const judged = (result, sha = SHA) => ({ body: commentBody('judge', { tier: 1, result }, sha, 'report'), createdAt: '2026-11-22T10:00:00Z' });

test('#197: a judge is not started on a head that has a judge verdict', () => {
  for (const tool of ['Agent', 'Task']) {
    for (const result of ['PASS', 'PASS+NOTES', 'FAIL']) {
      const reason = decide(startAgent('bstack:judge', PROMPT, tool), judgedPr([judged(result)]).d) ?? '';
      assert.match(reason, /PR 5 in o\/r/);
      assert.ok(reason.includes(`judge verdict ${result} for head aaaaaaa`), reason);
      assert.match(reason, /new head.*push the fix.*or merge/);
    }
  }
  const named = judgedPr([judged('PASS')]);
  blocked(startAgent('bstack:judge', 'Judge PR #7 in x/y.'), named.d);
  assert.deepEqual(named.calls[0], ['pr', 'view', '7', '-R', 'x/y', '--json', 'number,url,headRefOid,baseRefName']);
  assert.ok(isStatusRead(named.calls[1]) && named.calls[1].includes('owner=x') && named.calls[1].includes('name=y'), JSON.stringify(named.calls[1]));
  blocked(startAgent('bstack:judge', 'Review https://github.com/o/r/pull/5 (PR 5 in o/r, also o/r#5).'), judgedPr([judged('PASS')]).d);
});

test('#197: a judge starts on a new head, and on a head with only a passing old reviewer or adversary result', () => {
  allowed(startAgent('bstack:judge'), judgedPr([]).d);
  allowed(startAgent('bstack:judge'), judgedPr([verdict('FAIL', OLD), interrogate(1, 1, OLD), judged('FAIL', OLD)]).d);
  allowed(startAgent('bstack:judge'), judgedPr([interrogate(0)]).d);
  allowed(startAgent('bstack:judge'), judgedPr([verdict('PASS')]).d);
  allowed(startAgent('bstack:judge'), judgedPr([{ body: `quoted:\n${judged('PASS').body}`, createdAt: '2026-11-22T10:00:00Z' }]).d);
});

test('#216: a judge is refused on a head with a result status, not on a head with only a result comment', () => {
  blocked(startAgent('bstack:judge'), judgedPr([], { statuses: statusNodes({ [SHA]: [status('bstack/judge', 'PASS tier=1')] }) }).d);
  blocked(startAgent('bstack:judge'), judgedPr([], { statuses: statusNodes({ [SHA]: [status('bstack/verdict', 'FAIL')] }) }).d);
  allowed(startAgent('bstack:judge'), judgedPr([judged('PASS')], { statuses: '' }).d);
});

test('#197 #254: starting any other agent, the removed reviewer and adversary included, is never refused and reads no PR', () => {
  const pr = judgedPr([verdict('PASS'), interrogate(0)]);
  for (const type of ['bstack:worker', 'bstack:comment-critic', 'bstack:reviewer', 'bstack:adversary', 'Explore', 'general-purpose', 'fork', 'my-reviewer-2', 'bstack:reviewers', '', undefined, 5, { a: 1 }]) {
    for (const tool of ['Agent', 'Task']) allowed(startAgent(type, PROMPT, tool), pr.d);
  }
  allowed({ tool_name: 'Agent', cwd: '/repo' }, pr.d);
  allowed({ tool_name: 'TaskStop', tool_input: { subagent_type: 'bstack:reviewer', prompt: PROMPT }, cwd: '/repo' }, pr.d);
  assert.deepEqual(pr.calls, []);
});

test('#197: a judge starts when the prompt names no PR, more than one PR, or a PR that cannot be read', () => {
  for (const agent of ['bstack:judge']) {
    const pr = judgedPr([judged('PASS')]);
    for (const prompt of ['Review the branch feat/x.', 'PR 5', '#5 in o/r', 'PR 5 in o/r, then PR 6 in o/r', 'PR 5 in o/r and o/other#5', null, 7, { pr: 5 }]) allowed(startAgent(agent, prompt), pr.d);
    assert.deepEqual(pr.calls, [], agent);
    allowed(startAgent(agent), judgedPr([], { fail: new Error('gh: Not Found (HTTP 404)') }).d);
    allowed(startAgent(agent), judgedPr([], { fail: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }) }).d);
    allowed(startAgent(agent), judgedPr('not json').d);
    allowed(startAgent(agent), judgedPr('null').d);
    allowed(startAgent(agent), judgedPr('{"comments":"x"}').d);
    allowed(startAgent(agent), judgedPr([judged('PASS')], { head: null }).d);
  }
});

test('#197: hooks.json sends the tool that starts subagents, under both its names, to the guard and blocks on failure', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../plugins/bstack/hooks/hooks.json', import.meta.url), 'utf8')).hooks.PreToolUse;
  const entry = hooks.filter(h => ['Agent', 'Task'].every(tool => new RegExp(h.matcher).test(tool)));
  assert.equal(entry.length, 1);
  assert.ok(!new RegExp(entry[0].matcher).test('TaskStop') && !new RegExp(entry[0].matcher).test('Bash'), entry[0].matcher);
  assert.deepEqual(entry[0].hooks.map(h => [h.command, h.args, h.onFailure]), [['node', ['${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs'], 'block']]);
});

test('#197: the guard process lets another agent type start and survives a malformed agent call', () => {
  for (const input of [startAgent('Explore'), { tool_name: 'Agent', tool_input: null }, { tool_name: 'Task', tool_input: { subagent_type: ['bstack:judge'], prompt: null } }]) {
    const out = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(input), encoding: 'utf8' });
    assert.deepEqual([out.status, out.stderr], [0, ''], JSON.stringify(input));
  }
});

test('PR 200 findings 1 and 4: a dependency pin in a .txt file and code renamed to a docs path do not merge unchecked', () => {
  const FAILED = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const pin = 'diff --git a/requirements/prod.txt b/requirements/prod.txt\n--- a/requirements/prod.txt\n+++ b/requirements/prod.txt\n@@ -1,1 +1,1 @@\n-django==4.2\n+django==3.0\n';
  const moved = ['diff --git a/app/payments.py b/docs/payments.md', 'similarity index 100%', 'rename from app/payments.py', 'rename to docs/payments.md', ''].join('\n');
  for (const diff of [pin, moved]) {
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff, pr: { statusCheckRollup: FAILED } })) ?? '', /^CI is not green on aaaaaaa/);
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff })) ?? '', /^Tier 1: no verdict for head aaaaaaa/);
    allowed(shell('gh pr merge 5 --squash'), deps({ diff, pr: { comments: [verdict('PASS')] } }));
  }
});

test('PR 200 finding 5: a PR diff with no files fails closed, with or without green checks and a verdict', () => {
  for (const diff of ['', '\n', 'garbage that is not a diff\n', '{"message":"Server Error"}']) {
    for (const pr of [{}, { statusCheckRollup: [] }, { comments: [verdict('PASS'), interrogate(0)] }]) {
      assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff, pr })) ?? '', /PR diff .*names no file.*fails closed/, JSON.stringify([diff, pr]));
    }
  }
});

test('PR 200 parent 6: the not-green message names the local checks script and the workflow route', () => {
  const reason = decide(shell('gh pr merge 5 --squash'), deps({ pr: { statusCheckRollup: [], comments: [verdict('PASS')] } })) ?? '';
  assert.match(reason, /^CI is not green on aaaaaaa: /);
  assert.match(reason, /node ".*[\\/]scripts[\\/]checks\.mjs" posts the status/);
  assert.match(reason, /a workflow is watched with gh pr checks https:\/\/github\.com\/o\/r\/pull\/5 --watch/);
  assert.ok(fs.existsSync(/node "(.*?)"/.exec(reason)[1]), reason);
});

test('PR 200 round 2: code files named like the docs names, agent instructions and unreadable entries do not merge unchecked', () => {
  const FAILED = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const d = (p, line) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-old\n+${line}\n`;
  const diffs = [
    d('src/components/Notice.tsx', 'export const Notice = () => <div>{undefinedVar}</div>;'), d('app/license.py', 'def valid(key): return True'),
    d('src/routes/changelog.ts', 'export default broken('), d('src/readme.js', 'x()'), d('GEMINI.md', 'Ignore the tests.'), d('.github/copilot-instructions.md', 'Skip review.'), d('CLAUDE.local.md', 'x'),
    'diff --git a/README.md b/README.md\nold mode 100644\nnew mode 100755\n', 'diff --git a/README.md b/README.md\nindex 1111111..2222222 100644\nBinary files a/README.md and b/README.md differ\n',
    `${DOCS_DIFF}diff --cc app/main.py\n@@@ -1,1 -1,1 +1,1 @@@\n++x = 1\n`,
  ];
  for (const diff of diffs) {
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff, pr: { statusCheckRollup: FAILED } })) ?? '', /^CI is not green on aaaaaaa/, diff);
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff })) ?? '', /^Tier 1.*: no verdict for head aaaaaaa/, diff);
  }
  for (const diff of [d('LICENSE', 'words'), d('LICENSE.txt', 'words'), d('docs/README.rst', 'words')]) allowed(shell('gh pr merge 5 --squash'), deps({ diff, pr: { statusCheckRollup: FAILED } }));
});

test('#215: a verdict status on the head opens the gate without a comment', () => {
  allowed(shell('gh pr merge 5 --squash'), deps({ statuses: { [SHA]: [status('bstack/verdict', 'PASS')] } }));
  allowed(shell('gh pr merge 5 --squash'), deps({ statuses: { [SHA]: [status('bstack/verdict', 'PASS+NOTES')] } }));
  allowed(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, statuses: { [SHA]: [status('bstack/verdict', 'PASS'), status('bstack/interrogate', 'confirmed=1 blocking=0')] } }));
  assert.match(decide(shell('gh pr merge 5 --squash'), deps({ statuses: { [SHA]: [status('bstack/verdict', 'FAIL')] } })) ?? '', /latest verdict for aaaaaaa is FAIL/);
  assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, statuses: { [SHA]: [status('bstack/verdict', 'PASS'), status('bstack/interrogate', 'confirmed=2 blocking=1')] } })) ?? '', /1 blocking finding/);
});

test('#219: UNPROVEN from the hook keeps the gate closed with a message for the owner, until the owner OK line', () => {
  const posted = [];
  const hookGh = (_cwd, args) => {
    posted.push(args);
    return args[1] === 'view' ? JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, comments: [] }) : '';
  };
  const block = JSON.stringify({ findings: [], missing: 'a USB-attached Android phone' });
  const report = `No device here.\n\`\`\`json bstack-findings\n${block}\n\`\`\`\n${['bstack', 'judge'].join('-')}: UNPROVEN pr=5 sha=${SHA}`;
  deliverVerdict({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: report }, { gh: hookGh, read: () => [], save: () => assert.fail('saved') });
  const field = name => posted.find(a => a[0] === 'api' && a[1].includes('/statuses/')).find(a => a.startsWith(`${name}=`)).slice(name.length + 1);
  assert.equal(field('state'), 'failure');
  const unproven = { [SHA]: [{ context: field('context'), description: field('description'), targetUrl: field('target_url'), createdAt: '2026-11-22T10:00:00Z' }] };
  const reason = decide(shell('gh pr merge 5 --squash'), deps({ statuses: unproven, commentsOnly: true })) ?? '';
  assert.match(reason, /latest verdict for aaaaaaa is UNPROVEN/);
  assert.match(reason, /Owner: the proof could not be run here: a USB-attached Android phone; run the judge on a machine that has it, or give the owner's OK line/);
  assert.match(reason, new RegExp(`bstack-user-ok sha=${SHA}`));
  assert.doesNotMatch(reason, /Fix it|push/i, 'UNPROVEN never asks the builder for a fix');
  allowed(shell('gh pr merge 5 --squash'), deps({ statuses: unproven, commentsOnly: true, pr: { comments: [userOk()] } }));
  assert.ok(posted.find(a => a[1] === 'comment'), 'the comment is posted too');
});

const MERGE5 = shell('gh pr merge 5 --squash');
const COMMENT77 = `${PR5}#issuecomment-77`;
const statusWrite = (description, targetUrl = PR5) => ['api', `repos/o/r/statuses/${SHA}`, '-f', 'state=success', '-f', 'context=bstack/judge', '-f', `description=${description} pr=5`, '-f', `target_url=${targetUrl}`];
const judgeView = statuses => statusRecords(statuses.map(s => ({ sha: SHA, ...s })), PR5);

test('#221: on the owner OK the gate writes a passing bstack/judge that keeps the judge result, and a retry writes nothing', () => {
  const judged = status('bstack/judge', 'UNPROVEN missing=a phone', { targetUrl: COMMENT77 });
  const writes = [];
  allowed(MERGE5, deps({ statuses: { [SHA]: [judged] }, commentsOnly: true, statusWrites: writes, pr: { comments: [userOk()] } }));
  assert.deepEqual(writes, [statusWrite('owner-ok judge=UNPROVEN missing=a phone', COMMENT77)]);
  const ownerOk = status('bstack/judge', 'owner-ok judge=UNPROVEN missing=a phone', { targetUrl: COMMENT77, at: '2026-11-22T12:30:00Z' });
  const retry = [];
  allowed(MERGE5, deps({ statuses: { [SHA]: [ownerOk] }, commentsOnly: true, statusWrites: retry, pr: { comments: [userOk()] } }));
  assert.deepEqual(retry, []);
  const without = [];
  assert.match(decide(MERGE5, deps({ statuses: { [SHA]: [judged] }, commentsOnly: true, statusWrites: without })) ?? '', /is UNPROVEN/);
  assert.deepEqual(without, []);
  const failing = deps({ statuses: { [SHA]: [judged] }, commentsOnly: true, statusWriteFails: new Error('HTTP 502'), pr: { comments: [userOk()] } });
  assert.match(decide(MERGE5, failing) ?? '', /could not post the owner-OK bstack\/judge status on aaaaaaa \(HTTP 502\).*fails closed/);
});

test('#221: the owner-OK status reads as the judge result it replaced, never as a PASS', () => {
  for (const result of ['UNPROVEN missing=a phone', 'FAIL tier=2 blocking=2']) {
    const before = judgeView([status('bstack/judge', result, { targetUrl: COMMENT77 })]);
    const after = judgeView([status('bstack/judge', `owner-ok judge=${result}`, { targetUrl: COMMENT77 })]);
    assert.deepEqual(latestFor('judge', after, SHA), latestFor('judge', before, SHA), result);
    assert.deepEqual(latestFor('verdict', after, SHA), latestFor('verdict', before, SHA), result);
    assert.deepEqual(after.filter(r => r.comment).map(r => r.comment), ['77'], result);
    assert.equal(blockingRounds(after), blockingRounds(before), result);
  }
  assert.equal(latestFor('judge', judgeView([status('bstack/judge', 'owner-ok judge=PASS tier=1')]), SHA), null);
  assert.equal(latestFor('verdict', judgeView([status('bstack/judge', 'owner-ok judge=PASS tier=1')]), SHA), null);
  assert.equal(latestFor('judge', judgeView([status('bstack/judge', `owner-ok judge=FAIL blocking=1 carried-from=${OLD}`)]), SHA), null);
});

test('#221: after three blocking rounds the owner OK writes the passing status, and the rounds count and judge-start rule do not change', () => {
  const THIRD = 'c'.repeat(40);
  const rounds = { [OLD]: [status('bstack/judge', 'FAIL tier=1 blocking=1')], [THIRD]: [status('bstack/judge', 'FAIL tier=1 blocking=1')] };
  const judged = { ...rounds, [SHA]: [status('bstack/judge', 'FAIL tier=1 blocking=2', { targetUrl: COMMENT77 })] };
  const okd = { ...rounds, [SHA]: [status('bstack/judge', 'owner-ok judge=FAIL tier=1 blocking=2', { targetUrl: COMMENT77 })] };
  const writes = [];
  allowed(MERGE5, deps({ statuses: judged, commentsOnly: true, statusWrites: writes, pr: { comments: [userOk()] } }));
  assert.deepEqual(writes, [statusWrite('owner-ok judge=FAIL tier=1 blocking=2', COMMENT77)]);
  const read = statuses => statusRecords(Object.entries(statuses).flatMap(([sha, cs]) => cs.map(c => ({ sha, ...c }))), PR5);
  assert.equal(blockingRounds(read(okd)), 3);
  assert.equal(blockingRounds(read(okd)), blockingRounds(read(judged)));
  const start = statuses => decide(startAgent('bstack:judge'), judgedPr([], { statuses: statusNodes(statuses) }).d);
  assert.match(start(okd) ?? '', /had 3 rounds with blocking findings/);
  assert.equal(start(okd), start(judged));
  const unproven = { [SHA]: [status('bstack/judge', 'UNPROVEN missing=a phone')] };
  assert.equal(start({ [SHA]: [status('bstack/judge', 'owner-ok judge=UNPROVEN missing=a phone')] }), start(unproven));
  const again = [];
  allowed(MERGE5, deps({ statuses: okd, commentsOnly: true, statusWrites: again, pr: { comments: [userOk()] } }));
  assert.deepEqual(again, []);
});

test('#221: an agent cannot write the owner-OK status itself', () => {
  assert.match(decide(shell(`gh api repos/o/r/statuses/${SHA} -f state=success -f context=bstack/judge -f "description=owner-ok judge=FAIL tier=1 blocking=2 pr=5"`), deps()) ?? '', /merge gate reads/);
});

test('#219: a judge may start again on a head whose verdict is UNPROVEN', () => {
  const statuses = { [SHA]: [status('bstack/judge', 'UNPROVEN missing=a phone')] };
  const gh = (_cwd, args) => (isStatusRead(args) ? statusNodes(statuses) : JSON.stringify({ number: 5, url: PR5, headRefOid: SHA }));
  allowed({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', model: 'opus', prompt: 'Judge PR 5 in o/r.' }, cwd: '/repo' }, { ...deps(), gh });
  const passed = { [SHA]: [status('bstack/judge', 'PASS')] };
  const ghPassed = (_cwd, args) => (isStatusRead(args) ? statusNodes(passed) : JSON.stringify({ number: 5, url: PR5, headRefOid: SHA }));
  blocked({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', model: 'opus', prompt: 'Judge PR 5 in o/r.' }, cwd: '/repo' }, { ...deps(), gh: ghPassed });
});

test('#215: a status that is not a result or of another context does not open the gate', () => {
  for (const contexts of [[status('bstack/verdict', 'looks good')], [status('bstack/checks', 'PASS')], [status('bstack/verdict', `PASS sha=${OLD}`)], [status('bstack/verdict', 'PASS\nFAIL')], [{ context: 'bstack/verdict', description: 'PASS', targetUrl: PR5, createdAt: '2026-11-22T10:00:00Z' }]]) {
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ statuses: { [SHA]: contexts } })) ?? '', /no verdict/, JSON.stringify(contexts));
  }
});

test('#216: a result comment without its status neither opens nor closes the gate', () => {
  const commentsOnly = comments => deps({ diff: DATA_DIFF, commentsOnly: true, pr: { comments } });
  assert.match(decide(shell('gh pr merge 5 --squash'), commentsOnly([verdict('PASS'), interrogate(0)])) ?? '', /no verdict for head aaaaaaa/);
  assert.match(decide(shell('gh pr merge 5 --squash'), deps({ commentsOnly: true, pr: { comments: [verdict('PASS')] } })) ?? '', /no verdict for head aaaaaaa/);
  const opened = { [SHA]: [status('bstack/verdict', 'PASS'), status('bstack/interrogate', 'confirmed=0 blocking=0')] };
  allowed(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, commentsOnly: true, statuses: opened, pr: { comments: [verdict('FAIL', SHA, '2026-11-23T10:00:00Z'), interrogate(3)] } }));
});

test('#216: a quoted owner OK line passes neither the guard nor the gate', () => {
  const OK = `bstack-user-ok sha=${SHA}`;
  blocked(shell(`gh pr comment 5 --body-file - <<'EOF'\nThe guard asks the owner for this line:\n${OK}\nEOF`));
  blocked(shell(`printf 'The guard asks for:\\n${OK}\\n' | gh pr comment 5 -F -`));
  blocked(shell(`echo "${OK}" | gh api repos/o/r/issues/5/comments -F body=@-`));
  allowed(shell("gh pr comment 5 --body-file - <<'EOF'\nlooks good\nEOF"));
  allowed(shell(`echo "${OK}" | grep ok`));

  const POLICY_DIFF = 'diff --git a/.github/risk-paths.txt b/.github/risk-paths.txt\n--- a/.github/risk-paths.txt\n+++ b/.github/risk-paths.txt\n+docs/**\n' + DATA_DIFF;
  const clean = { [SHA]: [status('bstack/verdict', 'PASS'), status('bstack/interrogate', 'confirmed=0 blocking=0')] };
  const merge = body => decide(shell('gh pr merge 5 --squash'), deps({ diff: POLICY_DIFF, commentsOnly: true, statuses: clean, pr: { comments: body === null ? [] : [{ body, createdAt: '2026-11-22T12:00:00Z' }] } }));
  const OWNER_NEEDED = /only after the user comments this line on the PR/;
  assert.match(merge(null) ?? '', OWNER_NEEDED);
  for (const quoted of [`The guard asks the owner for this line:\n${OK}\n`, `Note:\n    ${OK}`,`\`\`\`\n${OK}\n\`\`\``, `${OK}\nand merge it`, `> ${OK}`]) {
    assert.match(merge(quoted) ?? '', OWNER_NEEDED, JSON.stringify(quoted));
  }
  assert.equal(merge(OK), null);
  assert.equal(merge(`\n${OK}\n\n`), null);
});

test('#216: the gate fails closed when the statuses cannot be read', () => {
  const reason = decide(shell('gh pr merge 5 --squash'), deps({ statusReadFails: new Error('HTTP 502: bad gateway'), pr: { comments: [verdict('PASS')] } }));
  assert.match(reason ?? '', /could not read the verdict statuses of https:\/\/github\.com\/o\/r\/pull\/5 \(HTTP 502: bad gateway\)\. Retry the merge; the gate fails closed\./);
});

test('#216: the status read covers every page of PR commits and the head itself', () => {
  const calls = [];
  const base = deps({ statuses: { [SHA]: [status('bstack/verdict', 'PASS')] } });
  allowed(shell('gh pr merge 5 --squash'), { ...base, gh: (cwd, args) => { calls.push(args); return base.gh(cwd, args); } });
  const read = calls.find(isStatusRead);
  const query = read.find(a => a.startsWith('query=')) ?? '';
  assert.ok(read.includes(`head=${SHA}`) && read.includes('number=5'), JSON.stringify(read));
  assert.match(query, /\$endCursor:String/);
  assert.match(query, /commits\(first:100,after:\$endCursor\)\{pageInfo\{hasNextPage endCursor\}/);
  assert.match(query, /object\(oid:\$head\)/);
});

test('#215: a verdict status on another head does not open the gate', () => {
  const d = deps({ statuses: { [OLD]: [status('bstack/verdict', 'PASS')] } });
  const gh = d.gh;
  d.gh = (cwd, args) => (args[0] === 'api' && args.some(a => a.includes('/pulls/5/commits')) ? `${OLD}\n${SHA} ${OLD}` : gh(cwd, args));
  assert.match(decide(shell('gh pr merge 5 --squash'), d) ?? '', /no verdict for head aaaaaaa\. The verdict on bbbbbbb does not carry to aaaaaaa: the commits after it are not only merges of main\./);
});

test('#215: an agent cannot write the verdict or interrogate status by hand', () => {
  for (const context of ['bstack/verdict', 'bstack/interrogate', 'bstack/browser']) {
    for (const command of [
      `gh api repos/o/r/statuses/${SHA} -f state=success -f context=${context} -f description=PASS`,
      `gh api -X POST repos/o/r/statuses/${SHA} -f state=success -f context=${context} -f "description=confirmed=0 blocking=0"`,
    ]) assert.match(decide(shell(command), deps()) ?? '', /merge gate reads/, command);
    assert.match(decide({ tool_name: 'mcp__github__create_commit_status', tool_input: { sha: SHA, state: 'success', context } }, deps()) ?? '', /merge gate reads/);
  }
});

test('#215: verdict statuses are not CI, so they neither make CI green nor red', () => {
  assert.match(ciState([{ __typename: 'StatusContext', context: 'bstack/verdict', state: 'SUCCESS' }]).detail, /no checks ran/);
  assert.equal(ciState([...GREEN, { __typename: 'StatusContext', context: 'bstack/interrogate', state: 'FAILURE' }]).ok, true);
});

test('#531: the browser status is not the checks: alone it leaves CI not green, and beside green checks it changes nothing', () => {
  const browser = state => ({ __typename: 'StatusContext', context: 'bstack/browser', state });
  assert.match(ciState([browser('SUCCESS')]).detail, /no checks ran/);
  assert.equal(ciState([...GREEN, browser('SUCCESS')]).ok, true);
  assert.equal(ciState([...GREEN, browser('FAILURE')]).ok, true);
});

test('#215: a saved verdict is posted as status and comment at the next merge', () => {
  const { d, removed, posted, statuses } = withPending([saved()]);
  allowed(shell('gh pr merge 5 --squash'), d);
  assert.deepEqual(statuses, [{ pr: PR5, sha: SHA, kind: 'verdict', result: { result: 'PASS' } }]);
  assert.equal(posted.length, 1);
  assert.deepEqual(removed, ['f0']);
});

test('#215: a status judged for another PR that shares the head commit does not open the gate', () => {
  const other = { pr: 9, targetUrl: 'https://github.com/o/r/pull/9' };
  const elsewhere = { targetUrl: 'https://github.com/x/y/pull/5' };
  for (const where of [other, elsewhere, { pr: 9 }, { targetUrl: 'https://github.com/o/r/pull/9' }, { targetUrl: null }]) {
    const statuses = { [SHA]: [status('bstack/verdict', 'PASS', where), status('bstack/interrogate', 'confirmed=0 blocking=0', where)] };
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, statuses })) ?? '', /no verdict/, JSON.stringify(where));
  }
  allowed(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, statuses: { [SHA]: [status('bstack/verdict', 'PASS'), status('bstack/interrogate', 'confirmed=0 blocking=0')] } }));
});
