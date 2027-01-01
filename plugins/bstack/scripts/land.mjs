#!/usr/bin/env node
// Takes a committed branch to a pushed PR with its checks running (#595), and a judged, green head to merged, cleaned up and
// its tickets closed (#596). It says what comes next; run again, it goes on from what GitHub and the worktree show.
//   land.mjs [--body <file>] [--title "<title>"] [--base <branch>] [--owner-said "<words>"]
//   land.mjs wait <pr> <head>
//   land.mjs clean <pr>
// The PR that is opened needs --body and --title; an open one keeps what is not given. --owner-said: the
// owner's yes to the question land asked about this head, written as a quote on the PR; on a head land asks nothing about, or has not
// pushed before, it is not written. `wait` answers once the checks on that head have ended, and pushes, starts and merges nothing. `clean` cleans up after a merged PR from any checkout, also when its worktree is gone.
// stdout is one JSON object { state, next, ... }, next one of judge, wait, fix, land, owner, done;
// `land` means that the only step is to run `command`, which is land again. Exit 0: an answer. Exit 1: GitHub
// did not answer or refused. Exit 2: land refused the input.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { newHandle, runningNow, start, stateOf } from './bounded-run.mjs';
import { CHECKS_FILE, commandsOf } from './checks.mjs';
import { realDeps as guardDeps } from './guard.mjs';
import { policyLines } from './lib/base-policy.mjs';
import { sameChange, whyMergeBase } from './lib/carry.mjs';
import { configFileTargetDir } from './lib/cargo.mjs';
import { changeRecord, commitBody } from './lib/change-record.mjs';
import { CHECKS_CONTEXT } from './lib/checks-context.mjs';
import { decisiveLines } from './lib/decisive.mjs';
import { isMain } from './lib/is-main.mjs';
import { addsOnlyBase, chainOf, cleanUp } from './lib/land-cleanup.mjs';
import { leftoverFolders } from './lib/leftover-folders.mjs';
import { UNCOUNTED_STATUS, askGate, askGateInTurn, patiently, settled, squash, unreachable } from './lib/land-merge.mjs';
import { ciState, commentText, diffReader, judgedResults, openFail, ownerOkToLooser, whyLooser } from './lib/merge-gate.mjs';
import { mergeLock } from './lib/merge-lock.mjs';
import { firstLine } from './lib/pending.mjs';
import { postedOn } from './lib/rounds.mjs';
import { ROUND_CAP, blockingRounds, blocks, commentsBy, orchestratorOkFor, newestOn, ownerOkBody, ownerOkFor, ownerWordsOn, postingAccount, unprovenText } from './lib/verdicts.mjs';
import { hasChanges, worktreesOf } from './lib/worktrees.mjs';
import { lastPacketIn } from './judge-packet.mjs';
import { modelOf } from './model.mjs';
import { DIFF_PREFIXES, EXPOSURE, RISK_PATHS, exposureOf, gatePlan, riskTier, tierZeroDocs, fastLane } from './risk-tier.mjs';

