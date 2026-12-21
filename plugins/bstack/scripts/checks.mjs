#!/usr/bin/env node
// Runs the commands in .github/bstack-checks.txt and the comment ratchet of the PR diff from the repo
// root and, when the tree is the clean, pushed head of an open PR, posts the result as the commit status
// `bstack/checks` that the merge gate reads. On a head whose only commits since a full run are merges of
// the base branch that leave the PR diff unchanged, it runs .github/bstack-checks-fast.txt instead, when
// the repo has one, unless --full. A command that fails runs again with the base tip checked out, so
// the output tells a broken base (#421) from a failure the change caused. When the PR still shows an older
// head, it reads the PR again for a while and exits 2 if the head it checked never shows. Usage: checks.mjs [--pr <n>] [-R owner/repo] [--full]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoOfUrl } from './lib/pending.mjs';
import { policyLines, readBasePolicy } from './lib/base-policy.mjs';
import { CHECKS_CONTEXT, ghFirstLine as firstLine, headState, postBlocker } from './lib/checks-context.mjs';
import { commentRatchet } from './lib/ratchet.mjs';
import { BASELINE } from './comments.mjs';
import { isMain } from './lib/is-main.mjs';
import { FAST_CHECKS_FILE, fastDescription, fullCheckBasis, fullRunUrl } from './lib/fast-checks.mjs';
import { RISK_PATHS, tierZeroDocs } from './risk-tier.mjs';

export const CHECKS_FILE = '.github/bstack-checks.txt';
export const CONTEXT = CHECKS_CONTEXT;
const DESCRIPTION_MAX = 140;
const COMMENT_CHECK = `comment baseline ${BASELINE}`;
const PR_VARS = ['BSTACK_PR', 'BSTACK_PR_TITLE', 'BSTACK_HEAD_SHA', 'BSTACK_BASE_SHA'];
const USAGE = 'usage: checks.mjs [--pr <number>] [-R owner/repo] [--full]';
const HEAD_READS = 10;
const HEAD_READ_GAP_MS = 3000;

const short = sha => String(sha).slice(0, 7);
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Right after a push the API can still show the old PR head; nothing else stands in the way of posting.
const prLags = state => Boolean(state.pr) && state.head !== state.pr.headRefOid && !postBlocker({ ...state, head: state.pr.headRefOid });

export const commandsOf = text => text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));

const CARGO_LOCK = fileURLToPath(new URL('./cargo-lock.mjs', import.meta.url)).replace(/\\/g, '/');

export const underTargetLock = command => /^cargo\s/.test(command) ? `"${process.execPath}" "${CARGO_LOCK}" ${command}` : command;

function parseArgs(argv) {
  const opts = { pr: null, repo: null, full: false };
  const used = new Set();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--full') { opts.full = true; i--; continue; }
    if (used.has(flag)) throw new Error(`${flag} is repeated\n${USAGE}`);
    used.add(flag);
    if (flag === '--pr' && /^\d+$/.test(value ?? '')) opts.pr = value;
    else if (flag === '-R' && /^[\w.-]+\/[\w.-]+$/.test(value ?? '')) opts.repo = value;
    else throw new Error(USAGE);
  }
  return opts;
}

export function describe(results) {
  const failed = results.filter(r => r.status !== 0);
  const text = failed.length
    ? `${failed.length} of ${results.length} failed: ${failed[0].command}`
    : `${results.length} command${results.length === 1 ? '' : 's'} passed`;
  return text.slice(0, DESCRIPTION_MAX);
}

export function withBaseNote(description, { base, tip, failing, failed }) {
  const note = `; ${failing.length} of ${failed} fail${failing.length === 1 ? 's' : ''} on ${base} ${short(tip)} too`;
  return description.slice(0, DESCRIPTION_MAX - note.length) + note;
}

