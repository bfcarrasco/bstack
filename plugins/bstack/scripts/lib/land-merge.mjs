// How land merges: one head through the merge gate, or the members of a green merge train in order, each read back on the
// base branch (docs/adr/0002). Whether a head may merge is the gate's decision alone.
import { ensureLabels } from '../tracker.mjs';
import { mergeCheck } from './merge-gate.mjs';
import { firstLine, transient } from './pending.mjs';
import { remoteRef, takeMarksOff } from './train.mjs';

const WAIT_MS = 60 * 60 * 1000;
const GITHUB_POLL_MS = 30 * 1000;
const SETTLE_MS = 2000;
const SETTLE_TRIES = 5;
const LOCK_POLL_MS = 5 * 1000;
const LOCK_WAIT_MS = 60 * 1000;
const NO_NETWORK = /Could not resolve host|unable to access(?!.*returned error: 4)|Could not read from remote repository|Connection (?:closed|timed out)|early EOF|remote end hung up/i;
// GitHub works out anew whether a PR can merge each time its base moves, and refuses a merge meanwhile.
const NOT_SETTLED = /Base branch was modified|is not mergeable|try the merge again/i;
// GitHub can refuse a merge for a status the gate posted moments before, until it has counted that status (#519).
const UNCOUNTED_STATUS = /base branch policy prohibits the merge/i;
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

// Null when the merge was sent or the PR had ended already, else why not. Whether it merged is for GitHub to say.
async function send(at, deps) {
  for (let i = 1; ; i++) {
    const { reason, held } = await askGateInTurn(at, deps);
    if (reason || !held) return reason;
    let refused;
    try { refused = squash(at, held, deps); } catch (e) { return `GitHub did not answer the merge: ${firstLine(e)}`; }
    if (i === SETTLE_TRIES || !NOT_SETTLED.test(refused ?? '')) return refused;
    await deps.pause(SETTLE_MS);
  }
}

function baseNow(git, base) {
  const ref = `refs/heads/${base}`;
  const tip = remoteRef(git, ref);
  git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', 'origin', ref]);
  return { tip, tree: git(['rev-parse', `${tip}^{tree}`]).trim() };
}

// Merges the members of a green record in order while the train holds its claim, and reads the base back after each. Returns
// { merged: [{ pr, commit }] } with, when it ended early, `stopped`: { pr, reason } for a member that did not merge, or
// `differs`: { pr, tip, tree, expected } for a base that is not what the train checked.
export async function mergeMembers({ repo, base }, record, claim, deps) {
  const { gh, git, pause } = deps;
  const read = what => patiently(async () => what(), deps.now(), deps);
  const merged = [];
  let { tip } = record.base;
  for (const { pr, head, after } of record.members) {
    const stopped = reason => ({ merged, stopped: { pr, reason } });
    await pause(0);
    if (deps.stopping?.()) return stopped('this run was stopped');
    if (await read(() => remoteRef(git, claim.ref)) !== claim.held) return stopped('another train took the claim over');
    const refused = await send({ repo, pr, head }, deps);
    const view = await settled(() => read(() => JSON.parse(gh(['pr', 'view', String(pr), '-R', repo, '--json', 'state,headRefOid']))), ({ state }) => refused || state !== 'OPEN', deps);
    if (view.state !== 'MERGED') {
      if (view.state === 'OPEN' && view.headRefOid === head) takeMarksOff(gh, repo, [{ pr }]);
      return stopped(refused ?? `the merge was sent and GitHub shows the PR as ${view.state.toLowerCase()}`);
    }
    const landed = await settled(() => read(() => baseNow(git, base)), now => now.tip !== tip, deps);
    merged.push({ pr, commit: landed.tip });
    if (landed.tree !== after) return { merged, differs: { pr, ...landed, expected: after } };
    tip = landed.tip;
  }
  return { merged };
}

const issueBody = ({ base, tip, tree, pr, expected }, failures) => [
  `\`${base}\` fails its checks at ${tip}.`, '',
  `A merge train merged #${pr}, and \`${base}\` then had the tree ${tree} instead of ${expected}, the one the train had checked. So the checks ran on \`${base}\` itself.`, '',
  ...failures.flatMap(({ command, lines }) => [`Failed: \`${command}\``, '', '````', ...lines, '````', '']),
].join('\n');

// The open broken-base issue that names the failed command, or a new one: { url, filed }.
export function brokenBaseIssue(gh, at, failures) {
  const { repo, base, tip } = at;
  const [{ command }] = failures;
  const open = JSON.parse(gh(['issue', 'list', '-R', repo, '--state', 'open', '--label', 'broken-base', '--limit', '100', '--json', 'url,body']));
  const known = open.find(issue => String(issue.body).includes(command));
  if (known) return { url: known.url, filed: false };
  ensureLabels(gh, repo);
  const url = gh(['issue', 'create', '-R', repo, '--title', `${base} fails its checks at ${tip.slice(0, 7)}: ${command}`.slice(0, 200), '--body', issueBody(at, failures), '--label', 'broken-base', '--label', 'bug']);
  return { url: url.trim(), filed: true };
}