const SELF = fileURLToPath(import.meta.url).replace(/\\/g, '/');
const BOUNDED_RUN = path.join(path.dirname(SELF), 'bounded-run.mjs').replace(/\\/g, '/');
const CHECKS_SCRIPT = path.join(path.dirname(SELF), 'checks.mjs').replace(/\\/g, '/');
const USAGE = 'usage: land.mjs [--body <file>] [--title "<title>"] [--base <branch>] [--owner-said "<words>"] | land.mjs wait <pr> <head> | land.mjs clean <pr>';
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+((?:[\w.-]+\/[\w.-]+)?#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)\b/gi;
const RUN_NOTE = /^running on (\S+) as ([0-9a-f]{8})/;
const LOST_AFTER_MS = 3 * 60 * 60 * 1000;
const WAIT_MS = 60 * 60 * 1000;
const NO_CHECK_MS = 5 * 60 * 1000;
const LOCAL_POLL_MS = 1000;
const GITHUB_POLL_MS = 30 * 1000;
const SETTLE_MS = 2000;
const SETTLE_TRIES = 5;
const TICKET = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/;
const PR_FIELDS = 'number,url,title,body,state,headRefOid,baseRefName,mergeable,statusCheckRollup';
const MERGED_FIELDS = 'number,url,state,headRefOid,headRefName,baseRefName,mergeCommit,closingIssuesReferences';

class Stop extends Error {
  constructor(answer, code = 0) { super(answer.why ?? answer.state); Object.assign(this, { answer, code }); }
}
const refuse = (...problems) => { throw new Stop({ state: 'refused', next: 'fix', problems }, 2); };
const fix = (state, more) => { throw new Stop({ state, next: 'fix', ...more }); };
const runLand = (state, why) => ({ state, next: 'land', command: AGAIN, why });
const askOwner = (state, question, more) => ({ state, next: 'owner', question, ...more });
const short = sha => sha.slice(0, 7);
const WAKE_UP = "In T3 Code, call t3_background_wait with this command's task id before your turn ends, or nothing wakes you when it is over";
const inBackground = (command, why) => ({ command, background: true, why: why ? `${why.replace(/\.$/, '')}. ${WAKE_UP}` : WAKE_UP });
const AGAIN = `node "${SELF}"`;
const OWNER_SAID = `${AGAIN} --owner-said "<the owner's words>"`;

export function parseArgs(argv) {
  if (argv[0] === 'wait') {
    const [, pr, head] = argv;
    if (argv.length !== 3 || !/^[1-9]\d*$/.test(pr) || !/^[0-9a-f]{40}$/.test(head)) refuse(USAGE);
    return { command: 'wait', pr: Number(pr), head };
  }
  if (argv[0] === 'clean') {
    if (argv.length !== 2 || !/^[1-9]\d*$/.test(argv[1])) refuse(USAGE);
    return { command: 'clean', pr: Number(argv[1]) };
  }
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const name = /^--(body|title|base|owner-said)$/.exec(argv[i])?.[1];
    if (!name || name in opts) refuse(name ? `--${name} is repeated` : USAGE);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) refuse(USAGE);
    else opts[name] = argv[++i];
  }
  if (opts['owner-said']?.trim() === '') refuse('--owner-said is empty: give the owner\'s own words');
  return opts;
}

const linesOf = text => String(text ?? '').split(/\r?\n/);

// The lines of a body outside code fences and HTML comments.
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

function whereAmI({ git }) {
  const branch = attempt(() => git(['symbolic-ref', '-q', '--short', 'HEAD']).trim());
  const head = branch && attempt(() => git(['rev-parse', '--verify', `refs/heads/${branch}`]).trim());
  if (!head) refuse('HEAD is on no branch: check the branch out first');
  return { branch, head };
}

// Two runs in one worktree share its files, so the checks of an earlier head end before new ones start.
function needFreeTree(ctx, deps) {
  const other = checksRunningHere(deps);
  if (other) throw otherChecks(other, 'the commit is on the PR, and checks of an earlier commit still run in this worktree. Run land again once they have ended: it starts the checks of this one', ctx);
  needCleanTree(deps);
}

const otherChecks = ({ handle }, why, ctx) => new Stop({ state: 'other-checks-running', next: 'wait', ...inBackground(`node "${BOUNDED_RUN}" wait ${handle}`, why), ...factsOf(ctx) });

function needCleanTree({ git }) {
  if (hasChanges(git)) refuse('uncommitted or untracked changes: commit them or take them away, the checks post nothing on a changed tree');
}

// The repo's policy and check files at a commit, all of which live in .github.
function policyAt(git, ref) {
  const files = linesOf(git(['ls-tree', '-r', '--full-tree', '--name-only', ref, '--', '.github'])).filter(Boolean);
  return { files, read: file => (files.includes(file) ? git(['show', `${ref}:${file}`]) : '') };
}

const diffOf = (git, base, sha) => git(['diff', '--no-ext-diff', ...DIFF_PREFIXES, '--no-color', `${base}...${sha}`]);

