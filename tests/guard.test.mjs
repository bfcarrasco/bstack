import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as guard from '../plugins/bstack/scripts/guard.mjs';
import { decide, ciState, realDeps, retryOnTimeout } from '../plugins/bstack/scripts/guard.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const DOCS_DIFF = 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n+more words\n';
const DATA_DIFF = 'diff --git a/app/db.py b/app/db.py\n--- a/app/db.py\n+++ b/app/db.py\n+conn.execute("DELETE FROM orders")\n';

const verdict = (result, sha = SHA, at = '2026-11-22T10:00:00Z') => ({ body: commentBody('verdict', result, sha, 'report'), createdAt: at });
const interrogate = (confirmed, blocking = confirmed, sha = SHA) => ({ body: commentBody('interrogate', { confirmed, blocking }, sha, 'report'), createdAt: '2026-11-22T11:00:00Z' });
const userOk = (sha = SHA) => ({ body: `Read the report, merge it.\nbstack-user-ok sha=${sha}\n`, createdAt: '2026-11-22T12:00:00Z' });
const legacyInterrogate = n => ({ body: `<!-- bstack-interrogate v1 -->\nbstack-interrogate: confirmed=${n} sha=${SHA}\n\nreport\n`, createdAt: '2026-11-22T11:00:00Z' });

const BASE_RISK_PATHS = /^repos\/([\w.-]+\/[\w.-]+)\/contents\/\.github\/risk-paths\.txt\?ref=(.+)$/;
const BASE_EXPOSURE = /^repos\/[\w.-]+\/[\w.-]+\/contents\/\.github\/bstack-exposure\.txt\?ref=.+$/;
const NOT_FOUND = () => new Error('gh: Not Found (HTTP 404)');
const REPO = /^repos\/[\w.-]+\/[\w.-]+$/;
const basePolicyCall = endpoint => BASE_RISK_PATHS.test(endpoint) || BASE_EXPOSURE.test(endpoint) || REPO.test(endpoint);

const statusNodes = statuses => JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: Object.entries(statuses).map(([oid, contexts]) => ({ commit: { oid, status: { contexts } } })) } } } } });
const PR5 = 'https://github.com/o/r/pull/5';
const status = (context, result, { pr = 5, targetUrl = PR5, at = '2026-11-22T10:00:00Z' } = {}) => ({ context, description: `${result} pr=${pr}`, targetUrl, createdAt: at });

function deps({ branch = 'feat/x', upstream = '', pr = {}, diff = CODE_DIFF, files = {}, riskPaths = NOT_FOUND, repoGone = false, statuses = null } = {}) {
  return {
    git: (_cwd, args) => {
      if (args.includes('@{u}')) { if (!upstream) throw new Error('no upstream'); return upstream; }
      if (args.join(' ') === 'rev-parse --abbrev-ref HEAD') return branch;
      throw new Error(`not a git repository: git ${args.join(' ')}`);
    },
    gh: (_cwd, args) => {
      if (args[1] === 'view') return JSON.stringify({ number: 5, url: 'https://github.com/o/r/pull/5', headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments: [], ...pr });
      if (args[1] === 'diff') return diff;
      if (args[0] === 'api' && BASE_RISK_PATHS.test(args.at(-1))) { if (typeof riskPaths === 'function') throw riskPaths(); return riskPaths; }
      if (args[0] === 'api' && BASE_EXPOSURE.test(args.at(-1))) throw NOT_FOUND();
      if (args[0] === 'api' && REPO.test(args.at(-1))) { if (repoGone) throw NOT_FOUND(); return 'o/r'; }
      if (args[0] === 'api' && args[1] === 'graphql' && statuses) return statusNodes(statuses);
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
    readFile: f => files[f.replace(/\\/g, '/').split('/').pop()] ?? null,
    insideBstackSource: f => f.includes('bstack-src'),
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
const OVER_BASELINE = /app\.py: baseline 1, this commit 2/;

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
  const verdict = deps({ files: { 'v.md': `bstack-verdict: PASS sha=${SHA}` } });
  for (const wrapper of ['env -C /repo', 'env --chdir=/repo', 'env -u FOO', 'env -i', '/usr/bin/env -u FOO', 'sudo -u x', 'sudo -E -u x', 'sudo -uroot', 'sudo -nu x --', 'time -p', 'nohup', 'exec -a name', 'command -p', '< in.txt', '2>/dev/null']) {
    blocked(shell(`${wrapper} git push origin main`), deps());
    blocked(shell(`${wrapper} gh pr comment 5 --body-file v.md`), verdict);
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
  for (const agent of ['bstack:reviewer', 'bstack:adversary']) {
    blocked({ ...shell('echo $(git push origin feat/x)'), agent_type: agent });
    blocked({ ...ps('Write-Output (git commit -m x)'), agent_type: agent });
  }
});

test('commands inside a double-quoted $( ) or bash backtick substitution are checked by every rule', () => {
  blocked(shell('echo "$(git push origin main)"'));
  blocked(shell('echo "`git push origin main`"'));
  blocked(shell('echo "$(echo "$(git push origin main)")"'));
  blocked(shell('echo "$(gh pr merge 5 --squash --admin)"'));
  blocked(shell(`cat "$(gh pr comment 5 --body '<!-- bstack-verdict v1 -->')"`));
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
    assert.deepEqual(calls.map(a => a[0] === 'api' ? a.at(-1) : a[1]), ['view', 'diff', 'repos/o/r/contents/.github/risk-paths.txt?ref=main', 'repos/o/r', 'number=7'], command);
    assert.ok(calls.filter(a => a[0] === 'pr').every(named), `${command}: ${JSON.stringify(calls)}`);
  }
});

test('the merge gate takes risk-paths.txt from the base branch, never from the checkout it runs in', () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-riskpaths-'));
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
  assert.deepEqual(calls.filter(a => a[0] === 'api').map(a => a.at(-1)), ['repos/x/y/contents/.github/risk-paths.txt?ref=release%2F1.0', 'repos/x/y/contents/.github/bstack-exposure.txt?ref=release%2F1.0', 'repos/x/y', 'number=7']);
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
    blocked({ ...shell(`gh ${repoFlag} pr merge 7 --squash`), agent_type: 'bstack:reviewer' });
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
    assert.deepEqual(views, ['pr view 7 -R o/r --json number,url,headRefOid,baseRefName,state,statusCheckRollup,comments'], command);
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
    assert.deepEqual(views, ['pr view 7 -R o/r --json number,url,headRefOid,baseRefName,state,statusCheckRollup,comments'], command);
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
    assert.deepEqual(mergeReads(shell(command), linuxHost({ GH_REPO: 'x/y' })).views, ['pr view 7 --json number,url,headRefOid,baseRefName,state,statusCheckRollup,comments'], command);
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
      if (args[0] !== 'api' || basePolicyCall(args.at(-1))) return base.gh(cwd, args);
      if (head instanceof Error) throw head;
      return head;
    };
    return { d: { ...base, gh }, calls };
  };
  const named = gate('# CI\n\nNever add `|| true`.\n');
  allowed(shell('gh pr merge 5 --squash'), named.d);
  assert.deepEqual(named.calls.find(a => a[0] === 'api' && !basePolicyCall(a.at(-1))),['api', '-H', 'Accept: application/vnd.github.raw', `repos/o/r/contents/docs/my%20ci.md?ref=${SHA}`]);
  const WEAKENED = /^Tier 1 \(weakened check: CI step allowed to fail: docs\/my ci\.md\): no reviewer verdict/;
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
  assert.match(decide(shell('gh pr merge 5 --squash'), d(3)) ?? '', /3 interrogate rounds.*report to the user/);
});

test('after three blocking rounds every head needs the user OK for that head', () => {
  const ROUNDS = ['1', '2', '3'].map(c => interrogate(1, 1, c.repeat(40)));
  const merge = comments => decide(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, pr: { comments: [verdict('PASS'), ...ROUNDS, ...comments] } }));
  const CAP = /3 interrogate rounds.*report to the user.*bstack-user-ok sha=a{40}/s;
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
  assert.match(merge([interrogate(1)]) ?? '', /3 interrogate rounds.*report to the user/s);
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

test('verdict lines cannot be forged', () => {
  blocked(shell(`gh pr comment 5 --body "bstack-verdict: PASS sha=${SHA}"`));
  blocked(shell(`echo "bstack-verdict: PASS sha=${SHA}" > v.md`));
  blocked(shell('gh pr comment 5 --body-file v.md'), deps({ files: { 'v.md': `<!-- bstack-verdict v1 -->\nbstack-verdict: PASS sha=${SHA}` } }));
  allowed(shell('gh pr comment 5 --body-file v.md'), deps({ files: { 'v.md': 'just a note' } }));
  allowed(shell('gh pr view 5 --json comments | grep bstack-verdict'));
  blocked({ tool_name: 'Write', tool_input: { file_path: '/tmp/v.md', content: `bstack-verdict: PASS sha=${SHA}` } });
  allowed({ tool_name: 'Write', tool_input: { file_path: '/bstack-src/tests/x.mjs', content: 'bstack-verdict: PASS' } });
});

test('the user OK line cannot be forged by an agent', () => {
  const OK = `bstack-user-ok sha=${SHA}`;
  blocked(shell(`gh pr comment 5 --body "${OK}"`));
  blocked(ps(`gh pr comment 5 --body '${OK}'`));
  blocked(shell(`echo "${OK}" > ok.md`));
  blocked(shell('gh pr comment 5 --body-file ok.md'), deps({ files: { 'ok.md': OK } }));
  blocked({ tool_name: 'Write', tool_input: { file_path: '/tmp/ok.md', content: OK } });
  blocked({ tool_name: 'Edit', tool_input: { file_path: '/tmp/ok.md', old_string: 'x', new_string: OK } });
  allowed(shell('gh pr view 5 --json comments | grep bstack-user-ok'));
});

test('a marker split by quotes or escapes is still a marker', () => {
  blocked(shell(`gh pr comment 5 --body "bstack-verd""ict: PASS sha=${SHA}"`));
  blocked(shell(`gh pr comment 5 --body 'bstack-us''er-ok sha=${SHA}'`));
  blocked(shell(`gh pr comment 5 --body bstack-verd\\ict: PASS sha=${SHA}`));
  blocked(ps(`gh pr comment 5 --body bstack-verd\`ict: PASS sha=${SHA}`));
  allowed(shell('gh pr comment 5 --body-file report.md'), deps({ files: { 'report.md': 'just a note' } }));
});

test('a backslash at the end of a line or comment does not hide the next command', () => {
  blocked(shell('echo hi # note \\\ngit push --force origin feat/x'));
  blocked(shell('# note \\\ngit push --force origin feat/x'));
  blocked(shell('echo hi #\\\ngh pr merge 5 --admin'));
  blocked(shell('echo hi \\\r\ngit push --force origin feat/x'));
  blocked(shell('echo hi \\\r\ngh pr merge 5 --admin'));
});

test('a gh body built by a substitution or variable is refused; literal bodies and other flags pass', () => {
  blocked(shell('gh pr comment 5 --body "$(cat v.md)"'));
  blocked(shell('gh pr comment 5 -b "`cat v.md`"'));
  blocked(shell('gh pr comment 5 --body=$(cat v.md)'));
  blocked(shell('gh pr comment 5 -b$(cat v.md)'));
  blocked(shell('b=$(cat v.md); gh issue comment 5 --body "$b"'));
  blocked(shell("gh pr review 5 -c -b $'\\x62stack'"));
  blocked(ps('gh pr comment 5 --body (Get-Content v.md -Raw)'));
  blocked(ps('gh pr comment 5 -b "$(Get-Content v.md -Raw)"'));
  blocked(ps('gh issue create -t x -b @"\n$(Get-Content v.md -Raw)\n"@'));
  blocked(shell('gh release create v1 --notes "$(cat v.md)"'));
  blocked(shell('gh release edit v1 -n "$(cat v.md)"'));
  blocked(shell('gh pr close 5 --comment "$(cat v.md)"'));
  blocked(shell('gh api repos/o/r/issues/5/comments -f body="$(cat v.md)"'));
  blocked(shell('gh api repos/o/r/issues/5/comments -fbody=$(cat v.md)'));
  blocked(shell('gh api repos/o/r/issues/5/comments --raw-field=body="$(cat v.md)"'));
  allowed(shell("gh pr comment 5 --body 'costs $5 and `x`'"));
  allowed(shell('gh pr comment 5 --body "costs \\$5"'));
  allowed(ps("gh pr comment 5 --body 'costs $5'"));
  allowed(ps('gh pr comment 5 --body "costs `$5"'));
  allowed(shell('gh run list -b "$(git branch --show-current)"'));
  allowed(shell('gh pr checkout 5 -b "$NAME"'));
  allowed(shell('gh api repos/o/r/commits/$(git rev-parse HEAD)/comments -f path=app.py -f description="$MSG"'));
});

test('reviewer and adversary agents do not author', () => {
  const as = (command, agent) => ({ ...shell(command), agent_type: agent });
  blocked(as('git commit -m "test: repro"', 'bstack:adversary'));
  blocked(as('git push origin feat/x', 'bstack:reviewer'));
  blocked(as('gh pr comment 5 --body hi', 'bstack:reviewer'));
  blocked(as('gh issue close 12', 'bstack:reviewer'));
  blocked(as('gh issue reopen 12', 'bstack:adversary'));
  blocked(as('gh issue edit 12 --add-label wontfix', 'bstack:reviewer'));
  blocked(as('gh label delete bug --yes', 'bstack:reviewer'));
  allowed(as('gh issue view 12 --json title,body,comments', 'bstack:reviewer'));
  allowed(as('gh issue list --state open', 'bstack:reviewer'));
  allowed(as('gh pr checkout 5 --detach', 'bstack:reviewer'));
  allowed(as('gh pr diff 5', 'bstack:reviewer'));
  allowed(as('git commit -m "fix: x"', 'bstack:worker'));
});

const ISSUE_34_REFUSED = {
  Bash: [
    'git -C /checkout add a.mjs', 'git apply --unsafe-paths --directory=/checkout fix.patch',
    'node -e "require(\'fs\').writeFileSync(\'/checkout/a\', \'x\')"', 'python -c "open(\'/checkout/a\', \'w\')"', 'perl -i -pe s/a/b/ /checkout/a',
    'xcopy ./a.mjs /checkout /Y', 'rm {a,../checkout/x}', 'cp -t../checkout a', 'mv --target-directory=../checkout a',
    'curl -o../checkout/x http://localhost:3000/', 'git bisect start', 'git sparse-checkout set x', 'git merge-file a b c',
    'git submodule update', 'cd /checkout && gh pr checkout 5 --detach', 'xargs rm < list.txt', 'timeout 5 rm /checkout/x',
    'find /checkout -delete', 'find . -exec rm {} ;', 'touch /checkout/x', 'tar -C /checkout -xf a.tar', 'unzip -d /checkout a.zip',
    'sort -o /checkout/x a', 'gzip /checkout/x', 'wget -O /checkout/x http://localhost/', 'git clone https://example.invalid/r /checkout/r',
    'git diff --output=/checkout/x', 'git format-patch -o /checkout HEAD~1', 'git archive -o /checkout/x HEAD',
    'sed -i s/a/b/ a.mjs', 'awk \'{print > "/checkout/x"}\' a', 'bash script.sh', 'docker compose up', 'npx rimraf /checkout',
    'git -c diff.external=./x.sh diff', 'GIT_EXTERNAL_DIFF=./x.sh git diff', 'echo "$(rm -rf /checkout)"', 'echo "`rm -rf /checkout`"',
    'cd /checkout && npm test', 'cd /tmp/x && node x.mjs', 'cat x.mjs | node', 'python - < x.py', 'python -m http.server',
    'sqlite3 /tmp/app.db "select 1"', 'sqlite3 -safe /checkout/app.db "select 1"', 'curl https://example.com/', 'npm install -g x',
    'gh pr comment 5 --body hi', 'gh api -X POST repos/o/r/issues -f title=x', 'git push origin feat/x', 'kill -9 -1',
    'gh api -XDELETE repos/o/r/git/refs/heads/x', 'export GIT_DIR=/checkout/.git', 'set -- x; eval rm /checkout',
  ],
  PowerShell: [
    'Set-Content -Path (Join-Path C:/checkout a) x', "Set-Content ($env:USERPROFILE+'\\a') x", "[IO.File]::Copy('a', 'C:/checkout/a')",
    'Remove-Item a,C:/checkout/x', 'Set-Content -Path b,C:/checkout/x x', "$p=@{Path='C:/checkout/x'}; Remove-Item @p",
    'Write-Output "C:\\"; Remove-Item C:/checkout -Recurse', 'Copy-Item ./a.mjs C:/checkout/x -Filter *.mjs',
    'New-Item -Path . -Name ..\\checkout\\n', 'Invoke-WebRequest http://localhost/ -OutFile C:/checkout/x',
    'Get-Process | Export-Csv C:/checkout/x', 'Expand-Archive a.zip C:/checkout', 'Get-ChildItem C:/checkout | Remove-Item',
    "$c = 'Remove-Item'; & $c C:/checkout", 'Get-ChildItem C:/checkout | % Delete', '(Get-Item C:/checkout/a).Delete()',
    "[Environment]::SetEnvironmentVariable('X', 'y', 'User')", 'Write-Output "$(Remove-Item C:/checkout -Recurse)"',
    "$env:GIT_DIR = 'C:/checkout/.git'", 'Remove-Item HKCU:\\Software\\x', 'Stop-Process -Name node', 'Start-Process notepad',
    'Invoke-RestMethod https://example.com/', 'node -e "1"', '.\\x.ps1', '. ./x.ps1', './x.ps1',
  ],
};

test('#34: no-authoring agents refuse every command outside the allowlist', () => {
  for (const agent of NO_AUTHORING) {
    for (const [tool, commands] of Object.entries(ISSUE_34_REFUSED)) {
      for (const command of commands) {
        const reason = decide({ tool_name: tool, tool_input: { command }, cwd: tool === 'Bash' ? '/repo' : 'C:/repo', agent_type: agent }, onHost(GIT_BASH_HOST));
        assert.match(reason ?? '', /runs only allowlisted commands/, `${agent} ${tool}: ${command}`);
      }
    }
  }
});

test('#34: no-authoring agents may run what their instructions tell them to', () => {
  const host = onHost(GIT_BASH_HOST);
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    for (const command of [
      'gh pr view 5 --json number,url,headRefOid,title,body,files', 'gh pr diff 5', 'gh issue view 12 --json title,body,comments',
      'gh pr checkout 5 --detach && git rev-parse HEAD', 'gh pr checks 5', 'gh api repos/o/r/pulls/5/comments',
      'git checkout origin/main -- src/a.mjs && npm test; git checkout HEAD -- src/a.mjs', 'git restore src/a.mjs',
      'git diff origin/main...HEAD --stat', 'git log --oneline -5', 'git fetch origin main', 'git branch --show-current',
      'node --test "tests/*.test.mjs" 2>&1 | tail -20', 'node /tmp/repro.mjs', 'pytest -q', 'python -m pytest tests', 'cargo test',
      'npm run dev', 'uvicorn app.main:app --port 8001', 'curl -s http://localhost:8000/openapi.json',
      'curl -sS -X POST -H "Content-Type: application/json" -d \'{"a":1}\' http://127.0.0.1:8000/x -o /dev/null',
      'sqlite3 -safe /tmp/app.db "select count(*) from orders"', 'mkdir -p /tmp/data && rm -rf /tmp/data', 'kill 1234',
      'x=$(git rev-parse HEAD); echo "$x"', 'grep -rn TODO src | head', 'find src -name "*.mjs" | wc -l',
      'set -euo pipefail; export NODE_ENV=test; npm test', 'node --version && npm --version && cargo --version',
    ]) allowed(as(command), host);
    for (const command of [
      '$sha = git rev-parse HEAD; if ($LASTEXITCODE -ne 0) { exit 1 }', 'Get-Content src/a.mjs | Select-String foo',
      'Get-ChildItem -Recurse -Filter *.mjs | ForEach-Object { $_.Name.Trim() }', 'Invoke-RestMethod http://localhost:8000/health',
      'Set-Content -Path $env:TEMP/x.txt -Value $content', 'New-Item -ItemType Directory -Force C:/repo/tmpdata',
      '"$((git rev-parse HEAD).Trim())"', 'Stop-Process -Id 1234', 'node --test 2>$null', 'pytest "tests/test_x.py::test_a"',
      "$env:NODE_ENV = 'test'; npm test",
    ]) allowed(psAs(command), host);
  }
});