export function checks(argv, { git, gh, run, readFile, env, log, sleep = pause }) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { log(err.message); return 2; }

  let root;
  try { root = git(['rev-parse', '--show-toplevel']).trim(); } catch (err) { log(`not a git repository: ${firstLine(err)}`); return 2; }

  const listed = file => commandsOf(readFile(path.join(root, file)));
  let commands = [];
  let fastCommands = [];
  for (const [file, set] of [[CHECKS_FILE, list => { commands = list; }], [FAST_CHECKS_FILE, list => { fastCommands = list; }]]) {
    try { set(listed(file)); } catch (err) { if (err?.code !== 'ENOENT') { log(`cannot read ${file}: ${firstLine(err)}`); return 2; } }
  }
  const snapshot = () => headState(opts, { git, gh });

  const mergeBase = pr => { try { return git(['merge-base', 'HEAD', pr.baseRefOid || `origin/${pr.baseRefName}`]).trim(); } catch { return null; } };

  const before = snapshot();
  const baseline = baselineOf(before, git, gh);
  if (!commands.length && !baseline.present) {
    log(`no commands in ${CHECKS_FILE} and no ${BASELINE} on ${before.pr?.baseRefName ?? 'the base branch'}: add the file with the commands that gate a PR, one per line. A repo gated only by its workflows does not run checks.mjs.`);
    return 2;
  }
  const childEnv = { ...env };
  for (const name of PR_VARS) delete childEnv[name];
  if (before.pr) {
    childEnv.BSTACK_PR = String(before.pr.number);
    childEnv.BSTACK_PR_TITLE = before.pr.title;
    childEnv.BSTACK_HEAD_SHA = before.head;
    const base = mergeBase(before.pr);
    if (base) childEnv.BSTACK_BASE_SHA = base;
  }

  const fastOn = fastCommands.length && !opts.full && !postBlocker(before) ? fastBasis(before.pr, gh, log) : null;
  if (fastOn) commands = fastCommands;

  const results = [];
  for (const command of commands) {
    log(`$ ${command}`);
    const status = run(command, { cwd: root, env: childEnv });
    if (status !== 0) log(`FAILED (exit ${status}): ${command}`);
    results.push({ command, status });
  }
  if (baseline.present) {
    const comments = commentCheck(before, childEnv.BSTACK_BASE_SHA, baseline, git);
    if (comments.message) log(comments.message);
    if (comments.status !== null) results.push({ command: comments.command ?? COMMENT_CHECK, status: comments.status });
  }
  const passed = results.every(r => r.status === 0);
  const failedCommands = results.filter(r => r.status !== 0 && commands.includes(r.command)).map(r => r.command);
  const onBase = failedCommands.length && before.pr ? baseTipRun(before.pr, failedCommands, root, { git, run, readFile, env, log }) : null;
  let description = fastOn ? fastDescription(fastOn, describe(results)).slice(0, DESCRIPTION_MAX) : describe(results);
  if (onBase?.failing.length) description = withBaseNote(description, { ...onBase, failed: failedCommands.length });
  log(`${CONTEXT}: ${description}`);

  let after = snapshot();
  const waitSeconds = HEAD_READS * HEAD_READ_GAP_MS / 1000;
  if (after.head === before.head && prLags(after)) {
    log(`#${after.pr.number} shows ${short(after.pr.headRefOid)} as its head, not ${short(after.head)}: reading it again for up to ${waitSeconds} s`);
    for (let read = 0; read < HEAD_READS && prLags(after); read++) { sleep(HEAD_READ_GAP_MS); after = snapshot(); }
  }
  const moved = after.head !== before.head ? `the checks ran on ${short(before.head)}, and the head is ${short(after.head)} now` : null;
  if (!moved && prLags(after)) {
    log(`not posted: head differs from the PR head: ${short(after.head)} here, ${short(after.pr.headRefOid)} on #${after.pr.number} after ${waitSeconds} s. Push this commit, then run the checks again.`);
    return 2;
  }
  const reason = (prLags(before) ? null : postBlocker(before)) ?? moved ?? (after.dirty ? 'a check changed the tree' : postBlocker(after));
  if (reason) {
    log(`not posted: ${reason}`);
    return passed ? 0 : 1;
  }
  const state = passed ? 'success' : 'failure';
  const repo = repoOfUrl(after.pr.url);
  try {
    gh(['api', `repos/${repo}/statuses/${after.head}`, '-f', `state=${state}`, '-f', `context=${CONTEXT}`, '-f', `description=${description}`, ...(fastOn ? ['-f', `target_url=${fullRunUrl(repo, fastOn)}`] : [])]);
  } catch (err) {
    log(`could not post ${CONTEXT} on ${after.head}: ${String(err?.stderr || err?.message || err).trim()}`);
    return 2;
  }
  log(`posted: ${state} on ${repo}#${after.pr.number} at ${after.head}`);
  return passed ? 0 : 1;
}

