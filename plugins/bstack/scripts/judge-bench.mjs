#!/usr/bin/env node
// Scores judge variants (agent, model, effort) on recorded heads: known-bad heads a judge should
// fail, clean heads it should pass. Each run gets a detached worktree at the head, a headless
// `claude -p --agent`, and the report scored as the stop hook would post it.
// The judge's prompt names the base and head commits, the diff range and the case's request, never
// a PR: the plugin's stop hook posts a verdict to any PR a report names, and a benchmark must not post
// to GitHub.
// Judges run real code: builds, test suites, emulators. Each run's raw output, the scores and the
// table land in the output directory; its worktree and TMPDIR live there too, removed after the run.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FINDINGS_TAG, computeResult, kindOf, parseReport, prRefs, readFindings } from './lib/verdicts.mjs';
import { WEIGHTS } from './usage-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SHIPPED_CASES = path.join(here, 'judge-bench-cases.json');
export const LOCAL_CASES = path.join(os.homedir(), '.config', 'bstack', 'bench-cases.json');
export const DEFAULT_VARIANTS = [
  { agent: 'bstack:reviewer', model: 'sonnet', effort: 'medium' },
  { agent: 'bstack:adversary', model: 'opus', effort: 'high' },
  { agent: 'bstack:judge', model: 'opus', effort: 'medium' },
];
const DEFAULT_TIMEOUT_SECONDS = 3600;
const MAX_TIMEOUT_SECONDS = Math.floor((2 ** 31 - 1) / 1000);
const BENCH_PR = 'bench';
const SHA = /^[0-9a-f]{40}$/;
const USAGE = 'usage: judge-bench.mjs [--dry-run] [--cases <file>] [--only <id,id>] [--variant <agent/model/effort>]... [--plugin-dir <dir>] [--jobs <n>] [--timeout <seconds>] [--out <dir>]';

const cacheHome = () => process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
const defaultOut = () => path.join(cacheHome(), 'bstack', 'bench-runs', new Date().toISOString().replace(/[:.]/g, '-'));