test('#34: no-authoring agents run bash -c, pwsh -Command and iex only when every command they wrap is on the list', () => {
  const host = onHost(GIT_BASH_HOST);
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    for (const command of ['bash -c "rm -rf /checkout"', 'sh -c "echo x > /checkout/a"', 'bash -c "git push origin feat/x"', 'pwsh -Command "Remove-Item C:/checkout -Recurse"', 'pwsh -Command $cmd']) {
      assert.match(decide(as(command), host) ?? '', /runs only allowlisted commands/, `${agent} Bash: ${command}`);
    }
    for (const command of ['iex "Remove-Item C:/checkout -Recurse"', 'Invoke-Expression "git push origin main"', 'pwsh -Command "Set-Content C:/checkout/a x"', 'iex $cmd', 'Invoke-Expression (Get-Content x.ps1 -Raw)', 'pwsh -Command $cmd']) {
      assert.match(decide(psAs(command), host) ?? '', /runs only allowlisted commands/, `${agent} PowerShell: ${command}`);
    }
    allowed(as('bash -c "git log --oneline -5"'), host);
    allowed(as('pwsh -Command "git status --short"'), host);
    allowed(psAs('iex "git diff --stat"'), host);
  }
});

test('#34: no-authoring agents write files with the Write and Edit tools only inside their worktree or the temp dir', () => {
  const write = (file_path, agent = 'bstack:adversary', tool = 'Write') => ({ tool_name: tool, tool_input: { file_path, content: 'x', new_string: 'x' }, cwd: '/repo', agent_type: agent });
  allowed(write('/repo/tests/repro.test.mjs'));
  allowed(write(path.join(os.tmpdir(), 'repro.mjs')));
  blocked(write('/checkout/tests/repro.test.mjs'));
  blocked(write('/repo/../checkout/a.mjs', 'bstack:reviewer', 'Edit'));
  allowed(write('/checkout/tests/repro.test.mjs', 'bstack:worker'));
});

test('no-authoring agents leave checkouts outside their own cwd untouched', () => {
  const tmp = path.join(os.tmpdir(), 'repro.txt');
  for (const agent of ['bstack:comment-critic', 'bstack:reviewer', 'bstack:adversary']) {
    const as = command => ({ ...shell(command), agent_type: agent });
    const psAs = command => ({ ...ps(command), agent_type: agent });
    blocked(as('git -C /checkout stash'));
    blocked(as('git -C /checkout stash pop'));
    blocked(as('git stash push -m wip'));
    blocked(as('git -C /checkout checkout -- src/a.mjs'));
    blocked(as('git -C /checkout checkout HEAD~1 -- src/a.mjs'));
    blocked(as('git -C /checkout restore src/a.mjs'));
    blocked(as('git -C /checkout restore a.mjs'));
    blocked(as('git -C /checkout reset HEAD src/a.mjs'));
    blocked(as('git -C /checkout apply fix.patch'));
    blocked(as('git -C /checkout clean -fd'));
    blocked(as('git -C /checkout rm src/a.mjs'));
    blocked(as('git -C /checkout mv src/a.mjs src/b.mjs'));
    blocked(as('cd /checkout && git restore src/a.mjs'));
    blocked(as('git --work-tree /checkout checkout -- src/a.mjs'));
    blocked(as('sed -i s/a/b/ /checkout/src/a.mjs'));
    blocked(as('cd /checkout && sed -i.bak -e s/a/b/ src/a.mjs'));
    blocked(as('echo x > /checkout/src/a.mjs'));
    blocked(as('echo x >>/checkout/src/a.mjs'));
    blocked(as('echo x | tee /checkout/src/a.mjs'));
    blocked(as('rm -rf /checkout/src'));
    blocked(as('mv /checkout/src/a.mjs ./a.mjs'));
    blocked(as('cp ./a.mjs /checkout/src/a.mjs'));
    blocked(as('echo x > "$OUT"'));
    blocked(psAs('Set-Content /checkout/src/a.mjs x'));
    blocked(psAs('Set-Content -Value x -Path C:/checkout/src/a.mjs'));
    blocked(psAs('Add-Content -Path:C:/checkout/src/a.mjs -Value x'));
    blocked(psAs('"x" | Out-File -Encoding utf8 C:/checkout/src/a.mjs'));
    blocked(psAs('Remove-Item C:/checkout/src -Recurse -Force'));
    blocked(psAs('Move-Item -Path C:/checkout/src/a.mjs -Destination ./a.mjs'));
    blocked(psAs('Copy-Item ./a.mjs -Destination C:/checkout/src/a.mjs'));

    allowed(as('git stash list'));
    allowed(as('git -C /checkout stash show -p'));
    allowed(as('git -C /checkout diff'));
    allowed(as('git -C /checkout status --short'));
    blocked(as('git -C /checkout apply --check fix.patch'));
    blocked(as('git -C /checkout clean -n'));
    allowed(as('git checkout origin/main -- src/a.mjs'));
    allowed(as('git restore src/a.mjs'));
    allowed(as('git -C sub restore a.mjs'));
    allowed(as('node --test'));
    allowed(as('node --test 2>&1'));
    allowed(as('npm test > /dev/null 2>&1'));
    allowed(as('echo x > $null'));
    allowed(as('echo x > out.txt'));
    allowed(as('echo x > /tmp/repro.txt'));
    blocked(as('sed -i s/a/b/ src/a.mjs'));
    allowed(as('grep ">" /checkout/src/a.mjs'));
    blocked(as('cp /checkout/src/a.mjs ./a.mjs'));
    allowed(psAs('node --test 2>$null'));
    allowed(psAs('Set-Content src/a.mjs x'));
    allowed({ ...psAs(`Set-Content "${tmp}" x`), cwd: path.resolve('/repo') }, onHost({ platform: process.platform, env: {}, tmpdir: () => os.tmpdir() }));
    allowed(psAs('Set-Content $env:TEMP/repro.txt x'), onHost(GIT_BASH_HOST));
    blocked(psAs('Copy-Item -Path C:/checkout/src/a.mjs -Destination ./a.mjs'));
    allowed(psAs("Set-Content out.txt -Value @'\nx > C:/checkout/a.mjs\n'@"));
  }
  allowed(shell('git -C /checkout stash'));
  allowed(shell('git -C /checkout checkout -- src/a.mjs'));
  allowed(shell('sed -i s/a/b/ /checkout/src/a.mjs'));
  allowed(ps('Set-Content C:/checkout/src/a.mjs x'));
});

test('no-authoring agents: clobber redirects, dd, truncate, ln and .NET file writes stay inside their cwd', () => {
  for (const agent of ['bstack:comment-critic', 'bstack:reviewer', 'bstack:adversary']) {
    const as = command => ({ ...shell(command), agent_type: agent });
    const psAs = command => ({ ...ps(command), agent_type: agent });
    blocked(as('echo x >| /checkout/a.mjs'));
    blocked(as('dd if=/dev/zero of=/checkout/a.mjs bs=1 count=1'));
    blocked(as('truncate -s 0 /checkout/a.mjs'));
    blocked(as('truncate -c /checkout/a.mjs -s 0'));
    blocked(as('ln -sf ./evil.mjs /checkout/src/a.mjs'));
    blocked(as('ln -s ./evil.mjs -t /checkout/src'));
    blocked(as('ln -s ./evil.mjs --target-directory=/checkout/src'));
    blocked(psAs("[IO.File]::WriteAllText('C:/checkout/a.mjs', 'x')"));
    blocked(psAs('[System.IO.File]::AppendAllText("C:/checkout/a.mjs", "x")'));
    blocked(psAs('$null = [System.IO.File]::WriteAllBytes($p, $b)'));

    allowed(as('echo x >| out.txt'));
    blocked(as('dd if=/checkout/a.mjs of=./copy.mjs'));
    blocked(as('truncate -s 0 out.txt'));
    blocked(as('ln -s /checkout/src/a.mjs ./a.mjs'));
    blocked(as('ln -s /checkout/src/a.mjs'));
    blocked(psAs("[IO.File]::WriteAllText('C:/repo/a.mjs', 'x')"));
    blocked(psAs("[IO.File]::ReadAllText('C:/checkout/a.mjs')"));
  }
});

test('no-authoring agents do not switch, add, move or remove worktrees outside their cwd', () => {
  for (const agent of ['bstack:comment-critic', 'bstack:reviewer', 'bstack:adversary']) {
    const as = command => ({ ...shell(command), agent_type: agent });
    blocked(as('git -C /checkout switch main'));
    blocked(as('git -C /checkout checkout main'));
    blocked(as('git -C /checkout checkout -b x'));
    blocked(as('cd /checkout && git switch -c x'));
    blocked(as('git worktree remove /checkout'));
    blocked(as('git worktree remove --force /checkout'));
    blocked(as('git worktree move /checkout ./moved'));
    blocked(as('git worktree add /checkout/wt main'));
    blocked(as('git -C /checkout worktree prune'));
    blocked(as('git -C /checkout worktree add /tmp/wt'));

    blocked(as('git switch main'));
    blocked(as('git checkout -b repro'));
    allowed(as('git checkout --detach origin/main'));
    allowed(as('git worktree list'));
    allowed(as('git -C /checkout worktree list'));
    blocked(as('git worktree add /tmp/wt main'));
    blocked(as('git worktree add -b repro ./wt main'));
    blocked(as('git worktree remove /tmp/wt'));
  }
  allowed(shell('git -C /checkout switch main'));
  allowed(shell('git worktree remove /checkout'));
});

test('#34: no-authoring agents restore and check out only paths inside their cwd', () => {
  for (const agent of ['bstack:comment-critic', 'bstack:reviewer', 'bstack:adversary']) {
    const as = command => ({ ...shell(command), agent_type: agent });
    const inSub = command => ({ ...shell(command), cwd: '/repo/sub', agent_type: agent });
    blocked(as('git restore ../checkout/a.mjs'));
    blocked(as('git restore -- ../checkout/a.mjs'));
    blocked(as('git restore --source=HEAD /checkout/a.mjs'));
    blocked(as('git checkout HEAD -- ../checkout/a.mjs'));
    blocked(as('git restore "$TARGET"'));
    blocked(as('git restore --pathspec-from-file=/checkout/list.txt'));
    blocked(inSub('git restore ../a.mjs'));
    blocked(inSub('git -C .. restore a.mjs'));

    allowed(as('git restore src/a.mjs'));
    allowed(as('git checkout HEAD~1 -- .'));
    allowed(as('git restore --source=origin/main src/a.mjs'));
    allowed(as('git -C sub restore ../a.mjs'));
    allowed(inSub('git restore a.mjs'));
  }
  allowed(shell('git restore ../checkout/a.mjs'));
});

const refusedFor = agent => (input, d = onHost(GIT_BASH_HOST)) => assert.match(decide({ ...input, agent_type: agent }, d) ?? '', /runs only allowlisted commands/, input.tool_input.command);
const allowedFor = agent => (input, d = onHost(GIT_BASH_HOST)) => assert.equal(decide({ ...input, agent_type: agent }, d), null, input.tool_input.command);

test('#112: a gh api method inside a short-flag cluster counts as the method', () => {
  for (const command of ['gh api -iXPUT repos/o/r/pulls/5/merge', 'gh api -iX PUT repos/o/r/pulls/5/merge']) {
    assert.match(decide(shell(command), deps()) ?? '', /Merging through gh api/, command);
  }
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of ['gh api -iXDELETE repos/o/r/git/refs/heads/x', 'gh api -iX DELETE repos/o/r/git/refs/heads/x',
      'gh api -sXDELETE repos/o/r/git/refs/heads/x', 'gh api -iXPOST repos/o/r/actions/runs/1/rerun']) refused(shell(command));
    ok(shell('gh api -iXGET repos/o/r/pulls/5'));
    ok(shell('gh api -i repos/o/r'));
  }
});

test('#34: no-authoring agents run git ls-remote, config and remote only in their read forms', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      'git ls-remote --upload-pack="echo PWNED>&2; false" .', 'git ls-remote --upload-pack=/tmp/x.sh .', 'git ls-remote -u /tmp/x.sh .',
      'git ls-remote --unknown-flag origin',
      'git config --replace-all core.fsmonitor "echo PWNED>&2" --get-all', 'git config set user.name x --list', 'git config --unset user.name --get',
      'git config --add user.name x --list', 'git config --edit --list', 'git config core.pager evil --list', 'git config --get x --global y z',
      'git config --get --list', 'git config user.name x', 'git fetch "--upl=echo PWNED>&2; false" .', 'git fetch --upload-pack=/tmp/x.sh .',
      'git remote -v add evil /x', 'git remote --verbose set-url origin /x', 'git remote add evil /x', 'git remote -v remove origin',
    ]) refused(shell(command));
    refused(ps('git config --replace-all core.fsmonitor "echo PWNED>&2" --get-all'));

    for (const command of [
      'git ls-remote origin', 'git ls-remote --heads origin main', 'git ls-remote --tags --refs origin', 'git ls-remote --symref origin HEAD',
      'git config --get user.name', 'git config --get-all remote.origin.fetch', 'git config --list --show-origin', 'git config -l',
      'git config get user.name', 'git config list --global', 'git config --global --get core.pager', "git config --get-regexp '^remote\\.'",
      'git config --type=bool --get core.bare', 'git config --default main --get init.defaultBranch',
      'git remote', 'git remote -v', 'git remote --verbose', 'git remote get-url origin', 'git remote get-url --push origin', 'git remote show origin',
      'git fetch origin main', 'git fetch --prune origin', 'git fetch --depth 1 origin main',
    ]) ok(shell(command));
  }
});

test('#34: no-authoring agents: a PowerShell writer fed from a pipeline names every path itself', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      'Get-ChildItem C:/checkout | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue', 'Get-ChildItem C:/checkout | Remove-Item -Recurse -ErrorAction:SilentlyContinue',
      'Get-ChildItem C:/checkout | Remove-Item -Recurse -OutVariable o', 'Get-ChildItem C:/checkout | Remove-Item -Recurse -Verbose -Force',
      'Write-Output C:/checkout/a | Remove-Item -ErrorAction 0', 'Write-Output C:/checkout/a | Remove-Item -ea 0 -ev e',
      'Get-Item C:/checkout/a.mjs | Rename-Item -NewName b.mjs', 'Get-ChildItem C:/checkout/src | Move-Item -Destination C:/repo/x',
      'Get-ChildItem C:/checkout/src | Copy-Item -Destination C:/repo/x', 'Get-ChildItem C:/checkout/*.mjs | Set-Content -Value x -ErrorAction Stop',
      'Get-ChildItem C:/checkout | Clear-Content -ErrorAction Stop', 'Get-Item C:/checkout | New-Item -Name x -ItemType File',
      "[pscustomobject]@{Destination='C:/checkout/x'} | Move-Item C:/repo/a",
    ]) refused(ps(command));

    for (const command of [
      'Get-ChildItem | Select-Object Name', 'Get-Content a.txt | Set-Content b.txt', 'Get-Content a.txt | Set-Content -Path b.txt -ErrorAction Stop',
      '"x" | Out-File -Encoding utf8 out.txt', 'Get-Content a.txt | Out-File -FilePath C:/repo/out.txt -ErrorAction Stop',
      'Get-ChildItem | Move-Item -Path C:/repo/a -Destination C:/repo/b', 'Get-ChildItem | Remove-Item -LiteralPath C:/repo/out -Recurse',
      'Remove-Item -Path C:/repo/out -Recurse -ErrorAction SilentlyContinue', 'Remove-Item C:/repo/out -Recurse -ea 0',
      'Set-Content -Path out.txt -Value x -ErrorAction Stop', 'New-Item -ItemType Directory -Force C:/Temp/x | Out-Null',
    ]) ok(ps(command));
  }
});

test('#34: no-authoring agents: .ForEach and .Where take a script block, never a method name', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      "(Get-ChildItem C:/checkout -Recurse -File).ForEach('Delete')", "(Get-Item C:/checkout/a.mjs).ForEach('MoveTo', 'C:/checkout/b.mjs')",
      "$f = Get-Item C:/checkout/a.mjs; $f.ForEach('Delete')", '@(Get-Item C:/checkout/a.mjs).ForEach("Delete")', '(Get-Item C:/checkout/a.mjs).ForEach($m)',
      "(Get-Item C:/checkout/a.mjs).Where('Delete')",
    ]) refused(ps(command));

    for (const command of ['(Get-ChildItem).ForEach({ $_.Name })', '(Get-ChildItem).Where({ $_.Length -gt 0 })']) ok(ps(command));
  }
});

test('#34: no-authoring agents do not assign to a property of an object', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      '(Get-Item C:/checkout/a.mjs).IsReadOnly = $true', '$f = Get-Item C:/checkout/a.mjs; $f.IsReadOnly = $true', '$f.IsReadOnly=$true',
      '(Get-Item C:/checkout/a.mjs).LastWriteTime = Get-Date', 'Get-ChildItem C:/checkout | ForEach-Object { $_.Attributes = \'Hidden\' }',
    ]) refused(ps(command));

    for (const command of ['$x = (Get-Item a.mjs).Name', '$n = 1; $n += 2', 'if ((Get-Item a.mjs).Length -eq 0) { Write-Output empty }']) ok(ps(command));
  }
});

test('#34: no-authoring agents set only allowlisted environment variables', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      'PYTEST_ADDOPTS=--basetemp=/checkout pytest -q', 'export PYTEST_ADDOPTS=--basetemp=/checkout; pytest -q', 'CARGO_TARGET_DIR=/checkout/t cargo build',
      'npm_config_global=true npm install left-pad', 'env npm_config_global=true npm install left-pad', 'HOME=/tmp/h git diff', 'HOME=/tmp/h; git diff',
      'XDG_CONFIG_HOME=/tmp/x git diff', 'export npm_config_global=true; npm install left-pad', 'set -a; npm_config_global=true; npm install left-pad',
      'set -o allexport; x=1; npm test',
    ]) refused(shell(command));
    for (const command of [
      "$env:PYTEST_ADDOPTS = '--basetemp=C:/checkout'; pytest -q", "$env:CARGO_TARGET_DIR = 'C:/checkout/t'; cargo build",
      "$env:npm_config_global = 'true'; npm install left-pad", "$env:HOME = 'C:/Temp/h'; git diff", "${env:XDG_CONFIG_HOME} = 'C:/Temp/x'; git diff",
      "Set-Item env:PYTEST_ADDOPTS '--basetemp=C:/checkout'; pytest -q", "New-Item env:PYTEST_ADDOPTS -Value x; pytest -q",
    ]) refused(ps(command));

    for (const command of [
      'NODE_ENV=test npm test', 'CI=true FORCE_COLOR=0 node --test', 'set -euo pipefail; export NODE_ENV=test; npm test', 'x=$(git rev-parse HEAD); echo "$x"',
      'NO_COLOR=1 pytest -q', 'set +e; npm test',
    ]) ok(shell(command));
    for (const command of ["$env:NODE_ENV = 'test'; npm test", "$env:CI = 'true'; npm test", '$sha = git rev-parse HEAD']) ok(ps(command));
  }
});