function riskOf({ base, head, intoDefault }, onBase, { git }) {
  const extraPaths = policyLines(onBase.read(RISK_PATHS));
  const exposure = exposureOf(onBase.read(EXPOSURE));
  const diff = diffOf(git, base, head);
  const risk = riskTier(diff, { extraPaths, exposure, readFile: p => git(['show', `${head}:${p}`]) });
  const { policyChange, alwaysLooser } = gatePlan(diff, risk.tier, { extraPaths });
  return { ...risk, policyChange, alwaysLooser, extraPaths, fastLane: intoDefault && fastLane(diff, risk, { exposure }).fastLane };
}

function checksAt(onHead, { git, env, readFile }) {
  const full = commandsOf(onHead.read(CHECKS_FILE));
  const own = full.length > 0;
  const cargoHome = env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  const shared = full.some(c => /\bcargo\b/.test(c)) && Boolean(env.CARGO_TARGET_DIR || configFileTargetDir(topOf(git), { resolve: path.resolve, readFile, cargoHome }));
  return { own, shared, workflows: onHead.files.some(file => file.startsWith('.github/workflows/')) };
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
  return sameChange(diffOf(git, base, from), diffOf(git, base, head), tierZeroDocs(risk.extraPaths)).same ? from : null;
}

function verdictOf(ctx, deps) {
  if (ctx.risk.tier === 0) return { needed: false };
  const { gh } = deps;
  const pr = { number: ctx.pr, url: ctx.url, headRefOid: ctx.head };
  const results = judgedResults(pr, ctx.repo, gh);
  const judged = new Set(results.filter(r => r.result).map(r => r.sha));
  const from = judged.size ? carriedFrom(ctx, sha => judged.has(sha), deps) : null;
  const latest = from && newestOn(results, from);
  const passed = /^PASS/.test(latest?.result ?? '');
  const everBlocked = results.some(r => r.result && !/^PASS/.test(r.result));
  if (!latest && ctx.risk.fastLane && !everBlocked) return { needed: false };
  const rounds = blockingRounds(results);
  const capped = rounds >= ROUND_CAP;
  const diffAt = diffReader({ baseRefName: ctx.baseName }, ctx.repo, gh);
  const readers = { diffAt, isDocs: tierZeroDocs(ctx.risk.extraPaths), reportOf: r => commentText(ctx.repo, r.comment, postingAccount(gh), gh) };
  const failed = latest && openFail({ ...pr, results }, readers);
  if (failed && !capped) return { result: 'FAIL', findings: openFindings(pr, ctx, gh) };
  const looser = passed && !failed && whyLooser(ctx.risk, { ...pr, results }, from, readers);
  const unproven = latest?.result === 'UNPROVEN';
  if (failed || (capped && !latest) || unproven || looser) {
    const comments = ownComments(ctx, gh);
    const ownerOk = looser ? ownerOkToLooser(ctx.risk, { ...pr, results, comments }, readers) : ownerOkFor({ comments, results }, ctx.head, from, failed || null);
    if (ownerOk || ((!latest || (failed && !unproven)) && orchestratorOkFor(comments, ctx.head))) return { needed: false, result: 'OK' };
    if (!latest) return { needed: true };
    const ask = (state, question, more) => ({ owner: askOwner(state, question, { why: 'a yes in the chat is enough: put the owner\'s words in the command, which records them on the PR and goes on', command: OWNER_SAID, ...more }) });
    if (failed) return ask('capped', `${rounds} rounds found blocking findings${unproven ? `, and the last judge could not run this proof here: ${latest.missing}` : ''}. One more round, a smaller change, closing the PR, or merging it as it is?`, { why: 'only a yes to merging it as it is goes in the command, in the owner\'s words; for one more round or a smaller change, push the fix and land asks for a fresh judge', findings: openFindings(pr, ctx, gh) });
    if (unproven) return ask('unproven', unprovenText(latest.missing));
    return { result: latest.result, ...ask('owner-ok', `${looser} Ask the owner once, in plain language, what gets looser and what stays; the judge's comment on the PR says why.`) };
  }
  if (!latest) return { needed: true };
  return { needed: false, result: latest.result };
}

