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
      if (args.at(-1) === `repos/acme/widgets/contents/${BASELINE}?ref=main`) {
        try { return repo.git(['show', `main:${BASELINE}`]); } catch { throw new Error('gh: Not Found (HTTP 404)'); }
      }
      if (args.at(-1) === 'repos/acme/widgets') return 'acme/widgets';
      posts.push(args);
      return '{}';
    },
    run: () => 0,
    readFile: f => {
      if (file === null || f.endsWith('bstack-checks-fast.txt')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return file;
    },
    env: {},
    log: line => log.push(line),
    sleep: () => {},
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
  assert.match(run.log, /This PR adds comment lines over \.github\/comment-baseline\.json:\n {2}app\.py: baseline 1, PR head 2\n/);
  assert.match(run.log, /rename or extract/);
  assert.match(run.log, /test, type or runtime check/);
  assert.match(run.log, /external: with proof/);
  assert.match(run.log, /comments\.mjs" baseline/);
});

test('#238: a local head ahead of the pushed PR head is counted and labelled as the local head', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  const pushed = repo.commit('feat: total');
  repo.write('app.py', THREE);
  repo.commit('feat: more');
  const run = checksRun(repo, pushed);
  assert.equal(run.code, 2);
  assert.match(run.log, /app\.py: baseline 1, local head 3\n/);
  assert.doesNotMatch(run.log, /: baseline \d+, PR head 3\n/);
  assert.match(run.log, /not posted: head differs from the PR head/);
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
  assert.match(repo.ratchet(repo.commit('feat: new')) ?? '', /src\/new\.js: baseline 0, PR head 1/);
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
  assert.match(repo.ratchet(repo.commit('feat: more')) ?? '', /app\.py: baseline 1, PR head 3 \(2 before the PR\)/);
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
  assert.equal(many.reason.match(/: baseline 1, PR head 2/g).length, 200);
  assert.match(many.reason, /src\/m398\.py: baseline 1, PR head 2/);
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
  assert.match(over.log, /app\.py: baseline 1, PR head 2/);
});

test('#218 round 1: a base commit the clone does not have fails closed, naming the fetch', () => {
  const repo = pr({ 'app.py': ONE }, { 'app.py': 1 });
  repo.write('app.py', TWO);
  const run = checksRun(repo, repo.commit('feat: total'), { baseRefOid: 'f'.repeat(40) });
  assert.deepEqual([run.code, run.state], [1, 'failure']);
  assert.match(run.log, /git fetch origin main/);
  assert.match(run.description, /failed: base not fetched/);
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

test('#218 round 2: a file renamed in one commit and rewritten in a later one is refused as on main; the fix is the baseline command', () => {
  const body = 'def total(xs):\n    # sum the list\n    return sum(xs)\n\n\ndef mean(xs):\n    # average\n    return total(xs) / len(xs)\n';
  const repo = pr({ 'app.py': body }, { 'app.py': 2 });
  repo.git(['mv', 'app.py', 'lib.py']);
  repo.commit('refactor: rename');
  repo.write('lib.py', 'import math\n\n\ndef everything(xs):\n    # one comment\n    return math.fsum(xs), max(xs), min(xs), sorted(xs)\n\n\nclass Box:\n    # another\n    pass\n');
  assert.match(repo.ratchet(repo.commit('refactor: rewrite')) ?? '', /lib\.py: baseline 0, PR head 2[\s\S]*comments\.mjs" baseline/);
});

const COMMENTED = n => `def f():\n${Array.from({ length: n }, (_, k) => `    # note ${k}\n`).join('')}    return ${n}\n`;

test('#218 round 2: deleting an unrelated commented file does not excuse comments in a new file', () => {
  const unrelated = pr({ 'dead.py': COMMENTED(3), 'app.py': NONE }, { 'dead.py': 3, 'app.py': 0 });
  unrelated.git(['rm', '-q', 'dead.py']);
  unrelated.write('src/feature.js', 'export const a = 1; // one\n// two\n// three\n');
  assert.match(unrelated.ratchet(unrelated.commit('feat: new')) ?? '', /src\/feature\.js: baseline 0, PR head 3/);

  const control = pr({ 'app.py': NONE }, { 'app.py': 0 });
  control.write('src/feature.js', 'export const a = 1; // one\n// two\n// three\n');
  assert.match(control.ratchet(control.commit('feat: new')) ?? '', /src\/feature\.js: baseline 0, PR head 3/);

  const oldTest = pr({ 'tests/test_old.py': COMMENTED(4), 'app.py': NONE }, { 'tests/test_old.py': 4, 'app.py': 0 });
  oldTest.git(['rm', '-q', 'tests/test_old.py']);
  oldTest.write('src/a.js', 'export const a = 1; // one\n// two\n');
  oldTest.write('src/b.js', 'export const b = 2; // one\n// two\n');
  const reason = oldTest.ratchet(oldTest.commit('feat: two files')) ?? '';
  assert.match(reason, /src\/a\.js: baseline 0, PR head 2/);
  assert.match(reason, /src\/b\.js: baseline 0, PR head 2/);
});

test('#218 round 2: the baseline is read from the PR base branch, so a branch cut before it was adopted is checked', () => {
  const repo = pr({ 'app.py': ONE });
  repo.git(['checkout', '-q', 'main']);
  repo.write(BASELINE, `${JSON.stringify({ files: { 'app.py': 1 } })}\n`);
  const adopted = repo.commit('chore: adopt the baseline');
  repo.git(['checkout', '-q', 'feat/x']);
  repo.write('app.py', TWO);
  const head = repo.commit('feat: total');
  const run = checksRun(repo, head, { file: null, baseRefOid: adopted });
  assert.deepEqual([run.code, run.state], [1, 'failure']);
  assert.match(run.log, /app\.py: baseline 1, PR head 2/);
});

test('#218 round 2: with neither a checks file nor a baseline on the base, the setup error names both fixes', () => {
  const repo = pr({ 'app.py': ONE });
  repo.write('app.py', TWO);
  const run = checksRun(repo, repo.commit('feat: total'), { file: null });
  assert.equal(run.code, 2);
  assert.match(run.log, /no commands in \.github\/bstack-checks\.txt and no \.github\/comment-baseline\.json on main/);
});

test('#363: the ratchet leaves out docstrings in files the base branch lists as published docs', () => {
  const DOCSTRING = 'def total(xs):\n    """Sum the list."""\n    return sum(xs)\n';
  const listed = pr({ 'app.py': NONE, '.github/bstack-published-docs.txt': 'app.py\n' }, { 'app.py': 0 });
  listed.write('app.py', DOCSTRING);
  assert.equal(listed.ratchet(listed.commit('feat: doc')), null);
  listed.write('app.py', TWO.replace('return', '"""late"""\n    return'));
  assert.match(listed.ratchet(listed.commit('feat: comments')), /app\.py: baseline 0, PR head 2/);

  const unlisted = pr({ 'app.py': NONE }, { 'app.py': 0 });
  unlisted.write('app.py', DOCSTRING);
  unlisted.write('.github/bstack-published-docs.txt', 'app.py\n');
  assert.match(unlisted.ratchet(unlisted.commit('feat: doc')), /app\.py: baseline 0, PR head 1/);
});
