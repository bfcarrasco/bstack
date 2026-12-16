#!/usr/bin/env node
// Reports per repo how often a merged code PR needed a follow-up: it was reverted, or a later fix names
// it ("#12") because it repaired what that PR broke or missed, strongest when a commit body says
// `Introduced-by: #12` (escaped-defects.mjs), or a batch judge filed a blocking finding that names it.
// A rising share means the gates need work. The same numbers follow per lane (PRs labelled `fast-lane`,
// the rest, `overlap-lane`) with the median minutes from opened to merged; when `gh` cannot read the
// labels, only the total is printed.
// Usage: node merge-quality.mjs [--days 30] [--max <percent>] [--min-prs 10] [repo-dir ...]
// With --max it exits 1 when a repo's share is above it, once the repo has at least --min-prs code PRs.
// A shallow clone exits 2: its log is cut short, so the share would be wrong.
// Read-only apart from git fetch.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { repoLog } from './escaped-defects.mjs';
import { laneLines, laneShares } from './lib/lane-share.mjs';

const args = process.argv.slice(2);
const option = (flag, fallback) => {
  const at = args.indexOf(flag);
  return at < 0 ? fallback : Number(args.splice(at, 2)[1]);
};
const days = option('--days', 30);
const max = option('--max', null);
const minPrs = option('--min-prs', 10);
for (const [flag, value] of [['--days', days], ['--max', max], ['--min-prs', minPrs]]) {
  if (value !== null && !Number.isFinite(value)) {
    console.error(`${flag} takes a number`);
    process.exit(2);
  }
}
const repos = (args.length ? args : ['.']).map(a => path.resolve(a));
const gh = (repo, ghArgs) => JSON.parse(execFileSync('gh', ghArgs, { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }));
const git = (repo, gitArgs) => execFileSync('git', ['-C', repo, ...gitArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let above = false;
for (const repo of repos) {
  const name = path.basename(repo);
  if (git(repo, ['rev-parse', '--is-shallow-repository']) === 'true') {
    console.error(`${name}: shallow clone, the share needs full history (actions/checkout with fetch-depth: 0)`);
    process.exit(2);
  }
  try { git(repo, ['fetch', '-q', '--prune']); } catch { console.error(`${name}: fetch failed, using the local copy`); }
  const commits = repoLog(repo, undefined, [`--since=${days} days ago`]);
  if (!commits) { console.log(`${name}: no default branch, skipped`); continue; }
  let prs = null;
  let issues = [];
  try {
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    prs = gh(repo, ['pr', 'list', '--state', 'merged', '--search', `merged:>=${since}`, '--limit', '1000', '--json', 'number,labels,createdAt,mergedAt']);
    issues = gh(repo, ['issue', 'list', '--state', 'all', '--search', 'Introduced-by in:body', '--limit', '1000', '--json', 'number,title,body']);
  } catch { prs = null; }
  const shares = laneShares({ commits, prs, issues });
  const { code, followed } = shares;
  const share = code.length ? (code.filter(c => followed.has(c.pr)).length / code.length) * 100 : 0;
  const needed = code.filter(c => followed.has(c.pr));
  console.log(`${name}: ${code.length} code PRs in ${days} days, ${needed.length} needed a follow-up (${Math.round(share)} %)`);
  for (const c of needed) console.log(`  ${c.hash} ${c.subject.slice(0, 70)}  ->  ${followed.get(c.pr).slice(0, 90)}`);
  for (const line of laneLines(shares)) console.log(line);
  if (max === null) continue;
  if (code.length < minPrs) {
    console.log(`${name}: ${code.length} code PRs is below the minimum of ${minPrs}, threshold ${max} % not applied`);
  } else if (share > max) {
    above = true;
    console.log(`${name}: ${share.toFixed(1)} % is above the threshold of ${max} % (${needed.length} of ${code.length} code PRs)`);
  } else {
    console.log(`${name}: ${share.toFixed(1)} % is within the threshold of ${max} % (${needed.length} of ${code.length} code PRs)`);
  }
}
process.exit(above ? 1 : 0);
