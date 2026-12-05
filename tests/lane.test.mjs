// #323: the orchestrator sends a lane a brief of four parts and reads its result back as data that
// matches one schema file in the plugin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA, SCHEMA_FILE, brief, check, result } from '../plugins/bstack/scripts/lane.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'plugins', 'bstack', 'scripts', 'lane.mjs');
const run = (mode, input) => spawnSync(process.execPath, [SCRIPT, mode], { input, encoding: 'utf8' });

const MERGED = { ticket: 7, pr: 9, state: 'merged', head: 'a'.repeat(40), open_findings: [], questions: [], decisions: ['kept the old flag: callers read it'] };
const BUILD = { goal: 'Build issue #7 in o/r.', done: 'The PR that says Closes #7 is merged.', constraints: ['No deploys.', 'Three rounds with blocking findings: stop with state capped.'] };

test('the schema file holds the lane result contract of the spec', () => {
  assert.deepEqual(SCHEMA.required, ['ticket', 'pr', 'state', 'head', 'open_findings', 'questions', 'decisions']);
  assert.deepEqual(SCHEMA.properties.state.enum, ['merged', 'capped', 'blocked', 'needs_owner']);
  assert.deepEqual(SCHEMA.properties.open_findings.items.required, ['id', 'title']);
  assert.equal(SCHEMA_FILE, path.join(ROOT, 'plugins', 'bstack', 'skills', 'orchestrator', 'lane-result.schema.json'));
});

test('a build brief has Goal, Done when, Constraints and Result form, in that order', () => {
  const text = brief(BUILD);
  const heads = text.split('\n').map(l => /^(Goal|Done when|Constraints|Result form):/.exec(l)?.[1]).filter(Boolean);
  assert.deepEqual(heads, ['Goal', 'Done when', 'Constraints', 'Result form']);
  assert.match(text, /- No deploys\./);
  for (const key of SCHEMA.required) assert.ok(text.includes(`"${key}"`), key);
});

test('an open task gets a goal and a done-when only', () => {
  const text = brief({ goal: 'Find out whether X can be read from a script.', done: 'An answer per source is a comment on #8.', open: true, constraints: ['ignored'] });
  assert.equal(text, 'Goal: Find out whether X can be read from a script.\n\nDone when: An answer per source is a comment on #8.\n');
});

test('a brief refuses steps and missing parts', () => {
  assert.throws(() => brief({ ...BUILD, goal: 'Fix it:\n1. open the file\n2. edit' }), /no numbered steps/);
  assert.throws(() => brief({ ...BUILD, constraints: ['Step one: run the tests'] }), /no numbered steps/);
  assert.match(brief({ ...BUILD, goal: '1.5x faster export.' }), /^Goal: 1\.5x faster export\./);
  assert.throws(() => brief({ goal: 'x' }), /Done when/);
  assert.throws(() => brief({ ...BUILD, constraints: 'No deploys.' }), /list of strings/);
});

test('a result is read from the last message, bare or fenced', () => {
  assert.equal(result(JSON.stringify(MERGED)), JSON.stringify(MERGED));
  assert.equal(result(`Merged.\n\n\`\`\`json\n${JSON.stringify(MERGED, null, 2)}\n\`\`\``), JSON.stringify(MERGED));
  assert.equal(result(`Done, here it is: ${JSON.stringify(MERGED)}`), JSON.stringify(MERGED));
  const asking = { ...MERGED, pr: null, head: null, state: 'needs_owner', questions: ['Deploy now? Recommended: no.'] };
  assert.equal(result(JSON.stringify(asking)), JSON.stringify(asking));
});

test('a result that does not fit the schema says what is wrong', () => {
  assert.deepEqual(check({ ...MERGED, state: 'done' }), ['result.state: "done" is not one of merged, capped, blocked, needs_owner']);
  assert.deepEqual(check({ ...MERGED, ticket: '7' }), ['result.ticket: is string, wants integer']);
  assert.deepEqual(check({ ...MERGED, open_findings: [{ id: 'F1' }] }), ['result.open_findings[0]: missing title']);
  assert.deepEqual(check({ ...MERGED, diff: '...' }), ['result: unknown field diff']);
  const { questions, ...noQuestions } = MERGED;
  assert.deepEqual(check(noQuestions), ['result: missing questions']);
  assert.throws(() => result('I merged it.'), /no JSON object/);
});

test('the command prints the result or exits 1 with the reason', () => {
  const ok = run('result', JSON.stringify(MERGED));
  assert.equal(ok.status, 0);
  assert.deepEqual(JSON.parse(ok.stdout), MERGED);
  const bad = run('result', JSON.stringify({ ...MERGED, state: 'done' }));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /result\.state/);
  assert.match(run('brief', JSON.stringify(BUILD)).stdout, /^Goal: Build issue #7/);
  assert.equal(run('brief', `﻿${JSON.stringify(BUILD)}`).status, 0, 'PowerShell pipes start with a byte order mark');
  assert.equal(run('nope', '').status, 2);
});

test('the skill points at the schema file and the commands it runs', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'plugins', 'bstack', 'skills', 'orchestrator', 'SKILL.md'), 'utf8');
  assert.match(skill, /\]\(lane-result\.schema\.json\)/);
  for (const cmd of ['scripts/model.mjs" lane', 'scripts/lane.mjs" brief', 'scripts/lane.mjs" result']) assert.ok(skill.includes(cmd), cmd);
});
