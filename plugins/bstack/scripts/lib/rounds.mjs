// The findings judges posted on a PR (#253), and which of them are still open.
import { blocks, commentResult, postingAccount, readFindings } from './verdicts.mjs';
import { commentText, judgedResults } from './merge-gate.mjs';

const idNumber = f => Number(f.id.slice(1));
const byCreation = (a, b) => Date.parse(a.createdAt ?? 0) - Date.parse(b.createdAt ?? 0);
const replaceById = (posted, f) => [...posted.filter(p => p.id !== f.id), f];
// Per blocking kind, whether a passing head means the defect is gone. A weakened check is the defect of
// a check that passes, so only a report that it no longer blocks fixes it.
const PASSING_HEAD_FIXES = { regression: true, criterion: true, 'weakened-check': false, no: true };
const fixed = f => !blocks(f) || (PASSING_HEAD_FIXES[f.blocks] && f.head === 'pass');

// Judge reports as { body, createdAt, sha? }. `last` is the newest judged head, `next`
// the first free finding number, `unreadable` true when a report is not a judge report for its head.
export function postedFindings(reports) {
  const rounds = (reports ?? []).map(r => ({ ...r, sha: r.sha ?? commentResult(r)?.sha })).filter(r => r.sha).sort(byCreation);
  const read = rounds.map(r => (commentResult(r)?.sha === r.sha ? readFindings(r.body) : { error: 'not a judge report for its head' }));
  const findings = read.flatMap((r, i) => (r.findings ?? []).map(f => ({ ...f, reportedOn: rounds[i].sha })));
  const next = Math.max(1, ...findings.map(f => idNumber(f) + 1));
  return { last: rounds.at(-1)?.sha ?? null, open: findings.reduce(replaceById, []).filter(f => !fixed(f)), next, unreadable: read.some(r => r.error) };
}

// Only the hook writes judge statuses, and each names the hook's own comment, so the judge statuses of a head say which
// comments hold its findings. `pr` is `gh pr view` with
// number, url and headRefOid. A report another account wrote or GitHub refused is unreadable. Throws when GitHub does not
// answer or the account is unknown.
export const postedOn = (pr, repo, gh) => postedFindings(postedReports(pr, repo, gh));

export function postedReports(pr, repo, gh) {
  const judged = judgedResults(pr, repo, gh).filter(r => r.result && !r.old);
  const reports = [...new Map(judged.map(r => [`${r.sha} ${r.comment}`, r])).values()];
  const login = reports.some(r => r.comment) ? postingAccount(gh) : null;
  return reports.map(r => ({ sha: r.sha, createdAt: new Date(r.at).toISOString(), body: r.comment ? commentText(repo, r.comment, login, gh) : '' }));
}
