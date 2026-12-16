// Follow-up share per lane for merge-quality.mjs: PRs labelled `fast-lane`, the rest, and PRs
// labelled `overlap-lane`. The labels and the batch judge's issues come from `gh`; when either
// cannot be read, `unreadable` says why and no lane is reported, so the fast lane never shows as empty.
import { CODE, followUps } from '../escaped-defects.mjs';

const STYLE = /^style(\(|!|:)/i;
const INTRODUCED_BY = /^Introduced-by:\s*#(\d+)\s*$/gim;
const hasLabel = (pr, name) => pr.labels.some(l => l.name === name);

const median = xs => {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// A blocking finding of the batch judge is an issue with an `Introduced-by: #<pr>` line.
export function findingIssues(issues) {
  const byPr = new Map();
  for (const issue of issues) {
    for (const m of (issue.body ?? '').matchAll(INTRODUCED_BY)) {
      const pr = Number(m[1]);
      if (!byPr.has(pr)) byPr.set(pr, issue);
    }
  }
  return byPr;
}

// commits: first-parent log, oldest first. prs: merged PRs from gh, or null when unreadable.
export function laneShares({ commits, prs, issues }) {
  const code = commits.filter(c => CODE.test(c.subject) && c.pr);
  const records = new Map((prs ?? []).map(p => [p.number, p]));
  const unlabelled = code.filter(c => !records.has(c.pr)).map(c => `#${c.pr}`);
  const unreadable = !prs ? 'gh failed' : unlabelled.length ? `no label read for ${unlabelled.join(', ')}` : null;

  const styleInFastLane = unreadable ? [] : commits.filter(c => c.pr && STYLE.test(c.subject) && !CODE.test(c.subject)
    && records.has(c.pr) && hasLabel(records.get(c.pr), 'fast-lane'));
  const pool = [...code, ...styleInFastLane];
  const poolPrs = new Set(pool.map(c => c.pr));

  const followed = new Map();
  for (const { fix, introduced, signal } of followUps(commits, c => poolPrs.has(c.pr))) {
    if (poolPrs.has(introduced) && !followed.has(introduced)) followed.set(introduced, `${signal === 'revert' ? 'reverted' : 'fixed'} by ${fix.hash} ${fix.subject}`);
  }
  for (const [pr, issue] of unreadable ? [] : findingIssues(issues)) {
    if (poolPrs.has(pr) && !followed.has(pr)) followed.set(pr, `finding #${issue.number} ${issue.title}`);
  }

  if (unreadable) return { code, followed, unreadable };

  const group = (name, member) => {
    const members = pool.filter(c => member(records.get(c.pr)));
    const minutes = members.map(c => (Date.parse(records.get(c.pr).mergedAt) - Date.parse(records.get(c.pr).createdAt)) / 60000);
    const needed = members.filter(c => followed.has(c.pr)).length;
    return { name, prs: members.length, followUps: needed, share: members.length ? (needed / members.length) * 100 : 0, medianMinutes: median(minutes) };
  };
  return {
    code,
    followed,
    styleInFastLane: styleInFastLane.length,
    groups: [
      group('fast lane', pr => hasLabel(pr, 'fast-lane')),
      group('normal lane', pr => !hasLabel(pr, 'fast-lane')),
      group('overlap lane', pr => hasLabel(pr, 'overlap-lane')),
    ],
  };
}

export function laneLines(shares) {
  if (shares.unreadable) return [`  lanes: labels not readable (${shares.unreadable}), total only`];
  const lines = shares.groups.map(g => g.prs
    ? `  ${g.name}: ${g.prs} PRs, ${g.followUps} needed a follow-up (${Math.round(g.share)} %), median ${Math.round(g.medianMinutes)} min opened to merged`
    : `  ${g.name}: no PRs`);
  if (shares.styleInFastLane) lines.push(`  fast lane counts ${shares.styleInFastLane} style: PR${shares.styleInFastLane === 1 ? '' : 's'} that the code PR rule leaves out`);
  return lines;
}
