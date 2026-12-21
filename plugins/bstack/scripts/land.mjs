#!/usr/bin/env node
// Takes a committed branch to a pushed PR with its checks running (#595), and a judged, green head to merged, cleaned up and
// its tickets closed (#596), in a merge train when other PRs are handed to one (#600). It says what comes next; run again, it
// goes on from what GitHub and the worktree show.
//   land.mjs [--body <file>] [--title "<type(scope): subject>"] [--base <branch>] [--fast-passed] [--revert-undoes]
//   land.mjs wait <pr> <head> [--revert-undoes]
//   land.mjs clean <pr>
// The PR that is opened needs --body and --title; an open one keeps what is not given. --fast-passed: the builder ran the
// build, the lint and the touched tests on this commit, in a repo without .github/bstack-checks-fast.txt. --revert-undoes: the
// builder's word that a revert undoes this tier 2 change, carried into the land command an answer gives. `wait` answers once
// the checks on that head have ended, and pushes, starts and merges nothing. `clean` cleans up after a merged PR from any checkout, also when its worktree is gone.
// stdout is one JSON object { state, next, ... }, next one of judge, wait, fix, owner, done. Exit 0: an answer. Exit 1: GitHub
// did not answer or refused. Exit 2: land refused the input.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { newHandle, runningNow, start, stateOf } from './bounded-run.mjs';
import { CHECKS_FILE, commandsOf, underTargetLock } from './checks.mjs';
import { BASELINE } from './comments.mjs';
import { machineId } from './friction-share.mjs';
import { realDeps as guardDeps } from './guard.mjs';
import { policyLines } from './lib/base-policy.mjs';
import { sameChange } from './lib/carry.mjs';
import { configFileTargetDir } from './lib/cargo.mjs';
import { BROWSER_CONTEXT, CHECKS_CONTEXT, TRAIN_CONTEXT } from './lib/checks-context.mjs';
import { decisiveLines } from './lib/decisive.mjs';
import { FAST_CHECKS_FILE } from './lib/fast-checks.mjs';
import { isMain } from './lib/is-main.mjs';
import { addsOnlyBase, chainOf, cleanUp, worktreesOf } from './lib/land-cleanup.mjs';
import { leftoverFolders } from './lib/leftover-folders.mjs';
import { askGate, askGateInTurn, mergeMembers, patiently, settled, squash, unreachable } from './lib/land-merge.mjs';
import { askingSessions, blockingOnHead, ciState, judgedResults } from './lib/merge-gate.mjs';
import { firstLine } from './lib/pending.mjs';
import { postedOn } from './lib/rounds.mjs';
import { handOver, handedOver, judgedByOneOf, runningTrain } from './lib/train.mjs';
import { INTERROGATE_ROUNDS, blockingRounds, blocks, commentsBy, latestFor, orchestratorOkFor, postingAccount, shaOf, unprovenText, userOkFor } from './lib/verdicts.mjs';
import { modelOf } from './model.mjs';
import { realDeps as trainDeps, runTrain, shellRunner } from './train.mjs';
import { DIFF_PREFIXES, EXPOSURE, RISK_PATHS, exposureOf, gatePlan, riskTier, tierZeroDocs, uiOnly } from './risk-tier.mjs';

const SELF = fileURLToPath(import.meta.url).replace(/\\/g, '/');
const BOUNDED_RUN = path.join(path.dirname(SELF), 'bounded-run.mjs').replace(/\\/g, '/');
const CHECKS_SCRIPT = path.join(path.dirname(SELF), 'checks.mjs').replace(/\\/g, '/');
const USAGE = 'usage: land.mjs [--body <file>] [--title "<type(scope): subject>"] [--base <branch>] [--fast-passed] [--revert-undoes] | land.mjs wait <pr> <head> [--revert-undoes] | land.mjs clean <pr>';
const TITLE_MAX = 72;
const TITLE = /^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(?:\([^()]+\))?!?: \S.*$/;
const SECTIONS = ['Request', 'Verification'];
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+((?:[\w.-]+\/[\w.-]+)?#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)\b/gi;
const RUN_NOTE = /^running on (\S+) as ([0-9a-f]{8})/;
const FAST_NOTE = ', fast checks passed';
const LOST_AFTER_MS = 3 * 60 * 60 * 1000;
const WAIT_MS = 60 * 60 * 1000;
const NO_CHECK_MS = 5 * 60 * 1000;
const LOCAL_POLL_MS = 1000;
const GITHUB_POLL_MS = 30 * 1000;
const SETTLE_MS = 2000;
const SETTLE_TRIES = 5;
const PR_FIELDS = 'number,url,title,body,state,headRefOid,baseRefName,mergeable,statusCheckRollup';
const MERGED_FIELDS = 'number,url,state,headRefOid,headRefName,baseRefName,mergeCommit,closingIssuesReferences';

class Stop extends Error {
  constructor(answer, code = 0) { super(answer.why ?? answer.state); Object.assign(this, { answer, code }); }
}
const refuse = (...problems) => { throw new Stop({ state: 'refused', next: 'fix', problems }, 2); };
const fix = (state, more) => { throw new Stop({ state, next: 'fix', ...more }); };
const askOwner = (state, question, more) => ({ state, next: 'owner', question, ...more });
const short = sha => sha.slice(0, 7);
const again = ({ revertUndoes }) => `node "${SELF}"${revertUndoes ? ' --revert-undoes' : ''}`;

export function parseArgs(argv) {
  if (argv[0] === 'wait') {
    const [, pr, head, ...flags] = argv;
    const revertUndoes = flags.length === 1 && flags[0] === '--revert-undoes';
    if (!(flags.length === 0 || revertUndoes) || !/^[1-9]\d*$/.test(pr) || !/^[0-9a-f]{40}$/.test(head)) refuse(USAGE);
    return { command: 'wait', pr: Number(pr), head, 'revert-undoes': revertUndoes };
  }
  if (argv[0] === 'clean') {
    if (argv.length !== 2 || !/^[1-9]\d*$/.test(argv[1])) refuse(USAGE);
    return { command: 'clean', pr: Number(argv[1]) };
  }
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const name = /^--(body|title|base|fast-passed|revert-undoes)$/.exec(argv[i])?.[1];
    if (!name || name in opts) refuse(name ? `--${name} is repeated` : USAGE);
    if (name === 'fast-passed' || name === 'revert-undoes') opts[name] = true;
    else if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) refuse(USAGE);
    else opts[name] = argv[++i];
  }
  return opts;
}

const linesOf = text => String(text ?? '').split(/\r?\n/);

