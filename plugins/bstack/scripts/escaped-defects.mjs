// Escaped defects, from signals no judge controls. In a repo's first-parent git log: a commit with an
// `Introduced-by: #<n>` line (strongest), a revert naming an earlier PR, or a fix naming one. From
// `gh`: each failed nightly run on main, with the PRs merged since the last green run.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { dirLabel } from './judges.mjs';
import { dayRange } from './transcripts.mjs';

export const CODE = /^(feat|fix|refactor|perf)(\(|!|:)/i;
const FIX = /^fix(\(|!|:)/i;
const REVERT = /^revert/i;
export const INTRODUCED_BY = /^Introduced-by:\s*#(\d+)\s*$/gim;
const LOG_FORMAT = '--format=%x1e%h%x1f%cI%x1f%s%x1f%b';

export function parseLog(raw) {
  return raw.split('\x1e').filter(Boolean).map(block => {
    const [hash, date, subject, body] = block.split('\x1f');
    return { hash, date, subject, body: (body ?? '').trim(), pr: Number(/\(#(\d+)\)\s*$/.exec(subject)?.[1]) || null };
  });
}

const numbers = (text, re) => new Set([...text.matchAll(re)].map(m => Number(m[1])));

// commits oldest first. A named PR counts only when it is an earlier code PR in the log;
// an `Introduced-by` line counts as written, also for a PR older than the log. `counted` says
// which commits are PRs that can be named; the default is the code PRs.
export function followUps(commits, counted = c => CODE.test(c.subject)) {
  const out = [];
  commits.forEach((c, i) => {
    const introducedBy = numbers(c.body, INTRODUCED_BY);
    introducedBy.delete(c.pr);
    if (introducedBy.size) {
      for (const pr of introducedBy) out.push({ fix: c, introduced: pr, signal: 'introduced-by' });
      return;
    }
    const signal = REVERT.test(c.subject) ? 'revert' : FIX.test(c.subject) ? 'names' : null;
    if (!signal) return;
    const named = numbers(`${c.subject}\n${c.body}`, /#(\d+)\b/g);
    const earlier = new Set(commits.slice(0, i).filter(t => t.pr && counted(t)).map(t => t.pr));
    for (const pr of named) if (pr !== c.pr && earlier.has(pr)) out.push({ fix: c, introduced: pr, signal });
  });
  return out;
}

const defaultGit = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });

export function mainBranch(dir, git = defaultGit) {
  return ['origin/HEAD', 'origin/main', 'origin/master', 'HEAD'].find(ref => {
    try { git(dir, ['rev-parse', '--verify', '--quiet', ref]); return true; } catch { return false; }
  });
}

export function repoLog(dir, git = defaultGit, extra = []) {
  const branch = mainBranch(dir, git);
  return branch ? parseLog(git(dir, ['log', branch, '--first-parent', '--reverse', ...extra, LOG_FORMAT])) : null;
}

const PASSED = { reviewer: r => /^PASS/.test(r.result), adversary: r => r.result.blocking === 0 };

// The judge kinds whose last run on the PR passed it, e.g. "reviewer+adversary", else "unknown".
export function passedBy(runs, repo, pr) {
  const kinds = Object.keys(PASSED).filter(judge => {
    const last = runs.filter(r => r.repo === repo && r.judge === judge && Number(r.pr) === pr).at(-1);
    return last && PASSED[judge](last);
  });
  return kinds.length ? kinds.join('+') : 'unknown';
}

const weekOf = date => {
  const d = new Date(Date.parse(date));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

export function escapedDefects({ dirs, since, until, runs = [], home = os.homedir(), git = defaultGit }) {
  const { from, to } = dayRange({ since, until });
  return dirs.flatMap(dir => {
    const repo = dirLabel(dir, home);
    const commits = repoLog(dir, git) ?? [];
    return followUps(commits)
      .filter(f => Date.parse(f.fix.date) >= from && Date.parse(f.fix.date) < to)
      .map(f => ({
        repo,
        week: weekOf(f.fix.date),
        fix: { pr: f.fix.pr, hash: f.fix.hash, subject: f.fix.subject },
        introduced: f.introduced,
        signal: f.signal,
        passedBy: passedBy(runs, repo, f.introduced),
      }));
  });
}

const defaultGh = (cwd, args) => JSON.parse(execFileSync('gh', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 }));

export function nightlyFailures({ dirs, since, until, home = os.homedir(), gh = defaultGh }) {
  const { from, to } = dayRange({ since, until });
  return dirs.flatMap(dir => {
    const repo = dirLabel(dir, home);
    let runs;
    let merged;
    try {
      runs = gh(dir, ['run', 'list', '--workflow', 'nightly.yml', '--branch', 'main', '--limit', '200', '--json', 'conclusion,createdAt,headSha']);
      merged = gh(dir, ['pr', 'list', '--state', 'merged', '--base', 'main', '--limit', '1000', '--json', 'number,mergedAt']);
    } catch (e) {
      return [{ repo, error: String(e.message ?? e).split('\n')[0] }];
    }
    const at = x => Date.parse(x.createdAt ?? x.mergedAt);
    let green = null;
    const rows = [];
    for (const run of [...runs].sort((a, b) => at(a) - at(b))) {
      if (run.conclusion === 'success') green = run;
      if (run.conclusion !== 'failure' || at(run) < from || at(run) >= to) continue;
      const prs = green ? merged.filter(p => at(p) > at(green) && at(p) <= at(run)).sort((a, b) => at(a) - at(b)).map(p => p.number) : null;
      rows.push({ repo, createdAt: run.createdAt, headSha: run.headSha, lastGreen: green?.createdAt ?? null, prs });
    }
    return rows;
  });
}

export function escapedReport({ defects, nightly }) {
  const lines = ['', `Escaped defects: ${defects.length} fixes name the PR that introduced them`];
  for (const week of [...new Set(defects.map(d => d.week))].sort()) {
    lines.push(`  Week of ${week}`);
    for (const d of defects.filter(x => x.week === week)) {
      lines.push(`    ${d.repo} ${d.fix.pr ? `#${d.fix.pr}` : d.fix.hash} ${d.fix.subject.slice(0, 70)} <- #${d.introduced} (${d.signal}), passed by ${d.passedBy}`);
    }
  }
  if (!nightly) return lines;
  const failed = nightly.filter(n => !n.error);
  lines.push(`  Nightly on main, failed runs: ${failed.length}`);
  for (const n of nightly) {
    if (n.error) { lines.push(`    ${n.repo}: no nightly runs read (${n.error})`); continue; }
    const since = n.prs ? `merged since the last green run: ${n.prs.map(p => `#${p}`).join(', ') || 'none'}` : 'no green run on record';
    lines.push(`    ${n.repo} ${n.createdAt} ${n.headSha.slice(0, 7)} failed; ${since}`);
  }
  return lines;
}
