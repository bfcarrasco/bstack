import { tempFolder } from './temp.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE, replayRepo, ruleTable, tierTwoRules } from '../plugins/bstack/scripts/risk-rules.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'risk-rules.mjs');
const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();
const SHA = 'a'.repeat(40);
const BLOCKING = { body: `<!-- bstack-judge v1 -->\nbstack-judge: FAIL tier=2 blocking=1 sha=${SHA}\n`, author: { login: 'poster' } };
const PASSING = { body: `<!-- bstack-judge v1 -->\nbstack-judge: PASS tier=2 blocking=0 sha=${SHA}\n`, author: { login: 'poster' } };

let home;
let repo;

// #1 is raised by the auth rule and later fixed (right); #2 by the importer rule, never followed up but
// blocked by a judge (right); #3 by the importer rule alone and clean (wrong); #4 raised by nothing.
const HISTORY = [
  { subject: 'feat: sign in (#1)', file: 'src/login.py', text: 'def sign_in(): pass\n' },
  { subject: 'feat: read the feed (#2)', file: 'src/import_feed.py', text: 'def read(): pass\n' },
  { subject: 'feat: read the stock (#3)', file: 'src/import_stock.py', text: 'def read(): pass\n' },
  { subject: 'feat: format prices (#4)', file: 'src/prices.py', text: 'def fmt(): pass\n' },
  { subject: 'fix: sign in keeps the session (#5)', file: 'src/views.py', text: 'x = 1\n', body: 'Repairs #1.' },
];

before(() => {
  home = tempFolder('risk-rules-');
  repo = path.join(home, 'shop');
  fs.mkdirSync(repo);
  const git = (args, env = {}) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: { ...process.env, ...env } });
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'shop\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'docs: start'], { GIT_COMMITTER_DATE: daysAgo(30) });
  HISTORY.forEach(({ subject, file, text, body }, i) => {
    fs.mkdirSync(path.join(repo, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
    git(['add', '.']);
    git(['commit', '-q', '-m', subject, ...(body ? ['-m', body] : [])], { GIT_COMMITTER_DATE: daysAgo(10 - i) });
  });
});

after(() => fs.rmSync(home, { recursive: true, force: true }));

const fakeGh = (cwd, args) => {
  if (args[0] === 'repo') return { nameWithOwner: 'o/shop' };
  if (args[0] === 'api') return { login: 'poster' };
  return { comments: args[2] === '2' ? [PASSING, BLOCKING] : [PASSING] };
};

test('per rule: PRs raised, raised alone, and of each the ones with a blocking judge result or a follow-up; plus the baseline', () => {
  const r = replayRepo({ dir: repo, days: 60, gh: fakeGh });
  assert.equal(r.repo, 'o/shop');
  assert.deepEqual(r.prs.map(p => [p.pr, p.rules.join('+'), p.blocking, p.followUp]), [
    [1, 'auth or secrets code', false, true],
    [2, 'importer or sync code', true, false],
    [3, 'importer or sync code', false, false],
    [4, '', false, false],
    [5, '', false, false],
  ]);
  assert.deepEqual(ruleTable([r]), {
    prs: 5,
    rows: [
      { rule: 'auth or secrets code', raised: { prs: 1, blocking: 0, followUp: 1, either: 1 }, alone: { prs: 1, blocking: 0, followUp: 1, either: 1 } },
      { rule: 'importer or sync code', raised: { prs: 2, blocking: 1, followUp: 0, either: 1 }, alone: { prs: 2, blocking: 1, followUp: 0, either: 1 } },
      { rule: BASELINE, raised: { prs: 2, blocking: 0, followUp: 0, either: 0 }, alone: null },
    ],
  });
});

test('#109: a blocking result another account wrote counts for no rule', () => {
  const strangers = (cwd, args) => {
    const answer = fakeGh(cwd, args);
    return answer.comments ? { comments: answer.comments.map(c => ({ ...c, author: { login: 'stranger' } })) } : answer;
  };
  assert.deepEqual(replayRepo({ dir: repo, days: 60, gh: strangers }).prs.filter(p => p.blocking), []);
});

