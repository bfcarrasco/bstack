// Fix rounds after the first judgement (#253): the findings judges posted on earlier heads, which of a
// new report's findings repeat them, and whether the next judge looks only at the diff since then.
import { readFindings, shaOf } from './verdicts.mjs';
import { judgedResults } from './merge-gate.mjs';

const sameFinding = (a, b) => a.id === b.id || (a.reproduction.trim() !== '' && a.reproduction.trim() === b.reproduction.trim());
const idNumber = f => Number(f.id.slice(1));
const byCreation = (a, b) => Date.parse(a.createdAt ?? 0) - Date.parse(b.createdAt ?? 0);
const replaceById = (posted, f) => [...posted.filter(p => p.id !== f.id), f];

// `last` is the newest judged head other than `head`; `next` the first free finding number. A finding
// last seen passing on its head is fixed.
export function postedFindings(comments, head) {
  const judged = (comments ?? []).filter(c => ![null, head].includes(shaOf('judge', c.body))).sort(byCreation);
  const findings = judged.flatMap(c => readFindings(c.body).findings ?? []);
  const next = Math.max(1, ...findings.map(f => idNumber(f) + 1));
  return { last: judged.length ? shaOf('judge', judged.at(-1).body) : null, open: findings.reduce(replaceById, []).filter(f => f.head !== 'pass'), next };
}

// Anyone can comment, but only the hook posts a judge status: per head with one, the first judge
// comment GitHub created.
export function hookJudgeComments(comments, statusRecords) {
  const judged = new Set(statusRecords.map(c => shaOf('judge', c.body)).filter(Boolean));
  const first = new Map();
  for (const c of [...(comments ?? [])].sort(byCreation)) {
    const sha = shaOf('judge', c.body);
    if (judged.has(sha) && !first.has(sha)) first.set(sha, c);
  }
  return [...first.values()];
}

// The guard and the stop hook read posted findings only through this; `pr` is `gh pr view` with
// number, url, headRefOid and comments. Statuses are read only when a judge commented on another head.
export function postedOn(pr, repo, gh, head = pr.headRefOid) {
  const earlier = (pr.comments ?? []).filter(c => ![null, head].includes(shaOf('judge', c.body)));
  return postedFindings(earlier.length ? hookJudgeComments(earlier, judgedResults(pr, repo, gh)) : [], head);
}

export const newFindings = (findings, open) => findings.filter(f => !open.some(p => sameFinding(p, f)));

const pathsIn = text => text.split(/[\s'"=:,;()]+/).map(word => word.replace(/^\.\//, ''));
const names = (f, file) => (f.files ?? []).includes(file) || pathsIn(f.reproduction).includes(file);

export const outsideFindings = (open, changed) => changed.filter(file => !open.some(f => names(f, file)));

// The task a later judge gets; `changed` is null when the files changed since the last judged head
// could not be read.
export function roundBrief({ last, open, next }, head, changed) {
  if (!last) return '';
  const outside = changed ? outsideFindings(open, changed) : null;
  const list = JSON.stringify(open.map(({ id, title, reproduction, files }) => ({ id, title, reproduction, ...(files ? { files } : {}) })));
  const scope = !outside ? `The files changed since ${last} could not be read: judge the whole PR fresh.`
    : outside.length ? `The fix changes files no open finding names (${outside.slice(0, 5).join(', ')}): judge the whole PR fresh.`
      : `Judge only the diff ${last}..${head} (git diff ${last} ${head}); the rest of the PR was judged.`;
  return [
    `bstack fix round: the last judged head is ${last}. Open findings posted on earlier heads: ${list}.`,
    `Re-run each reproduction on base and head and report it under its posted id; number new findings from F${next}. A posted finding is never reported as new.`,
    scope,
  ].join('\n');
}

// The hook's note on a later round's report: which findings repeat an open posted one.
export function repeatNote(findings, open) {
  if (!open.length) return '';
  const fresh = newFindings(findings, open);
  const repeated = findings.filter(f => !fresh.includes(f)).map(f => f.id);
  return [repeated.length ? `Posted before and still open, not new: ${repeated.join(', ')}.` : '', fresh.length ? `New: ${fresh.map(f => f.id).join(', ')}.` : ''].filter(Boolean).join('\n');
}