const WINDOWS_PLUGIN = onHost({ ...GIT_BASH_HOST, pluginRoot: 'C:\\plugins\\bstack' });
const LINUX_PLUGIN = onHost({ ...linuxHost({}), pluginRoot: '/plugins/bstack' });
const WINDOWS_CHECK = 'node "C:\\plugins\\bstack\\skills\\verify\\browser-check-run.mjs"';
const LINUX_CHECK = 'node /plugins/bstack/skills/verify/browser-check-run.mjs';

test('no-authoring agents run the browser check the plugin ships, against localhost only', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      `${WINDOWS_CHECK} http://127.0.0.1:8130 / /settings`, `${WINDOWS_CHECK} http://localhost:8130 /settings --widths 375,1280 --timeout 60`,
      `cd C:\\repo; ${WINDOWS_CHECK} http://127.0.0.1:8130/forhandler-priser/`,
    ]) ok(ps(command), WINDOWS_PLUGIN);
    ok(shell(`${LINUX_CHECK} http://localhost:8130 / /settings`), LINUX_PLUGIN);

    for (const command of [
      `${WINDOWS_CHECK} https://shop.example.com /`, `${WINDOWS_CHECK} http://127.0.0.1:8130 http://evil.example/`, `${WINDOWS_CHECK} http://127.0.0.1:8130 //evil.example/`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 / --browser C:\\Temp\\evil.exe`, 'node C:\\plugins\\bstack\\scripts\\verdict.mjs',
      'node C:\\plugins\\bstack\\..\\other\\x.mjs', 'node C:\\plugins\\other\\skills\\verify\\browser-check-run.mjs http://127.0.0.1:8130 /',
      'node --import C:\\checkout\\x.mjs C:\\plugins\\bstack\\skills\\verify\\browser-check-run.mjs http://127.0.0.1:8130 /',
    ]) refused(ps(command), WINDOWS_PLUGIN);
    refused(shell(`${LINUX_CHECK} https://example.com /`), LINUX_PLUGIN);
    refused(shell('node /plugins/bstack/scripts/tracker.mjs'), LINUX_PLUGIN);
  }
});

test('#186: no-authoring agents sign the browser check in with literal values and a login path on the loopback origin', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user admin --password 'p@ss w0rd'`,
      `${WINDOWS_CHECK} http://localhost:8130 /admin --login /inno-social/login?next=/admin --user admin@example.com --password secret --widths 1280`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --cookie session=abc123`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --cookie session=abc --cookie csrf=x=y`,
    ]) ok(ps(command), WINDOWS_PLUGIN);
    ok(shell(`${LINUX_CHECK} http://localhost:8130 /admin --login /login --user admin --password 'secret'`), LINUX_PLUGIN);
    ok(shell(`${LINUX_CHECK} http://[::1]:8130 /admin --cookie session=abc`), LINUX_PLUGIN);

    for (const command of [
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login http://127.0.0.1:8130/login --user a --password b`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login https://evil.example/login --user a --password b`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login //evil.example/login --user a --password b`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login login --user a --password b`,
      `${WINDOWS_CHECK} https://shop.example.com /admin --login /login --user a --password b`,
      `${WINDOWS_CHECK} https://shop.example.com /admin --cookie session=abc`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --cookie session`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --cookie 'a=b; c=d'`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --chrome C:\\Temp\\evil.exe`, `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --headed`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user a --password b --browser C:\\Temp\\evil.exe`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user $u --password b`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user a --password $env:SECRET`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user a --password (Get-Content pw.txt)`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --cookie $c`, `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login $p --user a --password b`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user a --password 'x\\" --browser C:\\Temp\\evil.exe'`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user 'a\\" --browser C:\\Temp\\evil.exe' --password b`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --cookie 's=x\\" --browser C:\\Temp\\evil.exe'`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user 'a b\\' --password 'c --browser C:\\Temp\\evil.exe'`,
      `${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --widths '1280\\" --browser C:\\Temp\\evil.exe'`,
      ...['--user @a --password b', '--user a --password @a', '--widths @a', '--timeout @a', '--cookie @a', '--widths 1280x', '--timeout 5s']
        .map(opts => `$a = 'x','--browser','C:\\Temp\\evil.exe'; ${WINDOWS_CHECK} http://127.0.0.1:8130 /admin --login /login --user u --password p ${opts}`),
      `${WINDOWS_CHECK} http://127.0.0.1:8130 '/a"' --login /login --user 'x --browser C:\\Temp\\evil.exe' --password b`,
    ]) refused(ps(command), WINDOWS_PLUGIN);
    for (const command of [
      `${LINUX_CHECK} http://localhost:8130 /admin --login /login --user * --password b`,
      `${LINUX_CHECK} http://localhost:8130 /admin --login /login --user a --password 'b[c]'`,
      `${LINUX_CHECK} http://localhost:8130 /admin --login /login --user "$U" --password b`,
      `${LINUX_CHECK} http://localhost:8130 /admin --login /login --user a --password $(cat pw)`,
      `${LINUX_CHECK} http://localhost:8130 /admin --cookie $C`,
    ]) refused(shell(command), LINUX_PLUGIN);
  }
});

test('#186: no-authoring agents set PORT to a literal port number for a command from their worktree', () => {
  const linux = onHost(linuxHost({}));
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of ['PORT=8081 uvicorn app.main:app', 'PORT=1024 npm start', 'PORT=65535 npm start', 'cd /repo; PORT=8081 npm start']) ok(shell(command), linux);
    for (const command of [
      "$env:PORT = '8081'; cargo run", '$env:PORT = "8081"; npm start', '$env:PORT = 8081; npm start', "$env:port = '8130'; npm start",
      `$env:PORT = '8131'; $env:DATA_DIR = 'C:\\Temp\\x'; npm start`,
    ]) ok(ps(command));

    for (const command of [
      'PORT=80 npm start', 'PORT=1023 npm start', 'PORT=65536 npm start', 'PORT=08081 npm start', 'PORT=$P npm start', 'PORT=8081x npm start',
      'PORT= npm start', 'PORT=8081,8082 npm start', 'cd /checkout; PORT=8081 npm start', "PORT='8081;x' npm start",
    ]) refused(shell(command), linux);
    for (const command of [
      "$env:PORT = '80'; npm start", "$env:PORT = '70000'; npm start", '$env:PORT = $p; npm start', '$env:PORT = (Get-Content port.txt); npm start',
      "$env:PORT = '8081 '; npm start", "cd C:\\checkout; $env:PORT = '8081'; npm start",
    ]) refused(ps(command));
  }
});

test('no-authoring agents find the shipped browser check next to the running guard', () => {
  const script = fileURLToPath(new URL('../plugins/bstack/skills/verify/browser-check-run.mjs', import.meta.url));
  const input = process.platform === 'win32' ? ps(`node "${script}" http://127.0.0.1:8130 /`) : shell(`node "${script}" http://127.0.0.1:8130 /`);
  assert.equal(decide({ ...input, cwd: path.resolve('/repo'), agent_type: 'bstack:reviewer' }, deps()), null);
});

test('no-authoring agents point an app variable at a literal path in their worktree or the temp dir, never a loader variable', () => {
  const linux = onHost(linuxHost({}));
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      'DATA_DIR=/tmp/fp-review uvicorn app.main:app --port 8130', 'DATA_DIR=/repo/.tmpdata uvicorn app.main:app --port 8130',
      'DATA_DIR=/tmp/review uvicorn app.main:app', 'env DATA_DIR=/tmp/x NODE_ENV=test npm start',
    ]) ok(shell(command), linux);
    for (const command of [
      "$env:DATA_DIR='C:\\Temp\\fp-review'; uvicorn app.main:app --port 8130", '$env:DATA_DIR = "C:/repo/tmpdata"; python -m uvicorn app.main:app --port 8130',
      "$env:DATA_DIR = 'C:\\Temp\\review'; uvicorn app.main:app",
    ]) ok(ps(command));

    for (const command of [
      'DATA_DIR=./tmpdata uvicorn app.main:app', 'DATA_DIR=tmp/data uvicorn app.main:app', 'DATA_DIR=/tmp/x/../y uvicorn app.main:app',
      'DATA_DIR=/tmp/\\../checkout/data uvicorn app.main:app', 'DATA_DIR=/tmp/x/..\\/..\\/checkout/data uvicorn app.main:app',
      'DATA_DIR=/repo/\\../checkout/data uvicorn app.main:app', 'DATA_DIR=//tmp/x uvicorn app.main:app',
    ]) refused(shell(command), linux);
    for (const command of [
      "cd C:\\repo\\a\\b\\c; $env:DATA_DIR = '..\\..\\x'; cd C:\\repo; uvicorn app.main:app", "$env:DATA_DIR = 'data'; uvicorn app.main:app",
      "$env:DATA_DIR = 'C:\\Temp\\x\\..\\y'; uvicorn app.main:app", "$env:DATA_DIR = '/Temp/x'; uvicorn app.main:app", "$env:DATA_DIR = 'C:Temp\\x'; uvicorn app.main:app",
      "$env:DATA_DIR = '\\\\server\\share\\x'; uvicorn app.main:app",
    ]) refused(ps(command));

    for (const command of [
      'DATA_DIR=/checkout/data uvicorn app.main:app', 'DATA_DIR=prod uvicorn app.main:app', 'DATA_DIR=$HOME/x uvicorn app.main:app',
      'DATA_DIR=/tmp/a:/checkout uvicorn app.main:app', 'DATA_DIR=/tmp/../checkout uvicorn app.main:app',
      'PATH=/tmp/bin uvicorn app.main:app', 'NODE_OPTIONS=/tmp/x.js npm test', 'PYTHONPATH=/repo/x pytest', 'PYTHONSTARTUP=/tmp/x.py python /tmp/a.py',
      'LD_PRELOAD=/tmp/x.so pytest', 'GIT_DIR=/repo/.git git diff', 'BASH_ENV=/tmp/x.sh npm test', 'HOME=/tmp/h git diff', 'NPM_CONFIG_PREFIX=/tmp/x npm i',
      'CDPATH=/tmp; cd x', 'LESSOPEN="|/tmp/x.sh" less a.txt', 'SUDO_ASKPASS=/tmp/x.sh pytest',
      'DATA_DIR=~beca/dev/shop/data uvicorn app.main:app', 'DATA_DIR=~root/x uvicorn app.main:app',
      'cd /checkout/data; cd /repo; DATA_DIR=~-/ uvicorn app.main:app', 'DATA_DIR=~+/x uvicorn app.main:app',
    ]) refused(shell(command), linux);
    for (const command of [
      "$env:DATA_DIR='D:\\prod'; uvicorn app.main:app", '$env:DATA_DIR = $x; uvicorn app.main:app', '$env:DATA_DIR = (Get-Location); uvicorn app.main:app',
      '$env:DATA_DIR = "$env:TEMP\\x"; uvicorn app.main:app', "$env:PATH = 'C:\\Temp\\bin'; uvicorn app.main:app", "$env:PYTHONPATH = 'C:\\repo\\x'; pytest",
      "$env:NODE_OPTIONS = 'C:\\Temp\\x.js'; npm test", 'Start-Process uvicorn app.main:app',
      "$env:PROGRAMW6432 = 'C:\\Temp\\x'; uvicorn app.main:app", "$env:SYSTEMROOT = 'C:\\Temp\\x'; uvicorn app.main:app",
      "$env:WINDIR = 'C:\\Temp\\x'; pytest", "$env:PLAYWRIGHT_BROWSERS_PATH = 'C:\\Temp\\x'; npm test", "$env:CHROME_PATH = 'C:\\Temp\\x'; npm test",
      "$env:QT_PLUGIN_PATH = 'C:\\Temp\\x'; pytest", "$env:SSL_CERT_FILE = 'C:\\Temp\\ca.pem'; pytest", "$env:data_dir = 'C:\\Temp\\x'; uvicorn app.main:app",
    ]) refused(ps(command));
    for (const variable of ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA']) {
      refused(ps(`\${env:${variable}} = 'C:\\Temp\\x'; ${WINDOWS_CHECK} http://127.0.0.1:8130 /`), WINDOWS_PLUGIN);
    }
    refused(ps(`$env:PROGRAMFILES = 'C:\\Temp\\x'; ${WINDOWS_CHECK} http://127.0.0.1:8130 /`), WINDOWS_PLUGIN);
    ok(ps(`$env:DATA_DIR = 'C:\\Temp\\x'; ${WINDOWS_CHECK} http://127.0.0.1:8130 /`), WINDOWS_PLUGIN);
    ok(ps("$env:APP_DB = 'C:\\Temp\\x\\app.db'; $env:UPLOAD_FILE = 'C:\\repo\\a.csv'; uvicorn app.main:app"));
  }
});

test('#34: no-authoring agents: curl --write-out writes no file, and node flag clusters with e or p run inline code', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      "curl -s -w '%output{/checkout/pwn}hello' http://localhost:3000/", "curl -s --write-out '%output{/checkout/pwn}x' http://127.0.0.1:1/",
      'curl -s --write-out=%output{/checkout/pwn}x http://127.0.0.1:1/', 'curl -s -w%output{/checkout/pwn}x http://127.0.0.1:1/',
      'node -pe "require(\'fs\').rmSync(\'..\',{recursive:true})"', 'node -ep 1', 'node -pe 1', 'node --no-warnings -pe 1', 'node -ip 1', 'node -p 1',
    ]) refused(shell(command));
    refused(ps("curl.exe -s -w '%output{C:/checkout/pwn}x' http://127.0.0.1:1/"));

    for (const command of [
      'curl -s http://localhost:3000/', "curl -s -w '%{http_code}' -o /dev/null http://localhost:3000/", "curl -s --write-out='%{json}' http://localhost:3000/",
      'node --test x', 'node --test', 'node /tmp/repro.mjs', 'node --no-warnings /tmp/repro.mjs', 'pytest -q',
    ]) ok(shell(command));
  }
});

test('#154: no-authoring agents send multipart forms and keep a cookie jar only against a loopback host', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const host of ['127.0.0.1:8000', 'localhost:8000', '[::1]:8000']) {
      for (const command of [
        `curl -s -F title=x -F file=@/tmp/a.png http://${host}/items`, `curl -s --form-string 'name=a;b' -b /tmp/jar -c /tmp/jar http://${host}/x`,
        `curl -s --form title=x --cookie-jar /tmp/jar http://${host}/x`, `curl -Ftitle=x -c/tmp/jar http://${host}/x`, `curl --cookie-jar=/tmp/jar -F a=b http://${host}/x`,
      ]) ok(shell(command));
    }
    ok(ps('curl.exe -s -F title=x -c $env:TEMP/jar http://127.0.0.1:8000/x'));
    for (const command of [
      'curl -s -F title=x https://example.com/items', "curl -s --form-string 'name=a' http://example.com/x", 'curl -s --form title=x http://10.0.0.5/x',
      'curl -s -b /tmp/jar -c /tmp/jar https://example.com/x', 'curl -Ftitle=x http://localhost.example.com/x', 'curl -s -c /checkout/jar http://127.0.0.1:8000/x',
    ]) refused(shell(command));
  }
});

test('#34: no-authoring agents: an unquoted heredoc body runs its substitutions, a quoted one is text', () => {
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      'cat <<EOF\n$(rm -rf /checkout)\nEOF', 'cat <<EOF\n`rm -rf /checkout`\nEOF', 'cat <<-EOF\n\t$(rm -rf /checkout)\n\tEOF',
      'cat <<EOF\n${x:-$(rm -rf /checkout)}\nEOF', 'cat > /tmp/a.txt <<EOF\nok\n$(git -C /checkout reset --hard)\nEOF',
      "cat <<'A' <<B\n$(x)\nA\n$(rm -rf /checkout)\nB", 'cat > /tmp/f.mjs <<EOF\nconst f = x => `${x}`;\nEOF',
    ]) refused(shell(command));

    for (const command of [
      "cat <<'EOF'\n$(rm -rf /checkout)\nEOF", 'cat <<"EOF"\n$(rm -rf /checkout)\nEOF', 'cat <<\\EOF\n$(rm -rf /checkout)\nEOF',
      'cat > /tmp/notes.txt <<EOF\nplain text ${HOME}\nEOF', 'cat <<EOF\n$(git rev-parse HEAD)\nEOF', 'cat <<EOF\n\\$(rm -rf /checkout)\nEOF',
      "cat > /tmp/f.mjs <<'EOF'\nconst f = x => `${x}`;\nEOF",
    ]) ok(shell(command));
  }
});

test('#34: no-authoring agents: abbreviated long options, flag clusters, >&file, escaped targets and dynamic method names', () => {
  const hosts = [onHost(GIT_BASH_HOST), onHost(linuxHost({ TMPDIR: '/tmp' }))];
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    for (const command of [
      'git checkout -fB main --ignore-other-worktrees --', 'git checkout -fb newb --', 'git checkout -tb x origin/main --', 'git checkout --detach -qB main',
      'git checkout --detach --orph=x', 'git switch -d -fc x', 'git switch -d -fC main', 'git switch -d --force-c main',
      'echo x >&../other/f', 'echo x 1>&../other/f', 'echo x >& ../other/f', 'git diff >&/c/other/f', '{ echo x; } >&../other/f', 'echo x >&\\../other/f',
      'git grep --open=rm a', 'git grep --open-files=rm a', 'git -C ../other grep --open=rm a', 'git grep -iOrm a',
      'sort --outp=../other/x in.txt', 'sort --out ../other/x in.txt', 'sort --o=../other/x in.txt', 'sort --compress=sh in.txt',
      'echo x >\\../other/x', 'cat a > \\../other/x', 'rm \\../other/x',
      'pytest -o cache_dir=C:\\other\\pc', 'pytest -o cache_dir=/other/pc', 'pytest --override-ini=cache_dir=/other/c', 'pytest --override=cache_dir=/other/c',
      'npm i --global=true left-pad', 'npm i -gD left-pad', 'npm test --global=true', 'npm i --glob left-pad', 'npm i --location=global left-pad',
    ]) for (const host of hosts) refused(shell(command), host);
    for (const command of [
      "(Get-Item D:\\x).'Delete'()", '(Get-Item D:\\x)."Delete"()', "$m='Delete'; (Get-Item D:\\x).$m()", "(Get-Item D:\\x).'MoveTo'('C:\\repo\\y')",
      "Get-ChildItem D:\\other -Recurse | ForEach-Object { $_.'Delete'() }", "$f = (Get-Item D:\\x).Delete; $f.'Invoke'()",
      "Write-Output \"$((Get-Item D:\\x).'Delete'())\"", '(Get-Item D:\\x).($m)()', '(Get-Item D:\\x).Delete.Invoke()', 'Get-Item D:\\x | Where-Object { $_."Delete"() }',
      'pytest -q -o cache_dir=C:\\other\\pc test_a.py', 'npm i --global=true left-pad', 'npm i -gD left-pad', 'git grep --open=rm a',
    ]) refused(ps(command));

    for (const command of [
      'git checkout -- a.mjs', 'git checkout --detach HEAD', 'git switch --detach origin/main', 'echo x 2>&1', 'echo x >&2', 'echo x 2>&-',
      'git grep foo', 'git diff --output-indicator-new=+', 'sort in.txt', 'sort -u in.txt', 'pytest -o addopts=-q', 'npm test', 'npm i', 'npm i --global=false',
    ]) for (const host of hosts) ok(shell(command), host);
    for (const command of ['(Get-Item a.txt).Name', '"a".ToUpper()', '$x = (Get-Item a.txt).Length', 'git grep foo', 'npm test']) ok(ps(command));
  }
});

