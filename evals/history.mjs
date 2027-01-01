#!/usr/bin/env node
// Asks an agent a fixed set of questions about a repo's history and prints, per question, the tokens
// it read and whether its answer matches the expected one. The agent runs headless in the repo with
// the repo's own plugin and read-only git and gh; a second model grades each answer. Tokens read is
// the largest context the agent reached, less the context of a run that reads one line. Each question is
// asked several times, and the table gives the mean.
//
//   node evals/history.mjs [--model opus] [--grader sonnet] [-j 4] [--runs 3] [--question <id>] [--kind period|change|month|specs]
//                          [--repo <dir>] [--questions <file>] [--max-cost-usd <usd per run>] [--claude <bin>]
//   node evals/history.mjs --from <result.json>     print the table of an earlier run
//   node evals/history.mjs --answers yes            print the expected answers as text
//   node evals/history.mjs --encode "<answer>"      print an expected answer as it is stored
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../plugins/bstack/scripts/lib/is-main.mjs';
import { cacheRoot } from './run.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const QUESTIONS = path.join(repoRoot, 'evals', 'history', 'questions.json');
// `month` asks for the changes of a whole month by audience; `period` for a few days or one subject; `specs` for what
// several months built, at the level of the closed specs.
export const KINDS = ['period', 'change', 'month', 'specs'];

// The plugin's read command for history, by the one path the rules give the agent, so that no other node program matches.
const CHANGES = path.join(repoRoot, 'plugins', 'bstack', 'scripts', 'changes.mjs');

// What the agent may run: reading history, never writing it. A read command the repo gets later is added here.
// `git grep` and `git tag` are left out: the first runs any program with -O, the second deletes tags.
export const READ_ONLY_TOOLS = [
  'Read', 'Grep', 'Glob',
  ...['log', 'show', 'diff', 'blame', 'rev-list', 'rev-parse', 'cat-file', 'ls-files'].map(c => `Bash(git ${c}:*)`),
  ...['pr view', 'pr list', 'pr diff', 'pr checks', 'issue view', 'issue list', 'search', 'repo view'].map(c => `Bash(gh ${c}:*)`),
  ...['list', 'show', 'specs'].flatMap(c => [`"${CHANGES}"`, CHANGES].map(script => `Bash(node ${script} ${c}*)`)),
];
// Options of the allowed git commands that write a file or run a program.
export const REFUSED_COMMANDS = ['--output', '--ext-diff'].map(option => `Bash(*${option}*)`);

export function parseArgs(argv) {
  const opts = { model: 'opus', grader: 'sonnet', concurrency: '4', runs: '3', question: null, kind: null, repo: repoRoot, questions: QUESTIONS, maxCost: '10', claude: 'claude', from: null, answers: null, encode: null };
  const takes = { '--model': 'model', '--grader': 'grader', '-j': 'concurrency', '--runs': 'runs', '--question': 'question', '--kind': 'kind', '--repo': 'repo', '--questions': 'questions', '--max-cost-usd': 'maxCost', '--claude': 'claude', '--from': 'from', '--answers': 'answers', '--encode': 'encode' };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!(flag in takes)) throw new Error(`unknown argument ${flag}`);
    if (argv[i + 1] === undefined) throw new Error(`${flag} needs a value`);
    opts[takes[flag]] = argv[i + 1];
  }
  if (opts.kind && !KINDS.includes(opts.kind)) throw new Error(`--kind is one of ${KINDS.join(', ')}`);
  if (!(Number(opts.concurrency) >= 1)) throw new Error('-j needs a number of 1 or more');
  if (!/^[1-9]\d*$/.test(opts.runs)) throw new Error('--runs needs a whole number of 1 or more');
  opts.repo = path.resolve(opts.repo);
  if (!fs.existsSync(path.join(opts.repo, '.git'))) throw new Error(`--repo ${opts.repo} is no git checkout`);
  return opts;
}

// The expected answers are stored as base64, so that the agent under test, which searches this repo and
// its history, does not find them with its questions.
export const encodeAnswer = text => Buffer.from(text, 'utf8').toString('base64');
export const decodeAnswer = stored => Buffer.from(stored, 'base64').toString('utf8');

