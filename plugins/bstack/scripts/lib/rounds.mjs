// Fix rounds after the first judgement (#253): the findings judges posted on earlier heads, which of a
// new report's findings repeat them, and whether the next judge looks only at the diff since then.
import { blocks, isAccount, postingAccount, readFindings, shaOf } from './verdicts.mjs';
import { judgedResults } from './merge-gate.mjs';

const sameFinding = (a, b) => a.id === b.id || (a.reproduction.trim() !== '' && a.reproduction.trim() === b.reproduction.trim());
const idNumber = f => Number(f.id.slice(1));
const byCreation = (a, b) => Date.parse(a.createdAt ?? 0) - Date.parse(b.createdAt ?? 0);
const replaceById = (posted, f) => [...posted.filter(p => p.id !== f.id), f];
// Per blocking kind, whether a passing head means the defect is gone. A weakened check is the defect of
// a check that passes, so only a report that it no longer blocks fixes it.
const PASSING_HEAD_FIXES = { regression: true, criterion: true, 'weakened-check': false, no: true };
const fixed = f => !blocks(f) || (PASSING_HEAD_FIXES[f.blocks] && f.head === 'pass');

// Judge reports as { body, createdAt, sha? }. `last` is the newest judged head other than `head`, `next`
// the first free finding number, `unreadable` true when a report is not a judge report for its head.
export function postedFindings(reports, head) {
  const rounds = (reports ?? []).map(r => ({ ...r, sha: r.sha ?? shaOf('judge', r.body) })).filter(r => r.sha && r.sha !== head).sort(byCreation);
  const read = rounds.map(r => (shaOf('judge', r.body) === r.sha ? readFindings(r.body) : { error: 'not a judge report for its head' }));
  const findings = read.flatMap((r, i) => (r.findings ?? []).map(f => ({ ...f, reportedOn: rounds[i].sha })));
  const next = Math.max(1, ...findings.map(f => idNumber(f) + 1));
  return { last: rounds.at(-1)?.sha ?? null, open: findings.reduce(replaceById, []).filter(f => !fixed(f)), next, unreadable: read.some(r => r.error) };
}

const commentText = (repo, id, login, gh) => {
  try {
    const { author, body } = JSON.parse(gh(['api', `repos/${repo}/issues/comments/${id}`, '--jq', '{author: .user.login, body} | tojson']));
    return isAccount(author, login) ? String(body ?? '') : '';
  } catch { return ''; }
};

// Only the hook writes judge statuses, and each names the hook's own comment, so per judged head the
// newest judge status says which comment holds its findings. The guard and the stop hook both read
// posted findings through this; `pr` is `gh pr view` with number, url and headRefOid. A report another
// account wrote is unreadable. Throws when the posting account cannot be read.
export function postedOn(pr, repo, gh, head = pr.headRefOid) {
  const newest = new Map();
  for (const r of judgedResults(pr, repo, gh)) {
    const sha = shaOf('judge', r.body);
    if (sha && !(Date.parse(newest.get(sha)?.createdAt) >= Date.parse(r.createdAt))) newest.set(sha, r);
  }
  const login = [...newest.values()].some(r => r.comment) ? postingAccount(gh) : null;
  return postedFindings([...newest].map(([sha, r]) => ({ sha, createdAt: r.createdAt, body: r.comment ? commentText(repo, r.comment, login, gh) : '' })), head);
}
export const newFindings = (findings, open) => findings.filter(f => !open.some(p => sameFinding(p, f)));

const pathsIn = text => text.replaceAll('\\', '/').split(/[\s'"`=:,;()]+/).map(word => word.replace(/^\.\//, ''));
const names = (f, file) => (f.files ?? []).includes(file) || pathsIn(f.reproduction).includes(file);

export const outsideFindings = (open, changed) => changed.filter(file => !open.some(f => names(f, file)));

// The task a later judge gets; `changed` is null when the files changed since the last judged head
// could not be read. Every open finding is re-run, but only those the last report gave can narrow the
// range: a report that leaves one out judged the head without it.
export function roundBrief({ last, open, next, unreadable }, head, changed) {
  if (!last) return '';
  const outside = changed && !unreadable ? outsideFindings(open.filter(f => f.reportedOn === last), changed) : null;
  const unnamed = outside && outsideFindings(open, outside);
  const list = JSON.stringify(open.map(({ id, title, reproduction, files }) => ({ id, title, reproduction, ...(files ? { files } : {}) })));
  const scope = !outside ? `The findings of a judged head or the files changed since ${last} could not be read: judge the whole PR fresh.`
    : unnamed.length ? `The fix changes files no open finding names (${unnamed.slice(0, 5).join(', ')}): judge the whole PR fresh.`
      : outside.length ? `The fix changes files named only by open findings the report on ${last} left out (${outside.slice(0, 5).join(', ')}): judge the whole PR fresh.`
        : `Judge only the diff ${last}..${head} (git diff ${last} ${head}); the rest of the PR was judged.`;
  return [
    `bstack fix round: the last judged head is ${last}. Open findings posted on earlier heads: ${list}.`,
    `Re-run each reproduction on base and head and report it under its posted id; number new findings from F${next}. A posted finding is never reported as new.`,
    scope,
  ].join('\n');
}

// The hook's note on a later round's report: which findings repeat an open posted one, and which of
// those now pass on the head.
export function repeatNote(findings, open) {
  if (!open.length) return '';
  const fresh = newFindings(findings, open);
  const posted = findings.filter(f => !fresh.includes(f));
  const line = (lead, list) => (list.length ? `${lead}: ${list.map(f => f.id).join(', ')}.` : '');
  return [line('Posted before and still open, not new', posted.filter(f => !fixed(f))), line('Fixed', posted.filter(fixed)), line('New', fresh)].filter(Boolean).join('\n');
}
