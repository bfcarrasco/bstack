#!/usr/bin/env node
// Runs the rule-text suite in evals/cases with and without the bstack plugin and prints, per case,
// the pass rate in both arms and the delta. The plugin and the cases are copied into a fresh run
// directory under the user cache dir, so `claude plugin eval` writes nothing into this repo.
//
//   node evals/run.mjs [--runs 3] [--model opus] [-j 4] [--case <glob>] [--tag <tag>] [--max-cost-usd <usd>] [--keep-temp]
//   node evals/run.mjs --from <result.json>     print the table of an earlier run
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../plugins/bstack/scripts/lib/is-main.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES = path.join(repo, 'evals', 'cases');

export function cacheRoot(env = process.env, home = os.homedir()) {
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'bstack-evals');
}

// Two sandbox limits decide where the runs may live. Under /tmp or /var/tmp the sandbox mounts a run's
// own folders read-only, and under a long path its sockets cannot be made, so no command starts.
export function runTempDir(env = process.env, home = os.homedir()) {
  return path.join(cacheRoot(env, home), 't');
}

export function parseArgs(argv) {
  const opts = { runs: '3', model: 'opus', concurrency: '4', case: null, tags: [], maxCost: null, from: null, keepTemp: false };
  const takes = { '--runs': 'runs', '--model': 'model', '-j': 'concurrency', '--case': 'case', '--max-cost-usd': 'maxCost', '--from': 'from' };
  const lists = { '--tag': 'tags' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--keep-temp') { opts.keepTemp = true; continue; }
    if (!(flag in takes) && !(flag in lists)) throw new Error(`unknown argument ${flag}`);
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag in takes) opts[takes[flag]] = value;
    else opts[lists[flag]].push(value);
    i++;
  }
  return opts;
}

export function evalArgs(pluginDir, runDir, opts) {
  return [
    'plugin', 'eval', pluginDir,
    '--scaffold', '--trust-plugin', '--no-publish',
    '--ablation', 'with-without',
    '--model', opts.model, '--judge-model', 'sonnet',
    '--runs', opts.runs, '-j', opts.concurrency, '--threshold', '0',
    '--json', path.join(runDir, 'result.json'),
    '--output-dir', path.join(runDir, 'out'),
    '--report', path.join(runDir, 'report.html'),
    ...(opts.case ? ['--case', opts.case] : []),
    ...opts.tags.flatMap(t => ['--tag', t]),
    ...(opts.maxCost ? ['--max-cost-usd', opts.maxCost] : []),
    '--keep-temp',
    '--allow-tools', 'Bash', 'Write', 'Edit',
  ];
}

