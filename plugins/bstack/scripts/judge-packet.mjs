#!/usr/bin/env node
// The judge's first command (#598): checks out the PR head detached and prints all a judge needs about the PR in one answer.
//   node judge-packet.mjs <n> -R owner/repo
// Exits 1 and prints no part of the packet when GitHub does not answer, the head moves while it reads, or the
// worktree is not the judge's own (#587): the main worktree, or one with the PR's branch checked out, is someone else's.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './lib/is-main.mjs';
import { sameChange } from './lib/carry.mjs';
import { ciState, diffReader } from './lib/merge-gate.mjs';
import { firstLine, transient } from './lib/pending.mjs';
import { issueUrl, partOf } from './lib/pr-text.mjs';
import { postedFindings, postedReports } from './lib/rounds.mjs';
import { readFindings } from './lib/verdicts.mjs';
import { DIFF_PREFIXES, WEAKENED, gatePlan, parseDiff, riskTier, tierZeroDocs } from './risk-tier.mjs';

// An agent's shell tool shows an answer of up to 30,000 characters and only the start of a longer one.
export const MAX_PACKET_CHARS = 28000;
const CALL_TIMEOUT_MS = 60 * 1000;
const PR_FIELDS = 'number,url,title,state,headRefName,headRefOid,baseRefName,baseRefOid,body,changedFiles,closingIssuesReferences,statusCheckRollup';
const ISSUE_FIELDS = 'number,url,title,state,body,comments';
const FILE_LINES = '.[] | {path: .filename, from: .previous_filename, status, additions, deletions} | tojson';
const DIFF_TOO_LARGE = /HTTP 406/;
const DIFF = 'Diff';

class Stop extends Error {}

