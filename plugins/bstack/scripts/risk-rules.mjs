#!/usr/bin/env node
// How often each tier 2 rule of the risk tier was right. Replays risk-tier.mjs over the PRs merged on a
// repo's main branch in the period (squash subjects ending in `(#n)`, policy files read at the parent
// commit), and counts per rule that raised a PR to tier 2: the PRs it raised, the PRs it raised alone,
// and of each how many had a blocking judge result on GitHub or a later follow-up (escaped-defects.mjs:
// a revert, a fix naming the PR, an `Introduced-by` line). PRs no rule raised are the baseline row.
// Usage: node risk-rules.mjs [--days 60] [--json] [repo-dir ...]
// Read-only: it reads the local clone as it is (fetch first for fresh numbers) and PR comments through gh.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { followUps, mainBranch, repoLog } from './escaped-defects.mjs';
import { policyLines } from './lib/base-policy.mjs';
import { isMain } from './lib/is-main.mjs';
import { blockingRounds, commentsBy } from './lib/verdicts.mjs';
import { DIFF_PREFIXES, EXPOSURE, INTERNAL_TIER_2, RISK_PATHS, exposureOf, riskTier } from './risk-tier.mjs';

const DAY = 86400000;
const TIER_1_REASONS = /^(config or CI|weakened check): /;
const LISTED = 'listed in .github/risk-paths.txt';
export const BASELINE = 'no rule';

const defaultGit = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const defaultGh = (cwd, args) => JSON.parse(execFileSync('gh', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }));
const firstLine = e => String(e?.stderr || e?.message || e).trim().split('\n')[0];

// riskTier shows a capped number of reasons per diff; one file's reasons stay under that cap.
export function tierTwoRules(diff, { extraPaths = [], readFile, listFiles, exposure = 'external' } = {}) {
  const rules = new Set();
  for (const file of String(diff).split(/^(?=diff --git )/m)) {
    const risk = riskTier(file, { extraPaths, readFile, listFiles, exposure });
    if (risk.tier < 2) continue;
    for (const reason of risk.reasons.filter(r => !TIER_1_REASONS.test(r))) {
      const rule = reason.slice(0, reason.indexOf(': '));
      if (exposure !== 'internal' || rule === LISTED || INTERNAL_TIER_2.has(rule)) rules.add(rule);
    }
  }
  return [...rules].sort();
}

const atCommit = (git, dir, rev, file) => {
  try { return git(dir, ['show', `${rev}:${file}`]); } catch { return ''; }
};

function prDiff(git, dir, hash) {
  return git(dir, ['diff', ...DIFF_PREFIXES, '--no-color', '--no-ext-diff', `${hash}^1`, hash]);
}

function blockedPrs(gh, dir, prs) {
  let repo;
  let login;
  try {
    repo = gh(dir, ['repo', 'view', '--json', 'nameWithOwner']).nameWithOwner;
    login = gh(dir, ['api', 'user']).login;
  } catch (e) { return { error: firstLine(e) }; }
  const blocked = new Set();
  for (const pr of prs) {
    try {
      if (blockingRounds(commentsBy(login, gh(dir, ['pr', 'view', String(pr), '-R', repo, '--json', 'comments']).comments)) > 0) blocked.add(pr);
    } catch (e) { return { error: `#${pr}: ${firstLine(e)}` }; }
  }
  return { repo, blocked };
}

