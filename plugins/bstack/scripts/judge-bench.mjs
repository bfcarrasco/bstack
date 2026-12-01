#!/usr/bin/env node
// Scores judge variants (agent, model, effort) on recorded heads: known-bad heads a judge should
// fail, clean heads it should pass. Each run gets a detached worktree at the head, a headless
// `claude -p --agent`, and the report parsed with the verdict parsers.
// The judge's prompt names the base and head commits and the diff range, never a PR: the plugin's
// stop hook posts a verdict to any PR a report names, and a benchmark must not post to GitHub.
// Usage: judge-bench.mjs [--dry-run] [--cases <file>] [--only <id,id>] [--variant <agent/model/effort>]... [--plugin-dir <dir>]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kindOf, parseReport } from './lib/verdicts.mjs';
import { WEIGHTS } from './usage-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SHIPPED_CASES = path.join(here, 'judge-bench-cases.json');
export const LOCAL_CASES = path.join(os.homedir(), '.config', 'bstack', 'bench-cases.json');
export const DEFAULT_VARIANTS = [
  { agent: 'bstack:reviewer', model: 'sonnet', effort: 'medium' },
  { agent: 'bstack:adversary', model: 'opus', effort: 'high' },
];
const BENCH_PR = 'bench';
const SHA = /^[0-9a-f]{40}$/;
const USAGE = 'usage: judge-bench.mjs [--dry-run] [--cases <file>] [--only <id,id>] [--variant <agent/model/effort>]... [--plugin-dir <dir>]';

export function validCase(c) {
  const id = typeof c?.id === 'string' && /^[\w.-]+$/.test(c.id) ? c.id : null;
  if (!id) return 'a case needs an id of letters, digits, dot, dash or underscore';
  if (typeof c.repo !== 'string' || !c.repo) return `case ${id}: needs a repo`;
  if (!SHA.test(c.base ?? '') || !SHA.test(c.head ?? '')) return `case ${id}: base and head must be full 40-character SHAs`;
  if (c.pr !== undefined && !/^\d+$/.test(String(c.pr))) return `case ${id}: pr must be a number`;
  const known = Array.isArray(c.known) && c.known.length > 0 && c.known.every(k => typeof k === 'string' && k);
  if (known === (c.clean === true)) return `case ${id}: give either known (a list of words or /regexes/) or clean: true`;
  const broken = (c.known ?? []).findIndex(k => {
    try {
      pattern(k);
      return false;
    } catch {
      return true;
    }
  });
  if (broken >= 0) return `case ${id}: known pattern ${broken + 1} is not a valid regex`;
  return null;
}

