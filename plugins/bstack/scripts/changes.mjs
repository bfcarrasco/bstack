#!/usr/bin/env node
// Reads the history of changes from git alone: one entry per commit on the default branch, with the change record
// that land wrote as the commit body (#958). A commit without a record prints its title, marked. The default branch is
// fetched first, so the list holds what is merged now; when that fails the answer says so. A commit from before the
// change record gets its record from the backfill file on the default branch, which backfill-changes.mjs writes once
// (#963). The closed specs are the layer above the changes, and the only list read from GitHub.
//
//   node changes.mjs list [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--audience user|internal]
//   node changes.mjs show <pull request number> [--full]     --full adds the pull request text, from GitHub
//   node changes.mjs specs [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>]     the specs closed in the period, each with its closing comment
import { execFileSync } from 'node:child_process';
import { AUDIENCES } from './lib/change-record.mjs';
import { isMain } from './lib/is-main.mjs';

const USAGE = 'usage: changes.mjs list [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--audience user|internal]\n       changes.mjs show <pull request number> [--full]\n       changes.mjs specs [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>]';
const NO_RECORD = '(no record)';
const NO_CLOSING_COMMENT = '(no closing comment)';
const NOT_PLANNED = '(closed as not planned)';
const SPEC_LABEL = 'plan:spec';
const SPEC_LIMIT = 1000;
// Anyone can comment on a public issue, so a closing comment counts only from someone who can write to the repo.
const WRITERS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const FIELD = /^(Why|Audience|Spec|Closes):\s*(.*)$/;
const [ENTRY, PART] = ['\x1e', '\x1f'];
// One line of JSON per commit that has no record of its own: { commit, number, effect, why, audience, spec, closes }.
export const BACKFILL_FILE = '.github/bstack-change-records.jsonl';

class Refused extends Error {}

// { effect, why, audience, spec, closes } of a commit body, or null when the body is no change record.
export function readRecord(body) {
  const record = { effect: [] };
  for (const line of body.split('\n')) {
    const [, name, value] = FIELD.exec(line) ?? [];
    if (name) record[name.toLowerCase()] = value.trim();
    else if (!('why' in record) && line.trim()) record.effect.push(line.trim());
  }
  record.effect = record.effect.join(' ');
  return record.effect && record.why && AUDIENCES.includes(record.audience) ? record : null;
}

