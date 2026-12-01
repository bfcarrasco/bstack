#!/usr/bin/env node
// Reports where the tokens go: weighted tokens by repo, role, model, effort and branch, read from the
// Claude Code transcripts (`projects/**/*.jsonl`, subagents included) under each config dir. Read-only.
// Usage: node usage-report.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD] [configDir...]
// Default: the last 7 days (UTC, both ends inclusive), from $CLAUDE_CONFIG_DIR, else ~/.claude.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentTypeOf, dayRange, options, transcriptFiles, transcriptLines } from './lib/transcripts.mjs';

export { options };

// Relative to one input token, at list price.
export const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };
const PARTS = { input: 'input', cacheWrite: 'cache write', cacheRead: 'cache read', output: 'output' };

export const weighted = u => Object.keys(WEIGHTS).reduce((n, k) => n + WEIGHTS[k] * u[k], 0);
export const contextOf = u => u.input + u.cacheWrite + u.cacheRead;

// The repo a session works in, from its start directory: <repo>/.claude/worktrees/<agent>,
// .t3/worktrees/<repo>/<lane>, or the directory itself.
export function repoOf(cwd) {
  const parts = String(cwd ?? '').split(/[\\/]+/).filter(Boolean);
  const worktrees = parts.lastIndexOf('worktrees');
  if (worktrees > 0 && parts[worktrees - 1] === '.claude') return parts[worktrees - 2] ?? '?';
  if (worktrees > 0 && parts[worktrees - 1] === '.t3') return parts[worktrees + 1] ?? '?';
  return parts.at(-1) ?? '?';
}

const usageOf = u => ({
  input: u.input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? 0,
  output: u.output_tokens ?? 0,
});

// One request per API call. A transcript writes one line per content block of a response, each with
// the full usage of that request, so lines are keyed by requestId and counted once.
export async function readRequests({ configDirs, since, until }) {
  const { from, to } = dayRange({ since, until });
  const seen = new Set();
  const requests = [];
  const files = transcriptFiles(configDirs, from);
  for (const file of files) {
    let repo = null;
    const agentType = agentTypeOf(file);
    for await (const { o } of transcriptLines(file)) {
      repo ??= o.cwd ? repoOf(o.cwd) : null;
      const m = o.message;
      if (o.type !== 'assistant' || !m?.usage || m.model === '<synthetic>') continue;
      const at = Date.parse(o.timestamp);
      const id = o.requestId ?? m.id ?? o.uuid;
      if (!(at >= from && at < to) || seen.has(id)) continue;
      seen.add(id);
      requests.push({
        repo: repo ?? '?',
        branch: o.gitBranch || '?',
        role: o.isSidechain ? o.attributionAgent ?? agentType ?? 'subagent' : 'main',
        model: String(m.model ?? '?').replace(/^claude-/, ''),
        effort: o.effort ?? '-',
        usage: usageOf(m.usage),
      });
    }
  }
  return { files: files.length, requests };
}

const median = xs => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export function group(requests, keyOf) {
  const groups = new Map();
  for (const r of requests) {
    const key = keyOf(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups].map(([key, rs]) => ({
    key,
    weighted: rs.reduce((n, r) => n + weighted(r.usage), 0),
    requests: rs.length,
    medianContext: median(rs.map(r => contextOf(r.usage))),
  })).sort((a, b) => b.weighted - a.weighted);
}

const M = n => `${(n / 1e6).toFixed(2)}M`;
const pct = (n, total) => `${total ? Math.round((100 * n) / total) : 0} %`;

const DIMENSIONS = [
  ['repo', r => r.repo],
  ['role', r => r.role],
  ['model', r => r.model],
  ['effort', r => r.effort],
  ['branch', r => `${r.repo} ${r.branch}`],
];

export function report({ files, requests }) {
  const total = requests.reduce((n, r) => n + weighted(r.usage), 0);
  const part = k => requests.reduce((n, r) => n + WEIGHTS[k] * r.usage[k], 0);
  const lines = [
    `${requests.length} requests in ${files} transcript files, weighted total ${M(total)}`,
    `Weights per token: ${Object.keys(WEIGHTS).map(k => `${PARTS[k]} ${WEIGHTS[k]}`).join(', ')}`,
    `Weighted split: ${Object.keys(WEIGHTS).map(k => `${PARTS[k]} ${pct(part(k), total)}`).join(', ')}`,
  ];
  for (const [name, keyOf] of DIMENSIONS) {
    lines.push('', `By ${name}: weighted tokens, share, requests, median context per request`);
    const groups = group(requests, keyOf);
    const width = Math.max(0, ...groups.map(g => g.key.length));
    for (const g of groups) {
      lines.push(`  ${g.key.padEnd(width)}${M(g.weighted).padStart(8)} ${pct(g.weighted, total).padStart(5)} ${String(g.requests).padStart(6)} ${`${Math.round(g.medianContext / 1000)}k`.padStart(6)}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const opts = options(process.argv.slice(2));
  console.log(`Usage ${opts.since}..${opts.until} from ${opts.configDirs.join(', ')}`);
  console.log(report(await readRequests(opts)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(`usage-report failed: ${e.message ?? e}`); process.exit(1); });
}