export function loadQuestions(file) {
  const questions = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(questions) || questions.length === 0) throw new Error(`${file}: no questions`);
  const seen = new Set();
  for (const q of questions) {
    const name = `${file}: question ${JSON.stringify(q?.id)}`;
    if (typeof q?.id !== 'string' || !/^[a-z0-9-]+$/.test(q.id)) throw new Error(`${name}: id must be lower-case letters, digits and dashes`);
    if (seen.has(q.id)) throw new Error(`${name}: id is used twice`);
    seen.add(q.id);
    if (!KINDS.includes(q.kind)) throw new Error(`${name}: kind is one of ${KINDS.join(', ')}`);
    for (const field of ['question', 'expected_base64']) {
      if (typeof q[field] !== 'string' || !q[field].trim()) throw new Error(`${name}: ${field} is missing`);
    }
    if ('changes' in q && !(Number.isInteger(q.changes) && q.changes > 0)) throw new Error(`${name}: changes is the number of changes in the period asked about`);
    if ('expected' in q) throw new Error(`${name}: the expected answer is stored as text; store it as expected_base64 (--encode)`);
    if (encodeAnswer(decodeAnswer(q.expected_base64)) !== q.expected_base64 || !decodeAnswer(q.expected_base64).trim()) throw new Error(`${name}: expected_base64 is not base64 of a text`);
  }
  return questions.map(({ expected_base64: stored, ...q }) => ({ ...q, expected: decodeAnswer(stored), stored }));
}

export function selectQuestions(questions, opts) {
  const chosen = questions.filter(q => (!opts.question || q.id === opts.question) && (!opts.kind || q.kind === opts.kind));
  if (chosen.length === 0) throw new Error('no question matches --question and --kind');
  return chosen;
}

export const answerPrompt = question => `Answer this question about the history of this repository. Change nothing. Answer in English, with the pull request numbers you rely on.\n\n${question}`;

export function answerArgs(prompt, opts) {
  return [
    '-p', prompt,
    '--model', opts.model,
    '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence',
    '--setting-sources', 'project',
    '--plugin-dir', path.join(repoRoot, 'plugins', 'bstack'),
    '--max-budget-usd', opts.maxCost,
    '--tools', 'Bash', 'Read', 'Grep', 'Glob',
    '--allowedTools', ...READ_ONLY_TOOLS,
    '--disallowedTools', ...REFUSED_COMMANDS,
  ];
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: { correct: { type: 'boolean' }, why: { type: 'string' } },
  required: ['correct', 'why'],
  additionalProperties: false,
};

export function gradePrompt(q, answer) {
  return [
    'You grade an answer to a question about the history of a software repository. Use only the three texts below; look nothing up and use no tools.',
    'The answer is correct when it states every fact the expected answer calls needed (every fact, when it names none as optional) and contradicts none of them.',
    'Where the expected answer says "exactly", an answer that lists a further change of the asked kind is wrong. Other extra detail, another language and other wording are fine.',
    'An answer that says it could not find out is wrong.',
    `<question>\n${q.question}\n</question>`,
    `<expected>\n${q.expected}\n</expected>`,
    `<answer>\n${answer}\n</answer>`,
    'Reply with `correct` and, in one sentence, `why`.',
  ].join('\n\n');
}

export function gradeArgs(prompt, opts) {
  return ['-p', prompt, '--model', opts.grader, '--output-format', 'json', '--no-session-persistence', '--setting-sources', 'project', '--tools', '', '--json-schema', JSON.stringify(VERDICT_SCHEMA)];
}

const parseLines = text => text.split('\n').filter(Boolean).flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
});

const contextSize = usage => (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);

// The largest context of the run. The first request is not a start to measure from: the harness
// usually reports it without a block of about 17,000 tokens that every later request holds.
export function readTrace(trace) {
  const events = parseLines(trace);
  const requests = new Map();
  for (const e of events) {
    if (e.type === 'assistant' && e.message?.usage && !e.parent_tool_use_id) requests.set(e.message.id, contextSize(e.message.usage));
  }
  const sizes = [...requests.values()];
  const result = events.findLast(e => e.type === 'result');
  const base = { context: sizes.length ? Math.max(...sizes) : 0, requests: sizes.length, costUsd: result?.total_cost_usd ?? 0 };
  if (!result) return { ...base, answer: '', error: 'the agent wrote no result' };
  if (result.is_error || result.subtype !== 'success') return { ...base, answer: '', error: `the agent stopped: ${result.subtype ?? 'error'}` };
  return { ...base, answer: String(result.result ?? ''), error: null };
}