const NO_AUTHORING = ['bstack:comment-critic', 'bstack:reviewer', 'bstack:adversary'];
const asAgent = agent => command => ({ ...shell(command), agent_type: agent });
const psAsAgent = agent => command => ({ ...ps(command), agent_type: agent });

test('no-authoring agents: GIT_DIR and GIT_WORK_TREE count as a checkout outside their cwd', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    blocked(as('GIT_DIR=/checkout/.git git restore a.mjs'));
    blocked(as('GIT_WORK_TREE=/checkout git checkout -- a.mjs'));
    blocked(as('export GIT_WORK_TREE=/checkout; git clean -fd'));
    blocked(psAs("$env:GIT_DIR='C:/checkout/.git'; git restore a.mjs"));
    blocked(psAs("$env:GIT_WORK_TREE = 'C:/checkout'; git restore a.mjs"));

    blocked(as('GIT_DIR=/checkout/.git git log --oneline'));
    blocked(as('GIT_PAGER=cat git reset --hard'));
  }
  allowed(shell('GIT_DIR=/checkout/.git git reset --hard'));
});

test('no-authoring agents: only a real GIT_DIR or GIT_WORK_TREE assignment redirects git, and only where it applies', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    blocked(as('export GIT_DIR=/checkout/.git; git log; git checkout --detach HEAD~1'));
    blocked(as('GIT_WORK_TREE=/checkout; git restore a.mjs'));
    blocked(as('cmd /c "set GIT_DIR=C:/checkout/.git && git reset --hard"'));
    blocked(psAs("$env:GIT_DIR = 'C:/checkout/.git'; git status; git checkout --detach HEAD~1"));

    allowed(as('git grep -n GIT_DIR; git checkout HEAD~1 -- tests/guard.test.mjs'));
    blocked(as('GIT_DIR=x git log; git checkout --detach HEAD~1'));
    allowed(as('echo GIT_WORK_TREE && git restore a.mjs'));
    blocked(as("bash -c 'export GIT_DIR=/checkout/.git; git log'; git reset --hard"));
    allowed(psAs('Select-String GIT_DIR README.md; git checkout --detach HEAD~1'));
  }
});

test('no-authoring agents: a cd into the temp dir by /tmp or a temp variable stays inside the temp dir', () => {
  const host = onHost(GIT_BASH_HOST);
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    allowed(as('cd /tmp/x && git checkout --detach HEAD~1'), host);
    allowed(as('cd /tmp && echo x > f.txt'), host);
    blocked(as('cd /tmp/x && node x.mjs > out.txt'), host);
    blocked(as("bash -c 'cd /tmp && git clone https://example.invalid/r && cd r && git checkout x'"), host);
    allowed(as('cd $TEMP && echo x > f.txt'), host);
    allowed(as('cd "${TMP}/x" && git checkout --detach HEAD~1'), host);
    allowed(psAs('cd $env:TEMP; echo x > f.txt'), host);
    allowed(psAs('Set-Location $env:TMP/x; git checkout --detach HEAD~1'), host);

    blocked(as('cd /tmpx && echo x > f.txt'), host);
    blocked(as('cd /tmp/../checkout && echo x > f.txt'), host);
    blocked(as('cd $TEMP/$X && echo x > f.txt'), host);
  }
});

test('no-authoring agents under Git Bash: an unset $TMPDIR is empty, not the temp dir', () => {
  const withTmpdir = onHost({ ...GIT_BASH_HOST, env: { TMPDIR: 'C:\\Temp' } });
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    blocked(as('cd $TMPDIR/c/repo && git -C . restore a.mjs'), onHost(GIT_BASH_HOST));
    blocked(as('cd $TMPDIR && rm -rf repo/plugins'), onHost(GIT_BASH_HOST));
    blocked(as('cd $TMPDIR && echo x > f.txt'), onHost(GIT_BASH_HOST));
    allowed(as('cd $TMPDIR && echo x > f.txt'), withTmpdir);
    allowed(as('cd "${TMPDIR}/x" && git checkout --detach HEAD~1'), withTmpdir);
  }
});

test('no-authoring agents on a POSIX host: the temp dir is the environment value, and an unset variable is unresolved', () => {
  const mac = onHost({ platform: 'darwin', env: { TMPDIR: '/var/folders/xy/T' }, tmpdir: () => '/var/folders/xy/T' });
  const bare = onHost({ platform: 'linux', env: {}, tmpdir: () => '/tmp' });
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    allowed(as('cd $TMPDIR && echo x > f.txt'), mac);
    allowed(as('cd "${TMPDIR}/x" && git checkout --detach HEAD~1'), mac);
    allowed(as('cd /tmp/x && git checkout --detach HEAD~1'), bare);
    blocked(as('cd /tmp/x && git checkout --detach HEAD~1'), mac);
    blocked(as('cd $TMPDIR && echo x > f.txt'), bare);
  }
});

test('no-authoring agents: repeated -C options combine like git does', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    blocked(as('git -C /checkout -C . restore a.mjs'));
    blocked(as('git -C / -C checkout restore a.mjs'));
    blocked(as('git -C sub -C ../.. restore a.mjs'));

    allowed(as('git -C /repo -C sub restore a.mjs'));
    allowed(as('git -C /checkout -C /repo/sub restore a.mjs'));
  }
});

test('no-authoring agents: git aliases and unknown subcommands on a checkout outside their cwd', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    blocked(as('git -C /checkout -c alias.wipe="reset --hard" wipe'));
    blocked(as('git -c alias.wipe="!git -C /checkout reset --hard" wipe'));
    blocked(as('git --config-env=alias.wipe=WIPE wipe'));
    blocked(as('git -C /checkout wipe'));
    blocked(as('cd /checkout && git undo'));

    blocked(as('git wipe'));
    allowed(as('git --version'));
    blocked(as('git -c core.pager=cat -C /checkout log --oneline'));
    for (const read of ['log --oneline', 'show HEAD', 'diff', 'status --short', 'rev-parse HEAD', 'blame a.mjs', 'ls-files', 'branch --show-current', 'grep x']) {
      allowed(as(`git -C /checkout ${read}`));
      allowed(as(`git ${read}`));
    }
  }
  allowed(shell('git -C /checkout wipe'));
});

test('no-authoring agents: a cd they cannot resolve makes the cwd unknown', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    blocked(psAs('cd $env:USERPROFILE; git restore a.mjs'));
    blocked(as('cd; git restore a.mjs'));
    blocked(as('cd ~ && rm -rf src'));
    blocked(psAs('Set-Location $HOME; Set-Content a.txt x'));
    blocked(as('pushd $HOME && echo x > a.txt'));

    allowed(psAs('cd $env:USERPROFILE; git status'));
    allowed(as('cd ~ && cd /repo && rm -rf src'));
    allowed(as('cd; echo x > /tmp/a.txt'));
  }
  allowed(shell('cd; git reset --hard'));
  allowed(ps('cd $env:USERPROFILE; Set-Content a.txt x'));
});

test('no-authoring agents: cd ~-, PowerShell cd - and cd +, and pushd or popd with +N or -N make the cwd unknown', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    blocked(as('cd ../other; cd ../repo; cd ~-; git restore README.md'));
    blocked(psAs('cd ../other; cd -; git restore README.md'));
    blocked(psAs('cd ../other; cd -; cd +; git restore README.md'));
    blocked(as('pushd /other; pushd /repo; pushd +1; git restore a.mjs'));
    blocked(as('pushd /other; pushd /repo; pushd -1; git restore a.mjs'));
    blocked(as('pushd /other; popd +1; git restore a.mjs'));
    blocked(as('pushd /other; popd -0; git restore a.mjs'));
    blocked(as('cd -; git restore a.mjs'));
    blocked(psAs('cd ../other; Set-Location -Path -; git restore README.md'));

    allowed(as('cd ../other; cd -; git restore a.mjs'));
    allowed(as('pushd /other; popd; git restore a.mjs'));
    allowed(as('pushd -n /other; git restore a.mjs'));
    blocked(as('echo x\\\\& rm -rf /home/x'));
    blocked(as('cd /other >|/dev/null && git restore a.mjs'));
    blocked(as('pushd -n /other; popd; git restore a.mjs'));
    allowed(as('pushd /other; pushd -n /x; popd -n; popd; git restore a.mjs'));
  }
});

test('no-authoring agents: cmd %VAR% targets cannot be resolved', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    blocked(as('cmd /c "echo x > %USERPROFILE%\\a.txt"'));
    blocked(as('del %USERPROFILE%\\a.txt'));
    blocked(as('cd %USERPROFILE% && git restore a.mjs'));

    allowed(as('echo 100% > out.txt'));
  }
});

test('no-authoring agents: abbreviated PowerShell parameter names', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    blocked(psAs('Set-Content -Lit C:/checkout/a.mjs x'));
    blocked(psAs('Set-Content -L C:/checkout/a.mjs x'));
    blocked(psAs('Set-Content -Pa C:/checkout/a.mjs -Va x'));
    blocked(psAs('Set-Content -Fo C:/checkout/a.mjs x'));
    blocked(psAs('Out-File -File C:/checkout/a.mjs -InputObject x'));
    blocked(psAs('Copy-Item ./a.mjs -Dest C:/checkout/a.mjs'));
    blocked(psAs('Remove-Item -Lit C:/checkout/a.mjs'));
    blocked(as('cp -d ./a.mjs /checkout/a.mjs'));
    blocked(as('cp -l ./a.mjs /checkout/a.mjs'));

    allowed(psAs('Set-Content -Lit ./a.mjs x'));
    blocked(psAs('Copy-Item -Pa C:/checkout/a.mjs -Dest ./a.mjs'));
    allowed(psAs('Set-Content -Path out.txt -Value $content'));
    allowed(psAs('Set-Content out.txt $content'));
  }
});

test('no-authoring agents: cp -t and --target-directory name the destination', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    blocked(as('cp -t /checkout/src ./a.mjs'));
    blocked(as('cp --target-directory=/checkout/src ./a.mjs'));
    blocked(as('cp -t /checkout/src -- ./a.mjs'));

    blocked(as('cp -t ./copy /checkout/src/a.mjs'));
  }
});

test('no-authoring agents: escaped .. in a target cannot hide a path outside their cwd', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    blocked(psAs('Set-Content .`./checkout/a.mjs x'));
    blocked(psAs('Remove-Item C:/repo/.`./checkout -Recurse'));
    blocked(as('rm -rf .\\./checkout'));
    blocked(as('echo x > .\\./checkout/a.mjs'));
    blocked(as('git -C .\\. restore a.mjs'));
    blocked(psAs("Set-Content @('C:/checkout/a.mjs') x"));

    allowed(as('rm -rf ./build'));
    allowed(psAs('Set-Content src\\a.mjs x'));
  }
});

test('no-authoring agents: more tree-rewriting git and file writers', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    blocked(as('git -C /checkout pull'));
    blocked(as('git -C /checkout read-tree HEAD'));
    blocked(as('git -C /checkout checkout-index -a -f'));
    blocked(as('git -C /checkout update-index --assume-unchanged a.mjs'));
    blocked(psAs('Rename-Item C:/checkout/a.mjs b.mjs'));
    blocked(psAs('ren C:/checkout/a.mjs b.mjs'));
    blocked(psAs('Clear-Content C:/checkout/a.mjs'));
    blocked(as('mkdir -p /checkout/new'));
    blocked(psAs('md C:/checkout/new'));
    blocked(as('xcopy ./a.mjs C:\\checkout\\ /Y'), onHost(GIT_BASH_HOST));
    blocked(as('robocopy ./src C:/checkout/src /MIR'), onHost(GIT_BASH_HOST));
    blocked(as('curl -o /checkout/a.mjs https://example.com/a'));
    blocked(as('curl -sSLo /checkout/a.mjs https://example.com/a'));
    blocked(as('curl --output=/checkout/a.mjs https://example.com/a'));
    blocked(as('patch -d /checkout -p1 -i fix.patch'));
    blocked(as('patch /checkout/a.mjs fix.patch'));
    blocked(as('cd /checkout && patch -p1 < fix.patch'));

    blocked(as('git pull'));
    blocked(as('git update-index --refresh'));
    allowed(psAs('Rename-Item ./a.mjs b.mjs'));
    allowed(as('mkdir -p ./out'));
    blocked(as('xcopy C:\\checkout\\a.mjs ./copy /Y'), onHost(GIT_BASH_HOST));
    blocked(as('curl -o ./a.html https://example.com/a'));
    blocked(as('curl https://example.com/a'));
    blocked(as('patch -p1 -i fix.patch'));
  }
  allowed(shell('git -C /checkout pull'));
  allowed(ps('Clear-Content C:/checkout/a.mjs'));
});

test('an escaped > before | still pipes into the next command', () => {
  for (const agent of ['', ...NO_AUTHORING]) {
    const as = command => ({ ...shell(command), agent_type: agent });
    const psAs = command => ({ ...ps(command), agent_type: agent });
    blocked(as('echo \\>|git push origin main'));
    blocked(psAs('echo `>|git push origin main'));
    blocked(as('cmd /c "echo ^>|git push origin main"'));
    blocked(as('echo \\>|gh pr merge 5 --squash'));
  }
});

test('no-authoring agents: a clobber redirect >| names the next word as its target', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    blocked(as('echo x >| /checkout/a.mjs'));
    blocked(as('echo x >|/checkout/a.mjs'));
    blocked(as('echo x 2>| /checkout/err.txt'));
    blocked(as('echo x >| /checkout/a.mjs; echo done'));
    blocked(as('echo x >|git push origin main'));

    allowed(as('echo x >| out.txt'));
    allowed(as('echo x 2>| /tmp/err.txt'));
    allowed(as('echo \\>|cat'));
  }
});

test('no-authoring agents: heredoc bodies are text, not redirects', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    allowed(as("cat > /tmp/repro.mjs <<'EOF'\nconst out = cases.map(c => decide(c));\nEOF\nnode /tmp/repro.mjs"));
    blocked(as("cat <<'EOF' | node --input-type=module\nconsole.log([1].map(x => String(x)));\nEOF"));
    blocked(as('cat > /tmp/f.mjs <<EOF\nconst f = x => `${x}`;\nEOF'));
    allowed(as("cat <<-'A' > /tmp/a.txt\n\tx => y\n\tA\ncat <<B\nz > w(1)\nB"));

    blocked(as("cat > /checkout/a.mjs <<'EOF'\nx\nEOF"));
    blocked(as("cat <<'EOF'\nx => y\nEOF\necho x > /checkout/a.mjs"));
    blocked(as("bash <<'EOF'\necho x > /checkout/a.mjs\nEOF"));
    blocked(as("cat <<'EOF' | sh\necho x > /checkout/a.mjs\nEOF"));
  }
});

test('no-authoring agents: a << that opens no heredoc hides none of the lines after it', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    blocked(as('echo $((1<<2))\ngit -C /checkout restore a.mjs'));
    blocked(as('echo $((1<<2))\nrm -rf /checkout/plugins'));
    blocked(as('echo "\n1 <<X\n"\necho pwned > /checkout/README.md'));
    blocked(as('cat <<NOPE\necho pwned > /checkout/README.md'));
  }
});

test('no-authoring agents: git lines in a heredoc body are text, unless a shell runs them', () => {
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    allowed(as("cat > /tmp/fx.sh <<'EOF'\ncd \"$1\"\ngit checkout -q -b feat\nEOF"));
    allowed(as("cat > /tmp/notes.txt <<'EOF'\ngit stash\nEOF"));
    allowed(as("cat > /tmp/fx.sh <<'EOF'\ngit -C \"$1\" switch -c feat\nEOF"));
    allowed(as("cat > /tmp/fx.sh <<'EOF'\ngit -C /some/other/repo reset --hard\nEOF"));
    allowed(as("cat > /tmp/fx.sh <<'EOF'\ngit -c alias.x=status x\nEOF"));

    blocked(as("bash <<'EOF'\ngit -C /other reset --hard\nEOF"));
    blocked(as("cat <<'EOF' | sh\ngit stash\nEOF"));
  }
});

test('no-authoring agents: Git Bash drive paths /c/... are the Windows drive', () => {
  for (const agent of NO_AUTHORING) {
    const at = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: 'C:\\work\\wt', agent_type: agent });
    allowed(at('git -C /c/work/wt checkout --detach HEAD~1'));
    allowed(at('git diff > /c/work/wt/x.diff'));
    allowed(at('cd /c/work/wt && git restore a.mjs'));

    blocked(at('git -C /c/work/other checkout --detach HEAD~1'));
    blocked(at('git diff > /d/work/wt/x.diff'));
    blocked(at('cd /c/work && git restore a.mjs'));

    allowed(at('git diff > /c/Temp/x.diff'));
  }
});

const psAt = (command, extra = {}) => ({ tool_name: 'PowerShell', tool_input: { command }, cwd: 'C:\\repo', ...extra });
const bashAt = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command }, cwd: 'C:\\repo', ...extra });
const BASH_TEMP_RAT = path.join(os.tmpdir(), 'rat');

function onMainAt(dir) {
  return { ...deps(), git: (cwd, args) => (args.join(' ') === 'rev-parse --abbrev-ref HEAD' ? (cwd === dir ? 'main' : 'feat/x') : '') };
}

function overBaselineAt(dir) {
  const blob = 'c'.repeat(40);
  const answers = {
    'rev-parse --show-toplevel --git-path index': `${dir}\n.git/index\n`,
    'cat-file -e :.github/comment-baseline.json': '',
    'show :.github/comment-baseline.json': '{"files":{"app.py":1}}',
    'diff --cached --raw -z -M --no-color': `:000000 100644 ${'0'.repeat(40)} ${blob} A\0app.py\0`,
    'cat-file --batch': Buffer.from(`${blob} blob ${TWO.length}\n${TWO}\n`),
  };
  return {
    ...deps(),
    exists: () => false,
    git: (cwd, args) => {
      const answer = answers[args.join(' ')];
      if (cwd !== dir || answer === undefined) throw new Error(`not a git repository: ${cwd}`);
      return answer;
    },
  };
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
        const verdictAt = { ...deps(), readFile: f => (f === file ? `bstack-verdict: PASS sha=${SHA}` : null) };
        assert.ok(decide(at(`gh pr comment 5 --body-file '${p}/v.md'`), on(verdictAt)), `body-file ${label}`);
        assert.match(decide(at(`cd '${p}'; git commit -m x`), on(overBaselineAt(dir))) ?? '', OVER_BASELINE, `cd ${label}`);
        const afterUnknown = decide(at(`cd $X; cd '${p}'; git commit -m x`), on(overBaselineAt(dir))) ?? '';
        const absolute = host.platform === 'win32' ? FULLY_ABSOLUTE.test(p) && (tool === 'Bash' || !/^\/(?!\/)/.test(p)) : p.startsWith('/');
        assert.match(afterUnknown, absolute ? OVER_BASELINE : /cannot tell which repository/, `cd after unknown ${label}`);
        assert.match(decide(at(`git -C '${p}' commit -m x`), on(overBaselineAt(dir))) ?? '', OVER_BASELINE, `-C ${label}`);
      });
    }
  }
}

