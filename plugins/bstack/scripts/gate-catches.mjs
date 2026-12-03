// Catches per gate and plugin version, the numbers bstack:correct weighs before it proposes removing a
// gate: guard stops by rule, judge and reviewer FAILs caused by a finding, adversary runs with blocking findings.
// With repo dirs, the PRs merged on main in the period (squash subjects ending in `(#n)`).
import os from 'node:os';
import { repoLog } from './escaped-defects.mjs';
import { dirLabel } from './judges.mjs';
import { byCodePoint, dayRange } from './transcripts.mjs';

const JUDGE_CATCH = {
  judge: r => r.judge === 'judge' && r.cause === 'finding',
  reviewer: r => r.judge === 'reviewer' && r.cause === 'finding',
  adversary: r => r.judge === 'adversary' && r.blocking > 0,
};

const add = (into, row, n) => {
  const key = `${row.version}\u0000${row.gate}\u0000${row.reason ?? ''}`;
  into.set(key, { ...row, catches: (into.get(key)?.catches ?? 0) + n });
};

const byVersionGateCatches = (a, b) => byCodePoint(a.version, b.version) || byCodePoint(a.gate, b.gate)
  || b.catches - a.catches || byCodePoint(a.reason ?? '', b.reason ?? '');

export function gateCatches({ stops, runs, merged = null }) {
  const rows = new Map();
  for (const version of new Set([...stops, ...runs].map(x => x.version))) {
    for (const gate of Object.keys(JUDGE_CATCH)) add(rows, { version, gate }, runs.filter(r => r.version === version && JUDGE_CATCH[gate](r)).length);
  }
  for (const s of stops) add(rows, { version: s.version, gate: 'guard', reason: s.reason }, 1);
  return { merged, rows: [...rows.values()].sort(byVersionGateCatches) };
}

export function mergedPrs({ dirs, since, until, home = os.homedir(), git }) {
  const { from, to } = dayRange({ since, until });
  const repos = dirs.map(dir => ({
    repo: dirLabel(dir, home),
    prs: (repoLog(dir, git) ?? []).filter(c => c.pr && Date.parse(c.date) >= from && Date.parse(c.date) < to).length,
  }));
  return { total: repos.reduce((n, r) => n + r.prs, 0), repos };
}

// Machines that read the same repo count its merged PRs once.
export function mergeCatches(summaries) {
  const rows = new Map();
  const repos = new Map();
  for (const c of summaries.map(s => s?.catches).filter(Boolean)) {
    for (const r of c.rows) add(rows, { version: r.version, gate: r.gate, ...(r.reason ? { reason: r.reason } : {}) }, r.catches);
    for (const r of c.merged?.repos ?? []) repos.set(r.repo, Math.max(repos.get(r.repo) ?? 0, r.prs));
  }
  const merged = repos.size ? { total: [...repos.values()].reduce((n, p) => n + p, 0), repos: [...repos].map(([repo, prs]) => ({ repo, prs })) } : null;
  return rows.size ? { merged, rows: [...rows.values()].sort(byVersionGateCatches) } : null;
}

export function catchesReport({ merged, rows }) {
  const lines = ['', `Catches per gate${merged ? ` (${merged.total} PRs merged on main)` : ''}`];
  for (const r of rows) lines.push(`  ${r.version.padEnd(12)} ${r.gate.padEnd(9)} ${String(r.catches).padStart(5)}${r.reason ? `  ${r.reason}` : ''}`);
  return lines;
}
