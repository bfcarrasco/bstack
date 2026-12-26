#!/usr/bin/env node
// Runs the commands in .github/bstack-checks.txt from the repo
// root and, when the tree is the clean, pushed head of an open PR, posts the result as the commit status
// `bstack/checks` that the merge gate reads. When the PR still shows an older head, it reads the PR again for a while and
// exits 2 if the head it checked never shows. Usage: checks.mjs [--pr <n>] [-R owner/repo]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoOfUrl } from './lib/pending.mjs';
import { CHECKS_CONTEXT, ghFirstLine as firstLine, headState, postBlocker } from './lib/checks-context.mjs';
import { isMain } from './lib/is-main.mjs';

export const CHECKS_FILE = '.github/bstack-checks.txt';
export const CONTEXT = CHECKS_CONTEXT;
const DESCRIPTION_MAX = 140;
const PR_VARS = ['BSTACK_PR', 'BSTACK_PR_TITLE', 'BSTACK_HEAD_SHA', 'BSTACK_BASE_SHA'];
const USAGE = 'usage: checks.mjs [--pr <number>] [-R owner/repo]';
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
  const opts = { pr: null, repo: null };
  const used = new Set();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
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

export function checks(argv, { git, gh, run, readFile, env, log, sleep = pause }) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { log(err.message); return 2; }

  let root;
  try { root = git(['rev-parse', '--show-toplevel']).trim(); } catch (err) { log(`not a git repository: ${firstLine(err)}`); return 2; }

  let commands = [];
  try { commands = commandsOf(readFile(path.join(root, CHECKS_FILE))); } catch (err) { if (err?.code !== 'ENOENT') { log(`cannot read ${CHECKS_FILE}: ${firstLine(err)}`); return 2; } }
  const snapshot = () => headState(opts, { git, gh });

  const mergeBase = pr => { try { return git(['merge-base', 'HEAD', pr.baseRefOid || `origin/${pr.baseRefName}`]).trim(); } catch { return null; } };

  const before = snapshot();
  if (!commands.length) {
    log(`no commands in ${CHECKS_FILE}: add the file with the commands that gate a PR, one per line. A repo gated only by its workflows does not run checks.mjs.`);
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

  const results = [];
  for (const command of commands) {
    log(`$ ${command}`);
    const status = run(command, { cwd: root, env: childEnv });
    if (status !== 0) log(`FAILED (exit ${status}): ${command}`);
    results.push({ command, status });
  }
  const passed = results.every(r => r.status === 0);
  const description = describe(results);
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
    gh(['api', `repos/${repo}/statuses/${after.head}`, '-f', `state=${state}`, '-f', `context=${CONTEXT}`, '-f', `description=${description}`]);
  } catch (err) {
    log(`could not post ${CONTEXT} on ${after.head}: ${String(err?.stderr || err?.message || err).trim()}`);
    return 2;
  }
  log(`posted: ${state} on ${repo}#${after.pr.number} at ${after.head}`);
  return passed ? 0 : 1;
}

export function realDeps() {
  const capture = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    git: args => capture('git', args),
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
