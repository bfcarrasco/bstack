// How land merges one head through the merge gate. Whether a head may merge is the gate's decision alone.
import { mergeCheck } from './merge-gate.mjs';
import { firstLine, transient } from './pending.mjs';

const WAIT_MS = 60 * 60 * 1000;
const GITHUB_POLL_MS = 30 * 1000;
const SETTLE_MS = 2000;
const SETTLE_TRIES = 5;
const LOCK_POLL_MS = 5 * 1000;
const LOCK_WAIT_MS = 60 * 1000;
const NO_NETWORK = /Could not resolve host|unable to access(?!.*returned error: 4)|Could not read from remote repository|Connection (?:closed|timed out)|early EOF|remote end hung up/i;
// GitHub can refuse a merge for a status the gate posted moments before, until it has counted that status (#519).
export const UNCOUNTED_STATUS = /base branch policy prohibits the merge/i;
const STATUS_COUNTED_MS = 10 * 1000;
const RECOUNT_MS = 5 * 1000;
const STATUS_POST = /^repos\/[^/]+\/[^/]+\/statuses\//;

export const unreachable = e => transient(e) || NO_NETWORK.test(String(e?.message ?? e));

export async function settled(read, done, { pause }) {
  let seen = await read();
  for (let i = 1; i < SETTLE_TRIES && !done(seen); i++) {
    await pause(SETTLE_MS);
    seen = await read();
  }
  return seen;
}

// A wait outlives a GitHub that is away for a while. An error that carries an answer is land's own.
export async function patiently(read, from, { now, pause }) {
  for (;;) {
    try { return await read(); } catch (e) {
      if (e.answer || !unreachable(e) || now() - from > WAIT_MS) throw e;
      await pause(GITHUB_POLL_MS);
    }
  }
}

// The merge gate as the guard asks it for a hand-written merge of this head by this session: why it refuses, or the lock it
// took for the merge. `busy` is the merge that holds the repo; `posted` is when the gate last posted a commit status.
export function askGate({ repo, pr, head }, { gate, now }) {
  let lock = {};
  let posted = null;
  const mergeLock = { ...gate.mergeLock, take: (...args) => (lock = gate.mergeLock.take(...args)) };
  const gh = (cwd, args, ...rest) => {
    const out = gate.gh(cwd, args, ...rest);
    if (args[0] === 'api' && STATUS_POST.test(args[1] ?? '')) posted = now();
    return out;
  };
  const postStatus = (...args) => {
    const out = gate.postStatus(...args);
    posted = now();
    return out;
  };
  const reason = mergeCheck({ pr, repo, expectedHead: head, cwd: process.cwd() }, { ...gate, mergeLock, gh, postStatus });
  return { reason, busy: lock.busy, held: reason ? null : lock.held, posted };
}

export async function askGateInTurn(at, deps) {
  const from = deps.now();
  for (;;) {
    const asked = askGate(at, deps);
    if (!asked.busy || deps.now() - from >= LOCK_WAIT_MS) return asked;
    await deps.pause(LOCK_POLL_MS);
  }
}

// Null, or why GitHub refused. Without an answer the merge may still happen, so the lock then stays until its PR has ended.
export function squash({ repo, pr, head }, held, { gh, gate, now, hold }, posted = null) {
  const merge = () => {
    try { gh(['pr', 'merge', String(pr), '-R', repo, '--squash', '--match-head-commit', head]); } catch (e) {
      if (unreachable(e)) throw e;
      return firstLine(e);
    }
    return null;
  };
  let refused = merge();
  if (UNCOUNTED_STATUS.test(refused ?? '') && posted !== null && now() - posted <= STATUS_COUNTED_MS) {
    hold(RECOUNT_MS);
    refused = merge();
  }
  gate.mergeLock.release(repo, held);
  return refused;
}