const ownComments = ({ repo, pr }, gh) => commentsBy(postingAccount(gh), JSON.parse(gh(['pr', 'view', String(pr), '-R', repo, '--json', 'comments'])).comments);

const openFindings = (pr, { repo }, gh) => postedOn(pr, repo, gh).open.filter(blocks).map(({ id, title, reproduction }) => ({ id, title, reproduction }));

// --- the checks -----------------------------------------------------------------------------------------------------
// The run of checks.mjs on the head. A pending bstack/checks names the machine and the bounded-run handle it runs under.
function ownRun({ repo, head }, { gh, machine, runs, now }) {
  const posted = JSON.parse(gh(['api', `repos/${repo}/commits/${head}/statuses?per_page=100`])).filter(s => s.context === CHECKS_CONTEXT);
  if (!posted.length) return { status: 'none' };
  const [latest] = posted;
  const [, on, handle] = posted.map(s => RUN_NOTE.exec(s.description ?? '')).find(Boolean) ?? [];
  const local = on === machine ? runs.stateOf(handle) : null;
  const facts = { description: latest.description ?? '', log: local?.log ?? null, on };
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

const isResult = line => line.startsWith(`${CHECKS_CONTEXT}: `);
const resultIn = text => linesOf(text).findLast(isResult)?.slice(CHECKS_CONTEXT.length + 2) ?? '';

// The log of the run land started says nothing about a later run by hand, whose result the head then has.
function ownFailure(posted) {
  const started = posted.log ? fs.readFileSync(posted.log, 'utf8') : '';
  const run = resultIn(started) === posted.description ? posted : { ...posted, log: null };
  const text = run.log ? started : '';
  const commands = linesOf(text).map(line => /^FAILED \(exit \d+\): (.+)$/.exec(line)?.[1]).filter(Boolean);
  if (!commands.length) commands.push(/ failed: (.+)$/.exec(run.description)?.[1] ?? `node "${CHECKS_SCRIPT}"`);
  return commands.map((command, i) => (i ? { command } : { command, lines: run.log ? decisiveLines(run.log, { failed: true }) : [run.description, 'the full log is with whoever ran these checks'] }));
}

function workflowFailures({ repo }, checks, { gh }) {
  return checks.map(c => {
    const name = c.name ?? c.context;
    const job = /\/job\/(\d+)/.exec(c.detailsUrl ?? '')?.[1];
    if (!job) return { command: name, lines: [`${c.conclusion ?? c.state}: ${c.detailsUrl ?? c.targetUrl ?? 'no link'}`] };
    const args = ['run', 'view', '--job', job, '-R', repo, '--log-failed'];
    const log = attempt(() => gh(args).replace(/^[^\t\n]*\t[^\t\n]*\t(?:\S+Z )?/gm, ''), '');
    return { command: `gh ${args.join(' ')}`, check: name, lines: log ? decisiveIn(log) : [`${name}: ${c.conclusion}, and its log could not be read`] };
  });
}

// A documents-only head needs no checks. Only once GitHub refused its merge for a required workflow (`required`) do workflows count.
// A status from elsewhere (a deploy preview) can hold a PR, but green it is no check of a repo with no checks file and no workflow.
function checksOf(ctx, view, deps) {
  const docsOnly = ctx.risk.tier === 0;
  if (docsOnly && !ctx.required) return { status: 'green' };
  const own = ctx.checks.own && !docsOnly ? ownRun(ctx, deps) : null;
  const flows = workflowRuns(view);
  const parts = [own, flows].filter(p => p && (p === own || p.status !== 'none'));
  const has = status => parts.some(p => p.status === status);
  if (!parts.length) return ctx.checks.workflows ? { status: 'running', unseen: true } : { status: docsOnly ? 'green' : 'ungated' };
  const status = ['running', 'lost', 'none', 'unposted', 'failed'].find(has) ?? 'green';
  if (status === 'green' && !docsOnly && !ctx.checks.own && !ctx.checks.workflows) return { status: 'ungated' };
  return { status, own, flows, local: own?.status === 'running' && own.local };
}

function startChecks(ctx, { gh, machine, runs }) {
  const handle = newHandle();
  gh(['api', `repos/${ctx.repo}/statuses/${ctx.head}`, '-f', 'state=pending', '-f', `context=${CHECKS_CONTEXT}`, '-f', `description=running on ${machine} as ${handle}`]);
  runs.start([process.execPath, CHECKS_SCRIPT, '--pr', String(ctx.pr), '-R', ctx.repo], handle);
}

const READY = 'ready-to-merge';

// --- the answer -----------------------------------------------------------------------------------------------------
const waitCall = ({ pr, head }) => inBackground(`node "${SELF}" wait ${pr} ${head}`);

// Where land decides whether the judge runs beside the checks: why it waits for them, or null when the two run together.
function judgeAfterChecks(ctx, view) {
  if (ctx.checks.shared) return 'the checks and the judge build into one shared cargo target dir';
  return view.mergeable === 'MERGEABLE' ? null : `GitHub says ${view.mergeable}, not MERGEABLE`;
}

function failedAnswer(ctx, checks, verdict, deps) {
  const failed = [
    ...(checks.own?.status === 'failed' ? ownFailure(checks.own) : []),
    ...(checks.flows.status === 'failed' ? workflowFailures(ctx, checks.flows.checks, deps) : []),
  ];
  return { state: 'checks-failed', next: 'fix', failed, ...(verdict.findings ? { findings: verdict.findings } : {}) };
}

// What checks.mjs says after the commands: its result and why it posted nothing. A log without a result is searched instead.
function lastWords(log) {
  const lines = linesOf(fs.readFileSync(log, 'utf8')).filter(Boolean);
  const from = lines.findLastIndex(isResult);
  return from < 0 ? decisiveLines(log, { failed: true }) : lines.slice(from);
}

// The checks ended and the head has no result: a commit made meanwhile, or GitHub refused it.
function unposted(ctx, run, { git }) {
  const description = resultIn(fs.readFileSync(run.log, 'utf8'));
  const failed = / failed: /.test(description) ? { failed: ownFailure({ ...run, description }) } : {};
  const now = git(['rev-parse', 'HEAD']).trim();
  if (now !== ctx.head) return { state: failed.failed ? 'checks-failed' : 'head-moved', next: 'fix', ...failed, command: AGAIN, why: `the worktree is at ${short(now)}, so the checks of ${short(ctx.head)} posted no result: land pushes and checks the new commit` };
  return { state: 'checks-not-posted', next: 'fix', ...failed, command: `node "${CHECKS_SCRIPT}" --pr ${ctx.pr} -R ${ctx.repo}`, lines: lastWords(run.log), why: 'the checks ended without a status on the head: run this command once the reason is gone' };
}

function greenAnswer() {
  return runLand(READY, 'the checks are green and no verdict is missing: land merges, after merging the base branch in when it changed something that matters for this PR, and cleans up');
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
    const why = verdict.needed ? judgeAfterChecks(ctx, view) : null;
    if (verdict.needed && !why) return { state: 'checks-running', next: 'judge', judge: judge(), why: once, wait: waitCall(ctx) };
    return { state: 'checks-running', next: 'wait', ...waitCall(ctx), ...(why ? { judge: `after the checks: ${why}` } : {}) };
  }
  if (verdict.owner) return verdict.owner;
  if (verdict.result === 'FAIL') return { state: 'judged-fail', next: 'fix', findings: verdict.findings };
  if (verdict.needed) return { state: 'checks-green', next: 'judge', judge: judge(), why: once };
  return greenAnswer();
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
  if (view.headRefOid !== ctx.head) throw new Stop({ ...runLand('head-moved', `the head of the PR is ${short(view.headRefOid)}, not ${short(ctx.head)}: land goes on from the new one`), ...factsOf(ctx), remote: view.headRefOid });
  return view;
}