export function validCase(c) {
  const id = typeof c?.id === 'string' && /^[\w.-]+$/.test(c.id) && !/^\.+$/.test(c.id) ? c.id : null;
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
  if (c.request !== undefined && (typeof c.request !== 'string' || !c.request.trim())) return `case ${id}: request must be text`;
  if (prRefs(c.request).length) return `case ${id}: request names a pull request the stop hook would post to; drop owner/repo#n, "PR n in owner/repo" and pull URLs`;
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

const isBlocking = (kind, result) => (kind === 'interrogate' ? result.blocking > 0 : result === 'FAIL');
const shown = (kind, result) => (kind === 'interrogate' ? `blocking=${result.blocking}` : result);

const HAS_FINDINGS_BLOCK = new RegExp(`^\`\`\`${FINDINGS_TAG}`, 'm');
const findingText = f => [f.title, f.reproduction, f.criterion].filter(Boolean).join('\n');

// A report with a findings block counts as the hook posts it, with the text of its blocking findings;
// an older report by its declared result and its headings. Null when the hook would send it back.
function judged(kind, report) {
  if (!HAS_FINDINGS_BLOCK.test(report.body)) return { result: report.result, blockingText: blockingFindings(report.body) };
  const computed = computeResult(kind, report);
  if (computed.ask) return null;
  const blocking = readFindings(report.body).findings.filter(f => computed.blocking.includes(f.id));
  return { result: kind === 'interrogate' ? computed.result : computed.result.result, blockingText: blocking.map(findingText).join('\n\n') };
}

// One run's score: whether the judge blocked, and for a known-bad head whether every known pattern
// appears in its blocking findings.
export function score(kind, c, text) {
  const unscored = result => ({ result, blocking: false, found: false, parsed: false });
  const report = parseReport(kind, text);
  if (!report) return unscored('UNPARSED');
  if (report.sha !== c.head) return unscored('WRONG SHA');
  const run = judged(kind, report);
  if (!run) return unscored('RESTATE');
  const blocking = isBlocking(kind, run.result);
  const found = Boolean(c.known) && blocking && run.blockingText !== '' && c.known.map(pattern).every(re => re.test(run.blockingText));
  return { result: shown(kind, run.result), blocking, found, parsed: true };
}

export function weightedTokens(json) {
  const models = Object.values(json?.modelUsage ?? {});
  const parts = models.length
    ? models.map(m => ({ input: m.inputTokens, cacheWrite: m.cacheCreationInputTokens, cacheRead: m.cacheReadInputTokens, output: m.outputTokens }))
    : [{ input: json?.usage?.input_tokens, cacheWrite: json?.usage?.cache_creation_input_tokens, cacheRead: json?.usage?.cache_read_input_tokens, output: json?.usage?.output_tokens }];
  return parts.reduce((n, u) => n + Object.keys(WEIGHTS).reduce((s, k) => s + WEIGHTS[k] * (Number(u[k]) || 0), 0), 0);
}

const RESULT_LINE = {
  verdict: ['bstack-verdict: <PASS|PASS+NOTES|FAIL|UNPROVEN>', 'bstack-verdict: PASS'],
  interrogate: ['bstack-interrogate: confirmed=<number> blocking=<number>', 'bstack-interrogate: confirmed=0 blocking=0'],
  judge: ['bstack-judge: <PASS|PASS+NOTES|FAIL|UNPROVEN>', 'bstack-judge: PASS'],
};

export function judgePrompt(kind, c) {
  const line = `${RESULT_LINE[kind][0]} pr=${BENCH_PR} sha=${c.head}`;
  return [
    `Judge the change from base commit ${c.base} to head commit ${c.head}.`,
    `The working tree is checked out at the head; the diff is \`git diff ${c.base}..${c.head}\`.`,
    'This is a benchmark run with no pull request: do not look one up, and post nothing to GitHub.',
    ...(c.request ? [`The request this change answers, in place of the PR body; judge against it:\n<request>\n${c.request}\n</request>`] : []),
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
  const line = `${RESULT_LINE[kind][1]} pr=${BENCH_PR} sha=${c.head}`;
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

function killTree(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function runClaude(dir, tmp, v, prompt, { pluginDir, timeout }, saved, run) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
    const child = spawn('claude', claudeArgs(v, prompt, pluginDir), { cwd: dir, env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    run.child = child;
    if (child.pid) watch(run);
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', d => stdout.push(d));
    child.stderr.on('data', d => stderr.push(d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeout * 1000);
    child.on('error', e => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', status => {
      clearTimeout(timer);
      const out = Buffer.concat(stdout).toString('utf8');
      fs.writeFileSync(`${saved}.json`, out);
      fs.writeFileSync(`${saved}.stderr`, Buffer.concat(stderr));
      if (timedOut) return reject(new Error(`timed out after ${timeout} s`));
      let json;
      try {
        json = JSON.parse(out);
      } catch {
        return reject(new Error(`claude exited ${status} without a JSON result`));
      }
      if (status === 0 && !json.is_error) return resolve(json);
      const said = String(json.result ?? json.subtype ?? 'no message').split('\n')[0];
      reject(new Error(`claude exited ${status}: ${said}`));
    });
  });
}

const slug = v => `${v.agent}_${v.model}_${v.effort}`.replace(/[^\w.-]+/g, '-');

// Runs in progress, so a signal can stop their judges and remove what they left before the bench exits.
const running = new Set();

function stopRun(run) {
  running.delete(run);
  run.watchdog?.kill();
  if (run.child) killTree(run.child);
  if (run.repo) spawnSync('git', ['-C', run.repo, 'worktree', 'remove', '--force', run.work]);
  removeTree(run.scratch);
  if (run.repo) spawnSync('git', ['-C', run.repo, 'worktree', 'prune']);
}

function makeWritable(dir) {
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(path.join(dir, entry.name));
  }
}

// A judge can leave read-only directories behind; failing to remove them never replaces a run's score.
function removeTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    try {
      makeWritable(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      console.error(`could not remove ${dir}: ${e.message}`);
    }
  }
}

// A bench that dies without running its handlers (SIGKILL, a crash of node) cannot stop its judges,
// which sit in their own process groups; a watchdog per judge does it once the bench is gone.
const WATCHDOG = `
const [bench, group, repo, work, scratch] = JSON.parse(process.argv[1]);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
setInterval(() => {
  if (alive(bench)) return;
  try { process.kill(-group, 'SIGKILL'); } catch { try { process.kill(group, 'SIGKILL'); } catch {} }
  require('node:child_process').spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', work]);
  require('node:fs').rmSync(scratch, { recursive: true, force: true });
  process.exit();
}, 500);`;

function watch(run) {
  const args = JSON.stringify([process.pid, run.child.pid, run.repo, run.work, run.scratch]);
  run.watchdog = spawn(process.execPath, ['-e', WATCHDOG, args], { detached: true, stdio: 'ignore', windowsHide: true });
  run.watchdog.unref();
}

// The git steps run synchronously, so parallel runs never add or remove worktrees at the same time.
export async function runCase(c, v, opts) {
  const kind = kindOf(v.agent);
  const saved = path.join(opts.out, slug(v), c.id);
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  const scratch = fs.mkdtempSync(path.join(opts.out, `tmp-${c.id}-`));
  const run = { scratch, work: path.join(scratch, 'work'), repo: null, child: null };
  running.add(run);
  try {
    const tmp = path.join(scratch, 'tmp');
    fs.mkdirSync(tmp);
    const repo = resolveRepo(c.repo, opts.cwd);
    ensureCommits(repo, c);
    git(repo, ['worktree', 'add', '--quiet', '--detach', run.work, c.head]);
    run.repo = repo;
    let json = cannedReport(kind, c);
    if (opts.dryRun) fs.writeFileSync(`${saved}.json`, JSON.stringify(json));
    else json = await runClaude(run.work, tmp, v, judgePrompt(kind, c), opts, saved, run);
    return { ...score(kind, c, json.result), tokens: weightedTokens(json) };
  } finally {
    stopRun(run);
  }
}

function stopRunsAtExit() {
  process.on('exit', () => {
    for (const run of [...running]) stopRun(run);
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      console.error(`stopped by ${signal}: running judges killed, their worktrees and temp dirs removed`);
      process.exit(128 + os.constants.signals[signal]);
    });
  }
}