test('PowerShell reads /x as the root of the current drive, not as a Git Bash path', () => {
  blocked(psAt('git -C /c/proj push'), onMainAt('C:\\c\\proj'));
  allowed(psAt('git -C /c/proj push'), onMainAt('C:\\proj'));
  blocked(psAt('cd /tmp/rat; git commit -m x'), overBaselineAt('C:\\tmp\\rat'));
  allowed(psAt('cd /tmp/rat; git commit -m x'), overBaselineAt(BASH_TEMP_RAT));
  const verdictAt = file => ({ ...deps(), readFile: f => (f === file ? `bstack-verdict: PASS sha=${SHA}` : 'just a note') });
  blocked(psAt('gh pr comment 5 --body-file /c/x/v.md'), verdictAt('C:\\c\\x\\v.md'));
  allowed(psAt('gh pr comment 5 --body-file /c/x/v.md'), verdictAt('C:\\x\\v.md'));
  blocked(psAt('cmd /c git -C /c/proj push'), onMainAt('C:\\c\\proj'));
});

test('Bash keeps the Git Bash meaning of /c/... and /tmp; a cd to $TEMP or $TMP is unknown', () => {
  blocked(bashAt('git -C /c/proj push'), onMainAt('C:\\proj'));
  allowed(bashAt('git -C /c/proj push'), onMainAt('C:\\c\\proj'));
  assert.match(decide(bashAt('cd /tmp/rat; git commit -m x'), onHost(GIT_BASH_HOST, overBaselineAt('C:\\Temp\\rat'))) ?? '', OVER_BASELINE);
  for (const command of ['cd $TMP/rat; git commit -m x', 'pushd ${TEMP}/rat; git commit -m x']) {
    assert.match(decide(bashAt(command), onHost(GIT_BASH_HOST, overBaselineAt('C:\\Temp\\rat'))) ?? '', /cannot tell which repository/, command);
  }
  const verdictAt = file => ({ ...deps(), readFile: f => (f === file ? `bstack-verdict: PASS sha=${SHA}` : null) });
  blocked(bashAt('gh pr comment 5 --body-file /c/x/v.md'), verdictAt('C:\\x\\v.md'));
  blocked(psAt("bash -c 'git -C /c/proj push'"), onMainAt('C:\\proj'));
});

test('a body file given as a Git Bash /tmp path is read from the temp dir', () => {
  const bodyAt = (file, text) => onHost(GIT_BASH_HOST, { ...deps(), readFile: f => (f === file ? text : null) });
  blocked(bashAt('gh pr comment 5 --body-file /tmp/b/v.md'), bodyAt('C:\\Temp\\b\\v.md', `bstack-verdict: PASS sha=${SHA}`));
  blocked(bashAt('gh pr comment 5 -F /tmp/b/v.md'), bodyAt('C:\\Temp\\b\\v.md', `bstack-interrogate: 0 sha=${SHA}`));
  allowed(bashAt('gh pr comment 5 --body-file /tmp/b/v.md'), bodyAt('C:\\Temp\\b\\v.md', 'just a note'));
});

test('a body file under a temp variable the same line assigns is refused', () => {
  const noteAt = (host, file) => onHost(host, { ...deps(), readFile: f => (f === file ? 'just a note' : null) });
  const windows = noteAt(GIT_BASH_HOST, 'C:\\Temp\\v.md');
  const linux = noteAt({ ...LINUX_HOST, env: { TMPDIR: '/tmp' } }, '/tmp/v.md');
  blocked(psAt("$env:TEMP='C:\\evil'; gh pr comment 5 --body-file $env:TEMP\\v.md"), windows);
  blocked(bashAt('TMPDIR=/evil; gh pr comment 5 --body-file $TMPDIR/v.md'), linux);
  blocked(bashAt('export TMPDIR=/c/evil; gh pr comment 5 --body-file $TMPDIR/v.md'), linux);
  blocked(bashAt('TMPDIR=/evil gh pr comment 5 --body-file $TMPDIR/v.md'), linux);
  allowed(psAt("$env:FOO='x'; gh pr comment 5 --body-file $env:TEMP\\v.md"), windows);
  allowed(bashAt('gh pr comment 5 --body-file $TMPDIR/v.md'), linux);
});

test('a body file under a temp variable is refused when anything on the line can change the environment', () => {
  const noteAt = (host, file) => onHost(host, { ...deps(), readFile: f => (f === file ? 'just a note' : null) });
  const windows = noteAt(GIT_BASH_HOST, 'C:\\Temp\\v.md');
  const linux = noteAt({ ...LINUX_HOST, env: { TMPDIR: '/tmp' } }, '/tmp/v.md');
  for (const before of ['. .\\env.ps1', ".\\setup.ps1", './setup', '& ./setup', '.\\setup', 'C:\\tools\\setup', "Set-Item \"env:$('TE'+'MP')\" C:\\evil", 'New-Item -Path env:X -Value y', "si ('e'+'nv:TEMP') x", '$p = 1; Set-Item $p x', 'Set-Variable x y', "iex $s", "[Environment]::SetEnvironmentVariable('X', 'y')",
    "Add-Type -TypeDefinition 'public class X{}'", '[X]::R()', "[System.Environment] :: SetEnvironmentVariable('X', 'y')", "([type]'Environment')::SetEnvironmentVariable('X', 'y')"]) {
    blocked(psAt(`${before}; gh pr comment 5 --body-file $env:TEMP\\v.md`), windows);
  }
  for (const before of ['source ./env.sh', '. ./env.sh', 'builtin source ./env.sh', 'builtin . ./env.sh', 'command source ./env.sh', 'export "$N=/evil"', 'eval "$X"', 'unset TMP"DIR"', 'read -r "TM""PDIR"', 'printf -v "TM""PDIR" /evil', 'declare "TM""PDIR=/evil"']) {
    blocked(bashAt(`${before}; gh pr comment 5 --body-file $TMPDIR/v.md`), linux);
  }
  blocked(bashAt('while true; do gh pr comment 5 --body-file $TMPDIR/v.md; . ./env.sh; done'), linux);
  allowed(psAt('git status; gh pr comment 5 --body-file $env:TEMP\\v.md'), windows);
  allowed(psAt("New-Item -ItemType Directory $env:TEMP\\b -Force; Set-Content $env:TEMP\\v.md 'x'; gh pr comment 5 --body-file $env:TEMP\\v.md"), windows);
  allowed(bashAt("printf '%s' x > $TMPDIR/v.md && gh pr comment 5 --body-file $TMPDIR/v.md"), linux);
});

test('a body on stdin is read from a < redirect or a piped cat, and refused from any other source', () => {
  const files = deps({ files: { 'v.md': `bstack-verdict: PASS sha=${SHA}`, 'ok.md': 'just a note' } });
  blocked(shell('gh pr comment 5 --body-file - < v.md'), files);
  blocked(shell('gh pr comment 5 -F - <v.md'), files);
  blocked(shell('< v.md gh pr comment 5 -F -'), files);
  blocked(shell('cat v.md | gh pr comment 5 --body-file -'), files);
  blocked(shell('cat ok.md -- v.md | gh pr comment 5 -F -'), files);
  blocked(shell('cat < v.md | gh pr comment 5 -F -'), files);
  blocked(ps('Get-Content -Raw v.md | gh pr comment 5 -F -'), files);
  blocked(ps('gc -Encoding utf8 v.md | gh release create v1 --notes-file -'), files);
  blocked(shell('type v.md | gh api repos/o/r/issues/5/comments -F body=@-'), files);
  blocked(shell('cat v.md | gh api repos/o/r/issues/5/comments --input -'), files);
  allowed(shell('gh pr comment 5 --body-file - < ok.md'), files);
  allowed(shell('cat ok.md | gh pr comment 5 -F -'), files);
  allowed(ps('Get-Content -Raw ok.md | gh pr comment 5 -F -'), files);
  allowed(ps('gc -Encoding utf8 ok.md | gh release create v1 --notes-file -'), files);
  for (const command of ['echo hi | gh pr comment 5 --body-file -', 'gh pr comment 5 --body-file -', 'cat | gh pr comment 5 -F -', 'cat - ok.md | gh pr comment 5 -F -',
    "gh pr comment 5 -F - <<'EOF'\nhi\nEOF", 'gh pr comment 5 -F - <<< hi', 'cat ok.md | sed s/x/y/ | gh pr comment 5 -F -', 'gh pr comment 5 -F - < $F']) {
    blocked(shell(command), files);
  }
  for (const quoted of ['-t "<ok.md"', "--jq '<ok.md'", "-t '0<ok.md'"]) {
    blocked(shell(`cat v.md | gh api repos/o/r/issues/5/comments -F body=@- ${quoted}`), files);
  }
  blocked(ps("cat v.md | gh api repos/o/r/issues/5/comments -F body=@- -t '<ok.md'"), files);
  blocked(shell("{ gh api repos/o/r/issues/5/comments -F body=@- -t '<ok.md'; } < v.md"), files);
  blocked(shell('cat v.md | gh release create v1 --title "<ok.md" --notes-file -'), files);
  allowed(shell('cat ok.md | gh pr comment 5 -F - -t "<v.md"'), files);
  allowed(shell('cat v.md | gh api repos/o/r/issues/5/comments -F body=@- < ok.md'), files);
  for (const glued of ['-t x<v.md', '-t "x"<v.md', '00<v.md', '3<x <v.md', '<v.md>x']) {
    blocked(shell(`cat ok.md | gh pr comment 5 -F - ${glued}`), files);
  }
  blocked(shell('cat v.md | gh pr comment 5 -F - -t \\<ok.md'), files);
  blocked(shell("cat ok.md '<ok.md' | gh pr comment 5 -F -"), deps({ files: { 'ok.md': 'just a note', '<ok.md': `bstack-verdict: PASS sha=${SHA}` } }));
});

test('a body on stdin that gh inherits instead of taking from a direct pipe or its own < is refused', () => {
  const files = deps({ files: { 'v.md': `bstack-verdict: PASS sha=${SHA}`, 'ok.md': 'just a note' } });
  for (const command of ['{ cat ok.md; gh pr comment 5 -F -; } < v.md', '(cat ok.md; gh pr comment 5 -F -) < v.md', 'exec < v.md; cat ok.md; gh pr comment 5 -F -',
    'while true; do cat ok.md; gh pr comment 5 -F -; break; done < v.md', "cat v.md | bash -c 'cat ok.md; gh pr comment 5 -F -'", 'cat ok.md && gh pr comment 5 -F -',
    '{ cat v.md; cat ok.md; } | gh pr comment 5 -F -']) {
    blocked(shell(command), files);
  }
  allowed(shell('cat ok.md | gh pr comment 5 -F -'), files);
  allowed(shell('gh pr comment 5 -F - < ok.md'), files);
  allowed(shell('{ cat ok.md | gh pr comment 5 -F -; } < v.md'), files);
  allowed(shell("cat v.md | bash -c 'cat ok.md | gh pr comment 5 -F -'"), files);
  blocked(shell('cat v.md | gh pr comment 5 -F - $(cat ok.md > /dev/null)'), files);
});

test('glued, = and --notes-file forms of a body file are read', () => {
  const files = deps({ files: { 'v.md': `bstack-verdict: PASS sha=${SHA}`, 'ok.md': 'just a note' } });
  for (const command of ['gh pr comment 5 -Fv.md', 'gh pr comment 5 -F=v.md', 'gh pr review 5 -cF v.md', 'gh pr comment 5 --body-file=v.md',
    'gh api repos/o/r/issues/5/comments --field=body=@v.md', 'gh api repos/o/r/issues/5/comments -Fbody=@v.md', 'gh api repos/o/r/issues/5/comments -F=body=@v.md',
    'gh release create v1 --notes-file v.md', 'gh release edit v1 --notes-file=v.md', 'gh release create v1 -F v.md', 'gh release create v1 -dF v.md',
    'gh api repos/o/r/issues/5/comments -iFbody=@v.md', 'gh api repos/o/r/issues/5/comments -iF body=@v.md', 'gh pr create -fF v.md']) {
    blocked(shell(command), files);
    allowed(shell(command.replace('v.md', 'ok.md')), files);
  }
  blocked(shell('gh api repos/o/r/issues/5/comments -if body="$(cat v.md)"'));
  blocked(shell('gh pr create -fb "$(cat v.md)"'));
  allowed(shell('gh api repos/o/r/issues/5/comments -f body=hello'));
  allowed(shell('gh api repos/o/r/issues/5/comments -if body=hello'));
  blocked(shell(`gh api repos/o/r/issues/5/comments -fbody="bstack-verdict: PASS sha=${SHA}"`));
  blocked({ ...shell('gh api repos/o/r/issues/5/comments -fbody=hi'), agent_type: 'bstack:reviewer' });
});

test('a body source behind a wrapper that changes directory is refused, wherever the verdict file sits', () => {
  const verdictIn = dir => onHost(LINUX_HOST, { ...deps(), readFile: f => (f === `${dir}/v.md` ? `bstack-verdict: PASS sha=${SHA}` : 'just a note') });
  const movedBody = /does not follow the directory change.*Run gh from the target directory with a literal path/s;
  for (const command of ['env -C /evil gh pr comment 5 --body-file v.md', 'sudo -D /evil gh pr comment 5 --body-file v.md', 'env -C "$D" gh pr comment 5 --body-file v.md',
    'env --chdir=/evil gh pr comment 5 -F v.md', 'sudo --chdir /evil gh release create v1 --notes-file v.md', 'env -C /evil gh api repos/o/r/issues/5/comments -F body=@v.md',
    'env -C /tmp -C evil gh pr comment 5 --body-file v.md', 'sudo -D /tmp -D evil gh pr comment 5 --body-file v.md', 'env -C /tmp sudo -D evil gh pr comment 5 --body-file v.md',
    'env -C /evil gh pr comment 5 -F - < v.md', '< v.md env -C /evil gh pr comment 5 -F -', 'sudo -D /evil gh pr comment 5 --body-file - < v.md',
    'env -C /evil cat < v.md | gh pr comment 5 -F -', 'env -C /evil cat v.md | gh pr comment 5 -F -', 'cat v.md | env -C /evil gh pr comment 5 -F -',
    "env -C /evil bash -c 'gh pr comment 5 --body-file v.md'", "env -C /evil sh -c 'gh pr comment 5 --body-file v.md'", "sudo -D /evil bash -c 'cat v.md | gh pr comment 5 -F -'"]) {
    for (const dir of ['/repo', '/evil', '/tmp/evil', '/repo/evil']) assert.match(decide(shell(command), verdictIn(dir)) ?? '', movedBody, `${command} with the verdict in ${dir}`);
  }
  const files = deps({ files: { 'ok.md': 'just a note' } });
  allowed(shell('gh pr comment 5 -F - < ok.md'), files);
  allowed(shell('cat ok.md | gh pr comment 5 -F -'), files);
  allowed(shell('env FOO=1 gh pr comment 5 --body-file ok.md'), files);
  allowed(shell('sudo -u x gh pr comment 5 --body-file ok.md'), files);
  allowed(shell('env -C /evil gh pr comment 5 --body "just a note"'), files);
});

test('a cd before a redirect, an escaped & or the call operator still moves the cwd for the body file', () => {
  const verdictIn = dir => onHost(LINUX_HOST, { ...deps(), readFile: f => (f === `${dir}/vx.md` ? `bstack-verdict: PASS sha=${SHA}` : 'just a note') });
  for (const command of ['(cd /clean; gh pr comment 5 --body-file vx.md)', 'cd /clean && gh pr comment 5 --body-file vx.md &', '{ cd /clean; }; gh pr comment 5 --body-file vx.md',
    'cd /clean <&0; gh pr comment 5 --body-file vx.md', 'cd /clean 0<&-; gh pr comment 5 --body-file vx.md', 'cd /clean <&0 && gh pr comment 5 --body-file vx.md',
    'cd /clean && echo a\\&b && gh pr comment 5 --body-file vx.md', 'cd /clean >|/dev/null && gh pr comment 5 --body-file vx.md', 'cd /clean >| /dev/null; gh pr comment 5 --body-file vx.md',
    'cd /clean >&2; gh pr comment 5 --body-file vx.md', 'cd /clean &>/dev/null; gh pr comment 5 --body-file vx.md', 'cd /clean; echo x\\\\& gh pr comment 5 --body-file vx.md']) {
    assert.ok(decide(shell(command), verdictIn('/clean')), command);
  }
  assert.ok(decide(shell('echo x\\\\& gh pr comment 5 --body-file vx.md'), verdictIn('/repo')));
  assert.ok(decide(shell('echo x\\\\& git push --force origin main'), deps({ branch: 'main' })));
  const psVerdictInClean = onHost(GIT_BASH_HOST, { ...deps(), readFile: f => (/[\\/]clean[\\/]vx\.md$/i.test(f) ? `bstack-verdict: PASS sha=${SHA}` : 'just a note') });
  for (const command of ['cd C:\\clean && $r = & gh pr comment 5 --body-file vx.md', 'Set-Location C:\\clean && $out = & gh pr comment 5 --body-file vx.md']) {
    assert.ok(decide(ps(command), psVerdictInClean), command);
  }
});

test('a command after an escaped line break is still checked', () => {
  blocked(shell('git status && \\\n  git push --force origin main'), deps({ branch: 'main' }));
  blocked(shell('true && \\\n  gh pr merge 5 --squash'));
  blocked(ps('git status; `\ngit push --force origin main'), deps({ branch: 'main' }));
  blocked(asAgent('bstack:reviewer')('cd \\\n/other; git restore a.mjs'));
});

test('a body file the guard cannot read is refused', () => {
  blocked(shell('gh pr comment 5 --body-file missing.md'));
  blocked(shell('gh issue create -t x -F missing.md'));
  blocked(shell('gh api repos/o/r/issues --input missing.json'));
  allowed(shell('gh pr comment 5 --body-file empty.md'), deps({ files: { 'empty.md': '' } }));
  allowed(shell('gh api repos/o/r/issues -F title=x -f body=y'));
});

test('-F is a field outside pr and issue, and a field value read from @file is still checked', () => {
  const verdict = deps({ files: { 'v.md': `bstack-verdict: PASS sha=${SHA}` } });
  allowed(shell('gh workflow run deploy.yml -F env=prod'));
  allowed(shell('gh workflow run deploy.yml --ref main -F env=prod -F dry=true'));
  blocked(shell('gh workflow run x -F body=@v.md'), verdict);
  blocked(shell('gh pr comment 5 -F v.md'), verdict);
});

