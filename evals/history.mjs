#!/usr/bin/env node
// Asks an agent a fixed set of questions about a repo's history and prints, per question, the tokens
// it read and whether its answer matches the expected one. The agent runs headless in the repo with
// the repo's own plugin and read-only git and gh; a second model grades each answer. Tokens read is
// the growth of the agent's context while it answered, less what a run that reads nothing grows by.
//
//   node evals/history.mjs [--model opus] [--grader sonnet] [-j 4] [--question <id>] [--kind period|change]
//                          [--repo <dir>] [--questions <file>] [--max-cost-usd <usd per question>] [--claude <bin>]
//   node evals/history.mjs --from <result.json>     print the table of an earlier run
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../plugins/bstack/scripts/lib/is-main.mjs';
import { cacheRoot } from './run.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const QUESTIONS = path.join(repoRoot, 'evals', 'history', 'questions.json');
export const KINDS = ['period', 'change'];

// What the agent may run: reading history, never writing it. A read command the repo gets later is added here.
export const READ_ONLY_TOOLS = [
  'Read', 'Grep', 'Glob',
  ...['log', 'show', 'diff', 'grep', 'blame', 'shortlog', 'rev-list', 'rev-parse', 'cat-file', 'ls-files', 'tag', 'describe'].map(c => `Bash(git ${c}:*)`),
  ...['pr view', 'pr list', 'pr diff', 'pr checks', 'issue view', 'issue list', 'search', 'repo view'].map(c => `Bash(gh ${c}:*)`),
];

export function parseArgs(argv) {
  const opts = { model: 'opus', grader: 'sonnet', concurrency: '4', question: null, kind: null, repo: repoRoot, questions: QUESTIONS, maxCost: '10', claude: 'claude', from: null };
  const takes = { '--model': 'model', '--grader': 'grader', '-j': 'concurrency', '--question': 'question', '--kind': 'kind', '--repo': 'repo', '--questions': 'questions', '--max-cost-usd': 'maxCost', '--claude': 'claude', '--from': 'from' };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!(flag in takes)) throw new Error(`unknown argument ${flag}`);
    if (argv[i + 1] === undefined) throw new Error(`${flag} needs a value`);
    opts[takes[flag]] = argv[i + 1];
  }
  if (opts.kind && !KINDS.includes(opts.kind)) throw new Error(`--kind is one of ${KINDS.join(', ')}`);
  if (!(Number(opts.concurrency) >= 1)) throw new Error('-j needs a number of 1 or more');
  return opts;
}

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
    for (const field of ['question', 'expected']) {
      if (typeof q[field] !== 'string' || !q[field].trim()) throw new Error(`${name}: ${field} is missing`);
    }
  }
  return questions;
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
    '--plugin-dir', path.join(opts.repo, 'plugins', 'bstack'),
    '--max-budget-usd', opts.maxCost,
    '--tools', 'Bash', 'Read', 'Grep', 'Glob',
    '--allowedTools', ...READ_ONLY_TOOLS,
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

// How much the agent's context grew between its first request and its largest: what its tool calls
// returned, the calls themselves, and what the harness adds once after the first request.
export function readTrace(trace) {
  const events = parseLines(trace);
  const requests = new Map();
  for (const e of events) {
    if (e.type === 'assistant' && e.message?.usage && !e.parent_tool_use_id) requests.set(e.message.id, contextSize(e.message.usage));
  }
  const sizes = [...requests.values()];
  const result = events.findLast(e => e.type === 'result');
  const base = { contextGrowth: sizes.length ? Math.max(...sizes) - sizes[0] : 0, requests: sizes.length, costUsd: result?.total_cost_usd ?? 0 };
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

// The harness adds a fixed block of text to the context after the first request, as large as a small
// pull request. One run that reads next to nothing measures it, so it is not counted as history read.
async function measureOverhead(opts, runDir) {
  const asked = await run(opts.claude, answerArgs(CALIBRATION_PROMPT, opts), opts.repo);
  fs.writeFileSync(path.join(runDir, 'traces', 'calibration.jsonl'), asked.stdout);
  const read = readTrace(asked.stdout);
  if (read.error || read.requests < 2) throw new Error(`the calibration run failed: ${read.error ?? 'it ran no command'}${asked.stderr.trim() ? `: ${asked.stderr.trim().split('\n').pop()}` : ''}`);
  return read.contextGrowth;
}

export const tokensRead = (read, overhead) => (read.requests > 1 ? Math.max(0, read.contextGrowth - overhead) : 0);

async function askOne(q, opts, runDir, overhead) {
  const asked = await run(opts.claude, answerArgs(answerPrompt(q.question), opts), opts.repo);
  fs.writeFileSync(path.join(runDir, 'traces', `${q.id}.jsonl`), asked.stdout);
  const read = readTrace(asked.stdout);
  const row = { id: q.id, kind: q.kind, tokensRead: tokensRead(read, overhead), requests: read.requests, costUsd: read.costUsd, answer: read.answer, correct: false, why: '', error: read.error };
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
  const questions = selectQuestions(loadQuestions(opts.questions), opts);
  fs.mkdirSync(path.join(runDir, 'traces'), { recursive: true });
  const overhead = await measureOverhead(opts, runDir);
  const rows = await pool(questions, Number(opts.concurrency), q => askOne(q, opts, runDir, overhead));
  return { model: opts.model, grader: opts.grader, head: gitHead(opts.repo), overhead, questions: rows };
}

export function summarize(result) {
  const total = rows => ({
    questions: rows.length,
    tokensRead: rows.reduce((sum, r) => sum + r.tokensRead, 0),
    correct: rows.filter(r => r.correct).length,
  });
  return {
    rows: result.questions,
    kinds: KINDS.map(kind => ({ kind, ...total(result.questions.filter(r => r.kind === kind)) })).filter(k => k.questions > 0),
    all: total(result.questions),
    costUsd: result.questions.reduce((sum, r) => sum + r.costUsd + (r.graderCostUsd ?? 0), 0),
    model: result.model,
    grader: result.grader,
    head: result.head,
    overhead: result.overhead ?? 0,
  };
}

const count = n => n.toLocaleString('en-US');

export function formatTable(summary) {
  const verdict = r => (r.error ? `wrong (${r.error})` : r.correct ? 'correct' : 'wrong');
  return [
    '| question | kind | tokens read | answer |',
    '| - | - | -: | - |',
    ...summary.rows.map(r => `| ${r.id} | ${r.kind} | ${count(r.tokensRead)} | ${verdict(r)} |`),
    ...summary.kinds.map(k => `| total ${k.kind} | ${k.kind} | ${count(k.tokensRead)} | ${k.correct} of ${k.questions} correct |`),
    `| total | all | ${count(summary.all.tokensRead)} | ${summary.all.correct} of ${summary.all.questions} correct |`,
    '',
    `Answered on ${summary.model}, graded on ${summary.grader}, at commit ${summary.head ?? 'unknown'}. Cost $${summary.costUsd.toFixed(2)}.`,
    `Not counted: the ${count(summary.overhead)} tokens the harness adds to every run after its first request.`,
  ].join('\n');
}

if (isMain(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (!opts.from) selectQuestions(loadQuestions(opts.questions), opts);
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
