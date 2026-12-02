import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as guard from '../plugins/bstack/scripts/guard.mjs';
import { readCalls } from '../plugins/bstack/scripts/friction-report.mjs';
import { hookInput, replay, replayOne, report } from '../plugins/bstack/scripts/guard-replay.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'guard-replay');
const stub = path.join(fixture, 'stub-guard.mjs');
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'guard-replay.mjs');
const range = { configDirs: [fixture], since: '2026-11-21', until: '2026-11-25' };
const cli = (...args) => spawnSync(process.execPath, [script, '--since', range.since, '--until', range.until, ...args], { encoding: 'utf8' });

test('only stopped calls are replayed, each rebuilt with its role as agent type and the cwd of its line', async () => {
  const { calls } = await readCalls(range);
  const { results } = replay(guard, calls);
  assert.deepEqual(results.map(r => r.call.id).sort(), ['m1', 'r1', 'r2']);
  const byId = Object.fromEntries(calls.map(c => [c.id, hookInput(c)]));
  assert.deepEqual(byId.r1, { tool_name: 'Bash', tool_input: { command: 'git checkout -q 1a2b3c4' }, agent_type: 'bstack:reviewer', cwd: '/work/shop' });
  assert.deepEqual(byId.m2, { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(byId.m1.agent_type, undefined);
});

test('against the current guard: a judge\'s checkout and git log now pass, a merge needs GitHub', async () => {
  const { roles } = replay(guard, (await readCalls(range)).calls);
  assert.deepEqual(roles, [
    { role: 'bstack:reviewer', stopped: 2, refused: 0, passing: 2, needsGitHub: 0, errored: 0, reasons: [] },
    { role: 'main', stopped: 1, refused: 0, passing: 0, needsGitHub: 1, errored: 0, reasons: [] },
  ]);
});

test('a guard that throws is errored, not refused, and one that reads GitHub before refusing still counts as needs GitHub', () => {
  const call = { role: 'main', tool: 'Bash', input: { command: 'x' } };
  assert.deepEqual(replayOne({ decide: () => { throw new Error('boom\nstack'); } }, call), { outcome: 'errored' });
  assert.deepEqual(replayOne({ decide: (_i, deps) => { try { deps.git('/r', ['status']); } catch { return 'No.'; } } }, call), { outcome: 'needsGitHub' });
  assert.deepEqual(replayOne({ decide: (_i, deps) => deps.postComment('/r', 'u', 'b') }, call), { outcome: 'needsGitHub' });
});

test('--guard compares another guard: the stub refuses the checkout and lets git log pass', () => {
  const run = cli('--guard', stub, fixture);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^3 stopped tool calls in 2 transcript files, replayed against .*stub-guard\.mjs$/m);
  assert.match(run.stdout, /^ {2}bstack:reviewer +2 +1 +1 +0 +0$/m);
  assert.match(run.stdout, /^ {2}main +1 +1 +0 +0 +0$/m);
  assert.match(run.stdout, /^ {6}1 {2}bstack:reviewer may not switch branches in <path>$/m);
});

test('command text reaches stdout only with --show, and never stderr', () => {
  const quiet = cli(fixture);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stdout, /1a2b3c4|git log|gh pr merge/);
  assert.equal(quiet.stderr, '');
  const shown = cli('--show', fixture);
  assert.match(shown.stdout, /^ {2}now passing {3}bstack:reviewer Bash: git checkout -q 1a2b3c4$/m);
  assert.match(shown.stdout, /^ {2}now passing {3}bstack:reviewer Bash: git log --oneline -3$/m);
  assert.match(shown.stdout, /^ {2}needs GitHub {2}main {12}Bash: gh pr merge 5 --squash$/m);
  assert.equal(shown.stderr, '');
  assert.match(cli('--show', '--guard', stub, fixture).stdout, /^ {2}still refused bstack:reviewer Bash: git checkout -q 1a2b3c4$/m);
});

test('--guard without a path, or a file without decide, stops with an error', () => {
  assert.match(cli('--guard').stderr, /guard-replay failed: --guard needs a path/);
  const none = cli('--guard', path.join(path.dirname(script), 'transcripts.mjs'), fixture);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /guard-replay failed: .*transcripts\.mjs exports no decide/);
});

test('a throwing guard gets its own errored column and stays out of the refused count and reasons', () => {
  const calls = [{ id: 'e1', role: 'main', tool: 'Bash', input: { command: 'x' }, stop: true }];
  const { roles } = replay({ decide: () => { throw new Error('boom'); } }, calls);
  assert.deepEqual(roles, [{ role: 'main', stopped: 1, refused: 0, passing: 0, needsGitHub: 0, errored: 1, reasons: [] }]);
  assert.match(report({ roles, results: [] }), /^ {2}main +1 +0 +0 +0 +1$/m);
});