const factsOf = ({ pr, url, head, risk }) => ({ pr, url, head, ...(risk ? { tier: risk.tier, ...(risk.tier === 2 ? { reasons: risk.reasons } : {}) } : {}) });

async function look(ctx, view, deps) {
  let checks = checksOf(ctx, view, deps);
  for (let i = 1; i < SETTLE_TRIES && checks.status === 'unposted'; i++) {
    await deps.pause(SETTLE_MS);
    checks = checksOf(ctx, view, deps);
  }
  return { checks, answer: { ...answerFor(ctx, view, checks, verdictOf(ctx, deps), deps), ...factsOf(ctx) } };
}

// --- the merge and the clean-up ---------------------------------------------------------------------------------------

const recordOwner = ({ url }, head, words, { gate }) => gate.postComment(process.cwd(), url, ownerOkBody(head, words));

// The merge of the base that land just made keeps the owner's answer when the PR's own diff stays the same. When GitHub refuses
// the comment the merge goes, so that the next run makes both.
function keepOwnerAnswer(ctx, words, deps) {
  const { git } = deps;
  const head = git(['rev-parse', 'HEAD']).trim();
  if (!sameChange(diffOf(git, ctx.base, ctx.head), diffOf(git, ctx.base, head), tierZeroDocs(ctx.risk.extraPaths)).same) return;
  try { recordOwner(ctx, head, words, deps); } catch (e) {
    git(['reset', '-q', '--hard', ctx.head]);
    throw e;
  }
}