// { base, tip, failing } after a run without the PR variables on the base tip, checked out in this clean
// tree so ignored files (installed deps, build output) stay; null when not compared.
function baseTipRun(pr, failed, root, { git, run, readFile, env, log }) {
  const base = pr.baseRefName;
  const ref = `origin/${base}`;
  try { git(['fetch', '-q', 'origin', base]); } catch (err) { log(`base tip: could not fetch ${base} (${firstLine(err)}), so ${ref} as this clone has it`); }
  let tip;
  try { tip = git(['rev-parse', '--verify', `${ref}^{commit}`]).trim(); } catch (err) { log(`base tip: not compared, ${ref} is missing (${firstLine(err)})`); return null; }
  if (git(['status', '--porcelain']).trim()) { log('base tip: not compared, the tree has changes'); return null; }
  let back;
  try { back = git(['symbolic-ref', '-q', '--short', 'HEAD']).trim(); } catch { back = git(['rev-parse', 'HEAD']).trim(); }
  log(`base tip: checking out ${base} ${short(tip)} here to run the failed commands again; if this stops half-way, git checkout ${back}`);
  try { git(['checkout', '-q', '--detach', tip]); } catch (err) { log(`base tip: not compared, cannot check out ${short(tip)} (${firstLine(err)})`); return null; }
  const baseEnv = { ...env };
  for (const name of PR_VARS) delete baseEnv[name];
  const failing = [];
  let onBaseList;
  try {
    onBaseList = new Set([CHECKS_FILE, FAST_CHECKS_FILE].flatMap(file => { try { return commandsOf(readFile(path.join(root, file))); } catch { return []; } }));
    for (const command of failed.filter(c => onBaseList.has(c))) {
      log(`$ ${command}  (on ${base} ${short(tip)})`);
      if (run(command, { cwd: root, env: baseEnv }) !== 0) failing.push(command);
    }
  } finally {
    try { git(['checkout', '-q', back]); } catch (err) { log(`base tip: could not go back to ${back} (${firstLine(err)}): a check changed tracked files on ${base}; look at git status, then git checkout ${back}`); }
  }
  for (const command of failed) {
    log(failing.includes(command) ? `BASE BROKEN: ${command} fails on ${base} ${tip} too, so the base broke it, not this change. Find or file the one broken-base issue; never fix it in this PR.`
      : onBaseList.has(command) ? `CHANGE: ${command} passes on ${base} ${tip}, so this change broke it.`
        : `CHANGE: ${command} is no check on ${base} ${tip}, so this change brought it and its failure.`);
  }
  return { base, tip, failing };
}

// The commit of the full run a fast run on the PR head builds on, or null: then the full list runs.
function fastBasis(pr, gh, log) {
  const repo = repoOfUrl(pr.url);
  try {
    const isDocs = tierZeroDocs(policyLines(readBasePolicy(gh, repo, pr.baseRefName, RISK_PATHS)));
    const basis = fullCheckBasis(args => gh(['api', ...args]), repo, pr, isDocs);
    if (basis.from) { log(`fast tier: only merges of ${pr.baseRefName} since the full run on ${short(basis.from)}, and the PR diff is the same, so ${FAST_CHECKS_FILE} runs`); return basis.from; }
    log(`full list: ${basis.refused}`);
  } catch (err) {
    log(`full list: bstack could not check for an earlier full run (${firstLine(err)})`);
  }
  return null;
}

function baselineOf({ pr }, git, gh) {
  let atHead = true;
  try { git(['cat-file', '-e', `HEAD:${BASELINE}`]); } catch { atHead = false; }
  const repo = pr && repoOfUrl(pr.url);
  if (!repo) return { present: atHead, text: null };
  try {
    const text = readBasePolicy(gh, repo, pr.baseRefName, BASELINE) || null;
    return { present: atHead || text !== null, text };
  } catch (err) {
    return { present: true, text: null, error: firstLine(err) };
  }
}

function commentCheck({ pr, prError, head }, base, baseline, git) {
  if (!pr) return { status: null, message: `${COMMENT_CHECK}: not run, it needs the PR's base (${prError}). Open the PR, then run the checks again.` };
  if (baseline.error) return { status: 1, command: 'base baseline unreadable', message: `${COMMENT_CHECK}: could not read it from ${pr.baseRefName} (${baseline.error}), so the check fails closed. Run the checks again once gh works.` };
  if (!base) return { status: 1, command: `base not fetched: git fetch origin ${pr.baseRefName}`, message: `${COMMENT_CHECK}: this clone lacks the base of #${pr.number}, so the check fails closed. Run git fetch origin ${pr.baseRefName}, then the checks again.` };
  const over = commentRatchet(base, head, git, baseline.text, head === pr.headRefOid ? 'PR head' : 'local head');
  return { status: over ? 1 : 0, message: over };
}

export function realDeps() {
  const capture = (cmd, args, { input, buffer } = {}) => execFileSync(cmd, args, {
    encoding: buffer ? undefined : 'utf8', input, maxBuffer: 256 << 20, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  return {
    git: (args, opts) => capture('git', args, opts),
    gh: args => capture('gh', args),
    run: (command, { cwd, env }) => spawnSync(underTargetLock(command), { shell: true, stdio: 'inherit', cwd, env }).status ?? 1,
    readFile: file => fs.readFileSync(file, 'utf8'),
    env: process.env,
    log: line => console.log(line),
    sleep: pause,
  };
}

function main() {
  process.exitCode = checks(process.argv.slice(2), realDeps());
}

if (isMain(import.meta.url)) main();
