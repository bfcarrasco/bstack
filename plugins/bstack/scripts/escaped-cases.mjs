#!/usr/bin/env node
// Turns escaped defects (escaped-defects.mjs) into judge benchmark cases: the introducing PR's base and
// last head, its Request section as the request, and one `known` pattern from the fix's subject.
// Usage: node escaped-cases.mjs [--repo <dir>] (--fix <commit> | --days <n>) [--add <cases file>]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { followUps, repoLog } from './escaped-defects.mjs';
import { originOf, validCase } from './judge-bench.mjs';
import { isMain } from './lib/is-main.mjs';

const USAGE = 'usage: escaped-cases.mjs [--repo <dir>] (--fix <commit> | --days <n>) [--add <cases file>]';
const DAY = 86400000;

const STOP_WORDS = new Set(('the and not now longer from with after before when into over only again that this than then their them they '
  + 'its was were been being have has had does done also more less some any each every all one two both same other own '
  + 'judge judges note notes finding findings check checks test tests fix fixes fixed make makes made gets get give gives '
  + 'name names named read reads say says said use uses used still once just code good right puts close file files line lines')
  .split(' '));

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stem = word => {
  const cut = word.replace(/(?:ing|ed|es|s)$/, '').replace(/([^aeiou])\1$/, '$1');
  return cut.length >= 4 ? cut : word;
};

const joined = parts => parts.join('');
const holds = (word, inner) => word.some((_, i) => joined(word.slice(i)).startsWith(joined(inner)));
const distinct = words => words.filter((w, i) => !words.some((other, j) => j !== i && holds(w, other) && (j < i || !holds(other, w))));