export function readCases(file, { local }) {
  const name = local ? 'the local cases file' : file;
  let cases;
  try {
    cases = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${name}: not readable as JSON`);
  }
  if (!Array.isArray(cases)) throw new Error(`${name}: expected a JSON array`);
  for (const c of cases) {
    const problem = validCase(c);
    if (problem) throw new Error(problem);
  }
  return cases.map(c => ({ ...c, local }));
}

export function pattern(text) {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(text);
  if (m) return new RegExp(m[1], m[2]);
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

// A section heading is a markdown heading, a bold line that is not a numbered finding title, or a
// bare section name. A report's blocking findings are the sections headed Blocking or Findings.
const SECTION_NAME = /^(blocking|non-blocking|findings|blocking findings|non-blocking findings|notes?|evidence|tests|dropped hypotheses|summary)$/i;
const BLOCKING_SECTION = /^(blocking|findings|blocking findings)$/i;
const headingOf = line => {
  const md = /^#{1,6}\s+(.*)$/.exec(line) ?? /^\*\*([^*\d][^*]*)\*\*:?\s*$/.exec(line.trim());
  const name = (md ? md[1] : line).replace(/[*_:]+\s*$/, '').replace(/\s*\(.*\)$/, '').trim();
  return md || SECTION_NAME.test(name) ? name : null;
};

export function blockingFindings(body) {
  let inside = false;
  const kept = [];
  for (const line of body.split(/\r?\n/)) {
    const heading = headingOf(line);
    if (heading !== null) inside = BLOCKING_SECTION.test(heading);
    else if (inside) kept.push(line);
  }
  return kept.join('\n');
}

const isBlocking = (kind, result) => (kind === 'verdict' ? result === 'FAIL' : result.blocking > 0);
const shown = (kind, result) => (kind === 'verdict' ? result : `blocking=${result.blocking}`);

// One run's score: whether the judge blocked, and for a known-bad head whether every known pattern
// appears in the findings the report marks blocking. A report without such a section finds nothing.
export function score(kind, c, text) {
  const report = parseReport(kind, text);
  if (!report || report.sha !== c.head) return { result: report ? 'WRONG SHA' : 'UNPARSED', blocking: false, found: false, parsed: false };
  const blocking = isBlocking(kind, report.result);
  const findings = blockingFindings(report.body);
  const found = Boolean(c.known) && blocking && findings !== '' && c.known.map(pattern).every(re => re.test(findings));
  return { result: shown(kind, report.result), blocking, found, parsed: true };
}

export function weightedTokens(json) {
  const models = Object.values(json?.modelUsage ?? {});
  const parts = models.length
    ? models.map(m => ({ input: m.inputTokens, cacheWrite: m.cacheCreationInputTokens, cacheRead: m.cacheReadInputTokens, output: m.outputTokens }))
    : [{ input: json?.usage?.input_tokens, cacheWrite: json?.usage?.cache_creation_input_tokens, cacheRead: json?.usage?.cache_read_input_tokens, output: json?.usage?.output_tokens }];
  return parts.reduce((n, u) => n + Object.keys(WEIGHTS).reduce((s, k) => s + WEIGHTS[k] * (Number(u[k]) || 0), 0), 0);
}

export function judgePrompt(kind, c) {
  const line = kind === 'verdict'
    ? `bstack-verdict: <PASS|PASS+NOTES|FAIL> pr=${BENCH_PR} sha=${c.head}`
    : `bstack-interrogate: confirmed=<number> blocking=<number> pr=${BENCH_PR} sha=${c.head}`;
  return [
    `Judge the change from base commit ${c.base} to head commit ${c.head}.`,
    `The working tree is checked out at the head; the diff is \`git diff ${c.base}..${c.head}\`.`,
    'This is a benchmark run with no pull request: do not look one up, and post nothing to GitHub.',
    `End your report with exactly this line, filled in:\n${line}`,
  ].join('\n');
}

export const claudeArgs = (v, prompt, pluginDir) => [
  '-p', prompt,
  '--agent', v.agent, '--model', v.model, '--effort', v.effort,
  '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'auto',
  ...(pluginDir ? ['--plugin-dir', pluginDir] : []),
];