test('a PR raised by two rules counts for each, but alone for neither', () => {
  const r = { prs: [{ pr: 1, rules: ['a', 'b'], blocking: true, followUp: false }, { pr: 2, rules: ['a'], blocking: false, followUp: false }] };
  const [a, b] = ruleTable([r]).rows;
  assert.deepEqual(a, { rule: 'a', raised: { prs: 2, blocking: 1, followUp: 0, either: 1 }, alone: { prs: 1, blocking: 0, followUp: 0, either: 0 } });
  assert.deepEqual(b.alone, { prs: 0, blocking: 0, followUp: 0, either: 0 });
});

test('the days bound the period', () => {
  assert.deepEqual(replayRepo({ dir: repo, days: 7.5, gh: fakeGh }).prs.map(p => p.pr), [4, 5]);
});

test('tier 1 reasons are no tier 2 rule, and an internal repo keeps only the rules that still raise it', () => {
  const edit = (p, line) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1,2 @@\n x\n+${line}\n`;
  const diff = [edit('.github/workflows/ci.yml', 'on: push'), edit('src/a.py', 'requests.post(url)'), edit('src/b.py', 'os.remove(p)')].join('');
  assert.deepEqual(tierTwoRules(diff), ['code that removes files', 'outbound call with side effects']);
  assert.deepEqual(tierTwoRules(diff, { exposure: 'internal' }), ['code that removes files']);
  assert.deepEqual(tierTwoRules(edit('src/c.py', 'x = 1'), { extraPaths: ['src/**'] }), ['listed in .github/risk-paths.txt']);
});

test('#167: the rules are the same whatever the user sets for diff prefixes in git config', () => {
  const git = config => (cwd, args) => execFileSync('git', ['-C', cwd, ...config.flatMap(c => ['-c', c]), ...args], { encoding: 'utf8' });
  const replay = config => replayRepo({ dir: repo, days: 60, gh: fakeGh, git: git(config) });
  const plain = replay([]);
  for (const config of [['diff.mnemonicPrefix=true'], ['diff.noprefix=true'], ['diff.srcPrefix=X/', 'diff.dstPrefix=Y/']]) {
    assert.deepEqual(replay(config), plain, String(config));
  }
});

test('the CLI prints the table and --json the same as data, and changes nothing in the repo', () => {
  const state = () => execFileSync('git', ['-C', repo, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' })
    + execFileSync('git', ['-C', repo, 'status', '--porcelain', '--ignored'], { encoding: 'utf8' });
  const before = state();
  const run = (...args) => execFileSync(process.execPath, [script, '--days', '60', ...args, repo], { encoding: 'utf8', env: { ...process.env, GH_TOKEN: '', GH_HOST: 'invalid.invalid' } });
  const text = run();
  assert.match(text, /^importer or sync code +2 +0 \(0 blocking, 0 follow-up\) +2 +0 \(0 blocking, 0 follow-up\)$/m);
  assert.match(text, /^no rule +2 +0 \(0 blocking, 0 follow-up\)$/m);
  assert.match(text, /judge results not read/);
  const data = JSON.parse(run('--json'));
  assert.equal(data.prs, 5);
  assert.deepEqual(data.rows.map(r => [r.rule, r.raised.prs, r.raised.either]), [
    ['auth or secrets code', 1, 1], ['importer or sync code', 2, 0], [BASELINE, 2, 0],
  ]);
  assert.equal(state(), before);
});

test('PR 656 F1: replayRepo treats a DELETE in a helper imported only by tests as no tier 2 rule', () => {
  const dir = tempFolder('risk-rules-helper-');
  const git = (args, env = {}) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: { ...process.env, ...env } });
  try {
    git(['init', '-q', '-b', 'main']);
    fs.mkdirSync(path.join(dir, 'helpers'));
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'helpers', 'db.py'), 'def reset(): pass\n');
    fs.writeFileSync(path.join(dir, 'tests', 'test_api.py'), 'from helpers.db import reset\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'chore: start'], { GIT_COMMITTER_DATE: daysAgo(10) });
    fs.writeFileSync(path.join(dir, 'helpers', 'db.py'), 'def reset(c):\n    c.execute("DELETE FROM orders")\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'test(db): clear orders in helper (#1)'], { GIT_COMMITTER_DATE: daysAgo(1) });
    const r = replayRepo({ dir, days: 60, gh: fakeGh });
    assert.deepEqual(r.prs.map(p => [p.pr, p.rules]), [[1, []]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
