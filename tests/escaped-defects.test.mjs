import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapedDefects, escapedReport, nightlyFailures, passedBy } from '../plugins/bstack/scripts/escaped-defects.mjs';
import { flagDirs } from '../plugins/bstack/scripts/friction-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'friction-report.mjs');
const fixture = path.join(here, 'fixtures', 'friction-judges');
const range = { since: '2026-11-21', until: '2026-11-25' };
let home;
let repo;

const HISTORY = [
  ['2026-11-18T10:00:00Z', 'feat(cart): add the cart total (#1)'],
  ['2026-11-19T10:00:00Z', 'feat(cart): round prices (#2)'],
  ['2026-11-20T10:00:00Z', 'fix(cart): an old fix of #1 (#3)'],
  ['2026-11-22T10:00:00Z', 'fix(cart): totals ignore the discount (#4)', '* fix(cart): totals ignore the discount\n\nIntroduced-by: #1\nCloses #50'],
  ['2026-11-23T10:00:00Z', 'fix(cart): rounding drops a cent (#5)', 'Fixes the regression from #2.'],
  ['2026-11-24T10:00:00Z', 'Revert "feat(cart): round prices (#2)" (#6)', 'This reverts #2.'],
  ['2026-11-24T11:00:00Z', 'fix(cart): an issue only (#7)', 'Closes #99'],
  ['2026-11-25T10:00:00Z', 'fix(cart): a bug older than the log (#8)', 'Introduced-by: #40'],
  ['2026-11-27T10:00:00Z', 'fix(cart): a fix of a PR judged in an earlier week (#10)', 'Introduced-by: #7'],
];

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'escaped-'));
  repo = path.join(home, 'work', 'shop');
  const git = (args, env = {}) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: { ...process.env, ...env } });
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-q', '-b', 'main']);
  for (const [date, subject, body] of HISTORY) {
    git(['commit', '-q', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : [])], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }
});

after(() => fs.rmSync(home, { recursive: true, force: true }));

const RUNS = [
  { repo: 'work-shop', judge: 'reviewer', pr: '1', result: 'PASS' },
  { repo: 'work-shop', judge: 'adversary', pr: '1', result: { confirmed: 1, blocking: 0 } },
  { repo: 'work-shop', judge: 'reviewer', pr: '2', result: 'FAIL' },
  { repo: 'work-shop', judge: 'reviewer', pr: '2', result: 'PASS+NOTES' },
  { repo: 'work-shop', judge: 'adversary', pr: '2', result: { confirmed: 1, blocking: 1 } },
  { repo: 'cafe', judge: 'reviewer', pr: '40', result: 'PASS' },
];

test('a fix names the PR that introduced it by Introduced-by, a revert or a named earlier PR, per week in the range', () => {
  const rows = escapedDefects({ dirs: [repo], ...range, runs: RUNS, home });
  assert.deepEqual(rows.map(r => `${r.week} #${r.fix.pr} <- #${r.introduced} ${r.signal} ${r.passedBy}`), [
    '2026-11-16 #4 <- #1 introduced-by reviewer+adversary',
    '2026-11-23 #5 <- #2 names reviewer',
    '2026-11-23 #6 <- #2 revert reviewer',
    '2026-11-23 #8 <- #40 introduced-by unknown',
  ]);
});

test('an Introduced-by line outranks the other PR numbers in the same commit', () => {
  const rows = escapedDefects({ dirs: [repo], ...range, home });
  assert.deepEqual(rows.filter(r => r.fix.pr === 4).map(r => r.introduced), [1]);
});

test('the judge kind is the one whose last run on the PR passed it, else unknown', () => {
  assert.equal(passedBy(RUNS, 'work-shop', 1), 'reviewer+adversary');
  assert.equal(passedBy(RUNS, 'work-shop', 2), 'reviewer');
  assert.equal(passedBy([{ repo: 'work-shop', judge: 'reviewer', pr: '9', result: 'FAIL' }], 'work-shop', 9), 'unknown');
  assert.equal(passedBy(RUNS, 'work-shop', 40), 'unknown');
});

