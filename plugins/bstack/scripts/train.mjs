#!/usr/bin/env node
// Merges the PRs handed to the train onto the tip of their base branch in one candidate, runs the repo's fast
// tier once on it (.github/bstack-checks-fast.txt, or .github/bstack-checks.txt without it) and records the
// result on every member's head. It merges nothing itself: land.mjs runs a train and merges its members on the record.
//   hand-over <pr>... [-R owner/repo]           marks PRs ready for the train (the label `merge-train`)
//   ready [--base <branch>] [-R owner/repo]     the members of the next train, in order, and who is left out and why
//   run [--base <branch>]                       one train, from a clone whose origin is the repo
// Prints JSON on stdout; the commands' own output goes to stderr. Exit 0: green, or no PR ready. Exit 1: red. Exit 2:
// another train holds the base branch, or GitHub did not take all of the result. A red train takes the mark off its members.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CHECKS_FILE, commandsOf, describe, underTargetLock } from './checks.mjs';
import { machineId } from './friction-share.mjs';
import { withoutMachinePaths } from './verdict.mjs';
import { FAST_CHECKS_FILE } from './lib/fast-checks.mjs';
import { isMain } from './lib/is-main.mjs';
import { brokenBaseIssue } from './lib/land-merge.mjs';
import { askingSessions } from './lib/merge-gate.mjs';
import { buildCandidate, claimTrain, decisiveLines, fetchHeads, handOver, handedOver, postStatuses, pushRecord, readyMembers, releaseTrain, takeMarksOff } from './lib/train.mjs';
import { sessionKey } from './lib/verdicts.mjs';

const USAGE = 'usage: train.mjs hand-over <pr>... [-R owner/repo] | ready [--base <branch>] [-R owner/repo] | run [--base <branch>]';
const WORKTREES = path.join(os.homedir(), '.claude', 'bstack', 'trains');
const LEFTOVER_MS = 24 * 60 * 60 * 1000;
const PR_VARS = ['BSTACK_PR', 'BSTACK_PR_TITLE', 'BSTACK_HEAD_SHA', 'BSTACK_BASE_SHA'];

export function parseArgs([command, ...rest]) {
  const opts = { command, prs: [], base: null, repo: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (command === 'hand-over' && /^[1-9]\d*$/.test(a)) opts.prs.push(Number(a));
    else if (a === '--base' && command !== 'hand-over' && rest[i + 1] && !rest[i + 1].startsWith('-')) opts.base = rest[++i];
    else if (a === '-R' && command !== 'run' && /^[\w.-]+\/[\w.-]+$/.test(rest[i + 1] ?? '')) opts.repo = rest[++i];
    else throw new Error(USAGE);
  }
  if (!['hand-over', 'ready', 'run'].includes(command) || (command === 'hand-over' && !opts.prs.length)) throw new Error(USAGE);
  return opts;
}

function repoInfo(gh, named) {
  const { nameWithOwner, defaultBranchRef } = JSON.parse(gh(['repo', 'view', ...(named ? [named] : []), '--json', 'nameWithOwner,defaultBranchRef']));
  return { repo: nameWithOwner, branch: defaultBranchRef.name };
}

const FAST_FIRST = [['fast', FAST_CHECKS_FILE], ['full', CHECKS_FILE]];
const FULL_FIRST = [...FAST_FIRST].reverse();