// One change per commit: { id, commit, day, title, number, record }. `number` is the pull request, null for a commit pushed without one.
export function parseLog(log) {
  return log.split(ENTRY).filter(entry => entry.trim()).map(entry => {
    const [sha, commit, day, subject, body] = entry.split(PART);
    const [, title, number] = /^(.*?)\s*\(#(\d+)\)$/.exec(subject) ?? [null, subject, null];
    return { id: number ? `#${number}` : sha, commit, day, title, number: number ? Number(number) : null, record: readRecord(body ?? '') };
  });
}

const isText = value => typeof value === 'string' && value.trim() !== '';

// The records of a backfill file by commit. A line that is no record is left out, so its commit lists as one with no record.
export function readBackfill(text) {
  const records = new Map();
  for (const line of text.split('\n')) {
    let stored;
    try { stored = JSON.parse(line); } catch { continue; }
    const { commit, effect, why, audience, spec, closes } = stored ?? {};
    if (![commit, effect, why].every(isText) || !AUDIENCES.includes(audience)) continue;
    records.set(commit, { effect, why, audience, ...(isText(spec) ? { spec } : {}), ...(isText(closes) ? { closes } : {}) });
  }
  return records;
}

function backfillOn(cwd, ref) {
  try {
    return readBackfill(git(cwd, ['show', `${ref}:${BACKFILL_FILE}`]));
  } catch { return new Map(); }
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

const FETCH_MS = 60 * 1000;
const REFETCH_MS = 1000;
const STALE = 'The fetch of origin failed, so changes merged since the last fetch are missing.';

// The ref of the default branch, fetched: `origin/HEAD`, or `HEAD` in a repo that names no default branch of an origin.
function defaultBranch(cwd) {
  try {
    git(cwd, ['rev-parse', '--verify', '--quiet', 'origin/HEAD']);
  } catch { return { ref: 'HEAD', stale: false }; }
  return { ref: 'origin/HEAD', stale: !fetched(cwd) && !fetched(cwd, REFETCH_MS) };
}

// Two reads at the same moment fetch at the same moment, and git refuses the second while the first holds a ref lock.
function fetched(cwd, after = 0) {
  if (after) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, after);
  try {
    execFileSync('git', ['fetch', '--quiet', 'origin'], { cwd, stdio: 'ignore', timeout: FETCH_MS });
    return true;
  } catch { return false; }
}

// { changes, stale }: `stale` when the origin could not be fetched.
export function readChanges(cwd) {
  const { ref, stale } = defaultBranch(cwd);
  try {
    const changes = parseLog(git(cwd, ['log', '--first-parent', `--format=${ENTRY}%h${PART}%H${PART}%cs${PART}%s${PART}%b`, ref, '--']));
    const backfill = changes.some(c => !c.record) ? backfillOn(cwd, ref) : new Map();
    return { changes: changes.map(c => (c.record ? c : { ...c, record: backfill.get(c.commit) ?? null })), stale };
  } catch (e) {
    throw new Refused(`git log failed: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
  }
}

const isShallow = cwd => git(cwd, ['rev-parse', '--is-shallow-repository']).trim() === 'true';

export function formatChange(change, { audience = true } = {}) {
  const head = `${change.id} ${change.day} ${change.title}`;
  if (!change.record) return `${head} ${NO_RECORD}`;
  const { effect, why, spec, closes } = change.record;
  return [
    head,
    effect,
    `Why: ${why}`,
    ...(audience ? [`Audience: ${change.record.audience}`] : []),
    ...(spec ? [`Spec: ${spec}`] : []),
    ...(closes ? [`Closes: ${closes}`] : []),
  ].join('\n');
}

// The first line counts the whole period by audience, so a reader can see that the list under it is complete.
export function listChanges(changes, { since = null, until = null, audience = null, stale = false } = {}) {
  const merged = changes.filter(inPeriod({ since, until }));
  const of = name => merged.filter(c => c.record?.audience === name).length;
  const unknown = merged.filter(c => !c.record).length;
  const counts = `${merged.length} ${merged.length === 1 ? 'change' : 'changes'}${periodText({ since, until })}: ${of('user')} for users, ${of('internal')} internal, ${unknown} with no record.`;
  const hint = audience && unknown ? ' A change with no record has no stored audience: list without --audience for the titles.' : '';
  const listed = audience ? merged.filter(c => c.record?.audience === audience) : merged;
  return [counts + hint + (stale ? ` ${STALE}` : ''), ...listed.map(c => formatChange(c, { audience: !audience }))].join('\n\n');
}

const inPeriod = ({ since = null, until = null }) => ({ day }) => (!since || day >= since) && (!until || day <= until);
const periodText = ({ since = null, until = null }) => (since && until ? ` from ${since} to ${until}` : since ? ` since ${since}` : until ? ` until ${until}` : '');

// The closing comment of a spec opens with `Built:` and has a line `Left out:` (the ticket playbook gives the form).
export const isClosingComment = body => /^Built:/.test(body.trim()) && /^Left out:/m.test(body);

// One spec per closed issue as `gh issue list --json number,title,closedAt,stateReason,comments` gives it:
// { number, day, title, planned, closing }. `day` is the UTC day it was closed, `closing` its last closing comment or null.
export function readSpecs(issues) {
  return issues.map(({ number, title, closedAt, stateReason, comments = [] }) => ({
    number,
    day: closedAt.slice(0, 10),
    title,
    planned: stateReason !== 'NOT_PLANNED',
    closing: comments.filter(c => WRITERS.includes(c.authorAssociation) && isClosingComment(c.body)).at(-1)?.body.trim() ?? null,
  })).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.number - a.number));
}

export function listSpecs(specs, period = {}) {
  const closed = specs.filter(inPeriod(period));
  const without = closed.filter(s => !s.closing).length;
  const counts = `${closed.length} ${closed.length === 1 ? 'spec' : 'specs'} closed${periodText(period)}: ${closed.length - without} with a closing comment, ${without} without.`;
  const cut = specs.length >= SPEC_LIMIT ? ` Only the first ${SPEC_LIMIT} closed specs were read, so the list may miss some.` : '';
  return [counts + cut, ...closed.map(s => {
    const head = `#${s.number} ${s.day} ${s.title}${s.planned ? '' : ` ${NOT_PLANNED}`}`;
    return s.closing ? `${head}\n${s.closing}` : `${head} ${NO_CLOSING_COMMENT}`;
  })].join('\n\n');
}