test('a dir that is not a git repo has no escaped defects', () => {
  assert.deepEqual(escapedDefects({ dirs: [home], ...range, home }), []);
});

test('a failed nightly run lists the PRs merged since the last green run', () => {
  const asked = [];
  const gh = (_cwd, args) => {
    asked.push(args.slice(0, 2).join(' '));
    if (args[0] === 'run') {
      return [
        { conclusion: 'failure', createdAt: '2026-11-24T02:00:00Z', headSha: 'cccccccccccc' },
        { conclusion: 'success', createdAt: '2026-11-22T02:00:00Z', headSha: 'aaaaaaaaaaaa' },
        { conclusion: 'failure', createdAt: '2026-11-23T02:00:00Z', headSha: 'bbbbbbbbbbbb' },
        { conclusion: 'failure', createdAt: '2026-11-20T02:00:00Z', headSha: '999999999999' },
      ];
    }
    return [
      { number: 3, mergedAt: '2026-11-21T10:00:00Z' },
      { number: 4, mergedAt: '2026-11-22T10:00:00Z' },
      { number: 5, mergedAt: '2026-11-23T10:00:00Z' },
      { number: 9, mergedAt: '2026-11-24T10:00:00Z' },
    ];
  };
  const rows = nightlyFailures({ dirs: [repo], ...range, home, gh });
  assert.deepEqual(asked, ['run list', 'pr list']);
  assert.deepEqual(rows.map(r => `${r.createdAt} ${r.lastGreen} ${JSON.stringify(r.prs)}`), [
    '2026-11-23T02:00:00Z 2026-11-22T02:00:00Z [4]',
    '2026-11-24T02:00:00Z 2026-11-22T02:00:00Z [4,5]',
  ]);
});

test('a failed nightly with no green run before it, and a repo without nightly runs, are reported as such', () => {
  const failing = () => [{ conclusion: 'failure', createdAt: '2026-11-23T02:00:00Z', headSha: 'bbbbbbbbbbbb' }];
  const none = () => { throw new Error('could not find any workflows named nightly.yml\nmore'); };
  const rows = [
    ...nightlyFailures({ dirs: [repo], ...range, home, gh: (_c, a) => (a[0] === 'run' ? failing() : []) }),
    ...nightlyFailures({ dirs: [repo], ...range, home, gh: none }),
  ];
  const lines = escapedReport({ defects: [], nightly: rows });
  assert.deepEqual(lines.slice(2), [
    '  Nightly on main, failed runs: 1',
    '    work-shop 2026-11-23T02:00:00Z bbbbbbb failed; no green run on record',
    '    work-shop: no nightly runs read (could not find any workflows named nightly.yml)',
  ]);
});

test('the friction report shows escaped defects for --repo dirs from local git, without gh', () => {
  const out = execFileSync(process.execPath, [script, '--since', range.since, '--until', range.until, '--repo', repo, fixture], { encoding: 'utf8' });
  const section = out.slice(out.indexOf('Escaped defects'));
  assert.match(section, /^Escaped defects: 4 fixes name the PR that introduced them\n {2}Week of 2026-11-16\n {4}\S*shop #4 fix\(cart\): totals ignore the discount \(#4\) <- #1 \(introduced-by\), passed by unknown\n/);
  assert.doesNotMatch(section, /Nightly/);
  assert.doesNotMatch(out.slice(0, out.indexOf('Escaped defects')), /Escaped/);
  assert.throws(() => flagDirs(['--repo'], '--repo'), /--repo needs a repo dir/);
});

test('the judge kind comes from transcripts before the report range', () => {
  const config = path.join(home, 'config');
  fs.cpSync(path.join(fixture, 'projects', '-home-u-work-shop'), path.join(config, 'projects', `${home.replace(/[^a-zA-Z0-9]/g, '-')}-work-shop`), { recursive: true });
  const out = execFileSync(process.execPath, [script, '--since', '2026-11-26', '--until', '2026-11-30', '--repo', repo, config], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.match(out, /Judges: 0 runs/);
  assert.match(out, /\n {4}work-shop #10 fix\(cart\): a fix of a PR judged in an earlier week \(#10\) <- #7 \(introduced-by\), passed by reviewer\+adversary/);
});