const run = program => (cwd, args) => execFileSync(program, args, { cwd, encoding: 'utf8', timeout: CALL_TIMEOUT_MS, maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
export const realDeps = { gh: run('gh'), git: run('git') };

const jsonLines = text => String(text).split('\n').filter(Boolean).map(line => JSON.parse(line));
const short = sha => sha.slice(0, 7);

function localDiff(pr, git) {
  const range = ['diff', ...DIFF_PREFIXES, '--no-color', '--no-ext-diff', `${pr.baseRefOid}...${pr.headRefOid}`];
  try { return git(range); } catch { /* the base commit is not here yet */ }
  git(['fetch', '--quiet', 'origin', pr.baseRefOid]);
  return git(range);
}

function readDiff(pr, gh, git) {
  try { return gh(['pr', 'diff', pr.url]); } catch (e) {
    if (!DIFF_TOO_LARGE.test(String(e.message))) throw e;
    return localDiff(pr, git);
  }
}

// An issue this account cannot read is named as such: the rest of the packet still holds.
function readIssue({ url }, gh) {
  try { return JSON.parse(gh(['issue', 'view', url, '--json', ISSUE_FIELDS])); } catch (e) {
    if (transient(e)) throw e;
    return { url, unread: firstLine(e) };
  }
}

const issueSections = relation => issue => {
  if (issue.unread) return [{ title: `${relation} ${issue.url}`, text: `could not be read: ${issue.unread}` }];
  const comments = issue.comments.map(c => `--- ${c.author?.login ?? 'unknown'}, ${c.createdAt}:\n${c.body}`);
  return [
    { title: `${relation} ${issue.url} (${issue.state}): ${issue.title}`, text: issue.body || '(no body)' },
    ...(comments.length ? [{ title: `Comments on ${issue.url}`, text: comments.join('\n') }] : []),
  ];
};

// The issues the PR text names as `Part of` and does not close.
function partOfIssues(pr, repo, gh) {
  const closed = new Set(pr.closingIssuesReferences.map(issue => issue.url));
  return [...new Set(partOf(pr.body).map(ref => issueUrl(ref, repo)))].filter(url => !closed.has(url)).map(url => readIssue({ url }, gh));
}

function fileLines(pr, files, diff, git) {
  const binary = new Set(parseDiff(diff).filter(f => f.binary).map(f => f.path));
  const size = f => {
    if (!binary.has(f.path)) return `+${f.additions} -${f.deletions}`;
    return f.status === 'removed' ? 'binary' : `binary, ${git(['cat-file', '-s', `${pr.headRefOid}:${f.path}`]).trim()} bytes`;
  };
  const lines = files.map(f => `${f.status} ${f.from ? `${f.from} -> ` : ''}${f.path} (${size(f)})`);
  return pr.changedFiles > files.length ? [...lines, `GitHub lists only these ${files.length} of ${pr.changedFiles} files`] : lines;
}

function checkLines(rollup) {
  const { ok, detail } = ciState(rollup);
  return [ok ? 'green' : detail, ...(rollup ?? []).map(c => `${c.name ?? c.context}: ${c.state ?? (c.conclusion || c.status)}`)];
}

const weakenedChecks = (diff, readFile) => riskTier(diff, { readFile }).reasons.filter(r => r.startsWith(WEAKENED)).map(r => r.slice(WEAKENED.length));

// A policy file or what decides who approves one is tier 2 in every repo, so the plan is asked for that tier.
const LOOSENS_QUESTION = 'This PR changes a policy file, or what decides who approves one. Say in the findings block whether it makes any safety check looser: "loosens": {"answer": "yes|no", "why": "<one line, in words the owner understands>"}. In doubt: yes. "no" lets the change merge without the owner.';
function changesSafetyChecks(diff) {
  const { policyChange, alwaysLooser } = gatePlan(diff, 2);
  return policyChange || alwaysLooser;
}

// What the PR's own diff changed since the last judged head: a merge of the base branch is no change of the PR.
function changedSince(last, head, diffAt, diff) {
  if (last === head) return 'changed in the PR since then: nothing, it is the same head';
  try {
    const { changed, binary } = sameChange(diffAt(last), diff, tierZeroDocs([]));
    const files = [...new Set([...changed, ...binary])];
    return `changed in the PR since then: ${files.length ? `${files.join(', ')} (git diff ${last} ${head} -- <file>)` : 'nothing'}`;
  } catch (e) {
    if (transient(e)) throw e;
    return `what the PR changed since then could not be read (${firstLine(e)}): judge the whole PR fresh`;
  }
}

function roundLines(reports, head, diffAt, diff) {
  const { last, open, next, unreadable } = postedFindings(reports);
  if (!last) return ['none: no head was judged before'];
  const isOpen = new Set(open.map(f => f.id));
  const inOrder = [...reports].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const newest = new Map(inOrder.flatMap(({ sha, body }) => (readFindings(body).findings ?? []).map(f => [f.id, { open: isOpen.has(f.id), reportedOn: short(sha), ...f }])));
  return [
    `last judged head ${last}; run every finding with "open":true again and report it under its id; number new findings from F${next}`,
    changedSince(last, head, diffAt, diff),
    ...(unreadable ? ['an earlier report could not be read: judge the whole PR fresh'] : []),
    ...[...newest.values()].map(f => JSON.stringify(f)),
  ];
}

const block = ({ title, text }) => `===== ${title}\n${text.trimEnd()}\n`;
const lengthOf = sections => sections.reduce((sum, s) => sum + block(s).length + 1, 0);

// Until the packet fits in one answer, the diff and then the longest section go to a file the packet names.
export function fitted(sections, store, max = MAX_PACKET_CHARS) {
  const fits = [...sections];
  const inFile = new Set();
  while (lengthOf(fits) > max && inFile.size < fits.length) {
    const left = fits.map((s, i) => i).filter(i => !inFile.has(i));
    const at = left.find(i => fits[i].title === DIFF) ?? left.reduce((a, b) => (fits[b].text.length > fits[a].text.length ? b : a));
    const { title, text } = fits[at];
    inFile.add(at);
    fits[at] = { title, text: `${text.length} characters, read the file: ${store(at + 1, text)}` };
  }
  return fits.map(block).join('\n');
}

// git and gh print progress before the line that says what went wrong.
const errorLine = e => /^(?:fatal|error): .*/m.exec(String(e.message))?.[0] ?? firstLine(e);

function foreignWorktree(pr, git, cwd) {
  const own = `judge in a worktree of your own (git worktree add --detach <dir> ${pr.headRefOid}) and run this command there`;
  const gitDir = path.resolve(cwd, git(['rev-parse', '--git-dir']).trim());
  if (gitDir === path.resolve(cwd, git(['rev-parse', '--git-common-dir']).trim())) return `this is the repository's main worktree, which no judge created: ${own}`;
  const branch = git(['branch', '--show-current']).trim();
  return branch === pr.headRefName ? `this worktree has ${branch}, the PR's branch, checked out, so it is its builder's: ${own}` : null;
}

const headMoved = (from, to) => new Stop(`the head moved from ${from} to ${to} while the packet was read: run the same command again`);

// What the previous packet in this worktree was for, so the next one says when the head moved between them, and land finds the
// worktrees a merged PR was judged in.
const PACKET = 'bstack-judge-packet';
const LAST = 'last.json';
const packetDir = (git, cwd) => path.resolve(cwd, git(['rev-parse', '--git-path', PACKET]).trim());
const readLast = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, LAST), 'utf8')); } catch { return null; } };
export const lastPacketIn = (tree, git) => readLast(packetDir(args => git(['-C', tree, ...args]), tree));

