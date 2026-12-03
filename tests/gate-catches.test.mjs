import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCalls, reasonKey } from '../plugins/bstack/scripts/friction-report.mjs';
import { catchesReport, gateCatches, mergeCatches, mergedPrs } from '../plugins/bstack/scripts/gate-catches.mjs';
import { readJudges } from '../plugins/bstack/scripts/judges.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = name => path.join(here, 'fixtures', name);
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'friction-report.mjs');
const range = { configDirs: [fixture('gate-catches')], since: '2026-11-21', until: '2026-11-25', home: '/home/u' };

async function catches(merged = null) {
  const { calls } = await readCalls(range);
  const { runs } = await readJudges(range);
  return gateCatches({ stops: calls.filter(c => c.stop).map(c => ({ version: c.version, reason: reasonKey(c.stop) })), runs, merged });
}

test('a judge run takes the plugin version from its own transcript, else its session, else unknown', async () => {
  const { runs } = await readJudges(range);
  assert.deepEqual(runs.map(r => `${r.judge} #${r.pr} ${r.version}`), [
    'reviewer #7 aaaaaaaaaaaa', 'reviewer #8 aaaaaaaaaaaa', 'adversary #7 bbbbbbbbbbbb', 'adversary #8 aaaaaaaaaaaa',
  ]);
  const old = await readJudges({ ...range, configDirs: [fixture('friction-judges')] });
  assert.ok(old.runs.length && old.runs.every(r => r.version === 'unknown'));
});

test('catches per version: guard stops by rule, reviewer FAILs with a finding, adversary runs with blocking findings', async () => {
  assert.deepEqual((await catches()).rows, [
    { version: 'aaaaaaaaaaaa', gate: 'adversary', catches: 0 },
    { version: 'aaaaaaaaaaaa', gate: 'guard', reason: 'Direct push to main is blocked.', catches: 2 },
    { version: 'aaaaaaaaaaaa', gate: 'judge', catches: 0 },
    { version: 'aaaaaaaaaaaa', gate: 'reviewer', catches: 1 },
    { version: 'bbbbbbbbbbbb', gate: 'adversary', catches: 1 },
    { version: 'bbbbbbbbbbbb', gate: 'judge', catches: 0 },
    { version: 'bbbbbbbbbbbb', gate: 'reviewer', catches: 0 },
  ]);
});

test('#254: a bstack:judge FAIL caused by a finding is a catch of the judge gate; one that could not run the proof is not', () => {
  const runs = [
    { version: 'v1', judge: 'judge', result: 'FAIL', cause: 'finding', blocking: 1 },
    { version: 'v1', judge: 'judge', result: 'FAIL', cause: 'finding', blocking: 2 },
    { version: 'v1', judge: 'judge', result: 'UNPROVEN', cause: 'proof', blocking: 0 },
    { version: 'v1', judge: 'judge', result: 'PASS', cause: null, blocking: 0 },
  ];
  assert.deepEqual(gateCatches({ stops: [], runs }).rows.find(r => r.gate === 'judge'), { version: 'v1', gate: 'judge', catches: 2 });
});

test('rows sort by version the same under a Danish locale, where "aa" collates as "å" after "z"', () => {
  const module = new URL('../plugins/bstack/scripts/gate-catches.mjs', import.meta.url).href;
  const sorted = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { gateCatches } = await import(${JSON.stringify(module)});
    const stops = ['bbbbbbbbbbbb', 'aaaaaaaaaaaa'].map(version => ({ version, reason: 'No.' }));
    console.log(gateCatches({ stops, runs: [] }).rows.map(r => r.version).join(' '));
  `], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'da_DK.UTF-8', LANG: 'da_DK.UTF-8' } });
  assert.equal(sorted.trim(), [...Array(4).fill('aaaaaaaaaaaa'), ...Array(4).fill('bbbbbbbbbbbb')].join(' '));
});

test('nothing read gives an empty table, not an error', () => {
  assert.deepEqual(gateCatches({ stops: [], runs: [] }), { merged: null, rows: [] });
  assert.deepEqual(catchesReport({ merged: null, rows: [] }), ['', 'Catches per gate']);
});

const LOG = [
  ['a1', '2026-11-20T10:00:00Z', 'feat: before the period (#1)'],
  ['a2', '2026-11-22T10:00:00Z', 'feat: in the period (#2)'],
  ['a3', '2026-11-23T10:00:00Z', 'chore: a direct commit'],
  ['a4', '2026-11-25T23:59:00Z', 'fix: last day (#4)'],
  ['a5', '2026-11-26T00:00:00Z', 'fix: after (#5)'],
].map(([h, d, s]) => `\x1e${h}\x1f${d}\x1f${s}\x1f`).join('');

const fakeGit = (cwd, args) => {
  if (cwd === '/home/u/work/empty') throw new Error('not a git repo');
  return args[0] === 'log' ? LOG : '';
};

test('merged PRs count squash commits on main in the period; a dir without a main branch counts zero', () => {
  const merged = mergedPrs({ dirs: ['/home/u/work/shop', '/home/u/work/empty'], since: range.since, until: range.until, home: path.resolve('/home/u'), git: fakeGit });
  assert.deepEqual(merged, { total: 2, repos: [{ repo: 'work-shop', prs: 2 }, { repo: 'work-empty', prs: 0 }] });
});

test('two machines merge by summing catches and counting a shared repo once', () => {
  const rows = n => [{ version: 'v1', gate: 'guard', reason: 'No.', catches: n }, { version: 'v1', gate: 'reviewer', catches: 0 }];
  const merged = mergeCatches([
    { catches: { merged: { total: 60, repos: [{ repo: 'shop', prs: 60 }] }, rows: rows(2) } },
    { catches: { merged: { total: 70, repos: [{ repo: 'shop', prs: 58 }, { repo: 'cafe', prs: 12 }] }, rows: rows(3) } },
    { versions: [] },
  ]);
  assert.deepEqual(merged, {
    merged: { total: 72, repos: [{ repo: 'shop', prs: 60 }, { repo: 'cafe', prs: 12 }] },
    rows: [{ version: 'v1', gate: 'guard', reason: 'No.', catches: 5 }, { version: 'v1', gate: 'reviewer', catches: 0 }],
  });
  assert.equal(mergeCatches([{ versions: [] }]), null);
});

test('the CLI prints the catches table and puts it in the JSON', () => {
  const run = (...args) => execFileSync(process.execPath, [script, '--since', range.since, '--until', range.until, ...args, fixture('gate-catches')], { encoding: 'utf8' });
  assert.match(run(), /^Catches per gate\n {2}aaaaaaaaaaaa adversary +0\n {2}aaaaaaaaaaaa guard +2 {2}Direct push to main is blocked\.$/m);
  assert.equal(JSON.parse(run('--json')).catches.rows.length, 7);
});