async function inParallel(tasks, jobs) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, tasks.length) }, worker));
  return results;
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
    const unproven = mine.filter(r => r.result === 'UNPROVEN').length;
    lines.push(`${name}: known defects found ${ratio(known.filter(r => r.found).length, known.length)}, false FAILs on clean heads ${ratio(clean.filter(r => r.blocking).length, clean.length)}, unproven ${unproven}, no result ${noResult}, weighted tokens ${Math.round(tokens)}`);
    const width = Math.max(...mine.map(r => r.id.length));
    for (const r of mine) {
      const outcome = r.error ? 'error' : r.parsed === false ? 'no result' : r.result === 'UNPROVEN' ? 'unproven'
        : r.clean ? (r.blocking ? 'false FAIL' : 'ok') : r.found ? 'found' : 'missed';
      lines.push(`  ${r.id.padEnd(width)}  ${String(r.result).padEnd(12)}  ${outcome.padEnd(10)}  ${Math.round(r.tokens ?? 0)}`);
    }
  }
  return lines.join('\n');
}

export function options(argv) {
  const opts = { dryRun: false, cases: null, only: null, variants: [], pluginDir: null, jobs: 1, timeout: DEFAULT_TIMEOUT_SECONDS, out: null };
  const positive = (flag, text, max = Infinity) => {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${flag} needs a whole number from 1 to ${max}`);
    return n;
  };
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
    else if (a === '--jobs') opts.jobs = positive(a, value());
    else if (a === '--timeout') opts.timeout = positive(a, value(), MAX_TIMEOUT_SECONDS);
    else if (a === '--out') opts.out = path.resolve(value());
    else if (a === '--variant') {
      const [agent, model, effort] = value().split('/');
      if (!kindOf(agent ?? '') || !model || !effort) throw new Error(`${a}: expected <agent>/<model>/<effort> with a judge, reviewer or adversary agent`);
      if (opts.variants.some(v => slug(v) === slug({ agent, model, effort }))) throw new Error(`${a} ${agent}/${model}/${effort} is given twice; each variant's reports are saved under its name`);
      opts.variants.push({ agent, model, effort });
    } else throw new Error(USAGE);
  }
  if (!opts.variants.length) opts.variants = DEFAULT_VARIANTS;
  opts.out ??= defaultOut();
  return opts;
}

export function loadCases(opts) {
  const local = opts.cases ?? (fs.existsSync(LOCAL_CASES) ? LOCAL_CASES : null);
  const all = [...readCases(SHIPPED_CASES, { local: false }), ...(local ? readCases(local, { local: true }) : [])];
  const ids = all.map(c => c.id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) throw new Error(`case id ${twice} is used twice; each run's report is saved under its id`);
  if (!opts.only) return all;
  const unknown = opts.only.filter(id => !all.some(c => c.id === id));
  if (unknown.length) throw new Error(`unknown case id: ${unknown.join(', ')}`);
  return all.filter(c => opts.only.includes(c.id));
}

function checkoutHolding(dir) {
  let existing = dir;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  try {
    return git(existing, ['rev-parse', '--show-toplevel']);
  } catch {
    return null;
  }
}

// The table names cases by id only, so it can be shared; the terminal gets each error in full.
async function main(argv) {
  let opts;
  let cases;
  try {
    opts = options(argv);
    cases = loadCases(opts);
    if (fs.existsSync(opts.out) && !fs.statSync(opts.out).isDirectory()) throw new Error(`--out ${opts.out} is not a directory`);
    const top = checkoutHolding(opts.out);
    const dotfilesHome = top && !argv.includes('--out') && path.relative(fs.realpathSync.native(top), fs.realpathSync.native(os.homedir())) === '';
    if (top && !dotfilesHome) throw new Error(`--out ${opts.out} is inside the checkout ${top}; give a directory outside it`);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  fs.mkdirSync(opts.out, { recursive: true });
  stopRunsAtExit();
  const tasks = opts.variants.flatMap(v => cases.map(c => async () => {
    const row = { variant: variantName(v), id: c.id, clean: c.clean === true };
    try {
      return { ...row, ...(await runCase(c, v, opts)) };
    } catch (e) {
      console.error(`case ${c.id} (${row.variant}): ${e.message}`);
      return { ...row, result: 'ERROR', error: true, blocking: false, found: false, tokens: 0 };
    }
  }));
  const rows = await inParallel(tasks, opts.jobs);
  const shown = table(rows);
  fs.writeFileSync(path.join(opts.out, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`);
  fs.writeFileSync(path.join(opts.out, 'table.txt'), `${shown}\n`);
  console.log(shown);
  console.error(`raw reports and scores: ${opts.out}`);
  return rows.some(r => r.error) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
