import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoLog } from '../plugins/bstack/scripts/escaped-defects.mjs';
import { laneLines, laneShares } from '../plugins/bstack/scripts/lib/lane-share.mjs';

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

// Lanes: the PRs and issues gh would return are passed in.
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

function lanes(dir, { prs, issues }) {
  const shares = laneShares({ commits: repoLog(dir) ?? [], prs, issues });
  return { shares, lines: laneLines(shares).join('\n') };
}

const PRS = [pr(1, 10, 'fast-lane'), pr(2, 60), pr(3, 20, 'fast-lane'), pr(4, 90, 'overlap-lane'), pr(5, 5), pr(6, 30)];

test('each lane gets its share and median minutes; a style: PR in the fast lane counts there only', () => {
  const { shares, lines } = lanes(laneRepo(), { prs: PRS, issues: [finding(90, 1), finding(91, 3), finding(92, 5)] });
  assert.equal(shares.code.length, 4);
  assert.equal(shares.code.filter(c => shares.followed.has(c.pr)).length, 2);
  assert.match(lines, /fast lane: 2 PRs, 2 needed a follow-up \(100 %\), median 15 min opened to merged/);
  assert.match(lines, /normal lane: 3 PRs, 1 needed a follow-up \(33 %\), median 60 min opened to merged/);
  assert.match(lines, /overlap lane: 1 PRs, 0 needed a follow-up \(0 %\), median 90 min opened to merged/);
  assert.match(lines, /fast lane counts 1 style: PR that the code PR rule leaves out/);
});

test('a finding names its PR once, also when a fix naming the same PR merged', () => {
  const { shares } = lanes(laneRepo(), { prs: PRS, issues: [finding(93, 2), finding(94, 2)] });
  assert.deepEqual([...shares.followed.keys()], [2]);
  assert.match(shares.followed.get(2), /^fixed by/);
  const alone = lanes(laneRepo(), { prs: PRS, issues: [finding(93, 4), finding(94, 4)] }).shares;
  assert.match(alone.followed.get(4), /^finding #93 /);
});

test('a lane without PRs says none', () => {
  const { lines } = lanes(laneRepo(), { prs: PRS.map(p => ({ ...p, labels: [] })), issues: [] });
  assert.match(lines, /fast lane: no PRs/);
  assert.match(lines, /overlap lane: no PRs/);
});

test('labels that cannot be read give the total only, never an empty fast lane', () => {
  const { shares, lines } = lanes(laneRepo(), { prs: null, issues: [] });
  assert.match(lines, /lanes: labels not readable \(gh failed\), total only/);
  assert.doesNotMatch(lines, /fast lane:/);
  assert.equal(shares.code.filter(c => shares.followed.has(c.pr)).length, 1);
  const r = run();
  assert.match(r.stdout, /5 code PRs in 30 days, 1 needed a follow-up/);
  assert.match(r.stdout, /lanes: labels not readable/);
});

test('a code PR gh does not list makes the labels unreadable', () => {
  const { lines } = lanes(laneRepo(), { prs: PRS.filter(p => p.number !== 4), issues: [] });
  assert.match(lines, /labels not readable \(no label read for #4\), total only/);
  assert.doesNotMatch(lines, /fast lane:/);
});
