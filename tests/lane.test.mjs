// #323: the orchestrator sends a lane a brief of four parts and reads its result back as data that
// matches one schema file in the plugin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA, SCHEMA_FILE, brief, check, lanes, result } from '../plugins/bstack/scripts/lane.mjs';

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

test('a brief refuses a step list in every part, not prose that starts with the word Step', () => {
  const steps = ['Step 1: open the file', 'Step one: run the tests', 'step 2 - edit', 'Step #3: push', 'Fix it:\n  Step 12. merge', '1. open the file\n2. edit', 'Fix it:\n2) edit'];
  for (const text of steps) {
    assert.throws(() => brief({ ...BUILD, goal: text }), /no numbered steps/, `goal: ${text}`);
    assert.throws(() => brief({ ...BUILD, done: text }), /no numbered steps/, `done: ${text}`);
    assert.throws(() => brief({ ...BUILD, constraints: ['No deploys.', text] }), /no numbered steps/, `constraint: ${text}`);
  }
  const prose = ['Step counter shows the right total', 'Stepper buttons keep their focus ring', 'Step two-factor login down to one prompt', 'Step tenants through the upgrade', 'Show the wizard.\nStep titles stay visible'];
  for (const text of prose) {
    assert.ok(brief({ ...BUILD, goal: text }).startsWith(`Goal: ${text}\n`), text);
    assert.ok(brief({ ...BUILD, done: text }).includes(`Done when: ${text}\n`), text);
    assert.ok(brief({ ...BUILD, constraints: [text] }).includes(`- ${text}\n`), text);
  }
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

// #359: a lane can report where bstack itself got in its way; the field is optional.
const PROBLEMS = [{ kind: 'script_failed', detail: 'checks.mjs crashed on a path with a space' }, { kind: 'other', detail: 'x' }];

test('a result with harness problems and one without both parse', () => {
  assert.equal(result(JSON.stringify({ ...MERGED, harness_problems: PROBLEMS })), JSON.stringify({ ...MERGED, harness_problems: PROBLEMS }));
  assert.equal(result(JSON.stringify(MERGED)), JSON.stringify(MERGED));
  assert.deepEqual(check({ ...MERGED, harness_problems: [] }), []);
});

test('a harness problem with an unknown kind or without detail names the field', () => {
  assert.deepEqual(check({ ...MERGED, harness_problems: [{ kind: 'flaky', detail: 'x' }] }),
    ['result.harness_problems[0].kind: "flaky" is not one of script_failed, rule_in_the_way, tool_failed_silently, other']);
  assert.deepEqual(check({ ...MERGED, harness_problems: [PROBLEMS[0], { kind: 'other' }] }), ['result.harness_problems[1]: missing detail']);
  const bad = run('result', JSON.stringify({ ...MERGED, harness_problems: [{ kind: 'rule_in_the_way' }] }));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /harness_problems\[0\]: missing detail/);
});

test('the Result form asks for problems with bstack: the script or tool, and what happened', () => {
  const form = brief(BUILD).split('Result form:')[1];
  assert.match(form, /^Optional: harness_problems\. Each time bstack itself got in your way\..*which script, rule or tool, and what happened\.$/m);
  assert.ok(!SCHEMA.required.includes('harness_problems'));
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

// #326: a renewed orchestrator finds its lanes in the T3 thread list by parent and title alone.
const ME = 'thread:orchestrator';
const thread = (title, status, parentThreadId = ME) => ({ threadId: `t-${title}`, title, status, parentThreadId, link: `[${title}](t3-thread://x)` });
const PAGE = {
  currentThreadId: ME,
  threads: [
    thread('o/r#7 Build the board', 'running'),
    thread('o/r#8 Renewal', 'completed'),
    thread('a.b/c-d#12 Fix the export', 'waiting'),
    thread('o/r#9 Someone else', 'running', 'thread:other'),
    thread('Plan the spec', 'running'),
    { ...thread('o/r#10 no parent', 'running'), parentThreadId: null },
  ],
};

test('lanes are the threads this orchestrator started, named <owner/repo>#<n>', () => {
  const out = lanes(PAGE);
  assert.deepEqual(out.lanes.map(l => [l.repo, l.ticket, l.status, l.running]), [
    ['o/r', 7, 'running', true], ['o/r', 8, 'completed', false], ['a.b/c-d', 12, 'waiting', null],
  ]);
  assert.deepEqual(out.repos, ['a.b/c-d', 'o/r']);
  assert.equal(out.board, '-R a.b/c-d -R o/r');
  assert.equal(out.lanes[0].thread, 't-o/r#7 Build the board');
});

test('#338: running is true or false only for statuses known to be so; any other is null and shown as it is', () => {
  const runningOf = status => {
    const [lane] = lanes({ currentThreadId: ME, threads: [thread('o/r#5 x', status)] }).lanes;
    assert.equal(lane.status, status);
    return lane.running;
  };
  for (const status of ['running', 'starting', 'preparing', 'queued']) assert.equal(runningOf(status), true, status);
  for (const status of ['idle', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back']) assert.equal(runningOf(status), false, status);
  for (const status of ['waiting', 'brand_new']) assert.equal(runningOf(status), null, status);
});

test('a successor also picks up the lanes of the thread it replaced, over several pages', () => {
  const next = { currentThreadId: 'thread:successor', threads: [thread('o/r#11 New lane', 'starting', 'thread:successor')] };
  const out = lanes([{ ...PAGE, currentThreadId: 'thread:successor' }, next], [ME]);
  assert.deepEqual(out.lanes.map(l => l.ticket), [7, 8, 12, 11]);
  assert.throws(() => lanes({ threads: [] }), /currentThreadId/);
});

test('the lanes command reads the thread list from stdin', () => {
  const ok = spawnSync(process.execPath, [SCRIPT, 'lanes', 'thread:other'], { input: `﻿${JSON.stringify(PAGE)}`, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout).lanes.map(l => l.ticket), [7, 8, 12, 9]);
});

test('the skill points at the schema file and the commands it runs', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'plugins', 'bstack', 'skills', 'orchestrator', 'SKILL.md'), 'utf8');
  assert.match(skill, /\]\(lane-result\.schema\.json\)/);
  for (const cmd of ['<bstack scripts>/model.mjs" lane', '<bstack scripts>/lane.mjs" brief', '<bstack scripts>/lane.mjs" result', '<bstack scripts>/lane.mjs" lanes', '<bstack scripts>/tracker.mjs" board']) assert.ok(skill.includes(cmd), cmd);
  assert.ok(skill.includes('`<owner/repo>#<n> <ticket title>`'), 'lane titles are what a renewal finds lanes by');
  assert.match(skill, /freshContext: true/);
  const renewal = skill.slice(skill.indexOf('## Renewal'), skill.indexOf('## To the owner'));
  const [before, after] = renewal.split('After a renewal, before anything else:');
  for (const part of ['`Spec: <url>`', '`Owner said:`', '`Queue so far:`']) {
    assert.ok(before.includes(part), `a renewal inside a queue sends ${part} (#864)`);
    assert.ok(after.includes(part), `the renewed thread reads ${part} (#864)`);
  }
  assert.doesNotMatch(renewal, /post one comment on the spec/, 'machine names and link errors stay out of GitHub (#864)');
});

test('#537: lanes on a linked machine are found by who delegated them, each with its machine', () => {
  const far = (title, from) => ({ ...thread(title, 'running', null), link: `[x](t3-thread://v2/mach2/t-${title})`, delegatedFrom: { environmentId: 'mach1', threadId: from } });
  const near = { ...thread('o/r#7 near', 'running'), link: '[x](t3-thread://v2/mach1/t-7)' };
  const out = lanes([{ currentThreadId: ME, threads: [near] }, { currentThreadId: null, threads: [far('o/r#8 far', ME), far('o/r#9 other', 'thread:other')] }]);
  assert.deepEqual(out.lanes.map(l => [l.ticket, l.machine]), [[7, 'mach1'], [8, 'mach2']]);
});

// #603: a lane that builds several tickets in one PR names them all, in its title and in its result.
test('#603: the title of a batch lane names its tickets, and its result each ticket\'s PR and state', () => {
  const [batch, one] = lanes({ currentThreadId: ME, threads: [thread('o/r#7+9+12 Three in one', 'running'), thread('o/r#8 3+4 is 7', 'running')] }).lanes;
  assert.deepEqual([batch.ticket, batch.tickets, one.ticket, one.tickets], [7, [7, 9, 12], 8, undefined]);
  const row = (ticket, pr, state) => ({ ticket, pr, state });
  const done = { ...MERGED, batch: [row(7, 9, 'merged'), row(8, 10, 'merged'), row(11, null, 'released')] };
  assert.equal(result(JSON.stringify(done)), JSON.stringify(done));
  assert.throws(() => result(JSON.stringify({ ...done, batch: [row(7, 9, 'merged'), row(8, 10, 'capped')] })), /state merged needs #8 merged or released, not capped/);
  assert.deepEqual(check({ ...MERGED, batch: [{ ticket: 7, state: 'merged' }] }), ['result.batch[0]: missing pr']);
  assert.match(brief(BUILD), /^Optional: batch\. Only from a lane with several tickets/m);
});
