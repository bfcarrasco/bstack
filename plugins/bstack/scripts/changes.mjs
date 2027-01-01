#!/usr/bin/env node
// Reads the history of changes from git alone: one entry per commit on the default branch, with the change record
// that land wrote as the commit body (#958). A commit without a record prints its title, marked. The default branch is
// fetched first, so the list holds what is merged now; when that fails the answer says so.
//
//   node changes.mjs list [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--audience user|internal]
//   node changes.mjs show <pull request number> [--full]     --full adds the pull request text, the one call to GitHub
import { execFileSync } from 'node:child_process';
import { AUDIENCES } from './lib/change-record.mjs';
import { isMain } from './lib/is-main.mjs';

const USAGE = 'usage: changes.mjs list [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--audience user|internal]\n       changes.mjs show <pull request number> [--full]';
const NO_RECORD = '(no record)';
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const FIELD = /^(Why|Audience|Spec|Closes):\s*(.*)$/;
const [ENTRY, PART] = ['\x1e', '\x1f'];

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

// One change per commit: { id, day, title, number, record }. `number` is the pull request, null for a commit pushed without one.
export function parseLog(log) {
  return log.split(ENTRY).filter(entry => entry.trim()).map(entry => {
    const [sha, day, subject, body] = entry.split(PART);
    const [, title, number] = /^(.*?)\s*\(#(\d+)\)$/.exec(subject) ?? [null, subject, null];
    return { id: number ? `#${number}` : sha, day, title, number: number ? Number(number) : null, record: readRecord(body ?? '') };
  });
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
    return { changes: parseLog(git(cwd, ['log', '--first-parent', `--format=${ENTRY}%h${PART}%cs${PART}%s${PART}%b`, ref, '--'])), stale };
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
  const inPeriod = changes.filter(c => (!since || c.day >= since) && (!until || c.day <= until));
  const of = name => inPeriod.filter(c => c.record?.audience === name).length;
  const unknown = inPeriod.filter(c => !c.record).length;
  const period = since && until ? ` from ${since} to ${until}` : since ? ` since ${since}` : until ? ` until ${until}` : '';
  const counts = `${inPeriod.length} ${inPeriod.length === 1 ? 'change' : 'changes'}${period}: ${of('user')} for users, ${of('internal')} internal, ${unknown} with no record.`;
  const hint = audience && unknown ? ' A change with no record has no stored audience: list without --audience for the titles.' : '';
  const listed = audience ? inPeriod.filter(c => c.record?.audience === audience) : inPeriod;
  return [counts + hint + (stale ? ` ${STALE}` : ''), ...listed.map(c => formatChange(c, { audience: !audience }))].join('\n\n');
}

function parseList(args) {
  const opts = {};
  const takes = { '--since': 'since', '--until': 'until', '--audience': 'audience' };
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

const runGh = (cwd, args) => execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export function run(argv, { cwd = process.cwd(), gh = runGh } = {}) {
  const [command, ...args] = argv;
  try {
    if (command === 'list') {
      const opts = parseList(args);
      const { changes, stale } = readChanges(cwd);
      if (isShallow(cwd)) throw new Refused('this clone is shallow, so older changes are missing: run `git fetch --unshallow` first');
      return { status: 0, out: listChanges(changes, { ...opts, stale }) };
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