export function readVerdict(stdout) {
  let out;
  try { out = JSON.parse(stdout); } catch { return { correct: false, why: '', costUsd: 0, error: 'the grader wrote no JSON' }; }
  const costUsd = out.total_cost_usd ?? 0;
  let verdict = out.structured_output;
  if (verdict === undefined) {
    try { verdict = JSON.parse(/\{[\s\S]*\}/.exec(String(out.result ?? ''))?.[0] ?? ''); } catch { verdict = null; }
  }
  if (typeof verdict?.correct !== 'boolean') return { correct: false, why: '', costUsd, error: 'the grader gave no verdict' };
  return { correct: verdict.correct, why: String(verdict.why ?? ''), costUsd, error: null };
}

function run(command, args, cwd) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', e => resolve({ stdout: '', stderr: e.message }));
    child.on('close', () => resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

export const CALIBRATION_PROMPT = 'Run `git rev-parse --short HEAD` and answer with its output only.';

// The context of a run that reads one line: the rules, the tools and the prompt every run holds before it reads history.
async function measureBase(opts, runDir) {
  const asked = await run(opts.claude, answerArgs(CALIBRATION_PROMPT, opts), opts.repo);
  fs.writeFileSync(path.join(runDir, 'traces', 'calibration.jsonl'), asked.stdout);
  const read = readTrace(asked.stdout);
  if (read.error || read.requests < 2) throw new Error(`the calibration run failed: ${read.error ?? 'it ran no command'}${asked.stderr.trim() ? `: ${asked.stderr.trim().split('\n').pop()}` : ''}`);
  return read.context;
}

export const tokensRead = (read, baseContext) => (read.requests > 1 ? Math.max(0, read.context - baseContext) : 0);

// True when a tool result of the run holds the start of any expected answer, as text or as stored.
export function sawAnswers(trace, questions) {
  const results = parseLines(trace).flatMap(e => (e.type === 'user' && Array.isArray(e.message?.content) ? e.message.content : []))
    .filter(block => block.type === 'tool_result').map(block => JSON.stringify(block.content)).join('\n');
  const inJson = text => JSON.stringify(text).slice(1, -1);
  return questions.some(q => [q.expected, q.stored].some(text => results.includes(inJson(text.slice(0, 60)))));
}

async function askOne({ q, run: nth }, questions, opts, runDir, baseContext) {
  const asked = await run(opts.claude, answerArgs(answerPrompt(q.question), opts), opts.repo);
  fs.writeFileSync(path.join(runDir, 'traces', `${q.id}-${nth}.jsonl`), asked.stdout);
  const read = readTrace(asked.stdout);
  const row = { id: q.id, kind: q.kind, run: nth, ...(q.changes ? { changes: q.changes } : {}), tokensRead: tokensRead(read, baseContext), requests: read.requests, costUsd: read.costUsd, answer: read.answer, correct: false, why: '', error: read.error };
  if (!row.error && sawAnswers(asked.stdout, questions)) return { ...row, error: 'the agent read an expected answer' };
  if (row.error) return { ...row, error: [row.error, asked.stderr.trim().split('\n').pop()].filter(Boolean).join(': ') };
  const verdict = readVerdict((await run(opts.claude, gradeArgs(gradePrompt(q, read.answer), opts), runDir)).stdout);
  return { ...row, correct: verdict.correct, why: verdict.why, error: verdict.error, graderCostUsd: verdict.costUsd };
}

async function pool(items, size, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  }));
  return results;
}

const gitHead = repo => spawnSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || null;

export async function runEval(opts, runDir) {
  const all = loadQuestions(opts.questions);
  const questions = selectQuestions(all, opts);
  fs.mkdirSync(path.join(runDir, 'traces'), { recursive: true });
  const baseContext = await measureBase(opts, runDir);
  const asks = questions.flatMap(q => Array.from({ length: Number(opts.runs) }, (_, i) => ({ q, run: i + 1 })));
  const rows = await pool(asks, Number(opts.concurrency), ask => askOne(ask, all, opts, runDir, baseContext));
  return { model: opts.model, grader: opts.grader, head: gitHead(opts.repo), baseContext, questions: rows };
}

