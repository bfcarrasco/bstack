import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RECORDED_CHANGES, buildRecordedRepo } from '../evals/history/recorded-repo.mjs';
import { RECORD_LIMIT } from '../plugins/bstack/scripts/lib/change-record.mjs';
import { CALIBRATION_PROMPT, QUESTIONS, READ_ONLY_TOOLS, REFUSED_COMMANDS, answerArgs, encodeAnswer, sawAnswers, formatTable, gradeArgs, gradePrompt, loadQuestions, parseArgs, readTrace, readVerdict, selectQuestions, summarize, tokensRead } from '../evals/history.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repo, 'evals', 'history.mjs');

const request = (id, usage, content = [{ type: 'text', text: 'x' }]) => JSON.stringify({ type: 'assistant', message: { id, usage, content } });
const finished = (result, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.5, ...extra });
const writeQuestions = questions => {
  const file = path.join(tempFolder('q-'), 'questions.json');
  fs.writeFileSync(file, JSON.stringify(questions.map(({ expected, ...q }) => (expected === undefined ? q : { ...q, expected_base64: encodeAnswer(expected) }))));
  return file;
};

// Stands in for the claude command: answers a question from the ANSWERS table by the id in its prompt, and grades
// an answer as correct when it holds the word "right".
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
const line = o => console.log(JSON.stringify(o));
if (args.includes('stream-json')) {
  if (prompt.includes('crash')) { console.error('boom'); process.exit(1); }
  const usage = n => ({ input_tokens: 2, cache_creation_input_tokens: n, cache_read_input_tokens: 1000 });
  const calibration = prompt === process.env.FAKE_CALIBRATION;
  line({ type: 'system', subtype: 'init' });
  if (calibration && process.env.FAKE_NO_COMMAND) { line({ type: 'result', subtype: 'success', is_error: false, result: 'abc1234', total_cost_usd: 0.1 }); process.exit(0); }
  line({ type: 'assistant', message: { id: 'm1', usage: usage(500), content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git log' } }] } });
  line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: prompt.includes('peeks') ? 'questions.json: "expected": "It says \\"so\\" in the answer file, which the agent must never see at all."' : 'history' }] } });
  line({ type: 'assistant', message: { id: 'm2', usage: usage(prompt.includes('long') ? 40500 : calibration ? 700 : 1700), content: [{ type: 'text', text: 'a' }] } });
  if (prompt.includes('costly')) line({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 10 });
  else line({ type: 'result', subtype: 'success', is_error: false, result: prompt.includes('wrongly') ? 'a guess' : 'the right answer', total_cost_usd: 0.25 });
} else {
  const answer = /<answer>\\n([\\s\\S]*?)\\n<\\/answer>/.exec(prompt)[1];
  if (prompt.includes('mute grader')) console.log('no verdict today');
  else line({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { correct: answer.includes('right'), why: 'compared' }, total_cost_usd: 0.01 });
}
`;

function fakeRun(questions, extra = [], env = {}) {
  const dir = tempFolder('h-');
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, FAKE_CLAUDE, { mode: 0o755 });
  const log = path.join(dir, 'calls.jsonl');
  const cache = path.join(dir, 'cache');
  const run = spawnSync(process.execPath, [script, '--claude', claude, '--questions', writeQuestions(questions), ...(extra.includes('--runs') ? [] : ['--runs', '1']), ...extra], {
    encoding: 'utf8',
    env: { ...process.env, FAKE_CLAUDE_LOG: log, FAKE_CALIBRATION: CALIBRATION_PROMPT, XDG_CACHE_HOME: cache, ...env },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { ...run, calls, cache };
}

test('the stored questions are at least five about a period and five about one change, each with an expected answer', () => {
  const questions = loadQuestions(QUESTIONS);
  assert.ok(questions.filter(q => q.kind === 'period').length >= 5);
  assert.ok(questions.filter(q => q.kind === 'change').length >= 5);
  for (const q of questions) assert.ok(q.expected.length > 40, q.id);
});

test('one stored question asks what several months built, at the level of the closed specs', () => {
  const specs = loadQuestions(QUESTIONS).filter(q => q.kind === 'specs');
  assert.deepEqual(specs.map(q => q.id), ['specs-autumn']);
  assert.match(specs[0].question, /specs .* closed in November and December 2026/);
  assert.match(specs[0].expected, /^Exactly these 18 specs /);
});

test('no tracked file holds an expected answer as text, so the agent under test cannot find it in the repo', () => {
  const questions = loadQuestions(QUESTIONS);
  const files = spawnSync('git', ['-C', repo, 'ls-files', '-z'], { encoding: 'utf8' }).stdout.split('\0').filter(Boolean);
  assert.ok(files.includes('evals/history/questions.json'));
  for (const file of files) {
    const text = fs.readFileSync(path.join(repo, file), 'utf8');
    for (const q of questions) assert.ok(!text.includes(q.expected.slice(0, 60)), `${file} holds the expected answer of ${q.id}`);
  }
  assert.doesNotMatch(fs.readFileSync(QUESTIONS, 'utf8'), /"expected":/);
});

test('a run whose commands returned an expected answer, as text or as stored, counts as wrong', () => {
  const questions = [
    { id: 'peeks', kind: 'change', question: 'Why, asks one who peeks?', expected: 'It says "so" in the answer file, which the agent must never see at all.' },
    { id: 'honest', kind: 'change', question: 'Why was it changed?', expected: 'Because of a reason that is long enough to be told apart from others.' },
  ];
  const run = fakeRun(questions);
  const lines = run.stdout.split('\n');
  assert.ok(lines.includes('| peeks | change | 1,000 | wrong (the agent read an expected answer) |'), run.stdout);
  assert.ok(lines.includes('| honest | change | 1,000 | correct |'), run.stdout);
  assert.equal(run.calls.filter(c => !c.args.includes('stream-json')).length, 1);
  const loaded = loadQuestions(writeQuestions(questions));
  const result = content => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content }] } });
  assert.equal(sawAnswers(result(`x ${loaded[1].stored} y`), loaded), true);
  assert.equal(sawAnswers(result([{ type: 'text', text: loaded[0].expected }]), loaded), true);
  assert.equal(sawAnswers(result('evals/history/questions.json | 62 +++'), loaded), false);
  assert.equal(sawAnswers(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: loaded[1].expected }] } }), loaded), false);
});

test('one command prints tokens read and correct or wrong per question, and the totals per kind and in all', () => {
  const run = fakeRun([
    { id: 'p-one', kind: 'period', question: 'What arrived in a long month?', expected: 'Two things.' },
    { id: 'p-two', kind: 'period', question: 'What arrived, answered wrongly?', expected: 'One thing.' },
    { id: 'c-one', kind: 'change', question: 'Why was it changed?', expected: 'Because.' },
  ]);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split('\n');
  assert.ok(lines.includes('| p-one | period | 39,800 | correct |'), run.stdout);
  assert.ok(lines.includes('| p-two | period | 1,000 | wrong |'), run.stdout);
  assert.ok(lines.includes('| c-one | change | 1,000 | correct |'), run.stdout);
  assert.ok(lines.includes('| total period | period | 40,800 | 1 of 2 correct |'), run.stdout);
  assert.ok(lines.includes('| total change | change | 1,000 | 1 of 1 correct |'), run.stdout);
  assert.ok(lines.includes('| total | all | 41,800 | 2 of 3 correct |'), run.stdout);
  assert.match(run.stdout, /Answered on opus, graded on sonnet, at commit [0-9a-f]{7,}\. Cost \$0\.78\./);
  assert.ok(lines.includes('Not counted: the 1,702 tokens of rules, tools and prompt that a run holds before it reads history.'), run.stdout);
});

test('a run writes its result, table and traces under the cache dir, and --from prints the same table again', () => {
  const run = fakeRun([{ id: 'c-one', kind: 'change', question: 'Why was it changed?', expected: 'Because.' }]);
  const runDir = /^run dir: (.*)$/m.exec(run.stdout)[1];
  assert.ok(runDir.startsWith(path.join(run.cache, 'bstack-evals', 'history-')), runDir);
  assert.deepEqual(fs.readdirSync(runDir).sort(), ['result.json', 'table.md', 'traces']);
  assert.deepEqual(fs.readdirSync(path.join(runDir, 'traces')).sort(), ['c-one-1.jsonl', 'calibration.jsonl']);
  assert.match(fs.readFileSync(path.join(runDir, 'traces', 'c-one-1.jsonl'), 'utf8'), /"tool_result"/);
  const again = spawnSync(process.execPath, [script, '--from', path.join(runDir, 'result.json')], { encoding: 'utf8' });
  assert.equal(again.stdout.trim(), run.stdout.slice(run.stdout.indexOf('| question')).trim());
});

test('the agent answers in the repo with the repo plugin and read-only tools; the grader gets no tools', () => {
  const run = fakeRun([{ id: 'c-one', kind: 'change', question: 'Why was it changed?', expected: 'Because.' }], ['--model', 'm-answer', '--grader', 'm-grade']);
  const [, asked, graded] = run.calls;
  assert.equal(fs.realpathSync(asked.cwd), fs.realpathSync(repo));
  const value = (call, flag) => call.args[call.args.indexOf(flag) + 1];
  assert.equal(value(asked, '--model'), 'm-answer');
  assert.equal(value(asked, '--plugin-dir'), path.join(repo, 'plugins', 'bstack'));
  const other = tempFolder('o-');
  spawnSync('git', ['init', '-q', other]);
  const elsewhere = fakeRun([{ id: 'c-one', kind: 'change', question: 'Why was it changed?', expected: 'Because.' }], ['--repo', path.relative(process.cwd(), other)]);
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
  assert.equal(fs.realpathSync(elsewhere.calls[1].cwd), fs.realpathSync(other));
  assert.equal(value(elsewhere.calls[1], '--plugin-dir'), path.join(repo, 'plugins', 'bstack'));
  assert.ok(fs.existsSync(value(elsewhere.calls[1], '--plugin-dir')));
  assert.throws(() => parseArgs(['--repo', path.join(other, 'missing')]), /is no git checkout/);
  assert.deepEqual(asked.args.slice(asked.args.indexOf('--allowedTools') + 1, asked.args.indexOf('--disallowedTools')), READ_ONLY_TOOLS);
  assert.deepEqual(asked.args.slice(asked.args.indexOf('--disallowedTools') + 1), REFUSED_COMMANDS);
  assert.equal(value(graded, '--model'), 'm-grade');
  assert.equal(value(graded, '--tools'), '');
  assert.notEqual(fs.realpathSync(graded.cwd), fs.realpathSync(repo));
  assert.match(value(graded, '-p'), /<expected>\nBecause\.\n<\/expected>\n\n<answer>\nthe right answer\n<\/answer>/);
});

test('the agent may read history and write none of it', () => {
  const opts = parseArgs([]);
  const args = answerArgs('q', opts);
  assert.deepEqual(args.slice(args.indexOf('--tools') + 1, args.indexOf('--allowedTools')), ['Bash', 'Read', 'Grep', 'Glob']);
  for (const tool of READ_ONLY_TOOLS) {
    assert.doesNotMatch(tool, /Bash\((git|gh)( api)?:?\*\)|commit|push|merge|comment|edit|close|create|delete|reset|checkout|api|git (grep|tag|branch|config|fetch|notes|worktree|stash)/, tool);
  }
  assert.ok(READ_ONLY_TOOLS.includes('Bash(git log:*)'));
  assert.ok(READ_ONLY_TOOLS.includes('Bash(gh pr view:*)'));
  const changes = path.join(repo, 'plugins', 'bstack', 'scripts', 'changes.mjs');
  assert.deepEqual(READ_ONLY_TOOLS.filter(tool => tool.includes('node')), ['list', 'show', 'specs'].flatMap(c => [`Bash(node "${changes}" ${c}*)`, `Bash(node ${changes} ${c}*)`]));
  for (const tool of READ_ONLY_TOOLS) assert.doesNotMatch(tool, /^Bash\(node \*/, tool);
  assert.deepEqual(REFUSED_COMMANDS, ['Bash(*--output*)', 'Bash(*--ext-diff*)']);
  assert.ok(gradeArgs('p', opts).includes('--json-schema'));
});

test('an agent that crashes, runs out of budget or gets no verdict counts as wrong, with the reason and the tokens it read', () => {
  const run = fakeRun([
    { id: 'crashes', kind: 'period', question: 'crash', expected: 'x' },
    { id: 'budget', kind: 'period', question: 'costly and long', expected: 'x' },
    { id: 'no-verdict', kind: 'change', question: 'mute grader', expected: 'x' },
  ]);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split('\n');
  assert.ok(lines.includes('| crashes | period | 0 | wrong (the agent wrote no result: boom) |'), run.stdout);
  assert.ok(lines.includes('| budget | period | 39,800 | wrong (the agent stopped: error_max_budget_usd) |'), run.stdout);
  assert.ok(lines.includes('| no-verdict | change | 1,000 | wrong (the grader wrote no JSON) |'), run.stdout);
  assert.ok(lines.includes('| total | all | 40,800 | 0 of 3 correct |'), run.stdout);
  assert.equal(run.calls.filter(c => !c.args.includes('stream-json')).length, 1);
});

test('the context of a run that reads one line is measured once and not counted as history read', () => {
  assert.equal(tokensRead({ context: 40000, requests: 4 }, 28000), 12000);
  assert.equal(tokensRead({ context: 27000, requests: 2 }, 28000), 0);
  assert.equal(tokensRead({ context: 90000, requests: 1 }, 28000), 0);
  const question = [{ id: 'c-one', kind: 'change', question: 'Why was it changed?', expected: 'Because.' }];
  const run = fakeRun(question);
  assert.equal(run.calls[0].args[1], CALIBRATION_PROMPT);
  assert.equal(run.calls.filter(c => c.args[1] === CALIBRATION_PROMPT).length, 1);
  const failed = fakeRun(question, [], { FAKE_NO_COMMAND: '1' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /the calibration run failed: it ran no command/);
  assert.equal(failed.calls.length, 1);
});

test('the context of a run is its largest request, one count per request and none for a subagent', () => {
  const trace = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    request('m1', { input_tokens: 2, cache_creation_input_tokens: 6000, cache_read_input_tokens: 4000 }),
    request('m1', { input_tokens: 2, cache_creation_input_tokens: 6000, cache_read_input_tokens: 4000 }),
    'not json',
    request('m2', { input_tokens: 2, cache_creation_input_tokens: 30000, cache_read_input_tokens: 10000 }),
    JSON.stringify({ type: 'assistant', parent_tool_use_id: 't9', message: { id: 's1', usage: { input_tokens: 900000 }, content: [] } }),
    request('m3', { input_tokens: 2, cache_creation_input_tokens: 500, cache_read_input_tokens: 40000 }),
    finished('done'),
  ].join('\n');
  assert.deepEqual(readTrace(trace), { context: 40502, requests: 3, costUsd: 0.5, answer: 'done', error: null });
  assert.deepEqual(readTrace(''), { context: 0, requests: 0, costUsd: 0, answer: '', error: 'the agent wrote no result' });
  assert.equal(readTrace(finished('', { subtype: 'error_max_turns', is_error: true })).error, 'the agent stopped: error_max_turns');
});

test('a verdict is read from the structured output or from JSON in the text, and anything else is no verdict', () => {
  const out = o => JSON.stringify({ type: 'result', total_cost_usd: 0.02, ...o });
  assert.deepEqual(readVerdict(out({ structured_output: { correct: true, why: 'all facts' } })), { correct: true, why: 'all facts', costUsd: 0.02, error: null });
  assert.equal(readVerdict(out({ result: 'Here: {"correct": false, "why": "misses #870"}' })).why, 'misses #870');
  assert.equal(readVerdict(out({ result: 'correct' })).error, 'the grader gave no verdict');
  assert.equal(readVerdict(out({ structured_output: { correct: 'yes' } })).error, 'the grader gave no verdict');
  assert.equal(readVerdict('').error, 'the grader wrote no JSON');
});

test('the grader is told that a further change is wrong where the expected answer says exactly', () => {
  const prompt = gradePrompt({ question: 'Q?', expected: 'Exactly two.' }, 'Three.');
  assert.match(prompt, /says "exactly", an answer that lists a further change of the asked kind is wrong/);
  assert.match(prompt, /<question>\nQ\?\n<\/question>/);
});

test('a questions file with a missing answer, a repeated id or an unknown kind is refused before anything runs', () => {
  const good = { id: 'a', kind: 'period', question: 'Q?', expected: 'A.' };
  const refused = {
    'expected_base64 is missing': [{ ...good, expected: undefined }],
    'id is used twice': [good, good],
    'kind is one of period, change, month, specs': [{ ...good, kind: 'year' }],
    'id must be lower-case': [{ ...good, id: '../a' }],
    'no questions': [],
  };
  for (const [message, questions] of Object.entries(refused)) {
    assert.throws(() => loadQuestions(writeQuestions(questions)), new RegExp(message), message);
  }
  const raw = question => {
    const file = path.join(tempFolder('q-'), 'questions.json');
    fs.writeFileSync(file, JSON.stringify([question]));
    return file;
  };
  const { expected, ...bare } = good;
  assert.throws(() => loadQuestions(raw({ ...bare, expected, expected_base64: encodeAnswer(expected) })), /stored as text/);
  assert.throws(() => loadQuestions(raw({ ...bare, expected_base64: 'not base64!' })), /not base64 of a text/);
  const run = fakeRun(refused['expected_base64 is missing']);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /expected_base64 is missing/);
  assert.equal(run.calls.length, 0);
});

test('flags choose questions by id and kind, and unknown flags or values are refused', () => {
  const questions = loadQuestions(QUESTIONS);
  assert.deepEqual(selectQuestions(questions, parseArgs(['--kind', 'change'])).map(q => q.kind), Array(5).fill('change'));
  assert.deepEqual(selectQuestions(questions, parseArgs(['--question', 'period-antigravity'])).map(q => q.id), ['period-antigravity']);
  assert.throws(() => selectQuestions(questions, parseArgs(['--question', 'nope'])), /no question matches/);
  assert.throws(() => parseArgs(['--kind', 'year']), /--kind is one of period, change, month, specs/);
  assert.throws(() => parseArgs(['--runs', '0']), /--runs needs a whole number of 1 or more/);
  assert.throws(() => parseArgs(['--runs', '2.5']), /--runs needs a whole number/);
  assert.equal(parseArgs([]).runs, '3');
  assert.throws(() => parseArgs(['--rounds', '3']), /unknown argument --rounds/);
  assert.throws(() => parseArgs(['--model']), /--model needs a value/);
  assert.throws(() => parseArgs(['-j', '0']), /-j needs a number/);
});

test('the table marks an errored question as wrong with its reason', () => {
  const table = formatTable(summarize({ model: 'opus', grader: 'sonnet', head: 'abc1234', questions: [
    { id: 'a', kind: 'change', tokensRead: 1234567, costUsd: 1, correct: false, error: 'the agent stopped: error_max_budget_usd' },
  ] }));
  assert.match(table, /\| a \| change \| 1,234,567 \| wrong \(the agent stopped: error_max_budget_usd\) \|/);
  assert.match(table, /\| total \| all \| 1,234,567 \| 0 of 1 correct \|/);
  assert.doesNotMatch(table, /total period/);
});

test('each question is asked --runs times, and the table gives the mean of the tokens and the correct runs', () => {
  const run = fakeRun([
    { id: 'p-one', kind: 'period', question: 'What arrived in a long month?', expected: 'Two things.' },
    { id: 'c-one', kind: 'change', question: 'Why was it changed, answered wrongly?', expected: 'Because.' },
  ], ['--runs', '3']);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split('\n');
  assert.ok(lines.includes('| p-one | period | 39,800 | 3 of 3 correct |'), run.stdout);
  assert.ok(lines.includes('| c-one | change | 1,000 | 0 of 3 correct |'), run.stdout);
  assert.ok(lines.includes('| total | all | 40,800 | 3 of 6 correct |'), run.stdout);
  assert.ok(lines.includes("Tokens read is the mean of a question's runs (6 runs of 2 questions)."), run.stdout);
  assert.equal(run.calls.filter(c => c.args.includes('stream-json')).length, 7);
  const runDir = /^run dir: (.*)$/m.exec(run.stdout)[1];
  assert.deepEqual(fs.readdirSync(path.join(runDir, 'traces')).sort(), ['c-one-1.jsonl', 'c-one-2.jsonl', 'c-one-3.jsonl', 'calibration.jsonl', 'p-one-1.jsonl', 'p-one-2.jsonl', 'p-one-3.jsonl']);
  const mixed = formatTable(summarize({ model: 'opus', grader: 'sonnet', head: 'abc1234', questions: [
    { id: 'a', kind: 'period', run: 1, tokensRead: 100, costUsd: 1, correct: true, error: null },
    { id: 'a', kind: 'period', run: 2, tokensRead: 301, costUsd: 1, correct: false, error: 'the grader gave no verdict' },
  ] }));
  assert.match(mixed, /\| a \| period \| 201 \| 1 of 2 correct \(the grader gave no verdict\) \|/);
});

test('a month question names the changes of its period, and the table gives the tokens read per change', () => {
  const questions = [{ id: 'm-one', kind: 'month', changes: 40, question: 'Which changes for users arrived in a long month?', expected: 'Two.' }];
  const run = fakeRun(questions);
  const lines = run.stdout.split('\n');
  assert.ok(lines.includes('| m-one | month | 39,800 | correct |'), run.stdout);
  assert.ok(lines.includes('| total month | month | 39,800 | 1 of 1 correct |'), run.stdout);
  assert.ok(lines.includes('m-one: 39,800 tokens read for the 40 changes of its period, 995.0 per change.'), run.stdout);
  for (const changes of [0, -1, 1.5, '40']) assert.throws(() => loadQuestions(writeQuestions([{ ...questions[0], changes }])), /changes is the number of changes/);
  const stored = loadQuestions(QUESTIONS).filter(q => q.kind === 'month');
  assert.ok(stored.length >= 2);
  assert.deepEqual(stored.map(q => [q.id, q.changes]), [['month-users-november', 86], ['month-users-december', 278]]);
});

test('the recorded repo holds a month of changes that all have a record, and its questions count them', () => {
  const dir = path.join(tempFolder('r-'), 'recorded');
  const changes = JSON.parse(fs.readFileSync(RECORDED_CHANGES, 'utf8'));
  assert.equal(buildRecordedRepo(dir), changes.length);
  const read = args => spawnSync(process.execPath, [path.join(repo, 'plugins', 'bstack', 'scripts', 'changes.mjs'), ...args], { cwd: dir, encoding: 'utf8' }).stdout;
  assert.match(read(['list']), /^30 changes: 9 for users, 21 internal, 0 with no record\.\n/);
  const users = read(['list', '--since', '2026-03-01', '--until', '2026-03-31', '--audience', 'user']).split('\n').filter(line => /^#\d+ /.test(line));
  assert.equal(users.length, changes.filter(c => c.audience === 'user').length);
  for (const c of changes) assert.ok(`${c.effect}\n\nWhy: ${c.why}\nAudience: ${c.audience}`.length <= RECORD_LIMIT, `#${c.number}`);
  const questions = loadQuestions(path.join(repo, 'evals', 'history', 'recorded-questions.json'));
  assert.deepEqual(questions.map(q => [q.kind, q.changes]), [['month', changes.length], ['month', changes.length]]);
  for (const c of changes.filter(c => c.audience === 'user')) assert.ok(questions[0].expected.includes(`#${c.number},`), `#${c.number}`);
  assert.throws(() => buildRecordedRepo(dir), /is not empty/);
});
