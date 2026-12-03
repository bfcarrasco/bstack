import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checks } from '../plugins/bstack/scripts/checks.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/checks.mjs', import.meta.url));
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const PR = { number: 12, url: 'https://github.com/acme/widgets/pull/12', title: 'feat(api): add items', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN' };

function world({ file = 'npm run lint\nnpm test\n', pr = PR, head = HEAD, tree = '', failing = [], dirtiedBy = null, mergeBase = BASE, postError = null } = {}) {
  const seen = { run: [], gh: [], log: [], read: [] };
  const deps = {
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

test('a head that differs from the PR head posts nothing and says why', () => {
  const w = world({ head: 'c'.repeat(40), failing: ['npm test'] });
  assert.equal(checks([], w.deps), 1);
  assert.equal(w.seen.run.length, 2);
  assert.deepEqual(w.posts(), []);
  assert.equal(w.notPosted().length, 1);
  assert.match(w.notPosted()[0], /head .* differs from the PR head/);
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

test('a status GitHub refuses is a setup error with its message', () => {
  const w = world({ postError: 'HTTP 403: Resource not accessible' });
  assert.equal(checks([], w.deps), 2);
  assert.match(w.seen.log.join('\n'), /HTTP 403: Resource not accessible/);
});

test('the CLI runs every command in a real repo and reports why nothing was posted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-checks-'));
  try {
    const repo = path.join(dir, 'repo');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(path.join(repo, '.github'), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "no pull requests found" >&2\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'gh.cmd'), '@echo no pull requests found 1>&2\r\n@exit /b 1\r\n');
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