const BROKEN_SHELL = [
  ['the shell did not start', /Sandbox is required but failed to initialize[^"\\]*/],
  ['the shell could not write to its own folders', /\/claude-eval-[^/\s]+\/tmp\/[^\s\\"]*: Read-only file system/],
];

export function shellError(trace) {
  const outputs = trace.split('\n').filter(line => line.includes('"type":"tool_result"')).join('\n');
  const broken = BROKEN_SHELL.find(([, sign]) => sign.test(outputs));
  return broken ? `broken shell: ${broken[0]}` : null;
}

// Moves each run's trace into the run directory and marks a run whose shell was broken as errored.
export function collectTraces(result, runDir, tempDir, keepTemp = false) {
  const traces = path.join(runDir, 'traces');
  fs.mkdirSync(traces, { recursive: true });
  for (const c of result.cases) {
    for (const [arm, runs] of Object.entries(c.arms)) {
      runs.forEach((run, i) => {
        if (!run.tracePath || !fs.existsSync(run.tracePath)) {
          run.error ??= 'no trace, so the shell could not be checked';
          return;
        }
        const kept = path.join(traces, `${c.name}-${arm}-${i + 1}.jsonl`);
        const sandbox = path.dirname(path.dirname(run.tracePath));
        fs.copyFileSync(run.tracePath, kept);
        run.tracePath = kept;
        run.error ??= shellError(fs.readFileSync(kept, 'utf8'));
        if (!keepTemp && path.dirname(sandbox) === tempDir) removeSandbox(sandbox);
      });
    }
  }
  return result;
}

function removeSandbox(dir) {
  fs.chmodSync(dir, 0o700);
  const sealed = path.join(dir, 'sealed');
  if (fs.existsSync(sealed)) fs.chmodSync(sealed, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
}

const passRate = runs => runs.length ? runs.filter(r => r.passed && !r.error).length / runs.length : null;

export function summarize(result) {
  const rows = result.cases.map(c => {
    const withRate = passRate(c.arms?.with ?? []);
    const withoutRate = passRate(c.arms?.without ?? []);
    return {
      name: c.name,
      runs: c.arms?.with?.length ?? 0,
      with: withRate,
      without: withoutRate,
      delta: withRate === null || withoutRate === null ? null : withRate - withoutRate,
      errors: [...(c.arms?.with ?? []), ...(c.arms?.without ?? [])].filter(r => r.error).length,
    };
  });
  return {
    rows,
    plusCases: rows.filter(r => r.delta > 0).length,
    ceilingCases: rows.filter(r => r.with === 1 && r.without === 1).length,
    costUsd: result.costUsd,
    durationSeconds: result.durationSeconds,
    partial: result.partial,
    errors: [...new Set(result.cases.flatMap(c => Object.values(c.arms ?? {}).flat()).map(r => r.error).filter(Boolean).map(String))],
  };
}

const pct = x => (x === null ? 'n/a' : `${Math.round(x * 100)}%`);
const signed = x => (x === null ? 'n/a' : `${x > 0 ? '+' : ''}${Math.round(x * 100)}`);

export function formatTable(summary) {
  const lines = [
    '| case | with | without | delta |',
    '| - | - | - | - |',
    ...summary.rows.map(r => `| ${r.name} | ${pct(r.with)} | ${pct(r.without)} | ${signed(r.delta)}${r.errors ? ` (${r.errors} errored)` : ''} |`),
    '',
    `${summary.plusCases} of ${summary.rows.length} cases score lower without the plugin; ${summary.ceilingCases} at ceiling in both arms.`,
    `Cost $${summary.costUsd.toFixed(2)}, ${summary.durationSeconds} s${summary.partial ? ', partial run (cost ceiling hit)' : ''}.`,
    ...summary.errors.map(e => `Errored runs count as failed, so do not read their rows: ${e}`),
  ];
  return lines.join('\n');
}

function runSuite(opts) {
  const runDir = path.join(cacheRoot(), new Date().toISOString().replace(/[:.]/g, '-'));
  const pluginDir = path.join(runDir, 'bstack');
  fs.cpSync(path.join(repo, 'plugins', 'bstack'), pluginDir, { recursive: true });
  fs.cpSync(CASES, path.join(pluginDir, 'evals'), { recursive: true });
  console.log(`run dir: ${runDir}`);
  const tempDir = runTempDir();
  fs.mkdirSync(tempDir, { recursive: true });
  const res = spawnSync('claude', evalArgs(pluginDir, runDir, opts), { stdio: 'inherit', env: { ...process.env, TMPDIR: tempDir } });
  const resultFile = path.join(runDir, 'result.json');
  if (!fs.existsSync(resultFile)) {
    console.error(`no result written (exit ${res.status}); see the output above`);
    process.exit(res.status || 1);
  }
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  fs.writeFileSync(resultFile, JSON.stringify(collectTraces(result, runDir, tempDir, opts.keepTemp), null, 2));
  return resultFile;
}

if (isMain(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const resultFile = opts.from ?? runSuite(opts);
  const table = formatTable(summarize(JSON.parse(fs.readFileSync(resultFile, 'utf8'))));
  fs.writeFileSync(path.join(path.dirname(resultFile), 'table.md'), `${table}\n`);
  console.log(`\n${table}`);
}
