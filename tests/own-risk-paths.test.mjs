import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { policyLines } from '../plugins/bstack/scripts/lib/base-policy.mjs';
import { DECIDES_LOOSER, RISK_PATHS, gatePlan, riskTier } from '../plugins/bstack/scripts/risk-tier.mjs';

const root = new URL('../', import.meta.url);
const extraPaths = policyLines(fs.readFileSync(new URL(RISK_PATHS, root), 'utf8'));
const edit = p => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, '+const x = 1;'].join('\n');

test('the guard and every file that decides who approves (#881) exist and are tier 2 by bstack\'s own risk-paths', () => {
  for (const p of ['plugins/bstack/scripts/guard.mjs', ...DECIDES_LOOSER]) {
    assert.ok(fs.existsSync(new URL(p, root)), p);
    const { tier } = riskTier(edit(p), { extraPaths });
    assert.deepEqual([tier, gatePlan(edit(p), tier, { extraPaths }).alwaysLooser], [2, DECIDES_LOOSER.includes(p)], p);
  }
});

test("bstack's own risk-paths leave a docs-only change at tier 0", () => {
  assert.equal(riskTier([edit('README.md'), edit('CHANGELOG.md')].join('\n'), { extraPaths }).tier, 0);
});
