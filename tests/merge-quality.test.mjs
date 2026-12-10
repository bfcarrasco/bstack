import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'merge-quality.mjs');
let home;
let repo;

const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();
const HISTORY = [
  'feat(cart): add the cart total (#1)',
  'feat(cart): round prices (#2)',
  'feat(cart): show the tax (#3)',
  'feat(cart): save the cart (#4)',
  'fix(cart): totals ignore the discount (#5)',
];

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-quality-'));
  repo = path.join(home, 'shop');
  const git = (args, env = {}) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: { ...process.env, ...env } });
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'main']);
  HISTORY.forEach((subject, i) => {
    const body = subject.includes('#5') ? ['-m', 'Introduced-by: #1'] : [];
    const date = daysAgo(10 - i);
    git(['commit', '-q', '--allow-empty', '-m', subject, ...body], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  });
});

after(() => fs.rmSync(home, { recursive: true, force: true }));

const run = (...args) => spawnSync(process.execPath, [script, ...args, repo], { encoding: 'utf8' });

test('above the threshold it exits 1 and prints the share, the threshold and the PRs counted', () => {
  const r = run('--max', '10', '--min-prs', '5');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /shop: 5 code PRs in 30 days, 1 needed a follow-up \(20 %\)/);
  assert.match(r.stdout, /feat\(cart\): add the cart total \(#1\).*fixed by/);
  assert.match(r.stdout, /20\.0 % is above the threshold of 10 % \(1 of 5 code PRs\)/);
});

test('at or below the threshold it exits 0', () => {
  const r = run('--max', '20', '--min-prs', '5');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /20\.0 % is within the threshold of 20 %/);
});

test('with fewer code PRs than the minimum it exits 0 and says the threshold was not applied', () => {
  const r = run('--max', '10');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /5 code PRs is below the minimum of 10, threshold 10 % not applied/);
});

test('without --max it only reports', () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /threshold/);
});

test('a shallow clone fails loudly instead of reporting a share', () => {
  const shallow = path.join(home, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(repo).href, shallow]);
  const r = spawnSync(process.execPath, [script, '--max', '10', shallow], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /shallow clone, the share needs full history/);
  assert.equal(r.stdout, '');
});

test('a threshold that is not a number is refused', () => {
  const r = run('--max', 'ten');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--max takes a number/);
});
