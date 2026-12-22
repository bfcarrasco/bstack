import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checks, realDeps } from '../plugins/bstack/scripts/checks.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/checks.mjs', import.meta.url));
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const PR = { number: 12, url: 'https://github.com/acme/widgets/pull/12', title: 'feat(api): add items', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN' };

function world({ file = 'npm run lint\nnpm test\n', pr = PR, head = HEAD, tree = '', failing = [], dirtiedBy = null, mergeBase = BASE, postError = null } = {}) {
  const seen = { run: [], gh: [], log: [], read: [], sleep: [] };
  const deps = {
    sleep: ms => seen.sleep.push(ms),
    env: { PATH: '/bin', BSTACK_PR: 'stale', BSTACK_BASE_SHA: 'stale' },
    readFile: p => {
      seen.read.push(p);
      if (file === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return file;
    },
    git: args => {
      const call = args.join(' ');
      if (call === 'rev-parse --show-toplevel') return '/repo\n';
      if (call === 'rev-parse HEAD') return `${head}\n`;
      if (call === 'status --porcelain') return tree;
      if (call === `merge-base HEAD origin/${pr?.baseRefName}`) {
        if (!mergeBase) throw new Error('fatal: Not a valid object name');
        return `${mergeBase}\n`;
      }
      throw new Error(`unexpected git ${call}`);
    },
    gh: args => {
      seen.gh.push(args);
      if (args[0] === 'pr') {
        if (!pr) throw new Error('no pull requests found for branch "x"');
        return JSON.stringify(pr);
      }
      if (/\/contents\/\.github\/comment-baseline\.json\?ref=/.test(args.at(-1) ?? '')) throw new Error('gh: Not Found (HTTP 404)');
      if (postError) throw new Error(postError);
      return '{}';
    },
    run: (command, opts) => {
      seen.run.push({ command, ...opts });
      if (command === dirtiedBy) tree = ' M generated.txt\n';
      return failing.includes(command) ? 1 : 0;
    },
    log: line => seen.log.push(line),
  };
  const posts = () => seen.gh.filter(a => a[0] === 'api' && /\/statuses\//.test(a[1]));
  const field = (post, name) => post.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  const notPosted = () => seen.log.filter(l => l.startsWith('not posted: '));
  return { deps, seen, posts, field, notPosted };
}

test('all commands passing posts success on the PR head', () => {
  const w = world();
  assert.equal(checks([], w.deps), 0);
  assert.deepEqual(w.seen.run.map(r => r.command), ['npm run lint', 'npm test']);
  assert.equal(w.seen.run[0].cwd, '/repo');
  assert.equal(w.posts().length, 1);
  const [post] = w.posts();
  assert.equal(post[1], `repos/acme/widgets/statuses/${HEAD}`);
  assert.equal(w.field(post, 'state'), 'success');
  assert.equal(w.field(post, 'context'), 'bstack/checks');
  assert.match(w.field(post, 'description'), /2 commands passed/);
  assert.deepEqual(w.notPosted(), []);
});

test('a failing command posts failure naming it and the later commands still run', () => {
  const w = world({ file: 'npm run lint\nnpm test\nnpm run types\n', failing: ['npm run lint'] });
  assert.equal(checks([], w.deps), 1);
  assert.deepEqual(w.seen.run.map(r => r.command), ['npm run lint', 'npm test', 'npm run types']);
  const [post] = w.posts();
  assert.equal(w.field(post, 'state'), 'failure');
  assert.match(w.field(post, 'description'), /npm run lint/);
});

test('a dirty tree runs the commands, posts nothing and says why', () => {
  const w = world({ tree: '?? scratch.txt\n' });
  assert.equal(checks([], w.deps), 0);
  assert.equal(w.seen.run.length, 2);
  assert.deepEqual(w.posts(), []);
  assert.deepEqual(w.notPosted(), ['not posted: uncommitted or untracked changes']);
});

test('#588: a local head the PR never had posts nothing and exits 2 after reading the PR head again for a bounded wait', () => {
  const w = world({ head: 'c'.repeat(40), failing: ['npm test'] });
  assert.equal(checks([], w.deps), 2);
  assert.equal(w.seen.run.length, 2);
  assert.deepEqual(w.posts(), []);
  assert.equal(w.notPosted().length, 1);
  assert.match(w.notPosted()[0], /^not posted: head differs from the PR head: ccccccc here, aaaaaaa on #12 after 30 s/);
  assert.deepEqual(w.seen.sleep, Array(10).fill(3000));
});

test('#588: a PR head the API shows late gets the status of the run that already checked it, without running again', () => {
  const NEW = 'c'.repeat(40);
  const w = world({ head: NEW });
  let prReads = 0;
  w.deps.gh = (gh => args => (args[0] === 'pr' ? JSON.stringify({ ...PR, headRefOid: ++prReads <= 4 ? HEAD : NEW }) : gh(args)))(w.deps.gh);
  assert.equal(checks([], w.deps), 0);
  assert.equal(w.seen.run.length, 2);
  assert.equal(w.seen.sleep.length, 3);
  assert.deepEqual(w.notPosted(), []);
  assert.equal(w.posts().length, 1);
  assert.equal(w.posts()[0][1], `repos/acme/widgets/statuses/${NEW}`);
  assert.equal(w.field(w.posts()[0], 'state'), 'success');
});

test('#588: a PR head that stays old for the whole wait exits non-zero with the reason, and a failing run still says it failed', () => {
  const w = world({ head: 'c'.repeat(40), failing: ['npm run lint'] });
  assert.notEqual(checks([], w.deps), 0);
  assert.deepEqual(w.posts(), []);
  assert.match(w.seen.log.join('\n'), /^bstack\/checks: 1 of 2 failed: npm run lint$/m);
  assert.match(w.notPosted()[0], /^not posted: head differs from the PR head/);
});

test('#588: a dirty tree is not waited on', () => {
  const w = world({ head: 'c'.repeat(40), tree: '?? scratch.txt\n' });
  checks([], w.deps);
  assert.deepEqual(w.seen.sleep, []);
  assert.deepEqual(w.posts(), []);
});

test('no PR posts nothing, says why and leaves the PR variables unset', () => {
  const w = world({ pr: null });
  assert.equal(checks([], w.deps), 0);
  assert.equal(w.seen.run.length, 2);
  assert.deepEqual(w.posts(), []);
  assert.match(w.notPosted()[0], /^not posted: no PR/);
  const { env } = w.seen.run[0];
  assert.equal(env.PATH, '/bin');
  for (const name of ['BSTACK_PR', 'BSTACK_PR_TITLE', 'BSTACK_HEAD_SHA', 'BSTACK_BASE_SHA']) assert.equal(name in env, false, name);
});

test('a PR that is not open posts nothing', () => {
  const w = world({ pr: { ...PR, state: 'MERGED' } });
  assert.equal(checks([], w.deps), 0);
  assert.deepEqual(w.posts(), []);
  assert.match(w.notPosted()[0], /^not posted: no open PR/);
});

test('a command that dirties the tree posts nothing and says why', () => {
  const w = world({ dirtiedBy: 'npm run lint' });
  assert.equal(checks([], w.deps), 0);
  assert.deepEqual(w.posts(), []);
  assert.deepEqual(w.notPosted(), ['not posted: a check changed the tree']);
});

test('#595: a result is for the head the checks began on, so a commit made meanwhile gets none', () => {
  const w = world();
  const { git, run } = w.deps;
  let moved = false;
  w.deps.git = args => (moved && args.join(' ') === 'rev-parse HEAD' ? `${'c'.repeat(40)}\n` : git(args));
  w.deps.run = (...args) => { moved = true; return run(...args); };
  w.deps.gh = (gh => args => (args[0] === 'pr' && moved ? JSON.stringify({ ...PR, headRefOid: 'c'.repeat(40) }) : gh(args)))(w.deps.gh);
  assert.equal(checks([], w.deps), 0);
  assert.deepEqual(w.posts(), []);
  assert.match(w.notPosted()[0], /the checks ran on aaaaaaa, and the head is ccccccc now/);
});

test('a missing checks file is a setup error and nothing runs', () => {
  const w = world({ file: null });
  assert.equal(checks([], w.deps), 2);
  assert.deepEqual(w.seen.run, []);
  assert.deepEqual(w.posts(), []);
  assert.match(w.seen.log.join('\n'), /\.github\/bstack-checks\.txt.*commands that gate a PR/s);
  assert.equal(w.seen.read[0].replace(/\\/g, '/'), '/repo/.github/bstack-checks.txt');
});

test('a checks file without commands is a setup error and nothing runs', () => {
  const w = world({ file: '# nothing yet\n\n   \n' });
  assert.equal(checks([], w.deps), 2);
  assert.deepEqual(w.seen.run, []);
  assert.deepEqual(w.posts(), []);
});

test('comment lines, blank lines and CRLF are ignored', () => {
  const w = world({ file: '# format\r\n\r\n  npm run lint  \r\n   # indented comment\r\nnpm test # with a trailing word\r\n' });
  assert.equal(checks([], w.deps), 0);
  assert.deepEqual(w.seen.run.map(r => r.command), ['npm run lint', 'npm test # with a trailing word']);
});

test('the PR variables reach every command', () => {
  const w = world();
  checks([], w.deps);
  assert.equal(w.seen.run.length, 2);
  for (const { env } of w.seen.run) {
    assert.equal(env.BSTACK_PR, '12');
    assert.equal(env.BSTACK_PR_TITLE, 'feat(api): add items');
    assert.equal(env.BSTACK_HEAD_SHA, HEAD);
    assert.equal(env.BSTACK_BASE_SHA, BASE);
    assert.equal(env.PATH, '/bin');
  }
});

test('BSTACK_BASE_SHA is unset when the merge base cannot be found', () => {
  const w = world({ mergeBase: null });
  assert.equal(checks([], w.deps), 0);
  assert.equal('BSTACK_BASE_SHA' in w.seen.run[0].env, false);
  assert.equal(w.seen.run[0].env.BSTACK_PR, '12');
  assert.equal(w.posts().length, 1);
});

test('the description is capped at 140 characters', () => {
  const long = `node tools/lint.mjs ${'--rule very-long-rule-name '.repeat(12)}`.trim();
  const w = world({ file: `${long}\n`, failing: [long] });
  assert.equal(checks([], w.deps), 1);
  const description = w.field(w.posts()[0], 'description');
  assert.equal(description.length, 140);
  assert.match(description, /node tools\/lint\.mjs/);
});

test('--pr and -R are passed to gh', () => {
  const w = world();
  assert.equal(checks(['--pr', '12', '-R', 'acme/widgets'], w.deps), 0);
  assert.deepEqual(w.seen.gh[0].slice(0, 5), ['pr', 'view', '12', '-R', 'acme/widgets']);
  assert.equal(w.posts().length, 1);
});

test('an unknown option is a setup error and nothing runs', () => {
  for (const argv of [['--force'], ['--pr'], ['--pr', 'abc'], ['-R'], ['12']]) {
    const w = world();
    assert.equal(checks(argv, w.deps), 2, argv.join(' '));
    assert.deepEqual(w.seen.run, []);
    assert.deepEqual(w.seen.gh, []);
  }
});

test('#450: a repeated --pr or -R is a usage error that names the flag, and a repeated --full is not', () => {
  for (const [flag, first, second] of [['--pr', '12', '13'], ['-R', 'acme/widgets', 'acme/gadgets']]) {
    const w = world();
    assert.equal(checks([flag, first, '--full', flag, second], w.deps), 2, flag);
    assert.ok(w.seen.log.join('\n').startsWith(`${flag} is repeated\nusage: checks.mjs `), w.seen.log.join('\n'));
    assert.deepEqual(w.seen.run, []);
    assert.deepEqual(w.seen.gh, []);
  }
  assert.equal(checks(['--full', '--pr', '12', '--full'], world().deps), 0);
});

test('a status GitHub refuses is a setup error with its message', () => {
  const w = world({ postError: 'HTTP 403: Resource not accessible' });
  assert.equal(checks([], w.deps), 2);
  assert.match(w.seen.log.join('\n'), /HTTP 403: Resource not accessible/);
});

test('the CLI runs every command in a real repo and reports why nothing was posted', () => {
  const dir = tempFolder('bstack-checks-');
  try {
    const repo = path.join(dir, 'repo');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(path.join(repo, '.github'), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "no pull requests found" >&2\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(repo, '.github', 'bstack-checks.txt'), [
      '# the gate',
      'node -e "console.log(\'first ran\'); process.exit(1)"',
      '',
      'node -e "console.log(\'second ran in\', require(\'fs\').existsSync(\'.github/bstack-checks.txt\') ? \'the root\' : process.cwd())"',
    ].join('\n'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const sub = path.join(repo, '.github');
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const out = spawnSync(process.execPath, [SCRIPT], { cwd: sub, env, encoding: 'utf8' });
    assert.equal(out.status, 1, out.stdout + out.stderr);
    assert.match(out.stdout, /first ran/);
    assert.match(out.stdout, /second ran in the root/);
    assert.match(out.stdout, /^not posted: no PR/m);
    fs.unlinkSync(path.join(repo, '.github', 'bstack-checks.txt'));
    const missing = spawnSync(process.execPath, [SCRIPT], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(missing.status, 2, missing.stdout + missing.stderr);
    assert.match(missing.stdout + missing.stderr, /bstack-checks\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a cargo command runs under the target lock, any other command as written', async () => {
  const { underTargetLock } = await import('../plugins/bstack/scripts/checks.mjs');
  assert.match(underTargetLock('cargo test --workspace'), /cargo-lock\.mjs" cargo test --workspace$/);
  assert.equal(underTargetLock('npm test'), 'npm test');
});

test('#708: after a failed command the worktree stays on its branch and commit, also when the run is killed, and the failure is only named', () => {
  for (const killedInRun of [0, 1, 2]) {
    const dir = tempFolder('bstack-checks-head-');
    try {
      const repo = path.join(dir, 'repo');
      const seen = path.join(dir, 'seen');
      const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
      fs.mkdirSync(path.join(repo, '.github'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.github', 'bstack-checks.txt'), 'node check.mjs\n');
      fs.writeFileSync(path.join(repo, 'check.mjs'), `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(seen)}, fs.readFileSync('.git/HEAD'));
if (fs.readFileSync(${JSON.stringify(seen)}, 'utf8').trim().split('\\n').length === ${killedInRun}) process.kill(Number(process.env.RUNNER), 'SIGKILL');
process.exit(1);
`);
      git('init', '-q', '-b', 'main');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('checkout', '-q', '-b', 'feature');
      git('commit', '-q', '--allow-empty', '-m', 'change');
      const head = git('rev-parse', 'HEAD').trim();
      const runner = path.join(dir, 'runner.mjs');
      fs.writeFileSync(runner, `import { checks, realDeps } from ${JSON.stringify(new URL('../plugins/bstack/scripts/checks.mjs', import.meta.url).href)};
const gh = args => {
  if (args[0] === 'pr') return ${JSON.stringify(JSON.stringify({ ...PR, headRefOid: head }))};
  if (/contents/.test(args.at(-1))) throw new Error('gh: Not Found (HTTP 404)');
  if (/statuses/.test(args[1])) console.log(args.join(' '));
  return 'acme/widgets';
};
process.exitCode = checks([], { ...realDeps(), gh, env: { ...process.env, RUNNER: String(process.pid) } });
`);
      const { stdout, stderr, status } = spawnSync(process.execPath, [runner], { cwd: repo, encoding: 'utf8' });
      assert.equal(fs.readFileSync(seen, 'utf8'), 'ref: refs/heads/feature\n', `run ${killedInRun}: the command ran once, on the branch\n${stdout}${stderr}`);
      assert.deepEqual([git('symbolic-ref', '--short', 'HEAD').trim(), git('rev-parse', 'HEAD').trim(), git('status', '--porcelain')], ['feature', head, '']);
      if (killedInRun === 1) { assert.notEqual(status, 1); continue; }
      assert.equal(status, 1, stdout + stderr);
      assert.match(stdout, /^FAILED \(exit 1\): node check\.mjs$/m);
      assert.match(stdout, /state=failure .*description=1 of 1 failed: node check\.mjs$/m);
      assert.doesNotMatch(stdout, /BASE BROKEN|broke it/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// #421: a fixture repo whose origin has a main and a PR branch, and a check that fails when bad.txt exists or
// the ignored deps/ (installed dependencies, as node_modules) is missing.
function baseFixture({ badOnBase, newCheck = false }) {
  const dir = tempFolder('bstack-checks-base-');
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  fs.mkdirSync(repo);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(repo, '.github'));
  fs.writeFileSync(path.join(repo, '.github', 'bstack-checks.txt'), 'node check.mjs\nnode -e "process.exit(0)"\n');
  fs.writeFileSync(path.join(repo, 'check.mjs'), "import fs from 'node:fs';\nif (!fs.existsSync('deps/ok')) { console.log('deps missing'); process.exit(2); }\nif (fs.existsSync('bad.txt')) { console.log('bad.txt is here'); process.exit(1); }\n");
  fs.writeFileSync(path.join(repo, '.gitignore'), 'deps/\n');
  fs.mkdirSync(path.join(repo, 'deps'));
  fs.writeFileSync(path.join(repo, 'deps', 'ok'), '');
  if (badOnBase) fs.writeFileSync(path.join(repo, 'bad.txt'), 'broken on main\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(repo, 'bad.txt'), 'broken by the change\n');
  if (newCheck) fs.appendFileSync(path.join(repo, '.github', 'bstack-checks.txt'), 'node -e "process.exit(3)"\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'change');
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  const base = git(repo, 'rev-parse', 'origin/main').trim();
  const pr = { number: 7, url: 'https://github.com/acme/widgets/pull/7', title: 'feat: change', headRefOid: head, baseRefName: 'main', state: 'OPEN' };
  const posts = [];
  const log = [];
  const gh = args => {
    if (args[0] === 'pr') return JSON.stringify(pr);
    if (/\/statuses\//.test(args[1] ?? '')) { posts.push(args); return '{}'; }
    if (/\/contents\//.test(args.at(-1) ?? '')) throw new Error('gh: Not Found (HTTP 404)');
    return 'acme/widgets\n';
  };
  const runOut = [];
  const run = (command, { cwd, env }) => {
    const out = spawnSync(command, { shell: true, cwd, env, encoding: 'utf8' });
    runOut.push({ command, cwd, env, stdout: out.stdout, at: git(cwd, 'rev-parse', 'HEAD').trim() });
    return out.status ?? 1;
  };
  const backOnBranch = () => git(repo, 'symbolic-ref', '--short', 'HEAD').trim() === 'feature' && git(repo, 'status', '--porcelain') === '';
  const description = () => posts[0]?.find(a => a.startsWith('description='))?.slice('description='.length);
  const deps = { ...realDeps(), gh, run, log: line => log.push(line) };
  const onBaseTip = r => r.at === base;
  return { dir, repo, base, deps, log, posts, runOut, onBaseTip, backOnBranch, description, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('#421: a check that fails only on the head is the change\'s, and the output names the base commit, with the ignored deps in place on the base too', () => {
  const f = baseFixture({ badOnBase: false });
  const cwd = process.cwd();
  try {
    process.chdir(f.repo);
    assert.equal(checks([], f.deps), 1);
    const out = f.log.join('\n');
    assert.match(out, new RegExp(`^CHANGE: node check\\.mjs passes on main ${f.base}, so this change broke it\\.$`, 'm'));
    assert.doesNotMatch(out, /BASE BROKEN/);
    assert.deepEqual(f.runOut.filter(f.onBaseTip).map(r => r.command), ['node check.mjs'], 'only the failed command runs again');
    assert.equal(f.description(), '1 of 2 failed: node check.mjs');
    assert.ok(f.backOnBranch(), 'the checkout is back on the PR branch with a clean tree');
  } finally {
    process.chdir(cwd);
    f.cleanup();
  }
});

test('#421: a check that fails on the head and on the base tip is the base\'s, named with its commit', () => {
  const f = baseFixture({ badOnBase: true });
  const cwd = process.cwd();
  try {
    process.chdir(f.repo);
    assert.equal(checks([], f.deps), 1);
    const out = f.log.join('\n');
    assert.match(out, new RegExp(`^BASE BROKEN: node check\\.mjs fails on main ${f.base} too, so the base broke it, not this change\\.`, 'm'));
    assert.doesNotMatch(out, /^CHANGE:/m);
    const again = f.runOut.find(f.onBaseTip);
    assert.match(again.stdout, /bad\.txt is here/);
    for (const name of ['BSTACK_PR', 'BSTACK_PR_TITLE', 'BSTACK_HEAD_SHA', 'BSTACK_BASE_SHA']) assert.equal(name in again.env, false, name);
    assert.equal(f.description(), `1 of 2 failed: node check.mjs; 1 of 1 fails on main ${f.base.slice(0, 7)} too`);
    assert.match(f.posts[0].join(' '), /state=failure/, 'a broken base still fails the head');
    assert.ok(f.backOnBranch(), 'the checkout is back on the PR branch with a clean tree');
  } finally {
    process.chdir(cwd);
    f.cleanup();
  }
});

test('#421: the base note keeps the description at 140 characters', async () => {
  const { withBaseNote } = await import('../plugins/bstack/scripts/checks.mjs');
  const text = withBaseNote('x'.repeat(140), { base: 'main', tip: 'c'.repeat(40), failing: ['a', 'b'], failed: 3 });
  assert.equal(text.length, 140);
  assert.match(text, /; 2 of 3 fail on main ccccccc too$/);
});

test('#421: a failing check the change adds is the change\'s and never runs on the base', () => {
  const f = baseFixture({ badOnBase: true, newCheck: true });
  const cwd = process.cwd();
  try {
    process.chdir(f.repo);
    assert.equal(checks([], f.deps), 1);
    const out = f.log.join('\n');
    assert.match(out, new RegExp(`^CHANGE: node -e "process\\.exit\\(3\\)" is no check on main ${f.base}, so this change brought it and its failure\\.$`, 'm'));
    assert.match(out, /^BASE BROKEN: node check\.mjs fails on main/m);
    assert.deepEqual(f.runOut.filter(f.onBaseTip).map(r => r.command), ['node check.mjs']);
    assert.equal(f.description(), `2 of 3 failed: node check.mjs; 1 of 2 fails on main ${f.base.slice(0, 7)} too`);
  } finally {
    process.chdir(cwd);
    f.cleanup();
  }
});