const fetchBase = (baseName, { git }) => git(['fetch', '-q', 'origin', `+refs/heads/${baseName}:refs/remotes/origin/${baseName}`]);

// Why the base branch has to be merged in first, by the merge gate's rule, or null.
function whyStale({ risk, base, head }, { git }) {
  if (risk.tier === 0 || isAncestor(git, base, head)) return null;
  const changed = (from, to) => git(['diff', '--name-only', '--no-renames', '-z', `${from}...${to}`]).split('\0').filter(Boolean);
  return whyMergeBase(changed(base, head), changed(head, base));
}

async function freshBase(ctx, opts, deps) {
  const { git } = deps;
  if (viewPr(ctx, deps).state === 'MERGED') return clean(ctx, deps);
  needCleanTree(deps);
  const words = ownerWordsOn(ownComments(ctx, deps.gh), ctx.head);
  try { git(['merge', '-q', '--no-edit', ctx.base]); } catch (e) {
    const files = linesOf(attempt(() => git(['diff', '--name-only', '--diff-filter=U']), '')).filter(Boolean);
    attempt(() => git(['merge', '--abort']));
    if (!files.length) throw e;
    fix('conflict', { ...factsOf(ctx), ...conflictAnswer(ctx.baseName, files) });
  }
  if (words) keepOwnerAnswer(ctx, words, deps);
  const answer = await ship(opts, deps);
  return answer.next === 'wait' ? { ...answer, then: AGAIN } : answer;
}

const ticketName = (url, repo) => { const [, home, number] = TICKET.exec(url); return `${home === repo ? '' : home}#${number}`; };

// The change record with the tickets GitHub closes at the merge, and the parent of each as its spec.
function squashBody({ repo, pr, record }, { gh }) {
  const tickets = JSON.parse(gh(['pr', 'view', String(pr), '-R', repo, '--json', 'closingIssuesReferences'])).closingIssuesReferences.map(t => t.url);
  const parents = tickets.map(url => JSON.parse(gh(['issue', 'view', url, '--json', 'parent'])).parent?.url).filter(Boolean);
  return commitBody(record, { specs: parents.map(url => ticketName(url, repo)), closes: tickets.map(url => ticketName(url, repo)) });
}

