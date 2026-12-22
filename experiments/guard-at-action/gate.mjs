#!/usr/bin/env node
// Decides at the action: exit 0 lets it run, anything else stops it.
//   gate.mjs gh|git|cargo <finished arguments>   a merge that may run prints the lock it holds
//   gate.mjs pre-push <remote> <url>             git's pre-push hook, the refs on stdin
//   gate.mjs release <lock>
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { actionRule, realDeps } from '../../plugins/bstack/scripts/guard.mjs';
import { parseGit } from '../../plugins/bstack/scripts/lib/shell.mjs';

const [mode, ...args] = process.argv.slice(2);
const cwd = process.cwd();
const NONE = /^0+$/;
const DEFAULT_BRANCH = /^refs\/heads\/(main|master)$/;
const LOCAL_PATH = /^([a-z]:)?[\\/.]/i;

const standIn = process.env.BSTACK_TEST_GH_JS;
const gh = standIn
  ? (at, words, input) => execFileSync(process.execPath, [standIn, ...words], { cwd: at, encoding: 'utf8', input: input ?? '', stdio: ['pipe', 'pipe', 'pipe'] })
  : realDeps.gh;

let held = '';
const mergeLock = {
  ...realDeps.mergeLock,
  take(repo, ...merge) {
    const lock = realDeps.mergeLock.take(repo, ...merge);
    if (lock.held) held = JSON.stringify({ repo, token: lock.held.token });
    return lock;
  },
};
const deps = { ...realDeps, gh, mergeLock };

const git = (...words) => spawnSync('git', words, { encoding: 'utf8' });

function gitRule() {
  const { sub, rest } = parseGit(args);
  if (sub !== 'push') return actionRule({ program: 'git', args, cwd }, deps);
  if (rest.includes('--no-verify')) return 'Do not skip git hooks (--no-verify). The pre-push hook is what checks this push.';
  const globals = args.slice(0, args.length - rest.length - 1);
  const hooks = git(...globals, 'hook', 'list', 'pre-push');
  if (hooks.status === 0 && /^bstack$/m.test(hooks.stdout)) return null;
  return `The pre-push check of this session is not active (git hook list pre-push: ${JSON.stringify((hooks.stdout + hooks.stderr).trim())}), so nothing would check this push. It needs git 2.54 or newer and the session's GIT_CONFIG_* variables.`;
}

function pushRule([, url]) {
  if (LOCAL_PATH.test(url)) return null;
  for (const line of fs.readFileSync(0, 'utf8').split('\n').filter(Boolean)) {
    const [, local, ref, remote] = line.split(' ');
    if (DEFAULT_BRANCH.test(ref)) return `Direct push to ${ref} is blocked. Push a branch and open a PR.`;
    const rewrites = !NONE.test(remote) && !NONE.test(local) && git('merge-base', '--is-ancestor', remote, local).status !== 0;
    if (rewrites && !process.env.BSTACK_LEASE) return `This push drops commits from ${ref} on the remote. If you must rewrite your own unshared branch, use --force-with-lease; on a shared branch, merge instead.`;
  }
  return null;
}

function reason() {
  if (mode === 'pre-push') return pushRule(args);
  if (process.env.BSTACK_OWN_SCRIPT) return null;
  if (mode === 'git') return gitRule();
  const stdin = process.env.BSTACK_STDIN ? fs.readFileSync(0, 'utf8') : '';
  return actionRule({ program: mode, args, cwd, stdin }, deps);
}

if (mode === 'release') {
  const { repo, token } = JSON.parse(args[0]);
  mergeLock.release(repo, { token });
} else {
  const why = reason();
  if (why) {
    process.stderr.write(`bstack gate: ${why}\n`);
    process.exit(2);
  }
  if (mode === 'gh') process.stdout.write(held);
}