export function knownPattern(subject) {
  const description = subject.replace(/^[^:]*:\s*/, '').replace(/\s*\(#\d+\)\s*$/, '');
  const stems = (description.toLowerCase().match(/[a-z][a-z0-9]*(?:-[a-z0-9]+)*/g) ?? [])
    .filter(w => w.length >= 4 && !STOP_WORDS.has(w))
    .map(w => w.split('-').map(stem));
  const words = distinct(stems).map(parts => parts.map(escapeRegex).join('[- ]?'));
  if (words.length < 2) return null;
  const pairs = words.slice(0, -1).map((w, i) => `(?=[\\s\\S]*\\b${w})(?=[\\s\\S]*\\b(?:${words.slice(i + 1).join('|')}))`);
  return `/^(?:${pairs.join('|')})/i`;
}

export function requestOf(body = '') {
  const start = /(?:^|\s)##\s*Request\b/.exec(body);
  if (!start) return body.trim();
  const rest = body.slice(start.index + start[0].length);
  return rest.slice(0, rest.search(/(?:^|\s)##\s|$/)).trim();
}

const REPO_NAME = String.raw`[\w.-]{1,100}\/[\w.-]{1,100}`;

const PATH_TAIL = String.raw`[^\s\x60'")]*`;
const NOT_IN_A_LONGER_PATH = String.raw`(?<![\p{L}\p{N}.\/@#%)\]}…]|[\p{L}\p{N}]_)`;
const NOT_AFTER_A_PLACEHOLDER = String.raw`(?<!<(?!(?:code|pre|td)>)[^<>\n]*>)`;
const NOT_AFTER_A_GLOB_STAR = String.raw`(?<!\*(?!\/[^\s*]{1,300}(?<!\/)\*{1,3}(?![\w.\/*])))`;
const OUTSIDE_PATHS = new RegExp([
  String.raw`\bfile:\/\/${PATH_TAIL}`,
  String.raw`(?:(?<![\w.$%{}~\\\/-])(?:[\w.$%{}~-]+[\\\/])+)?(?<![\p{L}\p{N}.])\.\.[\\\/](?=[^\s\x60'")])${PATH_TAIL}`,
  String.raw`(?<![\p{L}\p{N}])(?:~|[A-Za-z]:)[\\\/]${PATH_TAIL}`,
  String.raw`${NOT_IN_A_LONGER_PATH}${NOT_AFTER_A_PLACEHOLDER}${NOT_AFTER_A_GLOB_STAR}\/[^\s\/\x60'"()<>\\^*]+\/+[.,;:!?]*[^\s\/\x60'").,;:!?]${PATH_TAIL}`,
].join('|'), 'giu');
const EMAILS = /[\p{L}\p{N}_][\p{L}\p{N}._%+'&-]{0,63}@(?:[\p{L}\p{N}-]{1,63}\.){1,10}\p{L}[\p{L}\p{N}-]{1,62}/gu;

export function sanitize(text, { repo, pr }) {
  const issue = (name, n) => (name.toLowerCase() === repo.toLowerCase() ? (Number(n) === pr ? 'this change' : `issue ${n}`) : 'an issue in another repo');
  return text
    .replace(/^(?:Co-authored-by|Signed-off-by):.*$\n?/gim, '')
    .replace(new RegExp(String.raw`https?:\/\/github\.com\/(${REPO_NAME})\/(?:pull|issues)\/(\d+)(?:[\/?#][^\s)]*)?`, 'gi'), (_, name, n) => issue(name, n))
    .replace(new RegExp(String.raw`\bPRs?\s*#?(\d+)\s+in\s+(${REPO_NAME})`, 'gi'), (_, n, name) => issue(name, n))
    .replace(new RegExp(String.raw`\b(${REPO_NAME})#(\d+)\b`, 'g'), (_, name, n) => issue(name, n))
    .replace(/\b(ticket|spec|issue)\s+#(\d+)\b/gi, (_, word, n) => `${word} ${n}`)
    .replace(/\bPRs?\s*#?(\d+)\b/gi, (_, n) => issue(repo, n))
    .replace(/#(\d+)\b/g, (_, n) => issue(repo, n))
    .replace(OUTSIDE_PATHS, '<a path outside the repo>')
    .replace(EMAILS, '<an email address>')
    .replace(/(?<![\w.\/`@-])@(?!me\b)[A-Za-z0-9][A-Za-z0-9-]*\b(?!\/)/g, 'someone')
    .trim();
}

const run = (cmd, cwd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const defaultGh = (cwd, args) => run('gh', cwd, args);
const defaultGit = (cwd, args) => run('git', cwd, ['-C', cwd, ...args]);
const firstLine = e => String(e.stderr || e.message || e).trim().split('\n')[0];

export function defectsOf(dir, { fix, days, now = Date.now(), git = defaultGit }) {
  const all = followUps(repoLog(dir, git) ?? []);
  if (fix) {
    const full = git(dir, ['rev-parse', '--verify', `${fix}^{commit}`]);
    const mine = all.filter(f => full.startsWith(f.fix.hash));
    if (!mine.length) throw new Error(`${fix} is not a revert or fix naming an earlier PR on the main branch`);
    return mine;
  }
  return all.filter(f => Date.parse(f.fix.date) >= now - days * DAY);
}

export function caseOf(defect, { dir, repo, gh = defaultGh }) {
  const n = defect.introduced;
  const id = `pr${n}-escaped-${defect.fix.pr ?? defect.fix.hash}`;
  const skip = reason => ({ skipped: { id, reason } });
  let view;
  try {
    view = JSON.parse(gh(dir, ['pr', 'view', String(n), '--repo', repo, '--json', 'state,headRefOid,mergeCommit,body']));
  } catch (e) {
    return skip(`PR ${n} could not be read: ${firstLine(e)}`);
  }
  if (view.state !== 'MERGED' || !view.mergeCommit?.oid) return skip(`PR ${n} is not merged`);
  let base;
  try {
    const parent = gh(dir, ['api', `repos/${repo}/commits/${view.mergeCommit.oid}`, '--jq', '.parents[0].sha']);
    base = gh(dir, ['api', `repos/${repo}/compare/${parent}...${view.headRefOid}`, '--jq', '.merge_base_commit.sha']);
  } catch (e) {
    return skip(`the head ${view.headRefOid.slice(0, 7)} of PR ${n} is gone from the remote: ${firstLine(e)}`);
  }
  const known = knownPattern(defect.fix.subject);
  if (!known) return skip(`the fix subject has fewer than two words to match: ${defect.fix.subject}`);
  const request = sanitize(requestOf(view.body), { repo, pr: n });
  if (!request) return skip(`PR ${n} has no request text`);
  const c = { id, repo, base, head: view.headRefOid, known: [known], request };
  const problem = validCase(c);
  return problem ? skip(problem) : { case: c };
}

export function addCases(file, cases) {
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const ids = new Set(existing.map(c => c.id));
  const added = cases.filter(c => !ids.has(c.id));
  if (added.length) fs.writeFileSync(file, `${JSON.stringify([...existing, ...added], null, 2)}\n`);
  return { added: added.length, present: cases.length - added.length };
}

export function options(argv) {
  const opts = { dir: process.cwd() };
  const used = new Set();
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (used.has(flag)) throw new Error(`${flag} is repeated\n${USAGE}`);
    used.add(flag);
    if (!['--repo', '--fix', '--days', '--add'].includes(flag) || value === undefined) throw new Error(USAGE);
    opts[{ '--repo': 'dir', '--fix': 'fix', '--days': 'days', '--add': 'add' }[flag]] = value;
    i++;
  }
  if (Boolean(opts.fix) === (opts.days !== undefined)) throw new Error(USAGE);
  if (opts.days !== undefined && !/^\d+$/.test(opts.days)) throw new Error('--days takes a whole number');
  if (opts.days !== undefined) opts.days = Number(opts.days);
  return opts;
}

export function main(argv, { gh = defaultGh, git = defaultGit, log = console.log, warn = console.error } = {}) {
  let opts;
  try {
    opts = options(argv);
    const repo = originOf(opts.dir);
    if (!repo) throw new Error(`${opts.dir}: no GitHub origin`);
    const results = defectsOf(opts.dir, { ...opts, git }).map(d => caseOf(d, { dir: opts.dir, repo, gh }));
    const cases = results.filter(r => r.case).map(r => r.case);
    for (const { skipped } of results.filter(r => r.skipped)) warn(`skipped ${skipped.id}: ${skipped.reason}`);
    if (!opts.add) {
      log(JSON.stringify(cases, null, 2));
      return 0;
    }
    const { added, present } = addCases(opts.add, cases);
    log(`${opts.add}: added ${added}, already there ${present}, skipped ${results.length - cases.length}`);
    return 0;
  } catch (e) {
    warn(e.message);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