async function merge(ctx, opts, deps) {
  if (whyStale(ctx, deps)) return freshBase(ctx, opts, deps);
  needCleanTree(deps);
  const body = squashBody(ctx, deps);
  const { reason, busy, held, posted, warning } = await askGateInTurn(ctx, deps);
  const warned = warning ? { warning } : {};
  if (busy) return { state: 'other-merge-running', next: 'wait', ...inBackground(AGAIN, reason), ...factsOf(ctx) };
  const refused = reason ?? (held ? squash({ ...ctx, body }, held, deps, posted) : null);
  if (refused) {
    fetchBase(ctx.baseName, deps);
    if (whyStale(ctx, deps)) return freshBase(ctx, opts, deps);
  }
  const view = await settled(() => viewPr(ctx, deps), ({ state }) => refused || state !== 'OPEN', deps);
  if (view.state === 'MERGED') return { ...await clean(ctx, deps), ...warned };
  if (view.state === 'CLOSED') throw closedPr(ctx);
  const required = ctx.risk.tier === 0 && !reason && UNCOUNTED_STATUS.test(refused ?? '');
  if (required && checksOf({ ...ctx, required }, view, deps).status === 'running') return { state: 'checks-running', next: 'wait', ...waitCall(ctx), ...factsOf(ctx) };
  if (refused) return { state: reason ? 'merge-refused' : 'merge-failed', next: 'fix', why: refused, ...warned, ...factsOf(ctx) };
  return { state: 'merge-not-seen', next: 'wait', ...inBackground(AGAIN, `the merge was sent and GitHub shows the PR as ${view.state.toLowerCase()}`), ...factsOf(ctx) };
}

