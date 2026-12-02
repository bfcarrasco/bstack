#!/usr/bin/env node
// Replays every tool call the guard stopped in the Claude Code transcripts against the current guard
// (or another one with --guard), offline: git and gh throw, nothing is posted or written, local
// files are only read. Prints per role how many stay refused (by reason), now pass, or need GitHub
// to decide. Command text goes to stdout only, and only with --show.
// Usage: node guard-replay.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--guard guard.mjs] [--show] [configDir...]
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readCalls, reasonKey } from './friction-report.mjs';
import { byCodePoint, options } from './transcripts.mjs';

const OUTCOMES = { refused: 'still refused', passing: 'now passing', needsGitHub: 'needs GitHub', errored: 'errored' };
const NO_AGENT_TYPE = new Set(['main', 'subagent']);
const DEFAULT_GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'guard.mjs');

export const hookInput = call => ({
  tool_name: call.tool,
  tool_input: call.input ?? {},
  ...(NO_AGENT_TYPE.has(call.role) ? {} : { agent_type: call.role }),
  ...(call.cwd ? { cwd: call.cwd } : {}),
});

const LOCAL_READS = ['exists', 'readFile', 'insideBstackSource'];

function offlineDeps(realDeps = {}) {
  const asked = { online: false };
  const offline = name => () => { asked.online = true; throw new Error(`${name} is not run in a replay`); };
  return {
    asked,
    deps: {
      git: offline('git'),
      gh: offline('gh'),
      postComment: offline('gh'),
      pending: { list: () => [], remove: () => {} },
      exists: () => false,
      readFile: () => null,
      insideBstackSource: () => false,
      ...Object.fromEntries(LOCAL_READS.filter(k => typeof realDeps[k] === 'function').map(k => [k, realDeps[k]])),
    },
  };
}

export function replayOne({ decide, realDeps }, call) {
  const { asked, deps } = offlineDeps(realDeps);
  let reason;
  let errored = false;
  try { reason = decide(hookInput(call), deps); } catch { errored = true; }
  if (asked.online) return { outcome: 'needsGitHub' };
  if (errored) return { outcome: 'errored' };
  return reason ? { outcome: 'refused', reason: reasonKey(reason) } : { outcome: 'passing' };
}

export function replay(guard, calls) {
  const results = calls.filter(c => c.stop).map(call => ({ call, ...replayOne(guard, call) }));
  const roles = [...new Set(results.map(r => r.call.role))].map(role => {
    const mine = results.filter(r => r.call.role === role);
    const count = outcome => mine.filter(r => r.outcome === outcome).length;
    const reasons = new Map();
    for (const r of mine) if (r.reason) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
    return {
      role,
      stopped: mine.length,
      refused: count('refused'),
      passing: count('passing'),
      needsGitHub: count('needsGitHub'),
      errored: count('errored'),
      reasons: [...reasons].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || byCodePoint(a.reason, b.reason)),
    };
  }).sort((a, b) => b.stopped - a.stopped || byCodePoint(a.role, b.role));
  return { roles, results };
}

const commandOf = ({ tool, input }) => input?.command ?? input?.file_path ?? input?.notebook_path ?? input?.subagent_type ?? tool;

export function report({ roles, results }, { show = false } = {}) {
  const width = Math.max(4, ...roles.map(r => r.role.length));
  const cols = ['stopped', 'refused', 'passing', 'needs GitHub', 'errored'];
  const lines = [`  ${'role'.padEnd(width)} ${cols.map(c => c.padStart(8)).join(' ')}`];
  for (const r of roles) {
    lines.push(`  ${r.role.padEnd(width)} ${[r.stopped, r.refused, r.passing, r.needsGitHub, r.errored].map((n, i) => String(n).padStart(Math.max(8, cols[i].length))).join(' ')}`);
  }
  for (const r of roles.filter(r => r.reasons.length)) {
    lines.push('', `${r.role}: still refused by reason`);
    for (const { reason, n } of r.reasons) lines.push(`  ${String(n).padStart(5)}  ${reason}`);
  }
  if (show) {
    lines.push('', 'Replayed calls:');
    for (const { call, outcome } of results) lines.push(`  ${OUTCOMES[outcome].padEnd(13)} ${call.role.padEnd(width)} ${call.tool}: ${commandOf(call)}`);
  }
  return lines.join('\n');
}

function takeValue(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return { argv, value: null };
  if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`${name} needs a path`);
  return { argv: argv.filter((_, k) => k !== i && k !== i + 1), value: argv[i + 1] };
}

async function main() {
  const { argv, value } = takeValue(process.argv.slice(2), '--guard');
  const opts = options(argv, ['--show']);
  const guard = path.resolve(value ?? DEFAULT_GUARD);
  const loaded = await import(pathToFileURL(guard).href);
  if (typeof loaded.decide !== 'function') throw new Error(`${guard} exports no decide(input, deps)`);
  const { files, calls } = await readCalls(opts);
  const result = replay(loaded, calls);
  console.log(`Guard replay ${opts.since}..${opts.until} from ${opts.configDirs.join(', ')}`);
  console.log(`${result.results.length} stopped tool calls in ${files} transcript files, replayed against ${guard}`);
  console.log(report(result, opts));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(`guard-replay failed: ${e.message ?? e}`); process.exit(1); });
}