// One row per question: the mean of the tokens its runs read, and how many of them answered correctly.
function perQuestion(runs) {
  const byId = Map.groupBy(runs, r => r.id);
  return [...byId.values()].map(of => ({
    id: of[0].id,
    kind: of[0].kind,
    changes: of[0].changes ?? null,
    runs: of.length,
    tokensRead: Math.round(of.reduce((sum, r) => sum + r.tokensRead, 0) / of.length),
    correct: of.filter(r => r.correct).length,
    errors: [...new Set(of.map(r => r.error).filter(Boolean))],
  }));
}

export function summarize(result) {
  const rows = perQuestion(result.questions);
  const total = of => ({
    questions: of.length,
    runs: of.reduce((sum, r) => sum + r.runs, 0),
    tokensRead: of.reduce((sum, r) => sum + r.tokensRead, 0),
    correct: of.reduce((sum, r) => sum + r.correct, 0),
  });
  return {
    rows,
    kinds: KINDS.map(kind => ({ kind, ...total(rows.filter(r => r.kind === kind)) })).filter(k => k.questions > 0),
    all: total(rows),
    costUsd: result.questions.reduce((sum, r) => sum + r.costUsd + (r.graderCostUsd ?? 0), 0),
    model: result.model,
    grader: result.grader,
    head: result.head,
    baseContext: result.baseContext ?? 0,
  };
}

const count = n => n.toLocaleString('en-US');

export function formatTable(summary) {
  const reasons = r => (r.errors.length ? ` (${r.errors.join('; ')})` : '');
  const verdict = r => (r.runs > 1 ? `${r.correct} of ${r.runs} correct${reasons(r)}` : r.correct ? 'correct' : `wrong${reasons(r)}`);
  const perChange = summary.rows.filter(r => r.changes);
  return [
    '| question | kind | tokens read | answer |',
    '| - | - | -: | - |',
    ...summary.rows.map(r => `| ${r.id} | ${r.kind} | ${count(r.tokensRead)} | ${verdict(r)} |`),
    ...summary.kinds.map(k => `| total ${k.kind} | ${k.kind} | ${count(k.tokensRead)} | ${k.correct} of ${k.runs} correct |`),
    `| total | all | ${count(summary.all.tokensRead)} | ${summary.all.correct} of ${summary.all.runs} correct |`,
    '',
    ...perChange.map(r => `${r.id}: ${count(r.tokensRead)} tokens read for the ${count(r.changes)} changes of its period, ${(r.tokensRead / r.changes).toFixed(1)} per change.`),
    ...(summary.all.runs > summary.all.questions ? [`Tokens read is the mean of a question's runs (${summary.all.runs} runs of ${summary.all.questions} questions).`] : []),
    `Answered on ${summary.model}, graded on ${summary.grader}, at commit ${summary.head ?? 'unknown'}. Cost $${summary.costUsd.toFixed(2)}.`,
    `Not counted: the ${count(summary.baseContext)} tokens of rules, tools and prompt that a run holds before it reads history.`,
  ].join('\n');
}

if (isMain(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.encode !== null) {
      console.log(encodeAnswer(opts.encode));
      process.exit(0);
    }
    const questions = opts.from ? [] : selectQuestions(loadQuestions(opts.questions), opts);
    if (opts.answers) {
      for (const q of questions) console.log(`${q.id}\n${q.question}\n${q.expected}\n`);
      process.exit(0);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  let resultFile = opts.from;
  if (!resultFile) {
    const runDir = path.join(cacheRoot(), `history-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    console.log(`run dir: ${runDir}`);
    let result;
    try {
      result = await runEval(opts, runDir);
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
    resultFile = path.join(runDir, 'result.json');
    fs.writeFileSync(resultFile, JSON.stringify(result, null, 2));
  }
  const table = formatTable(summarize(JSON.parse(fs.readFileSync(resultFile, 'utf8'))));
  fs.writeFileSync(path.join(path.dirname(resultFile), 'table.md'), `${table}\n`);
  console.log(`\n${table}`);
}