function commandList(dir, lists) {
  for (const [tier, file] of lists) {
    let commands = [];
    try { commands = commandsOf(fs.readFileSync(path.join(dir, file), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (commands.length) return { tier, commands };
  }
  throw new Error(`the candidate has no commands in ${FAST_CHECKS_FILE} or ${CHECKS_FILE}, so a train cannot check it`);
}

// Every command, also after one fails, as checks.mjs does. A command that changes the tree fails: the next one
// would check something else than the candidate.
async function runChecks(dir, lists, { git, run, env }) {
  const { tier, commands } = commandList(dir, lists);
  const childEnv = { ...env };
  for (const name of PR_VARS) delete childEnv[name];
  const results = [];
  for (const command of commands) {
    const { status, output } = await run(command, { cwd: dir, env: childEnv });
    const changed = git(['-C', dir, 'status', '--porcelain']).trim();
    const lines = [...(status ? decisiveLines(output) : []), ...(changed ? ['it changed the tree:', ...changed.split('\n').slice(0, 5)] : [])];
    results.push({ command, status: status || (changed ? 1 : 0), lines: lines.map(l => withoutMachinePaths(l)) });
    if (changed) break;
  }
  return { tier, results };
}

// Worktrees of trains that were killed; a train never runs this long.
function sweep(worktrees, git, now) {
  if (!fs.existsSync(worktrees)) return;
  for (const name of fs.readdirSync(worktrees)) {
    const dir = path.join(worktrees, name);
    if (now - fs.statSync(dir).mtimeMs > LEFTOVER_MS) fs.rmSync(dir, { recursive: true, force: true });
  }
  git(['worktree', 'prune']);
}

async function checkCommit(commit, lists, token, { git, run, env, worktrees, now, log }) {
  sweep(worktrees, git, now());
  const dir = path.join(worktrees, token);
  fs.mkdirSync(worktrees, { recursive: true });
  try {
    git(['worktree', 'add', '-q', '--detach', dir, commit]);
    return await runChecks(dir, lists, { git, run, env });
  } finally {
    try { git(['worktree', 'remove', '--force', dir]); } catch (e) { log(`could not remove the worktree ${dir}: ${String(e.stderr || e.message).trim()}`); }
  }
}

const failuresIn = results => results.filter(r => r.status).map(({ command, lines }) => ({ command, lines }));

const moved = (gh, repo, base, members) => {
  const now = new Map(handedOver(gh, repo, base).map(m => [m.pr, m.head]));
  return members.filter(m => now.get(m.pr) !== m.head).map(m => m.pr);
};

async function trainUnder(claim, { repo, base, token }, deps) {
  const { gh, git } = deps;
  const read = readyMembers(gh, repo, base);
  if (!read.members.length) return { state: 'empty', members: [], leftOut: read.leftOut };
  const fetched = fetchHeads(git, base, read.members);
  const candidate = buildCandidate(git, fetched.tip, fetched.members);
  const leftOut = [...read.leftOut, ...fetched.leftOut, ...candidate.leftOut];
  if (!candidate.members.length) return { state: 'empty', members: [], leftOut };
  const { tier, results } = await checkCommit(candidate.commit, FAST_FIRST, token, deps);
  const failures = failuresIn(results);
  const record = {
    version: 1, state: failures.length ? 'red' : 'green', tier, base: { branch: base, tip: candidate.tip, tree: candidate.tree },
    members: candidate.members, leftOut, commands: results.map(r => r.command), ...(failures.length ? { failures } : {}),
  };
  const commit = pushRecord(git, base, claim, record);
  const unposted = postStatuses(gh, repo, record, commit, describe(results));
  const stillMarked = failures.length ? takeMarksOff(gh, repo, record.members) : [];
  const gone = failures.length ? [] : moved(gh, repo, base, record.members);
  return { ...record, record: commit, ...(gone.length ? { moved: gone } : {}), ...(unposted.length ? { unposted } : {}), ...(stillMarked.length ? { stillMarked } : {}) };
}

// The base had another tree after a merge than the train had checked, so nothing has checked what is there now.
async function checkBase({ repo, base, token, differs }, deps) {
  const { results } = await checkCommit(differs.tip, FULL_FIRST, token, deps);
  const failures = failuresIn(results);
  return { tip: differs.tip, failures, ...(failures.length ? { issue: brokenBaseIssue(deps.gh, { repo, base, ...differs }, failures) } : {}) };
}

// One train for a base branch: what it recorded, or { state: 'busy', holder } when another one has the branch.
// deps.merge, when given, merges the members of a green record while the train holds its claim.
export async function runTrain(deps, { base: named } = {}) {
  const { gh, git, env, now } = deps;
  const { repo, branch } = repoInfo(gh);
  const base = named ?? branch;
  const token = randomUUID();
  const session = sessionKey(env.T3CODE_THREAD_ID || env.CLAUDE_CODE_SESSION_ID);
  const claim = claimTrain(git, base, { machine: deps.machine, ...(session ? { session } : {}), token }, now());
  if (claim.busy) return { state: 'busy', repo, base, holder: claim.busy };
  if (claim.tookOver) deps.log(`took over the claim of machine ${claim.tookOver.machine ?? 'unknown'}, older than its limit`);
  let result;
  try {
    result = await trainUnder(claim, { repo, base, token }, deps);
    if (result.state === 'green' && deps.merge) Object.assign(result, await deps.merge({ repo, base }, result, claim));
  } finally {
    try { if (!releaseTrain(git, claim)) deps.log('another train took the claim over'); }
    catch (e) { deps.log(`could not free ${claim.ref}: ${String(e.stderr || e.message).trim()}; it can be taken over after its limit`); }
  }
  return { repo, ...result, ...(result.differs ? { baseChecks: await checkBase({ repo, base, token, differs: result.differs }, deps) } : {}) };
}

const OUTPUT_KEPT = 4 << 20;

// A shell of its own process group, so that stopping it stops what it started.
export function shellRunner(env = process.env) {
  let child = null;
  let stopped = null;
  const stop = signal => {
    stopped = signal;
    if (!child?.pid) return;
    if (process.platform === 'win32') { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', env }); return; }
    try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  };
  const run = (command, { cwd, env: childEnv }) => new Promise((resolve, reject) => {
    process.stderr.write(`$ ${command}\n`);
    child = spawn(underTargetLock(command), { shell: true, cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let output = '';
    const take = chunk => { process.stderr.write(chunk); output = (output + chunk).slice(-OUTPUT_KEPT); };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', take);
    child.on('error', reject);
    child.on('close', code => (stopped ? reject(new Error(`stopped by ${stopped}`)) : resolve({ status: code ?? 1, output })));
  });
  return { run, stop, stopped: () => Boolean(stopped) };
}

export function realDeps() {
  const capture = (cmd, args, { input, env } = {}) => execFileSync(cmd, args, {
    encoding: 'utf8', input: input ?? '', maxBuffer: 256 << 20, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
  });
  return {
    gh: args => capture('gh', args), git: (args, opts) => capture('git', args, opts), env: process.env, now: () => Date.now(),
    machine: machineId(), worktrees: WORKTREES, log: line => process.stderr.write(`train: ${line}\n`),
  };
}

// GitHub keeps the time of a mark in whole seconds, and that time is the order of the train.
export async function handOverAll(gh, repo, prs, { sessions = [], pause = () => sleep(1100) } = {}) {
  const handed = [];
  for (const pr of prs) {
    if (handed.length) await pause();
    handed.push(handOver(gh, repo, pr, { sessions, again: true }));
  }
  return handed;
}

const EXIT = { green: 0, empty: 0, red: 1, busy: 2 };

async function main(argv) {
  const opts = parseArgs(argv);
  const deps = realDeps();
  if (opts.command === 'run') {
    const shell = shellRunner();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => shell.stop(signal));
    const result = await runTrain({ ...deps, run: shell.run }, opts);
    return [result, result.unposted || result.stillMarked ? 2 : EXIT[result.state]];
  }
  const { repo, branch } = repoInfo(deps.gh, opts.repo);
  if (opts.command === 'hand-over') return [{ repo, handedOver: await handOverAll(deps.gh, repo, opts.prs, { sessions: askingSessions(null, deps) }) }, 0];
  return [{ repo, base: opts.base ?? branch, ...readyMembers(deps.gh, repo, opts.base ?? branch) }, 0];
}

if (isMain(import.meta.url)) {
  try {
    const [result, code] = await main(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = code;
  } catch (e) {
    process.stderr.write(`train: ${String(e.stderr || e.message || e).trim()}\n`);
    process.exitCode = 2;
  }
}