// GitHub closes a ticket a moment after the merge.
async function ticketsOf({ closingIssuesReferences: issues }, repo, deps) {
  const stateOf = url => JSON.parse(deps.gh(['issue', 'view', url, '--json', 'state'])).state;
  const tickets = [];
  for (const { number, url } of issues) {
    const closed = await settled(() => stateOf(url) === 'CLOSED', Boolean, deps);
    tickets.push({ name: ticketName(url, repo), close: `gh issue close ${number} -R ${TICKET.exec(url)[1]}`, closed });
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
  const { left, ...cleaned } = cleanUp({ url: view.url, branch, head, baseName, usedBy, here: topOf(git), holds: tip => addsOnlyBase(git, `origin/${baseName}`, head, tip) }, deps);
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
  return { ...ctx, risk: riskOf(ctx, onBase, deps), checks: checksAt(onHead, deps) };
}

function textFor(opts, before, { readFile }) {
  const given = opts.body === undefined ? null : readFile(opts.body);
  if (opts.body !== undefined && given === null) refuse(`cannot read the body file ${opts.body}`);
  const title = opts.title ?? before?.title;
  const body = given?.replace(/^\uFEFF/, '') ?? before?.body;
  const problems = [
    ...(title?.trim() || (before && opts.title === undefined) ? [] : ['a PR needs --title "<title>"']),
    ...(body?.trim() || (before && opts.body === undefined) ? [] : ['a PR needs --body <file> with a text in it']),
  ];
  if (problems.length) refuse(...problems);
  const record = changeRecord(readBody(body).filter(line => !line.fenced).map(line => line.text));
  if (record.problems.length) refuse(...record.problems);
  return { title, body: withClosesKept(body, before?.body), record: record.text };
}

async function ship(opts, deps) {
  const at = whereAmI(deps);
  const home = repoHere(deps);
  if ([home.defaultBranch, opts.base, 'main', 'master'].includes(at.branch)) refuse(`${at.branch} is a base branch: commit the change on a branch of its own`);
  const before = prOfBranch({ ...home, ...at }, opts.base, deps);
  if (before?.state === 'MERGED') return clean({ ...home, pr: before.number }, deps);
  const text = textFor(opts, before, deps);
  let ctx = { ...contextOf(at, home, opts.base ?? before?.baseRefName ?? home.defaultBranch, deps), pr: before?.number, url: before?.url, record: text.record };
  if (deps.git(['rev-list', '--count', `${ctx.base}..${ctx.head}`]).trim() === '0') refuse(`${at.branch} has no commit that ${ctx.baseName} lacks`);
  const pushed = remoteHead(ctx, deps) === ctx.head;
  const files = conflicts(ctx, deps);
  if (files) fix('conflict', { ...factsOf(ctx), ...conflictAnswer(ctx.baseName, files) });
  const toStart = () => ctx.risk.tier > 0 && ctx.checks.own && ['none', 'lost'].includes(ownRun(ctx, deps).status);
  if (!pushed || toStart()) needCleanTree(deps);
  if (!pushed) deps.git(['push', '-q', '-u', 'origin', `refs/heads/${at.branch}:refs/heads/${at.branch}`]);
  ctx.pr = openOrUpdate(ctx, before, text, deps);
  ctx.url = `https://github.com/${ctx.repo}/pull/${ctx.pr}`;
  const view = await settledView(ctx, deps);
  if (view.state === 'MERGED') return clean(ctx, deps);
  if (view.mergeable !== 'CONFLICTING' && toStart()) {
    needFreeTree(ctx, deps);
    startChecks(ctx, deps);
  }
  if (pushed && opts['owner-said'] && verdictOf(ctx, deps).owner) recordOwner(ctx, ctx.head, opts['owner-said'], deps);
  let { answer } = await look(ctx, view, deps);
  if (NOT_YET.has(answer.state)) {
    const { reason, held } = askGate(ctx, deps);
    if (reason) return { ...answer, gate: reason };
    if (held) deps.gate.mergeLock.release(ctx.repo, held);
    ({ answer } = await look(ctx, view, deps));
  }
  return answer.state === READY ? merge(ctx, opts, deps) : answer;
}

// The states of a head whose checks have ended and that cannot merge: the gate says why too. The head is
// looked at again when the gate has no objection.
const NOT_YET = new Set(['checks-failed', 'checks-green', 'judged-fail']);

async function unmergedView(ctx, deps) {
  const view = await settledView(ctx, deps);
  if (view.state === 'MERGED') throw new Stop({ ...runLand('merged', 'the PR is merged: land cleans up'), ...factsOf(ctx) });
  return view;
}

async function waitFor({ pr, head }, deps) {
  const home = repoHere(deps);
  const seen = await unmergedView({ repo: home.repo, pr, head, url: `https://github.com/${home.repo}/pull/${pr}` }, deps);
  const ctx = { ...contextOf({ head }, home, seen.baseRefName, deps), pr, url: seen.url, required: true };
  const from = deps.now();
  for (;;) {
    const { checks, answer } = await patiently(async () => look(ctx, await unmergedView(ctx, deps), deps), from, deps);
    if (['none', 'lost'].includes(checks.status)) return { ...answer, ...runLand('checks-lost', 'no checks run on this head any more: land starts them again') };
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
const PASSING_FETCH_ERROR = /couldn't find remote ref|cannot lock ref/i;

// GitHub can list a ref a moment before it serves it (#634), the network can drop a fetch, and another lane's fetch in the same
// clone can hold the ref (#848): one fetch more, a moment later.
const fetchTwice = (git, hold) => (args, options) => {
  try { return git(args, options); } catch (e) {
    if (args[0] !== 'fetch' || !(PASSING_FETCH_ERROR.test(String(e?.message)) || unreachable(e))) throw e;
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

export function realDeps() {
  const capture = (program, timeout, env) => (args, { input } = {}) => {
    try { return execFileSync(program, args, { encoding: 'utf8', input: input ?? '', maxBuffer: 256 << 20, timeout, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } }); } catch (e) {
      throw Object.assign(e, { asked: `${program} ${args.slice(0, 2).join(' ')}` });
    }
  };
  const git = capture('git', 10 * 60 * 1000, { GIT_TERMINAL_PROMPT: '0' });
  return {
    git, judgedIn: tree => lastPacketIn(tree, git),
    gh: capture('gh', 60 * 1000, {}),
    readFile: file => attempt(() => fs.readFileSync(file, 'utf8')),
    judgeModel: (pr, repo) => modelOf(['judge', String(pr), '-R', repo], guardDeps, process.cwd()),
    gate: { ...guardDeps, mergeLock: mergeLock() },
    folder, stopPreview, leftovers: leftoverFolders(),
    machine: createHash('sha256').update(os.hostname()).digest('hex').slice(0, 8),
    runs: { start, stateOf, running: runningNow }, env: process.env, now: () => Date.now(), pause: sleep,
    hold: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  };
}

if (isMain(import.meta.url)) {
  const { answer, code } = await land(process.argv.slice(2), realDeps());
  process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
  process.exitCode = code;
}
