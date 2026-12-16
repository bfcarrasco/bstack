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

// Lanes: a fake gh answers from files named by the environment.
const LANE_HISTORY = [
  ['feat(ui): wider header (#1)'],
  ['feat(cart): save the cart (#2)'],
  ['style(ui): tint the buttons (#3)'],
  ['feat(cart): coupon field (#4)'],
  ['style(ui): spacing (#5)'],
  ['fix(cart): save loses items (#6)', 'Introduced-by: #2'],
];
const pr = (number, mins, ...labels) => ({
  number,
  labels: labels.map(name => ({ name })),
  createdAt: daysAgo(5),
  mergedAt: new Date(Date.parse(daysAgo(5)) + mins * 60000).toISOString(),
});
const finding = (number, introduced) => ({ number, title: `finding for ${introduced}`, body: `It breaks.\n\nIntroduced-by: #${introduced}\n` });

function laneRepo() {
  const dir = path.join(home, `lanes-${fs.readdirSync(home).length}`);
  fs.mkdirSync(dir);
  const git = (args, env = {}) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: { ...process.env, ...env } });
  git(['init', '-q', '-b', 'main']);
  LANE_HISTORY.forEach(([subject, body], i) => {
    const date = daysAgo(10 - i);
    git(['commit', '-q', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : [])], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  });
  return dir;
}

function runLanes(dir, { prs, issues, fail = false }, ...args) {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fake = path.join(bin, 'fake-gh.mjs');
  fs.writeFileSync(fake, [
    "import fs from 'node:fs';",
    "if (process.env.FAKE_GH_FAIL) { console.error('HTTP 403'); process.exit(1); }",
    "const file = process.argv[2] === 'pr' ? process.env.FAKE_GH_PRS : process.env.FAKE_GH_ISSUES;",
    "process.stdout.write(fs.readFileSync(file, 'utf8'));",
  ].join('\n'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh.cmd'), `@"${process.execPath}" "${fake}" %*\r\n`);
  fs.writeFileSync(path.join(dir, '..', 'prs.json'), JSON.stringify(prs));
  fs.writeFileSync(path.join(dir, '..', 'issues.json'), JSON.stringify(issues));
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_GH_PRS: path.join(dir, '..', 'prs.json'),
    FAKE_GH_ISSUES: path.join(dir, '..', 'issues.json'),
    ...(fail ? { FAKE_GH_FAIL: '1' } : {}),
  };
  return spawnSync(process.execPath, [script, ...args, dir], { encoding: 'utf8', env });
}

const PRS = [pr(1, 10, 'fast-lane'), pr(2, 60), pr(3, 20, 'fast-lane'), pr(4, 90, 'overlap-lane'), pr(5, 5), pr(6, 30)];

test('each lane gets its share and median minutes; a style: PR in the fast lane counts there only', () => {
  const dir = laneRepo();
  const r = runLanes(dir, { prs: PRS, issues: [finding(90, 1), finding(91, 3), finding(92, 5)] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /lanes-\d+: 4 code PRs in 30 days, 2 needed a follow-up \(50 %\)/);
  assert.match(r.stdout, /fast lane: 2 PRs, 2 needed a follow-up \(100 %\), median 15 min opened to merged/);
  assert.match(r.stdout, /normal lane: 3 PRs, 1 needed a follow-up \(33 %\), median 60 min opened to merged/);
  assert.match(r.stdout, /overlap lane: 1 PRs, 0 needed a follow-up \(0 %\), median 90 min opened to merged/);
  assert.match(r.stdout, /fast lane counts 1 style: PR that the code PR rule leaves out/);
});

test('a finding names its PR once, also when a fix naming the same PR merged', () => {
  const dir = laneRepo();
  const r = runLanes(dir, { prs: PRS, issues: [finding(93, 2), finding(94, 2)] });
  assert.match(r.stdout, /4 code PRs in 30 days, 1 needed a follow-up \(25 %\)/);
  assert.equal([...r.stdout.matchAll(/fixed by|finding #/g)].length, 1);
});

test('a lane without PRs says none', () => {
  const dir = laneRepo();
  const r = runLanes(dir, { prs: PRS.map(p => ({ ...p, labels: [] })), issues: [] });
  assert.match(r.stdout, /fast lane: no PRs/);
  assert.match(r.stdout, /overlap lane: no PRs/);
});

test('labels that cannot be read give the total only, never an empty fast lane', () => {
  const dir = laneRepo();
  const failed = runLanes(dir, { prs: PRS, issues: [], fail: true });
  assert.match(failed.stdout, /lanes: labels not readable \(gh failed\), total only/);
  assert.doesNotMatch(failed.stdout, /fast lane:/);
  assert.match(failed.stdout, /4 code PRs in 30 days, 1 needed a follow-up/);
});

test('a code PR gh does not list makes the labels unreadable', () => {
  const dir = laneRepo();
  const r = runLanes(dir, { prs: PRS.filter(p => p.number !== 4), issues: [] });
  assert.match(r.stdout, /labels not readable \(no label read for #4\), total only/);
  assert.doesNotMatch(r.stdout, /fast lane:/);
});
