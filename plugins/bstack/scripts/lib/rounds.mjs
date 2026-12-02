// Fix rounds after the first judgement (#253): the findings judges posted on earlier heads, which of a
// new report's findings repeat them, and whether the next judge looks only at the diff since then.
import { readFindings, shaOf, timeOf } from './verdicts.mjs';

const sameFinding = (a, b) => a.id === b.id || (a.reproduction.trim() !== '' && a.reproduction.trim() === b.reproduction.trim());
const idNumber = f => Number(f.id.slice(1));

// Oldest round first, a later report under the same id replaces it; one last seen passing on its head
// is fixed. A shared reproduction never merges two posted ids: it only marks a new finding as a repeat. `last` is the newest judged head other than `head`, `next` the first free finding number.
export function postedFindings(comments, head) {
  const judged = (comments ?? []).filter(c => ![null, head].includes(shaOf('judge', c.body))).sort((a, b) => timeOf(a) - timeOf(b));
  let posted = [];
  let next = 1;
  for (const c of judged) {
    for (const f of readFindings(c.body).findings ?? []) {
      posted = [...posted.filter(p => p.id !== f.id), f];
      next = Math.max(next, idNumber(f) + 1);
    }
  }
  return { last: judged.length ? shaOf('judge', judged.at(-1).body) : null, open: posted.filter(f => f.head !== 'pass'), next };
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
