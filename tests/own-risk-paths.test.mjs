import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pathMatcher, policyLines } from '../plugins/bstack/scripts/lib/base-policy.mjs';
import { DECIDES_LOOSER, RISK_PATHS, gatePlan, riskTier } from '../plugins/bstack/scripts/risk-tier.mjs';

const extraPaths = policyLines(fs.readFileSync(new URL(`../${RISK_PATHS}`, import.meta.url), 'utf8'));
const edit = p => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, '+const x = 1;'].join('\n');

const LIB = 'plugins/bstack/scripts/lib';
const gateFiles = [
  'plugins/bstack/scripts/guard.mjs',
  `${LIB}/shell.mjs`,
  `${LIB}/verdicts.mjs`,
  'plugins/bstack/scripts/risk-tier.mjs',
  'plugins/bstack/hooks/hooks.json',
  'plugins/bstack/skills/verify/browser-check.js',
  'plugins/bstack/skills/verify/browser-status.mjs',
];
const decidesNothing = ['cache.mjs', 'cargo.mjs', 'decisive.mjs', 'land-cleanup.mjs', 'land-merge.mjs', 'lane-threads.mjs', 'lean.mjs', 'leftover-folders.mjs', 'private-names.mjs', 'prune-lanes.mjs'].map(f => `${LIB}/${f}`);
const listed = pathMatcher(extraPaths);
const trackedFiles = execFileSync('git', ['ls-files', '-z'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' }).split('\0').filter(Boolean);
const staleEntries = (entries, files) => entries.filter(entry => !files.some(pathMatcher([entry])));

for (const p of gateFiles) {
  test(`bstack's own risk-paths make a change to ${p} tier 2 and name it`, () => {
    const r = riskTier(edit(p), { extraPaths });
    assert.equal(r.tier, 2);
    assert.ok(r.reasons.includes(`listed in .github/risk-paths.txt: ${p}`), r.reasons.join('; '));
  });
}

for (const p of DECIDES_LOOSER) {
  test(`#881: a change to ${p}, which decides who approves, is tier 2 and always counts as looser`, () => {
    assert.ok(trackedFiles.includes(p));
    const { tier } = riskTier(edit(p), { extraPaths });
    assert.deepEqual([tier, gatePlan(edit(p), tier, { extraPaths }).alwaysLooser], [2, true]);
  });
}

test("bstack's own risk-paths leave a docs-only change at tier 0", () => {
  assert.equal(riskTier([edit('README.md'), edit('CHANGELOG.md')].join('\n'), { extraPaths }).tier, 0);
});

test(`every file in ${LIB} is either on bstack's risk-paths or named as deciding nothing, never both (#422)`, () => {
  const libFiles = fs.readdirSync(new URL(`../${LIB}`, import.meta.url)).map(f => `${LIB}/${f}`);
  const unplaced = libFiles.filter(p => !listed(p) && !decidesNothing.includes(p));
  const both = libFiles.filter(p => listed(p) && decidesNothing.includes(p));
  assert.deepEqual(unplaced, [], 'put each new lib file on .github/risk-paths.txt if it decides a merge, a verdict, the tier or a policy, or writes a record the gate trusts, else on decidesNothing');
  assert.deepEqual(both, []);
  assert.deepEqual(decidesNothing.filter(p => !libFiles.includes(p)), []);
});

test("every entry on bstack's own risk-paths matches a tracked file (#432)", () => {
  const stale = staleEntries(extraPaths, trackedFiles);
  assert.deepEqual(stale, [], `${RISK_PATHS} lists what matches no tracked file: ${stale.join(', ')}; correct or remove it`);
});

test('a risk-paths glob is stale only when it matches no file', () => {
  assert.deepEqual(staleEntries(['lib/*.mjs', 'hooks/**', 'gone/*.mjs'], ['lib/a.mjs', 'hooks/deep/b.json']), ['gone/*.mjs']);
});

for (const p of decidesNothing) {
  test(`a change to ${p} is not raised by bstack's own risk-paths`, () => {
    const r = riskTier(edit(p), { extraPaths });
    assert.ok(!r.reasons.some(why => why.startsWith('listed in .github/risk-paths.txt')), r.reasons.join('; '));
  });
}