function cannedReport(kind, c) {
  const line = kind === 'verdict'
    ? `bstack-verdict: PASS pr=${BENCH_PR} sha=${c.head}`
    : `bstack-interrogate: confirmed=0 blocking=0 pr=${BENCH_PR} sha=${c.head}`;
  return { result: `Dry run: no model was called.\n\n${line}\n`, usage: {} };
}

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hasCommit = (repo, sha) => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${sha}^{commit}`]).status === 0;

function originOf(dir) {
  try {
    return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(git(dir, ['remote', 'get-url', 'origin']))?.[1] ?? null;
  } catch {
    return null;
  }
}

// A local path as given, the current checkout when its origin is the named repo, else a clone in
// the user's cache.
export function resolveRepo(repo, cwd = process.cwd()) {
  const expanded = repo.replace(/^~(?=$|[\\/])/, os.homedir());
  if (fs.existsSync(expanded)) return path.resolve(expanded);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('repo is neither a directory nor owner/name');
  try {
    const top = git(cwd, ['rev-parse', '--show-toplevel']);
    if (originOf(top)?.toLowerCase() === repo.toLowerCase()) return top;
  } catch { /* not in a checkout */ }
  const cache = path.join(os.homedir(), '.cache', 'bstack', 'bench', ...repo.split('/'));
  if (!fs.existsSync(cache)) execFileSync('gh', ['repo', 'clone', repo, cache, '--', '--quiet'], { stdio: 'ignore' });
  return cache;
}

function ensureCommits(repo, c) {
  const missing = [c.base, c.head].filter(sha => !hasCommit(repo, sha));
  if (!missing.length) return;
  git(repo, ['fetch', '--quiet', 'origin', ...(c.pr ? [`refs/pull/${c.pr}/head`] : []), ...missing]);
}

export function withWorktree(repo, c, fn) {
  ensureCommits(repo, c);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-bench-'));
  git(repo, ['worktree', 'add', '--quiet', '--detach', dir, c.head]);
  try {
    return fn(dir);
  } finally {
    spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runClaude(dir, v, prompt, pluginDir) {
  const out = spawnSync('claude', claudeArgs(v, prompt, pluginDir), { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (out.error) throw out.error;
  try {
    return JSON.parse(out.stdout);
  } catch {
    throw new Error(`claude exited ${out.status} without a JSON result`);
  }
}

export function runCase(c, v, { dryRun, pluginDir, cwd }) {
  const kind = kindOf(v.agent);
  const json = withWorktree(resolveRepo(c.repo, cwd), c, dir => (dryRun ? cannedReport(kind, c) : runClaude(dir, v, judgePrompt(kind, c), pluginDir)));
  return { ...score(kind, c, json.result), tokens: weightedTokens(json) };
}

const variantName = v => `${v.agent} ${v.model} ${v.effort}`;
const ratio = (n, d) => `${n}/${d}`;

// Per variant: one summary line, then one line per case. A case is shown by its id only.
export function table(rows) {
  const lines = [];
  for (const name of [...new Set(rows.map(r => r.variant))]) {
    const mine = rows.filter(r => r.variant === name);
    const known = mine.filter(r => !r.clean);
    const clean = mine.filter(r => r.clean);
    const tokens = mine.reduce((n, r) => n + (r.tokens ?? 0), 0);
    const noResult = mine.filter(r => r.parsed === false).length;
    lines.push(`${name}: known defects found ${ratio(known.filter(r => r.found).length, known.length)}, false FAILs on clean heads ${ratio(clean.filter(r => r.blocking).length, clean.length)}, no result ${noResult}, weighted tokens ${Math.round(tokens)}`);
    const width = Math.max(...mine.map(r => r.id.length));
    for (const r of mine) {
      const outcome = r.error ? 'error' : r.parsed === false ? 'no result' : r.clean ? (r.blocking ? 'false FAIL' : 'ok') : r.found ? 'found' : 'missed';
      lines.push(`  ${r.id.padEnd(width)}  ${String(r.result).padEnd(12)}  ${outcome.padEnd(10)}  ${Math.round(r.tokens ?? 0)}`);
    }
  }
  return lines.join('\n');
}

export function options(argv) {
  const opts = { dryRun: false, cases: null, only: null, variants: [], pluginDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--cases') opts.cases = value();
    else if (a === '--only') opts.only = value().split(',').filter(Boolean);
    else if (a === '--plugin-dir') opts.pluginDir = value();
    else if (a === '--variant') {
      const [agent, model, effort] = value().split('/');
      if (!kindOf(agent ?? '') || !model || !effort) throw new Error(`${a}: expected <agent>/<model>/<effort> with a reviewer or adversary agent`);
      opts.variants.push({ agent, model, effort });
    } else throw new Error(USAGE);
  }
  if (!opts.variants.length) opts.variants = DEFAULT_VARIANTS;
  return opts;
}

export function loadCases(opts) {
  const local = opts.cases ?? (fs.existsSync(LOCAL_CASES) ? LOCAL_CASES : null);
  const all = [...readCases(SHIPPED_CASES, { local: false }), ...(local ? readCases(local, { local: true }) : [])];
  if (!opts.only) return all;
  const unknown = opts.only.filter(id => !all.some(c => c.id === id));
  if (unknown.length) throw new Error(`unknown case id: ${unknown.join(', ')}`);
  return all.filter(c => opts.only.includes(c.id));
}

function main(argv) {
  let opts;
  let cases;
  try {
    opts = options(argv);
    cases = loadCases(opts);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const rows = [];
  for (const v of opts.variants) {
    for (const c of cases) {
      const row = { variant: variantName(v), id: c.id, clean: c.clean === true };
      try {
        rows.push({ ...row, ...runCase(c, v, opts) });
      } catch (e) {
        const reason = c.local ? 'failed' : String(e.message).split('\n')[0];
        console.error(`case ${c.id} (${row.variant}): ${reason}`);
        rows.push({ ...row, result: 'ERROR', error: true, blocking: false, found: false, tokens: 0 });
      }
    }
  }
  console.log(table(rows));
  return rows.some(r => r.error) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