export function replayRepo({ dir, days, now = Date.now(), git = defaultGit, gh = defaultGh }) {
  const branch = mainBranch(dir, git);
  if (!branch) return { dir, error: 'no main branch' };
  const log = repoLog(dir, git) ?? [];
  const from = now - days * DAY;
  const merged = log.filter(c => c.pr && Date.parse(c.date) >= from && Date.parse(c.date) < now);
  const followed = new Set(followUps(log).map(f => f.introduced));
  const judge = blockedPrs(gh, dir, merged.map(c => c.pr));
  const prs = merged.map(c => {
    const base = `${c.hash}^1`;
    const rules = tierTwoRules(prDiff(git, dir, c.hash), {
      extraPaths: policyLines(atCommit(git, dir, base, RISK_PATHS)),
      exposure: exposureOf(atCommit(git, dir, base, EXPOSURE)),
      readFile: p => git(dir, ['show', `${c.hash}:${p}`]),
      listFiles: () => git(dir, ['ls-tree', '-r', '--full-tree', '--name-only', '-z', c.hash]).split('\0').filter(Boolean),
    });
    return { pr: c.pr, subject: c.subject, rules, blocking: judge.blocked ? judge.blocked.has(c.pr) : null, followUp: followed.has(c.pr) };
  });
  return { dir, repo: judge.repo ?? null, branch, tip: log.at(-1)?.hash ?? null, judgeError: judge.error ?? null, prs };
}

const outcome = prs => ({
  prs: prs.length,
  blocking: prs.filter(p => p.blocking).length,
  followUp: prs.filter(p => p.followUp).length,
  either: prs.filter(p => p.blocking || p.followUp).length,
});

export function ruleTable(repos) {
  const prs = repos.flatMap(r => r.prs ?? []);
  const rules = [...new Set(prs.flatMap(p => p.rules))].sort();
  return {
    prs: prs.length,
    rows: [
      ...rules.map(rule => {
        const raised = prs.filter(p => p.rules.includes(rule));
        return { rule, raised: outcome(raised), alone: outcome(raised.filter(p => p.rules.length === 1)) };
      }),
      { rule: BASELINE, raised: outcome(prs.filter(p => !p.rules.length)), alone: null },
    ],
  };
}

const cells = o => `${String(o.prs).padStart(4)} ${String(o.either).padStart(4)} ${`(${o.blocking} blocking, ${o.followUp} follow-up)`.padEnd(31)}`;

export function ruleReport(repos, table, days) {
  const lines = [`Tier 2 rules over the PRs merged in the last ${days} days: ${table.prs} PRs`];
  for (const r of repos) {
    if (r.error) { lines.push(`  ${r.dir}: skipped, ${r.error}`); continue; }
    lines.push(`  ${r.repo ?? r.dir}: ${r.prs.length} PRs on ${r.branch} at ${r.tip}${r.judgeError ? `; judge results not read (${r.judgeError}), blocking counts as 0` : ''}`);
  }
  lines.push('', `${'rule'.padEnd(36)}  PRs  bad${' '.repeat(33)}alone  bad`);
  for (const row of table.rows) {
    lines.push(`${row.rule.padEnd(36)} ${cells(row.raised)}${row.alone ? ` ${cells(row.alone)}` : ''}`.trimEnd());
  }
  lines.push('', 'bad: PRs with a blocking judge result or a later follow-up (revert or fix naming the PR)');
  for (const row of table.rows.filter(r => r.rule !== BASELINE)) {
    const raised = repos.flatMap(r => (r.prs ?? []).filter(p => p.rules.includes(row.rule)).map(p => `${r.repo ?? r.dir}#${p.pr}${p.blocking || p.followUp ? '*' : ''}`));
    lines.push(`  ${row.rule}: ${raised.join(' ')}`);
  }
  return lines;
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const at = args.indexOf('--days');
  const days = at < 0 ? 60 : Number(args[at + 1]);
  if (!Number.isFinite(days) || days <= 0) { console.error('--days takes a positive number'); process.exit(2); }
  const dirs = args.filter((a, i) => a !== '--json' && i !== at && i !== at + 1);
  const repos = (dirs.length ? dirs : ['.']).map(d => {
    try { return replayRepo({ dir: path.resolve(d), days }); } catch (e) { return { dir: path.resolve(d), error: firstLine(e) }; }
  });
  const table = ruleTable(repos);
  console.log(json ? JSON.stringify({ days, repos, ...table }, null, 2) : ruleReport(repos, table, days).join('\n'));
}

if (isMain(import.meta.url)) main();