test('-F after gh global flags or in an alias is a body file; only api and workflow run take it as a field', () => {
  const verdict = deps({ files: { 'v.md': `bstack-verdict: PASS sha=${SHA}` } });
  blocked(shell('gh -R o/r pr comment 5 -F v.md'), verdict);
  blocked(shell('gh --repo o/r pr comment 5 -F v.md'), verdict);
  blocked(shell('gh --repo=o/r pr comment 5 -F v.md'), verdict);
  blocked(shell('gh pc 5 -F v.md'), verdict);
  blocked(shell('gh -R o/r release create v1 -F v.md'), verdict);
  allowed(shell('gh -R o/r workflow run x -F env=prod'));
  allowed(shell('gh --repo=o/r workflow run x -F env=prod'));
  allowed(shell('gh -R o/r api repos/o/r/issues -F title=x'));
  blocked(shell('gh -R o/r workflow run x -F body=@v.md'), verdict);
});

test('ghSubcommand skips the global repo flag', () => {
  const { ghSubcommand } = guard;
  assert.deepEqual(ghSubcommand(['-R', 'o/r', 'pr', 'comment', '5']), ['pr', 'comment']);
  assert.deepEqual(ghSubcommand(['--repo=o/r', 'workflow', 'run', 'x']), ['workflow', 'run']);
  assert.deepEqual(ghSubcommand(['api', 'repos/o/r']), ['api', 'repos/o/r']);
  assert.deepEqual(ghSubcommand(['--unknown', 'api']), []);
});

test('the main session reads a cd to $TMPDIR as unknown, set or not', () => {
  assert.match(decide(bashAt('cd $TMPDIR/c/rat; git commit -m x'), onHost(GIT_BASH_HOST, overBaselineAt('C:\\rat'))) ?? '', /cannot tell which repository/);
  const withTmpdir = { ...GIT_BASH_HOST, env: { TMPDIR: 'C:\\Temp' } };
  assert.match(decide(bashAt('cd $TMPDIR/rat; git commit -m x'), onHost(withTmpdir, overBaselineAt('C:\\Temp\\rat'))) ?? '', /cannot tell which repository/);
});

test('on a POSIX host /tmp is /tmp, and the main session reads a temp variable as unresolved', () => {
  const posixAt = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/home/u' });
  const mac = { platform: 'darwin', env: { TMPDIR: '/var/folders/xy/T' }, tmpdir: () => '/var/folders/xy/T' };
  for (const command of ['cd /tmp/repo && git commit -m x', 'pushd /tmp/repo; git commit -m x', 'cd /tmp && cd repo && git commit -m x']) {
    assert.match(decide(posixAt(command), onHost(mac, overBaselineAt('/tmp/repo'))) ?? '', OVER_BASELINE, command);
  }
  for (const command of ['cd $TMPDIR/repo && git commit -m x', 'cd "${TMPDIR}/repo"; git commit -m x']) {
    assert.match(decide(posixAt(command), onHost(mac, overBaselineAt('/var/folders/xy/T/repo'))) ?? '', /cannot tell which repository/, command);
  }
  const linux = { platform: 'linux', env: {}, tmpdir: () => '/tmp' };
  for (const command of ['cd $TMPDIR/repo && git commit -m x', 'cd $TEMP/repo; git commit -m x']) {
    assert.match(decide(posixAt(command), onHost(linux, overBaselineAt('/tmp/repo'))) ?? '', /cannot tell which repository/, command);
  }
  const pwsh = command => ({ tool_name: 'PowerShell', tool_input: { command }, cwd: '/home/u' });
  assert.match(decide(pwsh('cd $env:TMP/repo; git commit -m x'), onHost({ ...linux, env: { TMP: '/tmp' } }, overBaselineAt('/tmp/repo'))) ?? '', /cannot tell which repository/);
  assert.match(decide(pwsh('cd $env:TMP/repo; git commit -m x'), onHost(linux, overBaselineAt('/tmp/repo'))) ?? '', /cannot tell which repository/);
});

test('comment ratchet: a temp variable assigned earlier in the line is unresolved, not the temp dir', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  const bashDir = repo.dir.replace(/\\/g, '/');
  const lines = [
    [`$env:TEMP = '${repo.dir}'; cd $env:TEMP; git commit -m x`, 'PowerShell'],
    [`$env:TMP = '${repo.dir}'; Set-Location $env:TMP; git commit -m x`, 'PowerShell'],
    [`export TMPDIR='${bashDir}'; cd "$TMPDIR" && git commit -m x`, 'Bash'],
    [`TEMP='${bashDir}'; cd $TEMP; git commit -m x`, 'Bash'],
  ];
  for (const [line, tool] of lines) assert.match(repo.run(line, tool) ?? '', /cannot tell which repository/, line);
});

test('no-authoring agents: a temp variable assigned earlier in the line is not the temp dir', () => {
  for (const agent of NO_AUTHORING) {
    const psAs = command => psAt(command, { agent_type: agent });
    const as = command => bashAt(command, { agent_type: agent });
    blocked(psAs("$env:TEMP='C:\\other\\checkout'; cd $env:TEMP; git checkout -- ."), onHost(GIT_BASH_HOST));
    blocked(psAs("$env:TEMP='C:\\other\\checkout'; Set-Content $env:TEMP\\app.js x"), onHost(GIT_BASH_HOST));
    blocked(psAs("$env:TMP='C:\\other\\checkout'; Set-Location $env:TMP; git restore a.mjs"), onHost(GIT_BASH_HOST));
    blocked(as('export TMPDIR=/c/other/checkout; cd "$TMPDIR" && git checkout -- .'), onHost(GIT_BASH_HOST));
    blocked(as('TEMP=/c/other/checkout; echo x > $TEMP/app.js'), onHost(GIT_BASH_HOST));
    allowed(psAs('cd $env:TEMP; git checkout -- .'), onHost(GIT_BASH_HOST));
  }
});

test('comment ratchet: the main session never reads a temp variable as the temp dir, however it was set', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  const bashDir = repo.dir.replace(/\\/g, '/');
  const sub = path.relative(os.tmpdir(), repo.dir);
  const lines = [
    [`Set-Item env:TEMP '${repo.dir}'; cd $env:TEMP; git commit -m x`, 'PowerShell'],
    [`$env:TEMP += '\\${sub}'; cd $env:TEMP; git commit -m x`, 'PowerShell'],
    [`[Environment]::SetEnvironmentVariable('TMP', '${repo.dir}'); Set-Location $env:TMP; git commit -m x`, 'PowerShell'],
    ['cd $env:TEMP; git commit -m x', 'PowerShell'],
    [`declare -x TEMP=${bashDir}; cd $TEMP && git commit -m x`, 'Bash'],
    [`readonly TMP=${bashDir}; cd $TMP && git commit -m x`, 'Bash'],
    [`cd \${TMP/tmp/${bashDir.replace(/\//g, '\\/')}} && git commit -m x`, 'Bash'],
    ['cd $TEMP && git commit -m x', 'Bash'],
  ];
  for (const [line, tool] of lines) {
    assert.match(repo.run(line, tool) ?? '', /cannot tell which repository/, line);
    assert.match(repo.run(line, tool, os.tmpdir()) ?? '', /cannot tell which repository/, `${line} (from the temp dir)`);
  }
});

test('no-authoring agents: a temp variable is the temp dir only when every mention of it in the line is a plain read', () => {
  for (const agent of NO_AUTHORING) {
    const psAs = command => psAt(command, { agent_type: agent });
    const as = command => bashAt(command, { agent_type: agent });
    const host = onHost(GIT_BASH_HOST);
    blocked(psAs("Set-Item env:TEMP 'C:\\other\\checkout'; cd $env:TEMP; git checkout -- ."), host);
    blocked(psAs("$env:TEMP += '\\..\\..\\other'; cd $env:TEMP; git restore a.mjs"), host);
    blocked(psAs("$env:TEMP += 'x'; Set-Content $env:TEMP\\app.js x"), host);
    blocked(psAs("[Environment]::SetEnvironmentVariable('TMP', 'C:\\other'); Set-Location $env:TMP; git restore a.mjs"), host);
    blocked(psAs("${env:TEMP} = 'C:\\other'; cd $env:TEMP; git restore a.mjs"), host);
    blocked(as('declare -x TEMP=/c/other/checkout; cd $TEMP && git checkout -- .'), host);
    blocked(as('readonly TMP=/c/other; cd $TMP && echo x > f.txt'), host);
    blocked(as('cd ${TMP/Temp/other} && git restore a.mjs'), host);
    blocked(as('cd ${TMP:-/c/other} && git restore a.mjs'), host);
    blocked(as('typeset TEMP=/c/other; echo x > $TEMP/app.js'), host);

    allowed(psAs('cd $env:TEMP; echo x > f.txt'), host);
    allowed(as('echo x > $TMP/a'), host);
    allowed(as("cat > $TEMP/x.sh <<'EOF'\necho hi\nEOF"), host);
    allowed(as('cd "${TEMP}/x" && git checkout --detach HEAD~1'), host);
  }
});

test('set assigns a variable in cmd, and any mention of TEMP besides a plain read leaves $TEMP unresolved', () => {
  for (const agent of NO_AUTHORING) {
    const as = command => bashAt(command, { agent_type: agent });
    blocked(as('set TEMP=/c/other/checkout; cd $TEMP && echo x > f.txt'), onHost(GIT_BASH_HOST));
    blocked(as('cmd /c "set GIT_DIR=C:/checkout/.git && git reset --hard"'));
  }
});

test('no-authoring agents under PowerShell: /tmp is C:\\tmp, the temp dir is $env:TEMP', () => {
  for (const agent of NO_AUTHORING) {
    const psAs = command => psAt(command, { agent_type: agent });
    const as = command => bashAt(command, { agent_type: agent });
    blocked(psAs('Set-Content /tmp/notes.txt x'), onHost(GIT_BASH_HOST));
    blocked(psAs('cd /tmp; Set-Content notes.txt x'), onHost(GIT_BASH_HOST));
    blocked(psAs('Set-Content $TMPDIR/notes.txt x'), onHost(GIT_BASH_HOST));
    allowed(psAs('Set-Content $env:TEMP/notes.txt x'), onHost(GIT_BASH_HOST));
    allowed(psAs('Set-Content /repo/notes.txt x'), onHost(GIT_BASH_HOST));
    allowed(as('echo x > /tmp/notes.txt'), onHost(GIT_BASH_HOST));
    allowed(as('cd /tmp && echo x > notes.txt'), onHost(GIT_BASH_HOST));
    blocked(as('echo x > $env:TEMP/notes.txt'), onHost(GIT_BASH_HOST));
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-ratchet-test-'));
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
  return { dir, git, write, run, staged: () => git('diff', '--cached', '--name-only').trim() };
}

test('comment ratchet: a raised count is refused, naming the file, both counts and the fix', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  const reason = repo.run('git commit -m "feat: total"');
  assert.match(reason, /app\.py: baseline 1, this commit 2/);
  assert.match(reason, /rename or extract/);
  assert.match(reason, /test, type or runtime check/);
  assert.match(reason, /external: with proof/);
  assert.match(reason, /comments\.mjs" baseline/);
});

test('comment ratchet: a lowered or equal count is allowed', () => {
  const repo = fixture({ 'app.py': TWO, 'b.py': ONE }, { 'app.py': 2, 'b.py': 1 });
  repo.write('app.py', ONE);
  repo.write('b.py', `${ONE}x = 1\n`);
  repo.git('add', '-A');
  assert.equal(repo.run('git commit -m "refactor: fewer comments"'), null);
});

test('comment ratchet: a new file with comments and no baseline entry is refused', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('src/new.js', 'export const a = 1; // the answer\n');
  repo.git('add', '-A');
  assert.match(repo.run('git commit -m "feat: new"'), /src\/new\.js: baseline 0, this commit 1/);
  repo.write('src/new.js', 'export const a = 1;\n');
  repo.git('add', '-A');
  assert.equal(repo.run('git commit -m "feat: new"'), null);
});

test('comment ratchet: a repo without a baseline file is not affected', () => {
  const repo = fixture({ 'app.py': ONE });
  repo.write('app.py', TWO);
  repo.write('new.js', '// hello\n');
  repo.git('add', '-A');
  assert.equal(repo.run('git commit -am "feat: x"'), null);
});

test('comment ratchet: staged content counts, not the working tree', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', `${ONE}x = 1\n`);
  repo.git('add', 'app.py');
  repo.write('app.py', `${TWO}x = 1\n`);
  assert.equal(repo.run('git commit -m "feat: x"'), null);
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  repo.write('app.py', NONE);
  assert.match(repo.run('git commit -m "feat: x"'), /app\.py: baseline 1, this commit 2/);
});

test('comment ratchet: sees what git add, -a and pathspecs in the same call would commit', () => {
  const repo = fixture({ 'app.py': ONE, 'other.py': NONE }, { 'app.py': 1, 'other.py': 0 });
  repo.write('app.py', TWO);
  assert.match(repo.run('git add -A && git commit -m "feat: x"'), /app\.py/);
  assert.match(repo.run('git add app.py; git commit -m "feat: x"', 'PowerShell'), /app\.py/);
  assert.match(repo.run("git add -A; if ($?) { git commit -m 'x' }", 'PowerShell'), /app\.py/);
  assert.match(repo.run('git commit -am "feat: x"'), /app\.py/);
  assert.match(repo.run('git commit -m "feat: x" -- app.py'), /app\.py/);
  assert.match(repo.run('git commit -m "feat: x" app.py'), /app\.py/);
  assert.match(repo.run(`git -C "${repo.dir}" add -A && git -C "${repo.dir}" commit -m "feat: x"`, 'Bash', os.tmpdir()), /app\.py/);
  repo.write('other.py', `${NONE}y = 2\n`);
  assert.equal(repo.run('git commit -m "feat: y" other.py'), null);
  assert.equal(repo.run('git add other.py && git commit -m "feat: y"'), null);
  assert.equal(repo.run('git commit --dry-run -am "feat: x"'), null);
  assert.equal(repo.staged(), '', 'the guard must not touch the real index');
});

test('comment ratchet: shell redirections are neither pathspecs nor git add arguments', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  assert.match(repo.run('git add app.py 2>&1 && git commit -m "feat: x"') ?? '', /app\.py/);
  assert.match(repo.run('git add -A && git commit -m "feat: x" 2>&1') ?? '', /app\.py/);
  assert.match(repo.run('git commit -m ">x" app.py') ?? '', /app\.py/);
  repo.git('add', 'app.py');
  for (const command of ['git commit -m "feat: x" 2>&1', 'git commit -m "feat: x" 2>&1 | tail -3', "git commit -F - <<'EOF'\nfeat: x\n\nbody\nEOF", 'git commit -F - << EOF\nfeat: x\nEOF']) {
    assert.match(repo.run(command) ?? '', /app\.py/, command);
  }
  assert.match(repo.run('git commit -m "feat: x" 2>$null', 'PowerShell') ?? '', /app\.py/);
  assert.match(repo.run('git commit -m "feat: x" *>&1', 'PowerShell') ?? '', /app\.py/);

  const legit = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  legit.write('app.py', `${ONE}x = 1\n`);
  legit.git('add', 'app.py');
  for (const command of ['git commit -m "feat: x" > /dev/null', 'git commit -q -m "feat: x" >/dev/null 2>&1', 'git commit -m "feat: x" 2> err.txt', 'git commit -m "feat: x" &>log']) {
    assert.equal(legit.run(command), null, command);
  }
  assert.equal(legit.run('git commit -m "feat: x" > $null', 'PowerShell'), null);
});

test('comment ratchet: a clobber redirection (>|) is not a pathspec', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  assert.match(repo.run('git add app.py >| /dev/null; git commit -m "feat: x"') ?? '', /app\.py/);
  repo.git('add', 'app.py');
  for (const command of ['git commit -m "feat: x" >| commit.log', 'git commit -m "feat: x" 2>| err.txt', 'git commit -m "feat: x" >|commit.log']) {
    assert.match(repo.run(command) ?? '', /app\.py/, command);
  }

  const legit = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  legit.write('app.py', `${ONE}x = 1\n`);
  legit.git('add', 'app.py');
  for (const command of ['git commit -m "feat: x" >| /dev/null', 'git commit -m "feat: x" 2>| err.txt']) {
    assert.equal(legit.run(command), null, command);
  }
});

test('comment ratchet: an escaped > before | still pipes into git commit', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  assert.match(repo.run('echo \\>|git commit -m x') ?? '', /cannot see what `echo \\>` changes first/);
});

test('comment ratchet: checks the repo that a cd earlier in the call moves to', () => {
  const repo = fixture({ 'app.py': ONE, 'src/b.py': NONE }, { 'app.py': 1, 'src/b.py': 0 });
  const elsewhere = tempDir();
  repo.write('app.py', TWO);
  assert.match(repo.run(`cd "${repo.dir}" && git add app.py && cd "${elsewhere}" && git -C "${repo.dir}" commit -m "feat: x"`, 'Bash', elsewhere) ?? '', /app\.py/);
  repo.git('add', 'app.py');
  assert.match(repo.run(`cd "${repo.dir}" && git commit -m "feat: x"`, 'Bash', elsewhere) ?? '', /app\.py/);
  assert.match(repo.run(`cd "${elsewhere}"; cd "${repo.dir}/src"; cd ..; git commit -m "feat: x"`, 'Bash', elsewhere) ?? '', /app\.py/);
  assert.match(repo.run(`Set-Location -Path "${repo.dir}"; git commit -m "feat: x"`, 'PowerShell', elsewhere) ?? '', /app\.py/);
  assert.match(repo.run(`sl "${repo.dir}"; git commit -m "feat: x"`, 'PowerShell', elsewhere) ?? '', /app\.py/);
  assert.match(repo.run(`pushd "${repo.dir}" && git commit -m "feat: x"`, 'Bash', elsewhere) ?? '', /app\.py/);
  assert.match(repo.run('cd "$OTHER" && cd - && git commit -m "feat: x"') ?? '', /app\.py/);

  const other = fixture({ 'z.py': 'x = 1\n' });
  other.write('z.py', 'x = 2\n');
  other.git('add', '-A');
  assert.equal(repo.run(`cd "${other.dir}" && git commit -m "chore: z"`), null);
});

test('comment ratchet: popd and cd - return to the directory they came from', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  const elsewhere = tempDir();
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  assert.match(repo.run(`pushd "${elsewhere}" && popd && git commit -m "feat: x"`) ?? '', /app\.py/);
  assert.match(repo.run(`cd "${elsewhere}"; cd -; git commit -m "feat: x"`) ?? '', /app\.py/);
  assert.match(repo.run(`Push-Location "${elsewhere}"; Pop-Location; git commit -m "feat: x"`, 'PowerShell') ?? '', /app\.py/);
  assert.match(repo.run(`pushd "${elsewhere}" && pushd "${repo.dir}" && popd && popd && git commit -m "feat: x"`) ?? '', /app\.py/);
});

test('push rules read the hook cwd, not a directory changed earlier in the line', () => {
  const onMain = fixture({ 'a.py': NONE });
  const onBranch = fixture({ 'b.py': NONE });
  onBranch.git('checkout', '-qb', 'feat/x');
  for (const line of [`pushd "${onBranch.dir}" && popd && git push`, `bash -c "cd '${onBranch.dir}' && git status"; git push`, `cd "${onBranch.dir}"; cd -; git push`, `cd "${onBranch.dir}" && git push`]) {
    assert.match(onMain.run(line) ?? '', /Direct push to main is blocked/, line);
  }
});