function closedSpecs(cwd, gh) {
  let answer;
  try {
    answer = gh(cwd, ['issue', 'list', '--state', 'closed', '--label', SPEC_LABEL, '--limit', String(SPEC_LIMIT), '--json', 'number,title,closedAt,stateReason,comments']);
  } catch (e) {
    throw new Refused(`the closed specs could not be read: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
  }
  try {
    return readSpecs(JSON.parse(answer));
  } catch {
    throw new Refused('the closed specs could not be read: gh gave no list of issues');
  }
}

function parseList(args, takes = { '--since': 'since', '--until': 'until', '--audience': 'audience' }) {
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!(args[i] in takes)) throw new Refused(`unknown argument ${args[i]}\n${USAGE}`);
    if (args[i + 1] === undefined) throw new Refused(`${args[i]} needs a value`);
    opts[takes[args[i]]] = args[i + 1];
  }
  for (const name of ['since', 'until']) {
    if (opts[name] && !DAY.test(opts[name])) throw new Refused(`--${name} ${opts[name]} is no day: write YYYY-MM-DD`);
  }
  if (opts.audience && !AUDIENCES.includes(opts.audience)) throw new Refused(`--audience is one of ${AUDIENCES.join(', ')}`);
  return opts;
}

function pullRequestText(cwd, number, gh) {
  try {
    return gh(cwd, ['pr', 'view', String(number), '--json', 'body', '--jq', '.body']).trim();
  } catch (e) {
    throw new Refused(`the pull request text could not be read: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
  }
}

function show(cwd, args, gh) {
  const full = args.includes('--full');
  const [asked, ...more] = args.filter(a => a !== '--full');
  const number = /^#?(\d+)$/.exec(asked ?? '')?.[1];
  if (!number || more.length) throw new Refused(USAGE);
  const { changes, stale } = readChanges(cwd);
  const change = changes.find(c => c.number === Number(number));
  if (!change) throw new Refused(`no commit on the default branch has pull request #${number} in its title${stale ? `. ${STALE}` : ''}`);
  return full ? `${formatChange(change)}\n\nPull request text:\n${pullRequestText(cwd, number, gh)}` : formatChange(change);
}

const runGh = (cwd, args) => execFileSync('gh', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

export function run(argv, { cwd = process.cwd(), gh = runGh } = {}) {
  const [command, ...args] = argv;
  try {
    if (command === 'list') {
      const opts = parseList(args);
      const { changes, stale } = readChanges(cwd);
      if (isShallow(cwd)) throw new Refused('this clone is shallow, so older changes are missing: run `git fetch --unshallow` first');
      return { status: 0, out: listChanges(changes, { ...opts, stale }) };
    }
    if (command === 'specs') {
      const period = parseList(args, { '--since': 'since', '--until': 'until' });
      return { status: 0, out: listSpecs(closedSpecs(cwd, gh), period) };
    }
    if (command === 'show') return { status: 0, out: show(cwd, args, gh) };
    throw new Refused(USAGE);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return { status: 2, error: e.message };
  }
}

if (isMain(import.meta.url)) {
  const { status, out, error } = run(process.argv.slice(2));
  if (error) console.error(error);
  else if (out) console.log(out);
  process.exitCode = status;
}
