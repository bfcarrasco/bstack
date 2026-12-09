import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { friction, guardReasonOf, readCalls, reasonKey, report } from '../plugins/bstack/scripts/friction-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'friction-report');
const lanesFixture = path.join(here, 'fixtures', 'friction-lanes');
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'friction-report.mjs');
const range = { configDirs: [fixture], since: '2026-11-21', until: '2026-11-25' };
const cli = (...args) => execFileSync(process.execPath, [script, '--since', range.since, '--until', range.until, ...args, fixture], { encoding: 'utf8' });
const lanesCli = (...args) => execFileSync(process.execPath, [script, '--since', range.since, '--until', range.until, ...args, lanesFixture], { encoding: 'utf8' });

test('a tool call stored on the assistant line and again on api-request-blob lines counts once', async () => {
  const { files, calls } = await readCalls(range);
  assert.equal(files, 4);
  assert.deepEqual(calls.map(c => c.id).sort(), ['a1', 'm1', 'm2', 'n1', 'r1', 'r2', 'r3', 'r4']);
});

test('per role: tool calls, shell calls, guard stops and stops per shell call', async () => {
  const { total } = friction(await readCalls(range));
  assert.deepEqual(total.roles, [
    { role: 'bstack:reviewer', calls: 4, shell: 3, stops: 2, stopShare: 2 / 3 },
    { role: 'main', calls: 3, shell: 2, stops: 1, stopShare: 0.5 },
    { role: 'bstack:adversary', calls: 1, shell: 1, stops: 1, stopShare: 1 },
  ]);
});

test('only a PreToolUse hook error from the guard is a stop', () => {
  assert.equal(guardReasonOf('PreToolUse:Bash hook error: [x]: bstack guard: No.\n\nThis hook comes from the bstack@bstack plugin.'), 'No.');
  assert.equal(guardReasonOf('bstack guard: printed by a command'), null);
  assert.equal(guardReasonOf('PreToolUse:Bash hook error: another hook said no'), null);
  assert.equal(guardReasonOf(''), null);
});

test('stops group by the refused sentence, or the first one, with shas, numbers and paths normalised', async () => {
  assert.equal(reasonKey('Long preamble. Refused: git show 0123abcd:src/a.js is not on the list. Report it.'), 'git show <sha>:<path> is not on the list.');
  assert.equal(reasonKey('PR 12 already has a verdict for head 9f8e7d6. Push first.'), 'PR <n> already has a verdict for head <sha>.');
  assert.equal(reasonKey('Allowlisted only. Refused: . is not on the list. Report it.'), '. is not on the list.');
  const { total } = friction(await readCalls(range));
  assert.deepEqual(total.reasons, [
    { reason: 'git checkout -q <sha> is not on the list.', stops: 2, roles: { 'bstack:reviewer': 2 } },
    { reason: 'Direct push to main is blocked.', stops: 1, roles: { main: 1 } },
    { reason: 'cp on <path>, outside its own worktree.', stops: 1, roles: { 'bstack:adversary': 1 } },
  ]);
});

test('the plugin version comes from the transcript, a subagent falls back to its session, else unknown', async () => {
  const { versions } = friction(await readCalls(range));
  const roles = Object.fromEntries(versions.map(v => [v.version, v.roles.map(r => `${r.role} ${r.stops}/${r.shell}`)]));
  assert.deepEqual(roles, {
    aaaaaaaaaaaa: ['bstack:reviewer 2/3', 'main 1/1'],
    bbbbbbbbbbbb: ['bstack:adversary 1/1'],
    unknown: ['main 0/1'],
  });
});

test('the since and until days bound the calls', async () => {
  assert.equal((await readCalls({ ...range, until: '2026-11-24' })).calls.length, 7);
  assert.equal((await readCalls({ ...range, since: '2026-11-19' })).calls.length, 9);
});

test('a config dir without transcripts reports zero', async () => {
  const empty = friction(await readCalls({ ...range, configDirs: [path.join(fixture, 'missing')] }));
  assert.deepEqual(empty, { files: 0, total: { roles: [], reasons: [] }, versions: [], harness: { laneResults: 0, kinds: [] } });
  assert.match(report(empty), /^0 tool calls in 0 transcript files, 0 guard stops/);
});

test('the CLI prints a text report and, with --json, the same numbers as JSON', () => {
  const text = cli();
  assert.match(text, /^8 tool calls in 4 transcript files, 4 guard stops$/m);
  assert.match(text, /^Plugin version bbbbbbbbbbbb$/m);
  assert.match(text, /^ {2}bstack:reviewer +4 +3 +2 +66\.7 %$/m);
  assert.match(text, /^ {6}2 {2}git checkout -q <sha> is not on the list\. \(bstack:reviewer 2\)$/m);
  const json = JSON.parse(cli('--json'));
  assert.equal(json.since, range.since);
  assert.deepEqual(json.versions.map(v => v.version), ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'unknown']);
});

test('a bad date or an unknown option stops with an error', () => {
  const run = spawnSync(process.execPath, [script, '--json', '--repos', 'x'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /friction-report failed: unknown option --repos/);
  assert.match(spawnSync(process.execPath, [script, '--since', 'monday'], { encoding: 'utf8' }).stderr, /--since needs a date/);
});

// #359: harness problems come from the lane results the orchestrator read with `lane.mjs result`, once each.
const GROUPED = [
  { kind: 'script_failed', count: 2, problems: [
    { ticket: 7, detail: 'checks.mjs crashed on a file name with a space' },
    { ticket: 8, detail: 'tracker.mjs next printed nothing and exited 0' }] },
  { kind: 'rule_in_the_way', count: 1, problems: [{ ticket: 7, detail: 'the guard refused git worktree remove on its own worktree' }] },
];

test('harness problems from lane results group by kind, in text and --json', async () => {
  const { harness } = friction(await readCalls({ ...range, configDirs: [lanesFixture] }));
  assert.deepEqual(harness, { laneResults: 3, kinds: GROUPED });
  const text = lanesCli();
  assert.match(text, /^Harness problems: 3 in 3 lane results\n {2}script_failed 2\n {4}#7: checks\.mjs crashed on a file name with a space\n {4}#8: tracker\.mjs next printed nothing and exited 0\n {2}rule_in_the_way 1\n {4}#7: the guard refused/m);
  assert.doesNotMatch(text, /not read by lane\.mjs/);
  assert.deepEqual(JSON.parse(lanesCli('--json')).harness, { laneResults: 3, kinds: GROUPED });
});

test('a transcript without lane results prints no harness problems and does not fail', () => {
  assert.match(cli(), /^Harness problems: 0 in 0 lane results$/m);
  assert.doesNotMatch(cli(), /script_failed|rule_in_the_way/);
  assert.deepEqual(JSON.parse(cli('--json')).harness, { laneResults: 0, kinds: [] });
});
