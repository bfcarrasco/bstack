// Fix rounds after the first judgement (#253): the findings judges posted on earlier heads, which of a
// new report's findings repeat them, and whether the next judge looks only at the diff since then.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blocks, isAccount, postingAccount, readFindings, reasonedNote, shaOf } from './verdicts.mjs';
import { judgedResults } from './merge-gate.mjs';
import { transient } from './pending.mjs';
import { whenFree } from './merge-lock.mjs';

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
  } catch (e) {
    if (transient(e)) throw e;
    return '';
  }
};

// Only the hook writes judge statuses, and each names the hook's own comment, so per judged head the
// newest judge status says which comment holds its findings. The guard and the stop hook both read
// posted findings through this; `pr` is `gh pr view` with number, url and headRefOid. A report another
// account wrote or GitHub refused is unreadable. Throws when GitHub does not answer or the account is unknown.
export const postedOn = (pr, repo, gh, head = pr.headRefOid) => postedFindings(postedReports(pr, repo, gh), head);

export function postedReports(pr, repo, gh) {
  const newest = new Map();
  for (const r of judgedResults(pr, repo, gh)) {
    const sha = shaOf('judge', r.body);
    if (sha && !(Date.parse(newest.get(sha)?.createdAt) >= Date.parse(r.createdAt))) newest.set(sha, r);
  }
  const login = [...newest.values()].some(r => r.comment) ? postingAccount(gh) : null;
  return [...newest].map(([sha, r]) => ({ sha, createdAt: r.createdAt, body: r.comment ? commentText(repo, r.comment, login, gh) : '' }));
}
export const newFindings = (findings, open) => findings.filter(f => !open.some(p => sameFinding(p, f)));

const pathsIn = text => text.replaceAll('\\', '/').split(/[\s'"`=:,;()]+/).map(word => word.replace(/^\.\//, ''));
const names = (f, file) => (f.files ?? []).includes(file) || pathsIn(f.reproduction).includes(file);

export const outsideFindings = (open, changed) => changed.filter(file => !open.some(f => names(f, file)));

// Each PR diff is one `filename<TAB>status<TAB>patch` line per file. A file only the base branch changed is
// in neither diff; one it changed elsewhere keeps its hunks but not their line numbers.
const HUNK_LINES = /@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/g;
export function prDiffChanges(before, after) {
  const entries = lines => new Map(lines.map(line => [line.split('\t')[0], line.replace(HUNK_LINES, '@@')]));
  const [was, now] = [entries(before), entries(after)];
  return [...new Set([...was.keys(), ...now.keys()])].filter(file => was.get(file) !== now.get(file));
}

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
        : changed.length ? `Judge only the diff ${last}..${head} in the files the fix changed (git diff ${last} ${head} -- ${changed.join(' ')}); the rest of the PR was judged.`
          : `The PR diff is the same as on ${last}: the files changed since came in from the base branch. Re-run the open findings on ${head}; the rest of the PR was judged.`;
  return [
    `bstack fix round: the last judged head is ${last}. Open findings posted on earlier heads: ${list}.`,
    `Re-run each reproduction on base and head and report it under its posted id; number new findings from F${next}. A posted finding is never reported as new.`,
    scope,
  ].join('\n');
}

// The hook's note on a later round's report: which findings repeat an open posted one, which of those
// now pass on the head, and which the judge withdrew with a reason.
export function repeatNote(findings, open) {
  if (!open.length) return '';
  const fresh = newFindings(findings, open);
  const posted = findings.filter(f => !fresh.includes(f));
  const line = (lead, list) => (list.length ? `${lead}: ${list.map(f => f.id).join(', ')}.` : '');
  return [line('Posted before and still open, not new', posted.filter(f => !fixed(f))), line('Withdrawn', posted.filter(reasonedNote)), line('Fixed', posted.filter(f => fixed(f) && !reasonedNote(f))), line('New', fresh)].filter(Boolean).join('\n');
}

// The briefs the guard saved for the judges a session starts, one file per session and PR. Agents may not
// write here; the guard blocks paths matching BRIEFS_NAME.
export const BRIEFS_NAME = /judge-briefs/i;
const BRIEFS_DIR = path.join(os.homedir(), '.claude', 'bstack', 'judge-briefs');
const BRIEF_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const slug = s => String(s).toLowerCase().replace(/[^\w.-]+/g, '_');

export function briefStore(dir = BRIEFS_DIR) {
  const names = prefix => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(n => n.startsWith(prefix)).sort();
  const prefixOf = session => `${slug(session)}__`;
  return {
    save(session, { pr, repo }, text) {
      const file = path.join(dir, `${prefixOf(session)}${slug(repo)}__${pr}.json`);
      if (!text) return fs.rmSync(file, { force: true });
      fs.mkdirSync(dir, { recursive: true });
      const written = path.join(dir, `.${process.pid}.${path.basename(file)}`);
      fs.writeFileSync(written, JSON.stringify({ pr, repo, text }), 'utf8');
      whenFree(() => fs.renameSync(written, file));
      for (const old of names('').map(n => path.join(dir, n))) {
        const stat = fs.statSync(old, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs > BRIEF_KEPT_MS) fs.rmSync(old, { force: true });
      }
    },
    list: session => names(prefixOf(session)).map(n => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))),
  };
}