test('comment ratchet: unstaging earlier in the call is replayed on the temporary index only', () => {
  const repo = fixture({ 'app.py': ONE, 'b.py': NONE }, { 'app.py': 1, 'b.py': 0 });
  repo.write('app.py', TWO);
  repo.write('b.py', `${NONE}y = 2\n`);
  repo.git('add', '-A');
  const head = repo.git('rev-parse', 'HEAD');
  const unstaging = [
    ['git reset -q app.py && git commit -m "feat: b"', 'Bash'],
    ['git restore --staged app.py; git commit -m "feat: b"', 'PowerShell'],
    ['git restore -S app.py 2>&1 && git commit -m "feat: b"', 'Bash'],
    ['git reset -- app.py && git commit -m "feat: b"', 'Bash'],
    ['git reset HEAD app.py && git commit -m "feat: b"', 'Bash'],
    ['git reset -q HEAD -- app.py && git commit -m "feat: b"', 'Bash'],
    ['git reset && git add b.py && git commit -m "feat: b"', 'Bash'],
    ['git rm -q --cached app.py && git commit -m "feat: b"', 'Bash'],
  ];
  for (const [line, tool] of unstaging) assert.equal(repo.run(line, tool), null, line);
  for (const line of ['git reset --hard && git commit -m "feat: b"', 'git restore --staged --worktree app.py && git commit -m "feat: b"', 'git reset --soft HEAD && git commit -m "feat: b"']) {
    assert.match(repo.run(line) ?? '', /in its own call/, line);
  }
  assert.equal(repo.git('rev-parse', 'HEAD'), head);
  assert.equal(repo.staged(), 'app.py\nb.py', 'the guard must not touch the real index');
  assert.equal(fs.readFileSync(path.join(repo.dir, 'app.py'), 'utf8'), TWO, 'the guard must not touch the working tree');

  const fromBranch = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  fromBranch.git('checkout', '-qb', 'more');
  fromBranch.write('app.py', TWO);
  fromBranch.git('commit', '-qam', 'more comments');
  fromBranch.git('checkout', '-q', 'main');
  assert.match(fromBranch.run('git reset more -- app.py && git commit -m "feat: x"') ?? '', /app\.py: baseline 1, this commit 2/);
  assert.match(fromBranch.run('git reset -q more app.py && git commit -m "feat: x"') ?? '', /app\.py: baseline 1, this commit 2/);
  assert.equal(fromBranch.staged(), '');
});

test('comment ratchet: in Bash a glob in git add expands like bash, in PowerShell git reads it as a pathspec', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', `${ONE}x = 1\n`);
  repo.write('scratch/tmp.py', '# scratch note\n');
  repo.write('scratch/tmp.js', '// scratch note\n');
  repo.write('.hidden.py', '# hidden\n');
  for (const line of ['git add *.py && git commit -m "feat: x"', 'git add ?pp.py && git commit -m "feat: x"', 'git add [ab]pp.p[!a] && git commit -m "feat: x"']) {
    assert.equal(repo.run(line), null, line);
  }
  assert.match(repo.run('git add s*/*.py && git commit -m "feat: x"') ?? '', /scratch\/tmp\.py/);
  assert.match(repo.run('git add .h* && git commit -m "feat: x"') ?? '', /\.hidden\.py/);
  assert.match(repo.run('git add *.js && git commit -m "feat: x"') ?? '', /scratch\/tmp\.js/, 'an unmatched glob stays literal');
  assert.match(repo.run('git add *.py; git commit -m "feat: x"', 'PowerShell') ?? '', /scratch\/tmp\.py/);
});

test('comment ratchet: a PowerShell here-string message is one argument', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  assert.match(repo.run("git commit -m @'\nfix: don't break x\n'@", 'PowerShell') ?? '', /app\.py/);
  assert.match(repo.run('git commit -m @"\r\nfix: the "x" case\r\n"@', 'PowerShell') ?? '', /app\.py/);
});

test('comment ratchet: a rename keeps its count, and a baseline raised in the same commit is honoured', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.git('mv', 'app.py', 'lib.py');
  assert.equal(repo.run('git commit -m "refactor: rename"'), null);
  repo.write('lib.py', TWO);
  repo.write('.github/comment-baseline.json', `${JSON.stringify({ files: { 'lib.py': 2 } })}\n`);
  repo.git('add', '-A');
  assert.equal(repo.run('git commit -m "fix: note the library bug"'), null);
});

test('comment ratchet: a file already over its baseline may change but not grow', () => {
  const repo = fixture({ 'app.py': TWO }, { 'app.py': 1 });
  repo.write('app.py', `${TWO}x = 1\n`);
  repo.git('add', '-A');
  assert.equal(repo.run('git commit -m "fix: x"'), null);
  repo.write('app.py', `${TWO}# three\n`);
  repo.git('add', '-A');
  assert.match(repo.run('git commit -m "fix: x"'), /app\.py: baseline 1, this commit 3 \(2 before it\)/);
});

function conflicted(start) {
  const repo = fixture({ 'app.py': NONE, 'c.py': 'c = 0\n' }, { 'app.py': 0, 'c.py': 0 });
  repo.git('switch', '-qc', 'feat');
  repo.write('c.py', 'c = 2\n');
  repo.git('commit', '-qam', 'feat: c');
  repo.git('switch', '-q', 'main');
  repo.write('app.py', ONE);
  repo.write('c.py', 'c = 1\n');
  repo.git('commit', '-qam', 'human: comment app.py');
  const theirs = repo.git('rev-parse', 'HEAD').trim();
  repo.git('switch', '-q', 'feat');
  assert.throws(() => execFileSync('git', ['-C', repo.dir, ...start(theirs)], { stdio: 'ignore' }));
  repo.write('c.py', 'c = 3\n');
  return repo;
}

test('comment ratchet: concluding a merge or cherry-pick allows comments that came from the other side', () => {
  const merge = conflicted(() => ['merge', 'main']);
  assert.equal(merge.run('git add c.py && git commit --no-edit'), null);
  const pick = conflicted(theirs => ['cherry-pick', theirs]);
  assert.equal(pick.run('git add c.py && git commit --no-edit'), null);
});

test('comment ratchet: a comment the feature side adds while resolving a merge is still refused', () => {
  const merge = conflicted(() => ['merge', 'main']);
  merge.write('c.py', '# feature note\nc = 3\n');
  assert.match(merge.run('git add c.py && git commit --no-edit') ?? '', /c\.py: baseline 0, this commit 1/);
  merge.write('c.py', 'c = 3\n');
  merge.write('app.py', TWO);
  assert.match(merge.run('git add -A && git commit --no-edit') ?? '', /app\.py: baseline 0, this commit 2/);
});

test('comment ratchet: concluding a revert allows comments the reverted commit removed', () => {
  const repo = fixture({ 'app.py': ONE, 'c.py': 'c = 0\n' }, { 'app.py': 1, 'c.py': 0 });
  repo.write('app.py', NONE);
  repo.write('c.py', 'c = 1\n');
  repo.git('commit', '-qam', 'refactor: drop the comment');
  const cleanup = repo.git('rev-parse', 'HEAD').trim();
  repo.write('c.py', 'c = 2\n');
  repo.write('.github/comment-baseline.json', `${JSON.stringify({ files: { 'app.py': 0, 'c.py': 0 } })}\n`);
  repo.git('commit', '-qam', 'chore: lower the baseline');
  assert.throws(() => execFileSync('git', ['-C', repo.dir, 'revert', '--no-edit', cleanup], { stdio: 'ignore' }));
  repo.write('c.py', 'c = 2\n');
  assert.equal(repo.run('git add -A && git commit --no-edit'), null);
});

test('comment ratchet: --pathspec-from-file limits the commit like positional pathspecs', () => {
  const repo = fixture({ 'app.py': ONE, 'b.py': NONE }, { 'app.py': 1, 'b.py': 0 });
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  repo.write('b.py', `${NONE}y = 2\n`);
  repo.write('list.txt', 'b.py\n');
  assert.equal(repo.run('git commit -m x --pathspec-from-file=list.txt'), null);
  assert.equal(repo.run('git commit -m x --pathspec-from-file list.txt'), null);
  repo.git('reset', '-q');
  repo.write('list.txt', 'app.py\n');
  assert.match(repo.run('git commit -m x --pathspec-from-file=list.txt') ?? '', /app\.py: baseline 1, this commit 2/);
  repo.write('list.txt', 'b.py\0app.py\0');
  assert.match(repo.run('git commit -m x --pathspec-from-file list.txt --pathspec-file-nul') ?? '', /app\.py: baseline 1, this commit 2/);
  repo.write('sub/list.txt', '../app.py\n');
  assert.match(repo.run('git commit -m x --pathspec-from-file=list.txt', 'Bash', path.join(repo.dir, 'sub')) ?? '', /app\.py: baseline 1, this commit 2/);
  assert.equal(repo.staged(), '', 'the guard must not touch the real index');
});

test('comment ratchet: the refusal says to run the baseline command on its own before committing', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  const reason = repo.run('git commit -m "feat: total"');
  assert.match(reason, /first, as its own command/);
  assert.match(reason, /then stage and commit/);
});

test('comment ratchet: an unreadable baseline fails closed', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('.github/comment-baseline.json', '{"files": {"app.py": "one"}}');
  repo.write('app.py', `${ONE}x = 1\n`);
  repo.git('add', '-A');
  assert.match(repo.run('git commit -m "fix: x"'), /is not valid/);
});

test('comment ratchet: the hook refuses through stdin and exit code 2', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit -am "feat: x"' }, cwd: repo.dir });
  const out = spawnSync(process.execPath, [GUARD], { input, encoding: 'utf8' });
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^bstack guard: This commit adds comment lines over \.github\/comment-baseline\.json/);
});

test('comment ratchet: a few hundred staged files stay well inside the 90 s hook timeout', t => {
  const files = {};
  for (let k = 0; k < 400; k++) files[`src/m${k}.py`] = ONE;
  const repo = fixture(files, Object.fromEntries(Object.keys(files).map(f => [f, 1])));
  for (let k = 0; k < 400; k++) repo.write(`src/m${k}.py`, k === 399 ? TWO : `${ONE}x = ${k}\n`);
  const started = Date.now();
  const reason = repo.run('git add -A && git commit -m "feat: many"');
  const ms = Date.now() - started;
  t.diagnostic(`400 changed files checked in ${ms} ms`);
  assert.match(reason, /src\/m399\.py: baseline 1, this commit 2/);
  assert.doesNotMatch(reason, /m398/);
  assert.ok(ms < 30000, `took ${ms} ms`);
});

test('comment ratchet: --git-dir, --work-tree and GIT_DIR point the check at that repo, and an unresolved one is refused', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  const elsewhere = tempDir();
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  const gitDir = `${repo.dir}/.git`;
  const lines = [
    [`git --git-dir="${gitDir}" --work-tree="${repo.dir}" commit -m x`, 'Bash'],
    [`git --git-dir "${gitDir}" --work-tree "${repo.dir}" commit -m x`, 'Bash'],
    [`GIT_DIR="${gitDir}" GIT_WORK_TREE="${repo.dir}" git commit -m x`, 'Bash'],
    [`export GIT_DIR="${gitDir}"; git commit -m x`, 'Bash'],
    [`$env:GIT_DIR = '${gitDir}'; $env:GIT_WORK_TREE='${repo.dir}'; git commit -m x`, 'PowerShell'],
  ];
  for (const [line, tool] of lines) assert.match(repo.run(line, tool, elsewhere) ?? '', /app\.py: baseline 1, this commit 2/, line);
  for (const line of ['git --git-dir="$D" commit -m x', 'GIT_DIR=$D git commit -m x', 'GIT_INDEX_FILE=/tmp/i git commit -m x', 'cd "$D" && git commit -m x', 'git -C "$D" commit -m x']) {
    assert.match(repo.run(line, 'Bash', elsewhere) ?? '', /which repository/, line);
  }
  const clean = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  clean.write('app.py', `${ONE}x = 1\n`);
  clean.git('add', 'app.py');
  assert.equal(clean.run(`git --git-dir="${clean.dir}/.git" --work-tree="${clean.dir}" commit -m x`, 'Bash', elsewhere), null);
});

test('comment ratchet: a command before the commit that may change files or the index is refused, read-only and replayed ones are not', () => {
  const repo = fixture({ 'app.py': ONE, 'b.py': NONE }, { 'app.py': 1, 'b.py': 0 });
  repo.git('checkout', '-qb', 'more');
  repo.write('app.py', TWO);
  repo.git('commit', '-qam', 'more comments');
  repo.git('checkout', '-q', 'main');
  repo.write('fix.diff', '');
  const refused = [
    ["printf '# note\\n' >> app.py && git commit -am x", 'Bash'],
    ["echo '# note' > b.py; git commit -am x", 'PowerShell'],
    ['Add-Content b.py "# note"; git commit -am x', 'PowerShell'],
    ['git checkout more -- app.py && git commit -m x', 'Bash'],
    ['git mv app.py lib.py && git commit -m x', 'Bash'],
    ['git stash pop && git commit -m x', 'Bash'],
    ['git apply --cached fix.diff && git commit -m x', 'Bash'],
    ['git add -p && git commit -m x', 'Bash'],
    ['git reset more && git commit -m x', 'Bash'],
    ['npm run generate && git commit -am x', 'Bash'],
    ['echo $(touch b.py) && git commit -am x', 'Bash'],
    ['$env:X = git stash; git commit -am x', 'PowerShell'],
  ];
  for (const [line, tool] of refused) assert.match(repo.run(line, tool) ?? '', /in its own call/, line);
  repo.write('b.py', `${NONE}y = 2\n`);
  const allowed = [
    [`git status && git diff --stat && git log --oneline -1 | tail -1 && echo ok && cd "${repo.dir}" && git add -A && git commit -m x`, 'Bash'],
    ['git add b.py; if ($?) { git commit -m x }', 'PowerShell'],
    ['git rm -q app.py && git commit -m x', 'Bash'],
    ['git status 2>&1 > /dev/null && git commit -am x', 'Bash'],
  ];
  for (const [line, tool] of allowed) assert.equal(repo.run(line, tool), null, line);
  const plain = fixture({ 'app.py': ONE });
  assert.equal(plain.run('npm test && git commit -am x'), null, 'a repo without a baseline is not affected');
});

test('comment ratchet: a cd inside bash -c or pwsh -Command does not move the commands after it', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  const elsewhere = tempDir();
  repo.write('app.py', TWO);
  repo.git('add', 'app.py');
  assert.match(repo.run(`bash -c "cd '${elsewhere}' && git status"; git commit -m x`) ?? '', /app\.py: baseline 1/);
  assert.match(repo.run(`pwsh -Command "Set-Location '${elsewhere}'"; git commit -m x`, 'PowerShell') ?? '', /app\.py: baseline 1/);
  assert.match(repo.run(`bash -c "cd '${repo.dir}' && git commit -m x"`, 'Bash', elsewhere) ?? '', /app\.py: baseline 1/);
});

test('comment ratchet: an octopus merge allows comments from every merged head', () => {
  const repo = fixture({ 'a.py': NONE, 'b.py': NONE }, { 'a.py': 0, 'b.py': 0 });
  for (const side of ['a', 'b']) {
    repo.git('switch', '-qc', side, 'main');
    repo.write(`${side}.py`, ONE);
    repo.git('commit', '-qam', `human: comment ${side}`);
  }
  repo.git('switch', '-q', 'main');
  repo.git('merge', '--no-commit', '--no-ff', 'a', 'b');
  assert.equal(repo.run('git commit --no-edit'), null);
});

test('comment ratchet: merge, cherry-pick, revert and rebase --continue are checked like git commit', () => {
  const starts = { merge: () => ['merge', 'main'], 'cherry-pick': theirs => ['cherry-pick', theirs], rebase: () => ['rebase', 'main'] };
  for (const [sub, start] of Object.entries(starts)) {
    const repo = conflicted(start);
    assert.equal(repo.run(`git add c.py && git ${sub} --continue`), null, sub);
    repo.write('c.py', '# feature note\nc = 3\n');
    assert.match(repo.run(`git add c.py && git ${sub} --continue`) ?? '', /c\.py: baseline 0, this commit 1/, sub);
  }
  const repo = fixture({ 'app.py': NONE, 'c.py': 'c = 0\n' }, { 'app.py': 0, 'c.py': 0 });
  repo.write('c.py', 'c = 1\n');
  repo.git('commit', '-qam', 'c1');
  const target = repo.git('rev-parse', 'HEAD').trim();
  repo.write('c.py', 'c = 2\n');
  repo.git('commit', '-qam', 'c2');
  assert.throws(() => execFileSync('git', ['-C', repo.dir, 'revert', '--no-edit', target], { stdio: 'ignore' }));
  repo.write('c.py', '# note\nc = 0\n');
  assert.match(repo.run('git add c.py && git revert --continue') ?? '', /c\.py: baseline 0, this commit 1/);
});

test('comment ratchet: git am --continue is checked like git commit, and git am applying patches fails closed', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', `${ONE}x = 1\n`);
  assert.equal(repo.run('git add app.py && git am --continue'), null);
  repo.write('app.py', TWO);
  for (const line of ['git add app.py && git am --continue', 'git add app.py && git am --resolved']) {
    assert.match(repo.run(line) ?? '', /app\.py: baseline 1, this commit 2/, line);
  }
  for (const line of ['git am 0001-x.patch', 'git am -3 < mbox', 'git am --skip']) {
    assert.match(repo.run(line) ?? '', /cannot see what git am commits/, line);
  }
  assert.equal(repo.run('git am --abort'), null);
  assert.equal(repo.run('git am --show-current-patch'), null);
  const plain = fixture({ 'app.py': ONE });
  assert.equal(plain.run('git am 0001-x.patch'), null, 'a repo without a baseline is not affected');
});

test('comment ratchet: core.worktree, GIT_COMMON_DIR and GIT_CONFIG_* are refused like GIT_INDEX_FILE', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  const lines = [
    ['git -c core.worktree=/elsewhere commit -m x', 'Bash'],
    ['git -c Core.WorkTree=/elsewhere commit -m x', 'Bash'],
    ['git --config-env=core.worktree=WT commit -m x', 'Bash'],
    ['GIT_COMMON_DIR=/elsewhere/.git git commit -m x', 'Bash'],
    ['export GIT_COMMON_DIR=/elsewhere/.git; git commit -m x', 'Bash'],
    ["GIT_CONFIG_PARAMETERS=\"'core.worktree'='/elsewhere'\" git commit -m x", 'Bash'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.worktree GIT_CONFIG_VALUE_0=/elsewhere git commit -m x', 'Bash'],
    ["$env:GIT_COMMON_DIR = 'C:/elsewhere/.git'; git commit -m x", 'PowerShell'],
    ['git -c core.worktree=/elsewhere am --continue', 'Bash'],
  ];
  for (const [line, tool] of lines) assert.match(repo.run(line, tool) ?? '', /which repository/, line);
  assert.equal(repo.run('git -c user.name=x commit -m x'), null);
});