// The lines of a body outside code fences and HTML comments, with the text a section needs kept beside them.
function readBody(body) {
  let fence = null;
  return linesOf(String(body ?? '').replace(/<!--[\s\S]*?-->/g, '')).map(text => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    const fenced = Boolean(fence || mark);
    if (!fence) fence = mark ?? null;
    else if (mark?.startsWith(fence)) fence = null;
    return { text, fenced };
  });
}

const BOLD_LEVEL = 7;
function headingOf({ text, fenced }) {
  const [, marks, title] = (!fenced && /^(#{1,6})\s+(.+?)[\s#:]*$/.exec(text)) || [];
  if (marks) return { level: marks.length, name: title, rest: '' };
  const [, bold, colonIn, colonAfter, rest] = (!fenced && /^\*\*(.+?)(:?)\*\*(:?)(.*)$/.exec(text)) || [];
  return bold && (colonIn || colonAfter || !rest.trim()) ? { level: BOLD_LEVEL, name: bold, rest: rest.trim() } : null;
}

export function bodyProblems(body) {
  const lines = readBody(body);
  const headings = lines.map(headingOf);
  return SECTIONS.flatMap(name => {
    const at = headings.findIndex(h => h?.name.toLowerCase() === name.toLowerCase());
    if (at < 0) return [`the body has no ${name} section`];
    const end = headings.findIndex((h, i) => i > at && h && h.level <= headings[at].level);
    const filled = headings[at].rest || lines.slice(at + 1, end < 0 ? undefined : end).some(({ text }) => text.trim());
    return filled ? [] : [`the ${name} section of the body is empty`];
  });
}

export function titleProblems(title) {
  if (!title) return ['a new PR needs --title "type(scope): subject"'];
  return [
    ...(TITLE.test(title) ? [] : [`the title is no Conventional Commit (type(scope): subject): ${title}`]),
    ...(title.length > TITLE_MAX ? [`the title has ${title.length} characters, at most ${TITLE_MAX}`] : []),
  ];
}

const closedBy = body => readBody(body).filter(line => !line.fenced).flatMap(({ text }) => [...text.replace(/`[^`]*`/g, '').matchAll(CLOSES)].map(m => m[1]));

export function withClosesKept(body, before) {
  const named = new Set(closedBy(body));
  const lost = [...new Set(closedBy(before))].filter(ticket => !named.has(ticket));
  return lost.length ? `${body.trimEnd()}\n\n${lost.map(ticket => `Closes ${ticket}`).join('\n')}\n` : body;
}

const sameText = (a, b) => linesOf(a).join('\n').trim() === linesOf(b).join('\n').trim();

// --- the worktree ---------------------------------------------------------------------------------------------------
const attempt = (read, otherwise = null) => { try { return read(); } catch { return otherwise; } };

const topOf = (git, cwd) => attempt(() => git([...(cwd ? ['-C', cwd] : []), 'rev-parse', '--show-toplevel']).trim());

// A checks.mjs of any head that still runs in this worktree, or in the one at `dir`.
function checksRunningHere({ git, runs }, dir) {
  const top = topOf(git, dir);
  return runs.running().find(run => run.command.some(arg => /[\\/]checks\.mjs$/.test(arg)) && topOf(git, run.cwd) === top) ?? null;
}

// checks.mjs checks the base tip out in this worktree while it compares a failure, so then a detached HEAD on a commit of
// origin is still the branch. Any other detached HEAD is somebody's work on no branch.
const detachedByChecks = deps => Boolean(checksRunningHere(deps)) && deps.git(['for-each-ref', '--contains', 'HEAD', 'refs/remotes/origin']).trim() !== '';

function whereAmI(deps) {
  const { git } = deps;
  const here = attempt(() => git(['symbolic-ref', '-q', '--short', 'HEAD']).trim());
  const branch = here || (detachedByChecks(deps) && attempt(() => git(['rev-parse', '--abbrev-ref', '@{-1}']).trim()));
  const head = branch && attempt(() => git(['rev-parse', '--verify', `refs/heads/${branch}`]).trim());
  if (!head) refuse('HEAD is on no branch: check the branch out first');
  return { branch, head };
}

// Two runs in one worktree read each other's checkouts, so the checks of an earlier head end first.
function needFreeTree(ctx, deps) {
  const other = checksRunningHere(deps);
  if (other) throw otherChecks(other, 'checks of an earlier commit still run in this worktree, and they check the base tip out here when one fails. Nothing was pushed, started or merged: run land again once they have ended', ctx);
  needCleanTree(deps);
}

const otherChecks = ({ handle }, why, ctx) => new Stop({ state: 'other-checks-running', next: 'wait', command: `node "${BOUNDED_RUN}" wait ${handle}`, background: true, why, ...factsOf(ctx) });

function needCleanTree({ git }) {
  if (git(['status', '--porcelain']).trim()) refuse('uncommitted or untracked changes: commit them or take them away, the checks post nothing on a changed tree');
}

// The repo's policy and check files at a commit, all of which live in .github.
function policyAt(git, ref) {
  const files = linesOf(git(['ls-tree', '-r', '--full-tree', '--name-only', ref, '--', '.github'])).filter(Boolean);
  return { files, has: file => files.includes(file), read: file => (files.includes(file) ? git(['show', `${ref}:${file}`]) : '') };
}

const diffOf = (git, base, sha) => git(['diff', '--no-ext-diff', ...DIFF_PREFIXES, '--no-color', `${base}...${sha}`]);

function riskOf({ base, head, intoDefault }, onBase, { git }) {
  const extraPaths = policyLines(onBase.read(RISK_PATHS));
  const exposure = exposureOf(onBase.read(EXPOSURE));
  const diff = diffOf(git, base, head);
  const risk = riskTier(diff, { extraPaths, exposure, readFile: p => git(['show', `${head}:${p}`]) });
  const { policyChange } = gatePlan(diff, risk.tier, { extraPaths });
  return { ...risk, policyChange, extraPaths, fastLane: intoDefault && uiOnly(diff, risk, { exposure }).uiOnly };
}

function checksAt(onHead, onBase, { git, env, readFile }) {
  const full = commandsOf(onHead.read(CHECKS_FILE));
  const own = full.length > 0 || onHead.has(BASELINE) || onBase.has(BASELINE);
  const fast = commandsOf(onHead.read(FAST_CHECKS_FILE));
  const cargoHome = env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  const shared = full.some(c => /\bcargo\b/.test(c)) && Boolean(env.CARGO_TARGET_DIR || configFileTargetDir(topOf(git), { resolve: path.resolve, readFile, cargoHome }));
  return { own, shared, fast, listed: full.length + fast.length > 0, workflows: onHead.files.some(file => file.startsWith('.github/workflows/')) };
}

function conflicts({ base, head }, { git }) {
  try { git(['merge-tree', '--write-tree', '--name-only', '--no-messages', base, head]); return null; } catch (e) {
    return e.status === 1 ? linesOf(e.stdout).slice(1).filter(Boolean) : null;
  }
}

const conflictAnswer = (baseName, files) => ({ command: `git pull --no-rebase origin ${baseName}`, why: `the branch conflicts with ${baseName}`, ...(files?.length ? { files } : {}) });

// --- GitHub ---------------------------------------------------------------------------------------------------------
const viewPr = ({ repo, pr }, { gh }) => JSON.parse(gh(['pr', 'view', String(pr), '-R', repo, '--json', PR_FIELDS]));

function repoHere({ gh }) {
  const { nameWithOwner, defaultBranchRef } = JSON.parse(gh(['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef']));
  return { repo: nameWithOwner, defaultBranch: defaultBranchRef.name };
}

function prOfBranch({ repo, branch, head }, wantedBase, { gh, git }) {
  const all = JSON.parse(gh(['pr', 'list', '-R', repo, '--head', branch, '--state', 'all', '--limit', '100', '--json', 'number,url,title,body,state,headRefOid,baseRefName,isCrossRepository']))
    .filter(pr => !pr.isCrossRepository && (pr.state === 'OPEN' || !wantedBase || pr.baseRefName === wantedBase)).sort((a, b) => b.number - a.number);
  const everyOpen = all.filter(pr => pr.state === 'OPEN');
  const open = everyOpen.length > 1 && wantedBase ? everyOpen.filter(pr => pr.baseRefName === wantedBase) : everyOpen;
  if (open.length === 1 && wantedBase && open[0].baseRefName !== wantedBase) refuse(`PR #${open[0].number} of ${branch} goes into ${open[0].baseRefName}, not ${wantedBase}: change it first with gh pr edit ${open[0].number} --base ${wantedBase}`);
  if (open.length > 1) refuse(`${branch} has several open PRs (${open.map(pr => `#${pr.number} into ${pr.baseRefName}`).join(', ')}): name one with --base`);
  const [last] = open.length ? open : all;
  if (!last || last.state === 'OPEN') return last ?? null;
  const facts = { pr: last.number, url: last.url, head };
  if (last.state === 'CLOSED') throw new Stop(askOwner('pr-closed', `PR #${last.number} of this branch was closed without a merge. Reopen it (gh pr reopen ${last.number}, then land again), or drop the branch?`, facts));
  if (!isAncestor(git, head, last.headRefOid)) attempt(() => git(['fetch', '-q', 'origin', `refs/pull/${last.number}/head`]));
  if (isAncestor(git, head, last.headRefOid) || addsOnlyBase(git, `origin/${last.baseRefName}`, last.headRefOid, head)) return last;
  return fix('merged-before', { ...facts, why: `the branch was merged as #${last.number}, and it has commits after that: put them on a fresh branch from ${last.baseRefName}` });
}

const isAncestor = (git, older, newer) => older === newer || attempt(() => { git(['merge-base', '--is-ancestor', older, newer]); return true; }, false);

function remoteHead({ branch, head }, { git }) {
  const [sha] = git(['ls-remote', 'origin', `refs/heads/${branch}`]).trim().split(/\s+/);
  if (sha && !isAncestor(git, sha, head)) fix('head-moved', { head, remote: sha, command: `git pull --no-rebase origin ${branch}`, why: `${branch} on GitHub is at ${short(sha)}, which has commits this worktree lacks; nothing was pushed` });
  return sha || null;
}

function openOrUpdate({ repo, branch, baseName }, before, { title, body }, { gh }) {
  const send = (method, at, fields) => JSON.parse(gh(['api', '-X', method, at, '--input', '-'], { input: JSON.stringify(fields) }));
  if (!before) return send('POST', `repos/${repo}/pulls`, { title, body, head: branch, base: baseName }).number;
  const changed = { ...(title === before.title ? {} : { title }), ...(sameText(body, before.body) ? {} : { body }) };
  if (Object.keys(changed).length) send('PATCH', `repos/${repo}/pulls/${before.number}`, changed);
  return before.number;
}

// --- the verdict ----------------------------------------------------------------------------------------------------
// The commit whose result the head has, of those `has` names: itself, or an earlier head that only merges of the base branch
// follow with the same PR diff, as the merge gate carries one.
function carriedFrom({ base, head, risk }, has, { git }) {
  if (has(head)) return head;
  const from = chainOf(git, base, head).find(has);
  if (!from) return null;
  const change = sameChange(diffOf(git, base, from), diffOf(git, base, head), tierZeroDocs(risk.extraPaths));
  return change.same && !(risk.tier === 2 && change.overlap.length) ? from : null;
}

function verdictOf(ctx, deps) {
  if (ctx.risk.tier === 0) return { needed: false };
  const { gh } = deps;
  const pr = { number: ctx.pr, url: ctx.url, headRefOid: ctx.head };
  const results = judgedResults(pr, ctx.repo, gh);
  const judged = new Set(results.map(r => shaOf('verdict', r.body)).filter(Boolean));
  const from = judged.size ? carriedFrom(ctx, sha => judged.has(sha), deps) : null;
  const latest = from && latestFor('verdict', results, from);
  const passed = /^PASS/.test(latest?.result ?? '');
  const everBlocked = results.some(r => { const sha = shaOf('verdict', r.body); return sha && !/^PASS/.test(latestFor('verdict', results, sha).result); });
  if (!latest && ctx.risk.fastLane && !everBlocked) return { needed: false, fastLane: true };
  const rounds = blockingRounds(results);
  const capped = rounds >= INTERROGATE_ROUNDS;
  if (capped || latest?.result === 'UNPROVEN' || (passed && ctx.risk.policyChange)) {
    const comments = ownComments(ctx, gh);
    const okd = carriedFrom(ctx, sha => userOkFor(comments, sha), deps);
    if ((okd && (passed || capped || isAncestor(deps.git, from, okd))) || (capped && orchestratorOkFor(comments, ctx.head))) return { needed: false, result: 'OK' };
    const okLine = `the owner comments this line on the PR: bstack-user-ok sha=${ctx.head}`;
    if (capped) return { owner: askOwner('capped', `${rounds} rounds found blocking findings. Merge it as it is, or redesign it? To merge, ${okLine}`, { findings: openFindings(pr, ctx, gh) }) };
    if (!passed) return { owner: askOwner('unproven', unprovenText(latest.missing, ctx.head)) };
    return { result: latest.result, owner: askOwner('owner-ok', `The PR changes ${RISK_PATHS} or ${EXPOSURE}. Is that right? If so, ${okLine}`) };
  }
  if (!latest) return { needed: true };
  if (latest.result === 'FAIL' || blockingOnHead(results, from).length) return { result: 'FAIL', findings: openFindings(pr, ctx, gh) };
  return { needed: false, result: latest.result };
}

const ownComments = ({ repo, pr }, gh) => commentsBy(postingAccount(gh), JSON.parse(gh(['pr', 'view', String(pr), '-R', repo, '--json', 'comments'])).comments);

const openFindings = (pr, { repo }, gh) => postedOn(pr, repo, gh, null).open.filter(blocks).map(({ id, title, reproduction }) => ({ id, title, reproduction }));

// --- the checks -----------------------------------------------------------------------------------------------------
// The run of checks.mjs on the head. A pending bstack/checks names the machine and the bounded-run handle it runs under.
function ownRun({ repo, head }, { gh, machine, runs, now }) {
  const posted = JSON.parse(gh(['api', `repos/${repo}/commits/${head}/statuses?per_page=100`])).filter(s => s.context === CHECKS_CONTEXT);
  if (!posted.length) return { status: 'none' };
  const [latest] = posted;
  const [, on, handle] = posted.map(s => RUN_NOTE.exec(s.description ?? '')).find(Boolean) ?? [];
  const local = on === machine ? runs.stateOf(handle) : null;
  const facts = { description: latest.description ?? '', log: local?.log ?? null, on, fastPassed: String(latest.description ?? '').endsWith(FAST_NOTE) };
  if (latest.state === 'success') return { status: 'green', ...facts };
  if (latest.state !== 'pending') return { status: 'failed', ...facts };
  if (now() - Date.parse(latest.created_at) > LOST_AFTER_MS) return { status: 'lost', ...facts };
  if (on !== machine) return { status: 'running', ...facts };
  if (!local || (!local.running && local.code === null)) return { status: 'lost', ...facts };
  return { status: local.running ? 'running' : 'unposted', local: true, ...facts };
}

const isPending = c => (c.status ? c.status !== 'COMPLETED' : ['PENDING', 'EXPECTED'].includes(c.state));
const failedCheck = c => (c.status ? !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion) : c.state !== 'SUCCESS');

function workflowRuns(view) {
  const checks = (view.statusCheckRollup ?? []).filter(c => !String(c.context ?? '').startsWith('bstack/'));
  if (!checks.length) return { status: 'none' };
  if (checks.some(isPending)) return { status: 'running' };
  return ciState(checks).ok ? { status: 'green' } : { status: 'failed', checks: checks.filter(failedCheck) };
}

function decisiveIn(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-land-'));
  try {
    const file = path.join(dir, 'log');
    fs.writeFileSync(file, text);
    return decisiveLines(file, { failed: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const resultIn = text => linesOf(text).findLast(line => line.startsWith(`${CHECKS_CONTEXT}: `))?.slice(CHECKS_CONTEXT.length + 2) ?? '';

// The log of the run land started says nothing about a later run by hand, whose result the head then has.
function ownFailure(posted) {
  const started = posted.log ? fs.readFileSync(posted.log, 'utf8') : '';
  const run = resultIn(started) === posted.description ? posted : { ...posted, log: null };
  const text = run.log ? started : '';
  const said = linesOf(text).map(line => /^(BASE BROKEN|CHANGE): /.exec(line) && line).filter(Boolean);
  const commands = linesOf(text).map(line => /^FAILED \(exit \d+\): (.+)$/.exec(line)?.[1]).filter(Boolean);
  if (!commands.length) commands.push(/ failed: (.+?)(?:; \d+ of \d+ fails? on .+ too)?$/.exec(run.description)?.[1] ?? `node "${CHECKS_SCRIPT}"`);
  const base = command => {
    const line = said.find(l => l.startsWith(`BASE BROKEN: ${command} `) || l.startsWith(`CHANGE: ${command} `));
    if (line) return { base: line };
    const note = / fails? on (\S+ [0-9a-f]{7}) too$/.exec(run.description)?.[1];
    return note && !text ? { base: `BASE BROKEN: it fails on ${note} too` } : {};
  };
  return commands.map(command => ({ command, ...base(command) })).map((f, i) => (i ? f : { ...f, lines: run.log ? decisiveLines(run.log, { failed: true }) : [run.description, 'the full log is with whoever ran these checks'] }));
}

function workflowFailures({ repo, base }, checks, { gh, git }) {
  const tip = git(['rev-parse', base]).trim();
  const onBase = attempt(() => JSON.parse(gh(['api', `repos/${repo}/commits/${tip}/check-runs?per_page=100`, '--jq', '[.check_runs[] | select(.conclusion == "failure") | .name]'])), []);
  return checks.map(c => {
    const name = c.name ?? c.context;
    const job = /\/job\/(\d+)/.exec(c.detailsUrl ?? '')?.[1];
    const broken = onBase.includes(name) ? { base: `BASE BROKEN: ${name} fails on ${base} ${tip} too, so the base broke it, not this change.` } : {};
    if (!job) return { command: name, ...broken, lines: [`${c.conclusion ?? c.state}: ${c.detailsUrl ?? c.targetUrl ?? 'no link'}`] };
    const args = ['run', 'view', '--job', job, '-R', repo, '--log-failed'];
    const log = attempt(() => gh(args).replace(/^[^\t\n]*\t[^\t\n]*\t(?:\S+Z )?/gm, ''), '');
    return { command: `gh ${args.join(' ')}`, check: name, ...broken, lines: log ? decisiveIn(log) : [`${name}: ${c.conclusion}, and its log could not be read`] };
  });
}

function checksOf(ctx, view, deps) {
  const own = ctx.checks.own ? ownRun(ctx, deps) : null;
  const flows = workflowRuns(view);
  const parts = [own, flows].filter(p => p && (p === own || p.status !== 'none'));
  const has = status => parts.some(p => p.status === status);
  if (!parts.length) return { status: ctx.checks.workflows ? 'running' : 'ungated', unseen: true };
  const status = ['running', 'lost', 'none', 'unposted', 'failed'].find(has) ?? 'green';
  return { status, own, flows, local: own?.status === 'running' && own.local };
}

function startChecks(ctx, fastPassed, { gh, machine, runs }) {
  const handle = newHandle();
  gh(['api', `repos/${ctx.repo}/statuses/${ctx.head}`, '-f', 'state=pending', '-f', `context=${CHECKS_CONTEXT}`, '-f', `description=running on ${machine} as ${handle}${fastPassed ? FAST_NOTE : ''}`]);
  runs.start([process.execPath, CHECKS_SCRIPT, '--pr', String(ctx.pr), '-R', ctx.repo], handle);
}

function runFast(commands, deps) {
  for (const command of commands) {
    const { status, output } = deps.run(command);
    if (status !== 0) fix('fast-checks-failed', { failed: [{ command, lines: decisiveIn(output) }], why: `the fast checks fail on this commit, so nothing was pushed or started. When the base fails them too, its fix comes first, in a PR of its own` });
  }
}

const READY = 'ready-to-merge';

// --- the answer -----------------------------------------------------------------------------------------------------
const waitCall = ({ pr, head, revertUndoes }) => ({ command: `node "${SELF}" wait ${pr} ${head}${revertUndoes ? ' --revert-undoes' : ''}`, background: true });

// Where land decides whether the judge runs beside the checks: why it waits for them, or null when the two run together.
function judgeAfterChecks(ctx, view, checks) {
  if (ctx.checks.shared) return 'the checks and the judge build into one shared cargo target dir';
  if (!(ctx.fastPassed || checks.own?.fastPassed)) return `no fast checks passed before the push: ${FAST_CHECKS_FILE} is missing and --fast-passed was not given`;
  return view.mergeable === 'MERGEABLE' ? null : `GitHub says ${view.mergeable}, not MERGEABLE`;
}

function failedAnswer(ctx, checks, verdict, deps) {
  const failed = [
    ...(checks.own?.status === 'failed' ? ownFailure(checks.own) : []),
    ...(checks.flows.status === 'failed' ? workflowFailures(ctx, checks.flows.checks, deps) : []),
  ];
  const broken = failed.every(f => f.base?.startsWith('BASE BROKEN'));
  return { state: broken ? 'base-broken' : 'checks-failed', next: 'fix', failed, ...(verdict.findings ? { findings: verdict.findings } : {}) };
}

// The checks ended and the head has no result: a commit made meanwhile, or GitHub refused it.
function unposted(ctx, run, { git }) {
  const description = resultIn(fs.readFileSync(run.log, 'utf8'));
  const failed = / failed: /.test(description) ? { failed: ownFailure({ ...run, description }) } : {};
  const now = git(['rev-parse', 'HEAD']).trim();
  if (now !== ctx.head) return { state: failed.failed ? 'checks-failed' : 'head-moved', next: 'fix', ...failed, command: again(ctx), why: `the worktree is at ${short(now)}, so the checks of ${short(ctx.head)} posted no result: land pushes and checks the new commit` };
  return { state: 'checks-not-posted', next: 'fix', ...failed, command: `node "${CHECKS_SCRIPT}" --pr ${ctx.pr} -R ${ctx.repo}`, lines: decisiveLines(run.log, { failed: true }), why: 'the checks ended without a status on the head: run this command once the reason is gone' };
}

function greenAnswer(ctx, view, verdict) {
  if (verdict.fastLane) {
    const browser = (view.statusCheckRollup ?? []).find(c => c.context === BROWSER_CONTEXT)?.state ?? 'missing';
    if (browser !== 'SUCCESS') return { state: 'browser-check-missing', next: 'fix', why: `a PR of UI files alone needs ${BROWSER_CONTEXT} success on the head, and it is ${browser.toLowerCase()}: run the browser check of bstack:verify with --pr ${ctx.pr}` };
  }
  return { state: READY, next: 'fix', command: again(ctx), why: 'the checks are green and no verdict is missing: land gets a fresh base, merges and cleans up' };
}

function answerFor(ctx, view, checks, verdict, deps) {
  if (view.mergeable === 'CONFLICTING') return { state: 'conflict', next: 'fix', ...conflictAnswer(ctx.baseName) };
  if (verdict.owner && !verdict.result) return verdict.owner;
  if (checks.status === 'ungated') return { state: 'no-checks', next: 'fix', why: `nothing can gate this PR: add ${CHECKS_FILE} with the commands that gate it, or a workflow` };
  if (checks.status === 'unposted') return unposted(ctx, checks.own, deps);
  if (checks.status === 'failed') return failedAnswer(ctx, checks, verdict, deps);
  const judge = () => ({ agent: 'bstack:judge', prompt: `PR ${ctx.pr} in ${ctx.repo}`, model: deps.judgeModel(ctx.pr, ctx.repo) });
  const once = 'start it once; a judge already started on this head is the one to wait for';
  if (checks.status !== 'green') {
    const why = verdict.needed ? judgeAfterChecks(ctx, view, checks) : null;
    if (verdict.needed && !why) return { state: 'checks-running', next: 'judge', judge: judge(), why: once, wait: waitCall(ctx) };
    return { state: 'checks-running', next: 'wait', ...waitCall(ctx), ...(why ? { judge: `after the checks: ${why}` } : {}) };
  }
  if (verdict.owner) return verdict.owner;
  if (verdict.result === 'FAIL') return { state: 'judged-fail', next: 'fix', findings: verdict.findings };
  if (verdict.needed) return { state: 'checks-green', next: 'judge', judge: judge(), why: once };
  return greenAnswer(ctx, view, verdict);
}

const closedPr = ctx => new Stop(askOwner('pr-closed', `PR #${ctx.pr} was closed without a merge. Reopen it, or drop the branch?`, factsOf(ctx)));

async function settledView(ctx, deps) {
  let view = viewPr(ctx, deps);
  for (let i = 1; i < SETTLE_TRIES && view.state === 'OPEN' && (view.headRefOid !== ctx.head || view.mergeable === 'UNKNOWN'); i++) {
    await deps.pause(SETTLE_MS);
    view = viewPr(ctx, deps);
  }
  if (view.state === 'MERGED') return view;
  if (view.state !== 'OPEN') throw closedPr(ctx);
  if (view.headRefOid !== ctx.head) fix('head-moved', { ...factsOf(ctx), remote: view.headRefOid, command: again(ctx), why: `the head of the PR is ${short(view.headRefOid)}, not ${short(ctx.head)}: land goes on from the new one` });
  return view;
}

const factsOf = ({ pr, url, head, risk }) => ({ pr, url, head, ...(risk ? { tier: risk.tier, ...(risk.tier === 2 ? { reasons: risk.reasons } : {}) } : {}) });

async function look(ctx, view, deps) {
  let checks = checksOf(ctx, view, deps);
  for (let i = 1; i < SETTLE_TRIES && checks.status === 'unposted'; i++) {
    await deps.pause(SETTLE_MS);
    checks = checksOf(ctx, view, deps);
  }
  const verdict = verdictOf(ctx, deps);
  return { checks, verdict, answer: { ...answerFor(ctx, view, checks, verdict, deps), ...factsOf(ctx) } };
}

// --- the merge and the clean-up ---------------------------------------------------------------------------------------

// Whether a revert undoes a tier 2 change is no fact a script can read, so the builder says it or the owner decides.
function revertQuestion(ctx, deps) {
  if (ctx.risk.tier !== 2 || ctx.revertUndoes) return null;
  const comments = ownComments(ctx, deps.gh);
  if (carriedFrom(ctx, sha => userOkFor(comments, sha), deps)) return null;
  return askOwner('revert-unknown', `This is a tier 2 change (${ctx.risk.reasons.slice(0, 3).join('; ')}). Merge it although a revert cannot undo it? If so, the owner comments this line on the PR: bstack-user-ok sha=${ctx.head}`, { why: 'a change a revert does undo needs no owner: then run the command', command: again({ revertUndoes: true }) });
}

const fetchBase = (baseName, { git }) => git(['fetch', '-q', 'origin', `+refs/heads/${baseName}:refs/remotes/origin/${baseName}`]);
const hasBaseTip = (ctx, { git }) => isAncestor(git, ctx.base, ctx.head);

async function freshBase(ctx, opts, deps) {
  const { git } = deps;
  if (viewPr(ctx, deps).state === 'MERGED') return clean(ctx, deps);
  needFreeTree(ctx, deps);
  try { git(['merge', '-q', '--no-edit', ctx.base]); } catch (e) {
    const files = linesOf(attempt(() => git(['diff', '--name-only', '--diff-filter=U']), '')).filter(Boolean);
    attempt(() => git(['merge', '--abort']));
    if (!files.length) throw e;
    fix('conflict', { ...factsOf(ctx), ...conflictAnswer(ctx.baseName, files) });
  }
  const answer = await ship(opts, deps);
  return answer.next === 'wait' ? { ...answer, then: again(ctx) } : answer;
}

// Whether a red train sent this head, or an earlier one that only merges of the base follow, to the fresh-base path.
const dissolved = (ctx, deps) => Boolean(carriedFrom(ctx, sha => JSON.parse(deps.gh(['api', `repos/${ctx.repo}/commits/${sha}/statuses?per_page=100`])).find(s => s.context === TRAIN_CONTEXT)?.state === 'failure', deps));

// A train needs a list to check its candidate with, and a member a passing verdict of another session than this one.
function mayRide(ctx, verdict, deps) {
  const sessions = askingSessions(null, deps);
  return ctx.checks.listed && sessions.length > 0 && (ctx.risk.tier === 0 || /^PASS/.test(verdict.result ?? ''))
    && !judgedByOneOf(sessions, { number: ctx.pr, url: ctx.url, headRefOid: ctx.head }, ctx.repo, deps.gh);
}

// Lands this PR in a train with the others that were handed over, or waits while another lane's train does. Null: the
// fresh-base path, for a PR that is alone, whose train was red, or that the train left out. A handed-over PR is not alone
// while a train runs, also when the members before it have merged and it is the last one marked.
async function byTrain(ctx, verdict, deps) {
  if (!mayRide(ctx, verdict, deps)) return null;
  const from = deps.now();
  for (let first = true; ; first = false) {
    // Read before the marks: the PR of a train that ended in between is no longer among them.
    const running = runningTrain(deps.git, ctx.baseName, deps.now());
    const marked = handedOver(deps.gh, ctx.repo, ctx.baseName);
    const own = marked.some(m => m.pr === ctx.pr);
    const alone = marked.length === Number(own);
    const aboard = own && running;
    if ((alone && !aboard && hasBaseTip(ctx, deps)) || dissolved(ctx, deps)) return null;
    const renew = own && first && ctx.risk.tier === 2;
    if (!own || renew) {
      try { handOver(deps.gh, ctx.repo, ctx.pr, { again: renew }); } catch (e) {
        if (viewPr(ctx, deps).state !== 'MERGED') throw e;
        return clean(ctx, deps);
      }
    }
    if (alone && !aboard) return null;
    const train = aboard ? { state: 'busy', holder: running } : await deps.train(ctx.baseName);
    if (train.merged?.some(m => m.pr === ctx.pr)) return afterTrain(await clean(ctx, deps), train);
    if (train.baseChecks?.issue) return afterTrain(factsOf(ctx), train);
    const unreached = train.members?.some(m => m.pr === ctx.pr) && (train.stopped ?? train.differs) && train.stopped?.pr !== ctx.pr;
    if (train.state !== 'busy' && !unreached) { fetchBase(ctx.baseName, deps); return null; }
    if (deps.now() - from > WAIT_MS) return { state: 'other-train-running', next: 'wait', command: again(ctx), background: true, why: `the merge train of machine ${train.holder?.machine ?? 'unknown'} has had ${ctx.baseName} for ${train.holder?.age ?? 'an hour'}`, ...factsOf(ctx) };
    await deps.pause(GITHUB_POLL_MS);
    if ((await settledView(ctx, deps)).state === 'MERGED') return clean(ctx, deps);
    fetchBase(ctx.baseName, deps);
  }
}

function afterTrain(answer, { merged, tier, record, stopped, differs, baseChecks }) {
  const train = { merged: merged.map(m => m.pr), checked: tier, record, ...(stopped ? { stopped } : {}), ...(differs ? { differs } : {}) };
  if (!baseChecks?.issue) return { ...answer, train };
  return { ...answer, state: 'base-broken', next: 'fix', failed: baseChecks.failures, issue: baseChecks.issue, train, why: `after #${differs.pr} merged, the base was not the tree the train had checked, and its checks fail there` };
}

async function merge(ctx, opts, verdict, deps) {
  const question = revertQuestion(ctx, deps);
  if (question) return { ...question, ...factsOf(ctx) };
  const landed = await byTrain(ctx, verdict, deps);
  if (landed) return landed;
  if (!hasBaseTip(ctx, deps)) return freshBase(ctx, opts, deps);
  needFreeTree(ctx, deps);
  if (!deps.env.T3CODE_THREAD_ID && !deps.env.CLAUDE_CODE_SESSION_ID) return { state: 'session-unknown', next: 'fix', command: `gh pr merge ${ctx.pr} -R ${ctx.repo} --squash --match-head-commit ${ctx.head}`, why: 'no session id is in the environment, so land cannot tell the merge gate who asks. Run this command in a call of its own, where the guard reads the session, then land again for the clean-up', ...factsOf(ctx) };
  const { reason, busy, held, posted } = await askGateInTurn(ctx, deps);
  if (busy) return { state: 'other-merge-running', next: 'wait', command: again(ctx), background: true, why: reason, ...factsOf(ctx) };
  const refused = reason ?? (held ? squash(ctx, held, deps, posted) : null);
  if (refused) {
    fetchBase(ctx.baseName, deps);
    if (!hasBaseTip(ctx, deps)) return freshBase(ctx, opts, deps);
  }
  const view = await settled(() => viewPr(ctx, deps), ({ state }) => refused || state !== 'OPEN', deps);
  if (view.state === 'MERGED') return clean(ctx, deps);
  if (view.state === 'CLOSED') throw closedPr(ctx);
  if (refused) return { state: reason ? 'merge-refused' : 'merge-failed', next: 'fix', why: refused, ...factsOf(ctx) };
  return { state: 'merge-not-seen', next: 'wait', command: again(ctx), background: true, why: `the merge was sent and GitHub shows the PR as ${view.state.toLowerCase()}`, ...factsOf(ctx) };
}

// GitHub closes a ticket a moment after the merge.
async function ticketsOf({ closingIssuesReferences: issues }, repo, deps) {
  const stateOf = url => JSON.parse(deps.gh(['issue', 'view', url, '--json', 'state'])).state;
  const tickets = [];
  for (const { number, url } of issues) {
    const home = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\//.exec(url)[1];
    const closed = await settled(() => stateOf(url) === 'CLOSED', Boolean, deps);
    tickets.push({ name: `${home === repo ? '' : home}#${number}`, close: `gh issue close ${number} -R ${home}`, closed });
  }
  return tickets;
}

async function clean({ repo, pr }, deps) {
  const { gh, git } = deps;
  const view = JSON.parse(gh(['pr', 'view', String(pr), '-R', repo, '--json', MERGED_FIELDS]));
  if (view.state !== 'MERGED') refuse(`PR #${pr} is ${view.state.toLowerCase()}, and clean is for a merged one: run land in its worktree`);
  const { headRefName: branch, headRefOid: head, baseRefName: baseName } = view;
  const facts = { pr, url: view.url, head };
  const tree = worktreesOf(git).find(t => t.branch === branch);
  const running = tree && checksRunningHere(deps, tree.path);
  if (running) throw otherChecks(running, `the PR is merged, but checks still run in ${tree.path}. Run land again once they have ended: it cleans up`, facts);
  const tickets = await ticketsOf(view, repo, deps);
  const usedBy = JSON.parse(gh(['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--json', 'number,isCrossRepository'])).filter(p => !p.isCrossRepository).map(p => p.number);
  fetchBase(baseName, deps);
  attempt(() => git(['fetch', '-q', 'origin', `refs/pull/${pr}/head`]));
  const { left, ...cleaned } = cleanUp({ branch, head, baseName, usedBy, here: topOf(git), holds: tip => addsOnlyBase(git, `origin/${baseName}`, head, tip) }, deps);
  const [closed, open] = [true, false].map(is => tickets.filter(t => t.closed === is));
  const done = { ...facts, commit: view.mergeCommit?.oid ?? null, tickets: closed.map(t => t.name), ...cleaned };
  if (!left.length && !open.length) return { state: 'merged', next: 'done', ...done };
  return {
    state: left.length ? 'cleanup-left' : 'ticket-open', next: 'fix', ...done,
    ...(left.length ? { left } : {}), ...(open.length ? { open: open.map(t => t.name) } : {}),
    command: left.length ? `node "${SELF}" clean ${pr}` : open.map(t => t.close).join('; '),
    why: left.length ? 'the PR is merged. Deal with what is left, then run this from a checkout that stays; a branch with work the merge lacks is yours to keep' : 'the PR is merged and cleaned up, and GitHub did not close these tickets',
  };
}

// --- the commands -----------------------------------------------------------------------------------------------
function contextOf(at, { repo, defaultBranch }, baseName, deps) {
  fetchBase(baseName, deps);
  const ctx = { ...at, repo, baseName, base: `origin/${baseName}`, intoDefault: baseName === defaultBranch };
  const [onHead, onBase] = [ctx.head, ctx.base].map(ref => policyAt(deps.git, ref));
  return { ...ctx, risk: riskOf(ctx, onBase, deps), checks: checksAt(onHead, onBase, deps) };
}

function textFor(opts, before, { readFile }) {
  const given = opts.body === undefined ? null : readFile(opts.body);
  if (opts.body !== undefined && given === null) refuse(`cannot read the body file ${opts.body}`);
  const title = opts.title ?? before?.title;
  const body = given?.replace(/^\uFEFF/, '') ?? before?.body;
  const problems = [...titleProblems(title), ...(body === undefined ? ['a new PR needs --body <file>'] : bodyProblems(body))];
  if (problems.length) refuse(...problems);
  return { title, body: withClosesKept(body, before?.body) };
}

async function ship(opts, deps) {
  const at = whereAmI(deps);
  const home = repoHere(deps);
  if ([home.defaultBranch, opts.base, 'main', 'master'].includes(at.branch)) refuse(`${at.branch} is a base branch: commit the change on a branch of its own`);
  const before = prOfBranch({ ...home, ...at }, opts.base, deps);
  if (before?.state === 'MERGED') return clean({ ...home, pr: before.number }, deps);
  const text = textFor(opts, before, deps);
  let ctx = { ...contextOf(at, home, opts.base ?? before?.baseRefName ?? home.defaultBranch, deps), pr: before?.number, url: before?.url, fastPassed: Boolean(opts['fast-passed']), revertUndoes: Boolean(opts['revert-undoes']) };
  if (deps.git(['rev-list', '--count', `${ctx.base}..${ctx.head}`]).trim() === '0') refuse(`${at.branch} has no commit that ${ctx.baseName} lacks`);
  const pushed = remoteHead(ctx, deps) === ctx.head;
  const files = conflicts(ctx, deps);
  if (files) fix('conflict', { ...factsOf(ctx), ...conflictAnswer(ctx.baseName, files) });
  const toStart = () => ctx.checks.own && ['none', 'lost'].includes(ownRun(ctx, deps).status);
  const needed = before ? verdictOf(ctx, deps).needed : ctx.risk.tier > 0 && !ctx.risk.fastLane;
  if (!pushed || toStart()) {
    needFreeTree(ctx, deps);
    if (needed && ctx.checks.fast.length && !ctx.checks.shared) {
      runFast(ctx.checks.fast, deps);
      needCleanTree(deps);
      ctx.fastPassed = true;
    }
  }
  if (!pushed) deps.git(['push', '-q', '-u', 'origin', `refs/heads/${at.branch}:refs/heads/${at.branch}`]);
  ctx.pr = openOrUpdate(ctx, before, text, deps);
  ctx.url = `https://github.com/${ctx.repo}/pull/${ctx.pr}`;
  const view = await settledView(ctx, deps);
  if (view.state === 'MERGED') return clean(ctx, deps);
  if (view.mergeable !== 'CONFLICTING' && toStart()) {
    needFreeTree(ctx, deps);
    startChecks(ctx, ctx.fastPassed, deps);
  }
  let { answer, verdict } = await look(ctx, view, deps);
  if (NOT_YET.has(answer.state)) {
    const { reason, held } = askGate(ctx, deps);
    if (reason) return { ...answer, gate: reason };
    if (held) deps.gate.mergeLock.release(ctx.repo, held);
    ({ answer, verdict } = await look(ctx, view, deps));
  }
  return answer.state === READY ? merge(ctx, opts, verdict, deps) : answer;
}

// The states of a head whose checks have ended and that cannot merge: the gate says why too. It also posts a verdict that was
// saved while GitHub was away, so the head is looked at again when the gate has no objection.
const NOT_YET = new Set(['checks-failed', 'base-broken', 'checks-green', 'judged-fail']);

async function unmergedView(ctx, deps) {
  const view = await settledView(ctx, deps);
  if (view.state === 'MERGED') fix('merged', { ...factsOf(ctx), command: again(ctx), why: 'the PR is merged: land cleans up' });
  return view;
}

async function waitFor({ pr, head, 'revert-undoes': revertUndoes }, deps) {
  const home = repoHere(deps);
  const seen = await unmergedView({ repo: home.repo, pr, head, revertUndoes, url: `https://github.com/${home.repo}/pull/${pr}` }, deps);
  const ctx = { ...contextOf({ head }, home, seen.baseRefName, deps), pr, url: seen.url, revertUndoes };
  const from = deps.now();
  for (;;) {
    const { checks, answer } = await patiently(async () => look(ctx, await unmergedView(ctx, deps), deps), from, deps);
    if (['none', 'lost'].includes(checks.status)) return { ...answer, state: 'checks-lost', next: 'fix', command: again(ctx), why: 'no checks run on this head any more: land starts them again' };
    if (checks.unseen && deps.now() - from > NO_CHECK_MS) return { ...answer, state: 'no-checks', next: 'fix', command: undefined, why: 'no workflow has reported on this head for five minutes' };
    if (checks.status !== 'running' || answer.next === 'owner' || answer.state === 'conflict' || deps.now() - from > WAIT_MS) return answer;
    await deps.pause(checks.local ? LOCAL_POLL_MS : GITHUB_POLL_MS);
    while (checks.local && stillRuns(checks.own, deps) && deps.now() - from <= WAIT_MS) await deps.pause(LOCAL_POLL_MS);
  }
}

const stillRuns = (run, { runs }) => Boolean(runs.stateOf(path.basename(path.dirname(run.log)))?.running);

const quoted = arg => (/^[\w./:=-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, '\\$1')}"`);

function failure(e, argv) {
  const command = [`node "${SELF}"`, ...argv.map(quoted)].join(' ');
  const error = `${e.asked ? `${e.asked}: ` : ''}${firstLine(e)}`;
  if (unreachable(e)) return { state: 'github-unreachable', next: 'wait', command, error, why: 'GitHub did not answer. What was done before that stands; the same command goes on from there once GitHub answers' };
  return { state: 'failed', next: 'fix', command, error, lines: linesOf(e.stderr || e.message).filter(Boolean).slice(0, 15) };
}

const COMMANDS = { ship, wait: waitFor, clean: ({ pr }, deps) => clean({ ...repoHere(deps), pr }, deps) };

const FETCH_AGAIN_MS = 3000;
const REF_NOT_SEEN_YET = /couldn't find remote ref/i;

// GitHub can list a ref a moment before it serves it, and the network can drop a fetch: one fetch more, a moment later (#634).
const fetchTwice = (git, hold) => (args, options) => {
  try { return git(args, options); } catch (e) {
    if (args[0] !== 'fetch' || !(REF_NOT_SEEN_YET.test(String(e?.message)) || unreachable(e))) throw e;
    hold(FETCH_AGAIN_MS);
    return git(args, options);
  }
};

export async function land(argv, deps) {
  deps.leftovers.sweep();
  try {
    const opts = parseArgs(argv);
    return { answer: await COMMANDS[opts.command ?? 'ship'](opts, { ...deps, git: fetchTwice(deps.git, deps.hold) }), code: 0 };
  } catch (e) {
    return e instanceof Stop ? { answer: e.answer, code: e.code } : { answer: failure(e, argv), code: 1 };
  }
}

const PREVIEW_STOP_MS = 60 * 1000;

// Null, or why the preview server of a worktree still runs.
function stopPreview(tree) {
  const script = path.join(tree, '.claude', 'preview.mjs');
  if (!fs.existsSync(script)) return null;
  const { status, error, stderr } = spawnSync(process.execPath, [script, 'stop'], { encoding: 'utf8', timeout: PREVIEW_STOP_MS });
  return status === 0 ? null : firstLine(error ?? (stderr || `exit code ${status}`));
}

const folder = {
  exists: dir => fs.existsSync(dir),
  hasFiles: dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).some(entry => !entry.isDirectory()),
};

const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

// A stopped run ends its check, merges no further member and frees the claim.
async function trainHere(base, deps) {
  const shell = shellRunner();
  const own = trainDeps();
  for (const signal of STOPS) process.on(signal, shell.stop);
  try {
    const train = await runTrain({ ...own, git: fetchTwice(own.git, deps.hold), run: shell.run, merge: (at, record, claim) => mergeMembers(at, record, claim, { ...deps, git: fetchTwice(deps.git, deps.hold), stopping: shell.stopped }) }, { base });
    if (shell.stopped()) throw new Error('this run was stopped; what it merged stands, and the claim is free');
    return train;
  } finally {
    for (const signal of STOPS) process.off(signal, shell.stop);
  }
}

export function realDeps() {
  const capture = (program, timeout, env) => (args, { input } = {}) => {
    try { return execFileSync(program, args, { encoding: 'utf8', input: input ?? '', maxBuffer: 256 << 20, timeout, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } }); } catch (e) {
      throw Object.assign(e, { asked: `${program} ${args.slice(0, 2).join(' ')}` });
    }
  };
  const deps = {
    git: capture('git', 10 * 60 * 1000, { GIT_TERMINAL_PROMPT: '0' }),
    gh: capture('gh', 60 * 1000, {}),
    run: command => {
      const { status, stdout, stderr } = spawnSync(underTargetLock(command), { shell: true, encoding: 'utf8', maxBuffer: 256 << 20, cwd: execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim() });
      return { status: status ?? 1, output: `${stdout ?? ''}${stderr ?? ''}` };
    },
    readFile: file => attempt(() => fs.readFileSync(file, 'utf8')),
    judgeModel: (pr, repo) => modelOf(['judge', String(pr), '-R', repo], guardDeps, process.cwd()),
    gate: { ...guardDeps, host: { platform: process.platform, env: process.env, tmpdir: () => os.tmpdir() } },
    folder, stopPreview, leftovers: leftoverFolders(),
    runs: { start, stateOf, running: runningNow }, machine: machineId(), env: process.env, now: () => Date.now(), pause: sleep,
    hold: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  };
  return { ...deps, train: base => trainHere(base, deps) };
}

if (isMain(import.meta.url)) {
  const { answer, code } = await land(process.argv.slice(2), realDeps());
  process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
  process.exitCode = code;
}
