import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checks } from '../plugins/bstack/scripts/checks.mjs';
import { commentRatchet } from '../plugins/bstack/scripts/lib/ratchet.mjs';

const ONE = 'def total(xs):\n    # sum the list\n    return sum(xs)\n';
const TWO = 'def total(xs):\n    # sum the list\n    # and return it\n    return sum(xs)\n';
const THREE = 'def total(xs):\n    # sum the list\n    # and return it\n    # quickly\n    return sum(xs)\n';
const NONE = 'def total(xs):\n    return sum(xs)\n';
const BASELINE = '.github/comment-baseline.json';

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function pr(files, baseline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-ratchet-test-'));
  tempDirs.push(dir);
  const git = (args, { input, buffer } = {}) => execFileSync('git', ['-C', dir, ...args], {
    encoding: buffer ? undefined : 'utf8', input, maxBuffer: 256 << 20, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = message => { git(['add', '-A']); git(['commit', '-qm', message]); return git(['rev-parse', 'HEAD']).trim(); };
  git(['init', '-q', '-b', 'main']);
  for (const [key, value] of [['user.name', 'test'], ['user.email', 'test@example.com'], ['core.autocrlf', 'false']]) git(['config', key, value]);
  for (const [file, text] of Object.entries(files)) write(file, text);
  if (baseline) write(BASELINE, `${JSON.stringify({ files: baseline }, null, 2)}\n`);
  const base = commit('init');
  git(['update-ref', 'refs/remotes/origin/main', base]);
  git(['checkout', '-qb', 'feat/x']);
  return { dir, git, write, base, commit, ratchet: head => commentRatchet(base, head, git) };
}

function checksRun(repo, head, { file = 'npm test\n', pr = true, baseRefOid } = {}) {
  const log = [];
  const posts = [];
  const code = checks([], {
    git: (args, opts) => repo.git(args, opts),
    gh: args => {
      if (args[0] === 'pr') {
        if (!pr) throw new Error('no pull requests found for branch "feat/x"');
        return JSON.stringify({ number: 7, url: 'https://github.com/acme/widgets/pull/7', title: 'feat: x', headRefOid: head, baseRefName: 'main', baseRefOid, state: 'OPEN' });
      }
      posts.push(args);
      return '{}';
    },
    run: () => 0,
    readFile: () => {
      if (file === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return file;
    },
    env: {},
    log: line => log.push(line),
  });
  const field = name => posts[0]?.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { code, log: log.join('\n'), state: field('state'), description: field('description') };
}

test('#218: the checks run fails a PR that adds comment lines over the baseline, with the ratchet message', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  const head = repo.commit('feat: total');
  const run = checksRun(repo, head);
  assert.equal(run.code, 1);
  assert.equal(run.state, 'failure');
  assert.match(run.description, /1 of 2 failed: comment baseline/);
  assert.match(run.log, /This commit adds comment lines over \.github\/comment-baseline\.json:\n {2}app\.py: baseline 1, this commit 2\n/);
  assert.match(run.log, /rename or extract/);
  assert.match(run.log, /test, type or runtime check/);
  assert.match(run.log, /external: with proof/);
  assert.match(run.log, /comments\.mjs" baseline/);
});

test('#218: the checks run passes a PR that stays inside the baseline, and a repo without a baseline file is unaffected', () => {
  const inside = pr({ 'app.py': TWO, 'b.py': ONE }, { 'app.py': 2, 'b.py': 1 });
  inside.write('app.py', ONE);
  inside.write('b.py', `${ONE}x = 1\n`);
  const run = checksRun(inside, inside.commit('refactor: fewer comments'));
  assert.deepEqual([run.code, run.state, run.description], [0, 'success', '2 commands passed']);

  const plain = pr({ 'app.py': ONE });
  plain.write('app.py', TWO);
  plain.write('new.js', '// hello\n');
  const head = plain.commit('feat: x');
  assert.equal(plain.ratchet(head), null);
  assert.deepEqual([checksRun(plain, head).code, checksRun(plain, head).state], [0, 'success']);
});

test('comment ratchet: a new file with comments and no baseline entry is refused', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('src/new.js', 'export const a = 1; // the answer\n');
  assert.match(repo.ratchet(repo.commit('feat: new')) ?? '', /src\/new\.js: baseline 0, this commit 1/);
  repo.write('src/new.js', 'export const a = 1;\n');
  assert.equal(repo.ratchet(repo.commit('fix: no comment')), null);
});

test('comment ratchet: a rename keeps its count, and a baseline raised in the PR is honoured', () => {
  const repo = pr({ 'app.py': TWO }, { 'app.py': 2 });
  repo.git(['mv', 'app.py', 'lib.py']);
  assert.equal(repo.ratchet(repo.commit('refactor: rename')), null);
  repo.write('lib.py', THREE);
  repo.write(BASELINE, `${JSON.stringify({ files: { 'lib.py': 3 } })}\n`);
  assert.equal(repo.ratchet(repo.commit('feat: external note')), null);
});

test('comment ratchet: a file already over its baseline may change but not grow', () => {
  const repo = pr({ 'app.py': TWO }, { 'app.py': 1 });
  repo.write('app.py', `${TWO}x = 1\n`);
  assert.equal(repo.ratchet(repo.commit('feat: code')), null);
  repo.write('app.py', THREE);
  assert.match(repo.ratchet(repo.commit('feat: more')) ?? '', /app\.py: baseline 1, this commit 3 \(2 before it\)/);
});

test('comment ratchet: comments that main added after the PR branched do not count against the PR', () => {
  const repo = pr({ 'app.py': ONE, 'b.py': NONE }, { 'app.py': 1, 'b.py': 0 });
  repo.write('b.py', `${NONE}y = 2\n`);
  const head = repo.commit('feat: b');
  repo.git(['checkout', '-q', 'main']);
  repo.write('app.py', TWO);
  repo.git(['update-ref', 'refs/remotes/origin/main', repo.commit('chore: on main')]);
  repo.git(['checkout', '-q', 'feat/x']);
  assert.equal(checksRun(repo, head).code, 0);
});

test('comment ratchet: an unreadable baseline fails closed', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write(BASELINE, '{ not json');
  assert.match(repo.ratchet(repo.commit('chore: break it')) ?? '', /comment-baseline\.json is not valid .*comments\.mjs" baseline/);
});

function ratchetWork(n) {
  const files = {};
  for (let k = 0; k < n; k++) files[`src/m${k}.py`] = ONE;
  const repo = pr(files, Object.fromEntries(Object.keys(files).map(f => [f, 1])));
  for (let k = 0; k < n; k++) repo.write(`src/m${k}.py`, k % 2 ? `${ONE}x = ${k}\n` : TWO);
  const head = repo.commit('feat: many');
  let calls = 0;
  const reason = commentRatchet(repo.base, head, (args, opts) => { calls++; return repo.git(args, opts); });
  return { reason, calls };
}

test('comment ratchet: the work per PR does not grow with the number of changed files', t => {
  const few = ratchetWork(40);
  const many = ratchetWork(400);
  t.diagnostic(`git calls for 40 files ${few.calls}, for 400 files ${many.calls}`);
  assert.equal(many.reason.match(/: baseline 1, this commit 2/g).length, 200);
  assert.match(many.reason, /src\/m398\.py: baseline 1, this commit 2/);
  assert.doesNotMatch(many.reason, /m399/);
  assert.equal(many.calls, few.calls, 'git calls must be batched, not made per changed file');
});

test('#218 round 1: a repo with a baseline and no checks file still runs the ratchet and posts bstack/checks', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', `${ONE}x = 1\n`);
  const clean = checksRun(repo, repo.commit('feat: code'), { file: null });
  assert.deepEqual([clean.code, clean.state], [0, 'success']);
  repo.write('app.py', TWO);
  const over = checksRun(repo, repo.commit('feat: total'), { file: null });
  assert.deepEqual([over.code, over.state], [1, 'failure']);
  assert.match(over.log, /app\.py: baseline 1, this commit 2/);
});

test('#218 round 1: a base commit the clone does not have fails closed, naming the fetch', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  const run = checksRun(repo, repo.commit('feat: total'), { baseRefOid: 'f'.repeat(40) });
  assert.deepEqual([run.code, run.state], [1, 'failure']);
  assert.match(run.log, /git fetch origin main/);
});