export function packet({ number, repo, cwd }, deps) {
  const gh = args => deps.gh(cwd, args);
  const git = args => deps.git(cwd, args);
  const pr = JSON.parse(gh(['pr', 'view', number, '-R', repo, '--json', PR_FIELDS]));
  const head = pr.headRefOid;
  const foreign = foreignWorktree(pr, git, cwd);
  if (foreign) throw new Stop(foreign);
  gh(['pr', 'checkout', number, '-R', repo, '--detach']);
  const checkedOut = git(['rev-parse', 'HEAD']).trim();
  if (checkedOut !== head) throw headMoved(head, checkedOut);

  const diff = readDiff(pr, gh, git);
  const files = jsonLines(gh(['api', '--paginate', `repos/${repo}/pulls/${number}/files?per_page=100`, '--jq', FILE_LINES]));
  const closes = pr.closingIssuesReferences.map(issue => readIssue(issue, gh)).flatMap(issueSections('Closes'));
  const parts = partOfIssues(pr, repo, gh).flatMap(issueSections('Part of'));
  const reports = postedReports(pr, repo, gh);
  const rounds = roundLines(reports, head, diffReader(pr, repo, gh), diff);
  const { headRefOid: now } = JSON.parse(gh(['pr', 'view', number, '-R', repo, '--json', 'headRefOid']));
  if (now !== head) throw headMoved(head, now);

  const dir = packetDir(git, cwd);
  fs.mkdirSync(dir, { recursive: true });
  const last = readLast(dir);
  const changedHere = git(['status', '--porcelain', '--untracked-files=no']).trimEnd();
  const listed = lines => lines.join('\n') || 'none';
  const sections = [
    {
      title: `PR ${pr.number}: ${pr.title}`,
      text: [
        pr.url, `state ${pr.state}`, `head ${head} (${pr.headRefName}), checked out detached`, `base ${pr.baseRefOid} (${pr.baseRefName})`,
        ...(last?.url === pr.url && last.head !== head ? [`The head moved since the last packet here, which was for ${last.head}: that one no longer holds`] : []),
        ...(changedHere ? [`Uncommitted changes in this worktree lie on top of the head:\n${changedHere}`] : []),
      ].join('\n'),
    },
    { title: 'PR body', text: pr.body || '(empty)' },
    ...(closes.length ? closes : [{ title: 'Closes', text: `no issue: the Request in the PR body is the contract${parts.length ? ', with what it claims of each issue it is part of' : ''}` }]),
    ...parts,
    { title: 'Checks on the head', text: listed(checkLines(pr.statusCheckRollup)) },
    { title: 'Weakened checks', text: listed(weakenedChecks(diff, p => git(['show', `${head}:${p}`]))) },
    ...(changesSafetyChecks(diff) ? [{ title: 'Does it loosen a check?', text: LOOSENS_QUESTION }] : []),
    { title: 'Findings of earlier rounds', text: listed(rounds) },
    { title: `Changed files (${files.length})`, text: listed(fileLines(pr, files, diff, git)) },
    { title: DIFF, text: diff || '(empty)' },
  ];
  const text = fitted(sections, (part, body) => {
    const file = path.join(dir, `${short(head)}-${part}.txt`);
    fs.writeFileSync(file, body);
    return file;
  });
  fs.writeFileSync(path.join(dir, LAST), JSON.stringify({ url: pr.url, head }));
  return text;
}

export function main(args, deps = realDeps, { cwd = process.cwd(), log = console.log, error = console.error } = {}) {
  const [number, flag, repo] = args;
  if (args.length !== 3 || !/^\d+$/.test(number) || !/^(-R|--repo)$/.test(flag) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    error('usage: judge-packet.mjs <n> -R owner/repo');
    return 2;
  }
  try {
    log(packet({ number, repo, cwd }, deps));
    return 0;
  } catch (e) {
    const why = e instanceof Stop ? e.message : transient(e) ? `GitHub did not answer (${firstLine(e)}): run the same command again` : errorLine(e);
    error(`bstack judge-packet: nothing is printed for PR ${number} in ${repo}: ${why}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