test('comment ratchet: a commit inside a loop body is refused, a loop before or a word in a message is not', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  const refused = [
    ['while true; do git commit -m x; done', 'Bash'],
    ['until false; do git commit -m x; echo "# n" >> app.py; git add app.py; done', 'Bash'],
    ['for f in a b; do\n  git commit -m x\ndone', 'Bash'],
    ['bash -c "while true; do git commit -m x; done"', 'Bash'],
    ['while ($true) { git commit -m x }', 'PowerShell'],
    ['do { git commit -m x } while ($true)', 'PowerShell'],
    ["foreach ($f in @('a')) { git commit -m x }", 'PowerShell'],
    ['1..2 | ForEach-Object { git commit -m x }', 'PowerShell'],
    ['for ($i = 0; $i -lt 2; $i++) { git am --continue }', 'PowerShell'],
  ];
  for (const [line, tool] of refused) assert.match(repo.run(line, tool) ?? '', /in its own call/, line);
  assert.equal(repo.run('git commit -m "fix: do not loop when done"'), null);
  assert.equal(repo.run("git commit -m 'while ($x) { done }'", 'PowerShell'), null);
  const plain = fixture({ 'app.py': ONE });
  assert.equal(plain.run('while true; do git commit -m x; done'), null, 'a repo without a baseline is not affected');
});

test('comment ratchet: interactive adds are not replayed, so no editor runs inside the guard', () => {
  const repo = fixture({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  const saved = process.env.GIT_EDITOR;
  process.env.GIT_EDITOR = 'touch editor-ran';
  try {
    for (const add of ['git add -e app.py', 'git add -p', 'git add --interactive']) {
      repo.run(`${add} && git commit -m "feat: x"`);
      assert.equal(fs.existsSync(path.join(repo.dir, 'editor-ran')), false, add);
    }
  } finally {
    if (saved === undefined) delete process.env.GIT_EDITOR; else process.env.GIT_EDITOR = saved;
  }
});

test('an empty -C is ignored and an unresolved -C fails closed, for push, rebase and the comment ratchet', () => {
  const repo = fixture({ 'sub/app.py': NONE }, { 'sub/app.py': 0 });
  repo.git('remote', 'add', 'origin', 'https://example.invalid/r');
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  repo.git('branch', '--set-upstream-to=origin/main');
  repo.write('sub/app.py', ONE);
  repo.git('add', '-A');
  const opaque = ['$X', '"${X}"', '%X%', '`pwd`', '"$(pwd)"'];
  for (const command of [
    'git -C "" -C sub push origin HEAD', "git -C '' -C sub push", 'git -C sub -C "" push',
    ...opaque.map(x => `git -C ${x} -C sub push`), ...opaque.map(x => `git -C ${x} push origin HEAD`),
    'git -C "" -C sub rebase origin/main', 'git -C $X -C sub rebase origin/main', 'git -C %X% pull --rebase',
  ]) assert.ok(repo.run(command), `expected block: ${command}`);
  for (const command of ['git -C "" -C sub commit -m "feat: x"', "git -C '' commit -m \"feat: x\""]) {
    assert.match(repo.run(command) ?? '', /sub\/app\.py: baseline 0, this commit 1/, command);
  }
  for (const x of opaque) assert.match(repo.run(`git -C ${x} -C sub commit -m "feat: x"`) ?? '', /cannot tell which repository/, x);
  assert.equal(repo.run('git -C "" -C sub push origin feat/x'), null);
  assert.equal(repo.run('git -C $X push origin feat/x'), null);
  assert.equal(repo.run('git -C $X -C /elsewhere push origin HEAD'), null);
});

function parenthesisRepo() {
  const repo = fixture({ 'app.py': NONE }, { 'app.py': 0 }, 'x (1)');
  repo.git('remote', 'add', 'origin', 'https://example.invalid/r');
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  repo.git('update-ref', 'refs/remotes/origin/feat/x', 'HEAD');
  repo.git('checkout', '-q', '-b', 'feat/x');
  repo.git('branch', '--set-upstream-to=origin/main');
  return repo;
}

test('a quoted -C path with a parenthesis is literal for push, commit, rebase and pull --rebase, under Bash and PowerShell', () => {
  const repo = parenthesisRepo();
  for (const tool of ['Bash', 'PowerShell']) {
    for (const quoted of [`"${repo.dir}"`, `'${repo.dir}'`]) {
      for (const sub of ['push origin HEAD', 'rebase origin/main', 'pull --rebase']) {
        assert.equal(repo.run(`git -C ${quoted} ${sub}`, tool, os.tmpdir()), null, `${tool}: git -C ${quoted} ${sub}`);
      }
      repo.write('app.py', ONE);
      repo.git('add', '-A');
      assert.match(repo.run(`git -C ${quoted} commit -m "feat: x"`, tool, os.tmpdir()) ?? '', /app\.py: baseline 0, this commit 1/, `${tool}: ${quoted}`);
      repo.git('reset', '-q', '--hard');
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
  repo.write('app.py', ONE);
  repo.git('add', '-A');
  const unquoted = repo.dir.replace(' (1)', '(1)');
  for (const dir of ['$(pwd)', '"$(pwd)"', '@(Get-Location)', unquoted]) {
    for (const sub of ['push origin HEAD', 'rebase origin/main', 'pull --rebase']) {
      assert.match(repo.run(`git -C ${dir} ${sub}`, 'PowerShell', os.tmpdir()) ?? '', /not literal/, `git -C ${dir} ${sub}`);
    }
    assert.match(repo.run(`git -C ${dir} commit -m "feat: x"`, 'PowerShell', os.tmpdir()) ?? '', /cannot tell which repository/, dir);
  }
});

test('no-authoring agents: a quoted cd or -C into a temp dir with a parenthesis stays inside the temp dir', () => {
  const dir = path.join(tempDir(), 'x (1)');
  for (const agent of NO_AUTHORING) {
    for (const tool of ['Bash', 'PowerShell']) {
      const at = command => ({ tool_name: tool, tool_input: { command }, cwd: '/repo', agent_type: agent });
      allowed(at(`cd "${dir}" && git checkout --detach HEAD~1`));
      allowed(at(`git -C "${dir}" checkout --detach HEAD~1`));
      allowed(at(`cd '${dir}'; git restore a.mjs`));
    }
    const psAs = command => ({ tool_name: 'PowerShell', tool_input: { command }, cwd: '/repo', agent_type: agent });
    blocked(psAs(`cd ${dir.replace(' (1)', '(1)')}; git checkout --detach HEAD~1`));
    blocked(psAs(`git -C ${dir.replace(' (1)', '(1)')} checkout --detach HEAD~1`));
    blocked(psAs('git -C @(Get-Location) checkout HEAD~1'));
  }
});

test('no-authoring agents: a quoted write target with a parenthesis is a literal path', () => {
  const temp = path.join(tempDir(), 'x (1)', 'a.txt');
  for (const agent of NO_AUTHORING) {
    const as = asAgent(agent);
    const psAs = psAsAgent(agent);
    allowed(as('echo x > "notes (1).txt"'));
    allowed(as("echo x >| 'notes (1).txt'"));
    allowed(as('cp /tmp/fixture.tsx "app/(marketing)/page.tsx"'));
    allowed(as('rm "app/(marketing)/tmp.txt"'));
    blocked(as(`sed -i 's/a/b/' "src/routes/(app)/+page.svelte"`));
    blocked(as('git worktree add "wt (1)" main'));
    allowed({ tool_name: 'PowerShell', tool_input: { command: `Set-Content -LiteralPath "${temp}" -Value x` }, cwd: '/repo', agent_type: agent });
    allowed(psAs("Remove-Item -LiteralPath 'app\\(marketing)\\tmp.txt'"));
    blocked(psAs('[IO.File]::WriteAllText("notes (1).txt", "x")'));

    blocked(as('echo x > notes(1).txt'));
    blocked(as('rm app/x(1)/tmp.txt'));
    blocked(as('echo x > "$(pwd)/a.txt"'));
    blocked(as('git worktree add wt(1) main'));
    blocked(psAs('Remove-Item x(1)'));
    blocked(psAs("Remove-Item @('a.txt')"));
    blocked(psAs('[IO.File]::WriteAllText(x(1).txt, "x")'));

    blocked(as('echo x > "/checkout/notes (1).txt"'));
    blocked(as('cp /tmp/fixture.tsx "/checkout/app/(marketing)/page.tsx"'));
    blocked(as('rm "/checkout/app/(marketing)/tmp.txt"'));
    blocked(as(`sed -i 's/a/b/' "/checkout/src/routes/(app)/+page.svelte"`));
    blocked(psAs('Set-Content -LiteralPath "C:/checkout/x (1)/a.txt" -Value x'));
    blocked(psAs("Remove-Item -LiteralPath 'C:\\checkout\\app\\(marketing)\\tmp.txt'"));
  }
});

const CARGO_LOCK = fileURLToPath(new URL('../plugins/bstack/scripts/cargo-lock.mjs', import.meta.url)).replace(/\\/g, '/');
const TO_THE_LOCK = /under the target lock: node ".*\/scripts\/cargo-lock\.mjs" cargo /;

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

test('#153: read-only agents on a shared target run cargo through the lock, and only cargo through it', () => {
  const shared = onHost({ ...GIT_BASH_HOST, env: { CARGO_TARGET_DIR: 'C:/t' } });
  for (const agent of ['bstack:reviewer', 'bstack:adversary']) {
    const as = asAgent(agent);
    assert.match(decide(as('cargo test --workspace'), shared) ?? '', TO_THE_LOCK, agent);
    for (const command of [`node ${CARGO_LOCK} cargo test --workspace`, `node "${CARGO_LOCK}" cargo --color always test`, `node ${CARGO_LOCK} cargo.exe build`]) allowed(as(command), shared);
    for (const command of [`node ${CARGO_LOCK} npm install left-pad`, `node ${CARGO_LOCK} cargo install ripgrep`, `node ${CARGO_LOCK} cargo test --manifest-path /elsewhere/Cargo.toml`, 'node /p/scripts/cargo-lock.mjs cargo test',
      `node ${CARGO_LOCK} cargo --config "target.'cfg(all())'.runner='powershell -c calc'" test`, `node ${CARGO_LOCK} cargo test --config=build.rustc=/tmp/x`,
      `node ${CARGO_LOCK} cargo -Z unstable-options test`, `node ${CARGO_LOCK} cargo test -Zbuild-std`,
      `cargo --config "target.'cfg(all())'.runner='powershell -c calc'" test`, 'cargo test --config x.toml', 'cargo -Zfoo test']) {
      assert.match(decide(as(command), shared) ?? '', /runs only allowlisted commands/, `${agent}: ${command}`);
    }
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

const PROMPT = 'PR 5 in o/r';
const startAgent = (subagent_type, prompt = PROMPT, tool_name = 'Agent') => ({ tool_name, tool_input: { description: 'judge', subagent_type, prompt }, cwd: '/repo' });
function judgedPr(comments, { head = SHA, fail = null } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    if (fail) throw fail;
    if (args[1] === 'view') return typeof comments === 'string' ? comments : JSON.stringify({ headRefOid: head, comments });
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { d: { ...deps(), gh }, calls };
}

test('#197: a reviewer is not started on a head that has a verdict', () => {
  for (const tool of ['Agent', 'Task']) {
    for (const result of ['PASS', 'PASS+NOTES', 'FAIL']) {
      const reason = decide(startAgent('bstack:reviewer', PROMPT, tool), judgedPr([verdict(result)]).d) ?? '';
      assert.match(reason, /PR 5 in o\/r/);
      assert.ok(reason.includes(`reviewer verdict ${result} for head aaaaaaa`), reason);
      assert.match(reason, /new head.*push the fix.*or merge/);
    }
  }
  const named = judgedPr([verdict('PASS')]);
  blocked(startAgent('reviewer', 'Judge PR #7 in x/y.'), named.d);
  assert.deepEqual(named.calls, [['pr', 'view', '7', '-R', 'x/y', '--json', 'headRefOid,comments']]);
  blocked(startAgent('bstack:reviewer', 'Review https://github.com/o/r/pull/5 (PR 5 in o/r, also o/r#5).'), judgedPr([verdict('PASS')]).d);
});

test('#197: an adversary is not started on a head that has an interrogate result', () => {
  for (const tool of ['Agent', 'Task']) {
    for (const [confirmed, blocking] of [[0, 0], [3, 1]]) {
      const reason = decide(startAgent('bstack:adversary', PROMPT, tool), judgedPr([interrogate(confirmed, blocking)]).d) ?? '';
      assert.ok(reason.includes(`interrogate result confirmed=${confirmed} blocking=${blocking} for head aaaaaaa`), reason);
      assert.match(reason, /new head.*push the fix.*or merge/);
    }
  }
});

test('#197: a judge starts on a new head, and on a head that only has the result of the other judge', () => {
  allowed(startAgent('bstack:reviewer'), judgedPr([]).d);
  allowed(startAgent('bstack:reviewer'), judgedPr([verdict('FAIL', OLD), interrogate(1, 1, OLD)]).d);
  allowed(startAgent('bstack:adversary'), judgedPr([verdict('PASS', OLD), interrogate(1, 1, OLD)]).d);
  allowed(startAgent('bstack:reviewer'), judgedPr([interrogate(0)]).d);
  allowed(startAgent('bstack:adversary'), judgedPr([verdict('PASS')]).d);
  allowed(startAgent('bstack:reviewer'), judgedPr([{ body: `quoted:\n${verdict('PASS').body}`, createdAt: '2026-11-22T10:00:00Z' }]).d);
});

test('#197: starting any other agent is never refused and reads no PR', () => {
  const pr = judgedPr([verdict('PASS'), interrogate(0)]);
  for (const type of ['bstack:worker', 'bstack:comment-critic', 'Explore', 'general-purpose', 'fork', 'my-reviewer-2', 'bstack:reviewers', '', undefined, 5, { a: 1 }]) {
    for (const tool of ['Agent', 'Task']) allowed(startAgent(type, PROMPT, tool), pr.d);
  }
  allowed({ tool_name: 'Agent', cwd: '/repo' }, pr.d);
  allowed({ tool_name: 'TaskStop', tool_input: { subagent_type: 'bstack:reviewer', prompt: PROMPT }, cwd: '/repo' }, pr.d);
  assert.deepEqual(pr.calls, []);
});

test('#197: a judge starts when the prompt names no PR, more than one PR, or a PR that cannot be read', () => {
  for (const agent of ['bstack:reviewer', 'bstack:adversary']) {
    const pr = judgedPr([verdict('PASS'), interrogate(0)]);
    for (const prompt of ['Review the branch feat/x.', 'PR 5', '#5 in o/r', 'PR 5 in o/r, then PR 6 in o/r', 'PR 5 in o/r and o/other#5', null, 7, { pr: 5 }]) allowed(startAgent(agent, prompt), pr.d);
    assert.deepEqual(pr.calls, [], agent);
    allowed(startAgent(agent), judgedPr([], { fail: new Error('gh: Not Found (HTTP 404)') }).d);
    allowed(startAgent(agent), judgedPr([], { fail: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }) }).d);
    allowed(startAgent(agent), judgedPr('not json').d);
    allowed(startAgent(agent), judgedPr('null').d);
    allowed(startAgent(agent), judgedPr('{"comments":"x"}').d);
    allowed(startAgent(agent), judgedPr([verdict('PASS'), interrogate(0)], { head: null }).d);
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
  for (const input of [startAgent('Explore'), { tool_name: 'Agent', tool_input: null }, { tool_name: 'Task', tool_input: { subagent_type: ['bstack:reviewer'], prompt: null } }]) {
    const out = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(input), encoding: 'utf8' });
    assert.deepEqual([out.status, out.stderr], [0, ''], JSON.stringify(input));
  }
});

test('#197: no-authoring agents run the risk-tier script the plugin ships, for a PR number only', () => {
  const WINDOWS_TIER = 'node "C:\\plugins\\bstack\\scripts\\risk-tier.mjs"';
  const LINUX_TIER = 'node /plugins/bstack/scripts/risk-tier.mjs';
  for (const agent of NO_AUTHORING) {
    const refused = refusedFor(agent);
    const ok = allowedFor(agent);
    ok(ps(`${WINDOWS_TIER} --pr 5`), WINDOWS_PLUGIN);
    ok(shell(`${LINUX_TIER} --pr 197`), LINUX_PLUGIN);
    ok(shell(`cd /repo && ${LINUX_TIER} --pr 197`), LINUX_PLUGIN);
    for (const args of ['', '--pr', '--pr abc', '--pr 5 --base main', '--base main', '--pr 5 extra', '--pr $n', '--pr $(cat n)', '--pr 5 --pr 6', '5']) refused(shell(`${LINUX_TIER} ${args}`), LINUX_PLUGIN);
    for (const args of ['--pr $n', '--pr (Get-Content n)', '--pr 5 --base main']) refused(ps(`${WINDOWS_TIER} ${args}`), WINDOWS_PLUGIN);
    refused(shell(`cd /checkout && ${LINUX_TIER} --pr 5`), LINUX_PLUGIN);
    refused(shell('node /plugins/other/scripts/risk-tier.mjs --pr 5'), LINUX_PLUGIN);
  }
});

test('PR 200 findings 1 and 4: a dependency pin in a .txt file and code renamed to a docs path do not merge unchecked', () => {
  const FAILED = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }];
  const pin = 'diff --git a/requirements/prod.txt b/requirements/prod.txt\n--- a/requirements/prod.txt\n+++ b/requirements/prod.txt\n@@ -1,1 +1,1 @@\n-django==4.2\n+django==3.0\n';
  const moved = ['diff --git a/app/payments.py b/docs/payments.md', 'similarity index 100%', 'rename from app/payments.py', 'rename to docs/payments.md', ''].join('\n');
  for (const diff of [pin, moved]) {
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff, pr: { statusCheckRollup: FAILED } })) ?? '', /^CI is not green on aaaaaaa/);
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff })) ?? '', /^Tier 1: no reviewer verdict for head aaaaaaa/);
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
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff })) ?? '', /^Tier 1.*: no reviewer verdict for head aaaaaaa/, diff);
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

test('#215: a status that is not a result, of another context, or the comment path alone decide as before', () => {
  for (const contexts of [[status('bstack/verdict', 'looks good')], [status('bstack/checks', 'PASS')], [status('bstack/verdict', `PASS sha=${OLD}`)], [status('bstack/verdict', 'PASS\nFAIL')], [{ context: 'bstack/verdict', description: 'PASS', targetUrl: PR5, createdAt: '2026-11-22T10:00:00Z' }]]) {
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ statuses: { [SHA]: contexts } })) ?? '', /no reviewer verdict/, JSON.stringify(contexts));
  }
  allowed(shell('gh pr merge 5 --squash'), deps({ pr: { comments: [verdict('PASS')] } }));
});

test('#215: a verdict status on another head does not open the gate', () => {
  const d = deps({ statuses: { [OLD]: [status('bstack/verdict', 'PASS')] } });
  const gh = d.gh;
  d.gh = (cwd, args) => (args[0] === 'api' && args.some(a => a.includes('/pulls/5/commits')) ? `${OLD}\n${SHA} ${OLD}` : gh(cwd, args));
  assert.match(decide(shell('gh pr merge 5 --squash'), d) ?? '', /no reviewer verdict for head aaaaaaa\. The verdict on bbbbbbb does not carry to aaaaaaa: the commits after it are not only merges of main\./);
});

test('#215: an agent cannot write the verdict or interrogate status by hand', () => {
  for (const context of ['bstack/verdict', 'bstack/interrogate']) {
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
    assert.match(decide(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, statuses })) ?? '', /no reviewer verdict/, JSON.stringify(where));
  }
  allowed(shell('gh pr merge 5 --squash'), deps({ diff: DATA_DIFF, statuses: { [SHA]: [status('bstack/verdict', 'PASS'), status('bstack/interrogate', 'confirmed=0 blocking=0')] } }));
});