test('#218 round 1: the PR base sha is used over a stale local origin ref', () => {
  const repo = pr({ 'app.py': ONE, 'b.py': NONE }, { 'app.py': 1, 'b.py': 0 });
  repo.git(['checkout', '-q', 'main']);
  repo.write('b.py', '# moved on\nx = 1\n');
  const moved = repo.commit('chore: main moves on');
  repo.git(['checkout', '-q', 'feat/x']);
  repo.git(['merge', '-q', '--no-edit', 'main']);
  repo.write('app.py', `${ONE}y = 2\n`);
  const head = repo.commit('feat: code');
  assert.equal(checksRun(repo, head).code, 1, 'the stale origin/main counts the merged-in comment against the PR');
  assert.deepEqual([checksRun(repo, head, { baseRefOid: moved }).code, checksRun(repo, head, { baseRefOid: moved }).state], [0, 'success']);
});

test('#218 round 1: before a PR exists the comment check says it was not run, not that it passed', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  const run = checksRun(repo, repo.commit('feat: total'), { pr: false });
  assert.match(run.log, /comment baseline \.github\/comment-baseline\.json: not run, it needs the PR's base/);
  assert.equal(run.state, undefined);
});

test('#218 round 1: a file renamed in one commit and rewritten in a later one keeps its baseline; a real increase still fails', () => {
  const body = 'def total(xs):\n    # sum the list\n    return sum(xs)\n\n\ndef mean(xs):\n    # average\n    return total(xs) / len(xs)\n';
  const repo = pr({ 'app.py': body }, { 'app.py': 2 });
  repo.git(['mv', 'app.py', 'lib.py']);
  repo.commit('refactor: rename');
  repo.write('lib.py', 'import math\n\n\ndef everything(xs):\n    # one comment\n    return math.fsum(xs), max(xs), min(xs), sorted(xs)\n\n\nclass Box:\n    # another\n    pass\n');
  assert.equal(repo.ratchet(repo.commit('refactor: rewrite')), null);
  repo.write('lib.py', 'import math\n\n\ndef everything(xs):\n    # one comment\n    # and one more\n    return math.fsum(xs), max(xs), min(xs), sorted(xs)\n\n\nclass Box:\n    # another\n    pass\n');
  assert.match(repo.ratchet(repo.commit('feat: more')) ?? '', /lib\.py: baseline 0, this commit 3/);
});
