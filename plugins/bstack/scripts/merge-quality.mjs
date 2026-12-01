#!/usr/bin/env node
// Reports per repo how often a merged code PR needed a follow-up: it was reverted, or a later fix names
// it ("#12") because it repaired what that PR broke or missed, strongest when a commit body says
// `Introduced-by: #12` (escaped-defects.mjs). A rising share means the gates need work.
// Usage: node merge-quality.mjs [--days 30] [repo-dir ...]   (default: the current directory)
// Read-only apart from git fetch.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { CODE, followUps, repoLog } from './escaped-defects.mjs';

const args = process.argv.slice(2);
const daysAt = args.indexOf('--days');
const days = daysAt < 0 ? 30 : Number(args.splice(daysAt, 2)[1]);
const repos = (args.length ? args : ['.']).map(a => path.resolve(a));

for (const repo of repos) {
  const name = path.basename(repo);
  try { execFileSync('git', ['-C', repo, 'fetch', '-q', '--prune']); } catch { console.error(`${name}: fetch failed, using the local copy`); }
  const commits = repoLog(repo, undefined, [`--since=${days} days ago`]);
  if (!commits) { console.log(`${name}: no default branch, skipped`); continue; }
  const code = commits.filter(c => CODE.test(c.subject) && c.pr);
  const followed = new Map();
  for (const { fix, introduced, signal } of followUps(commits)) {
    const t = code.find(c => c.pr === introduced);
    if (t && !followed.has(t.hash)) followed.set(t.hash, `${signal === 'revert' ? 'reverted' : 'fixed'} by ${fix.hash} ${fix.subject}`);
  }
  const share = code.length ? Math.round((followed.size / code.length) * 100) : 0;
  console.log(`${name}: ${code.length} code PRs in ${days} days, ${followed.size} needed a follow-up (${share} %)`);
  for (const [hash, why] of followed) {
    const t = code.find(c => c.hash === hash);
    console.log(`  ${hash} ${t.subject.slice(0, 70)}  ->  ${why.slice(0, 90)}`);
  }
}
