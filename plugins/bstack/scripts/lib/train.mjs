// A merge train (#599): the ready PRs of a base branch, squashed in order onto its tip in one candidate
// that is checked once. What the train leaves on GitHub is a claim ref (one train per base branch, on all
// machines), a record ref whose newest commit holds the last result as JSON, and the status `bstack/train`
// on the head of every member, which links its record commit. The merge gate reads the record (docs/adr/0002).
import { PLAIN_BRANCH } from './carry.mjs';
import { TRAIN_CONTEXT } from './checks-context.mjs';
import { carrier, ciState, judgedResults, openBlocking, prRisk, recordRef } from './merge-gate.mjs';
import { commentsBy, postingAccount, shaOf, timeOf } from './verdicts.mjs';

export const TRAIN_LABEL = 'merge-train';
// Longer than a check run may take: a train that still runs after it can lose its claim, and then records nothing.
export const CLAIM_LIMIT_MS = 60 * 60 * 1000;

const DESCRIPTION_MAX = 140;
const PR_FIELDS = 'number,url,title,headRefOid,baseRefName,state,isDraft,statusCheckRollup,comments,labels';
const MARKED_QUERY = `query($owner:String!,$name:String!,$base:String!,$label:String!,$endCursor:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,baseRefName:$base,labels:[$label],first:50,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{number headRefOid timelineItems(itemTypes:[LABELED_EVENT],last:100){nodes{...on LabeledEvent{createdAt label{name}}}}}}}}`;

export const claimRef = base => `refs/bstack/train/${encodeURIComponent(base)}`;

// Whether one of these sessions judged the PR. The gate refuses its merge to that session only, so a train of another lane
// would merge it: such a PR is not handed over.
export const judgedByOneOf = (sessions, pr, repo, gh) => sessions.length > 0 && judgedResults(pr, repo, gh).some(r => shaOf('verdict', r.body) && sessions.includes(r.author?.session));

// again: a new mark for a PR that carries one, so that it dates from now.
export function handOver(gh, repo, number, { sessions = [], again = false } = {}) {
  const pr = JSON.parse(gh(['pr', 'view', String(number), '-R', repo, '--json', 'number,url,state,headRefOid,baseRefName']));
  if (pr.state !== 'OPEN') throw new Error(`#${number} is ${String(pr.state).toLowerCase()}, so it cannot be handed to the train`);
  if (judgedByOneOf(sessions, pr, repo, gh)) throw new Error(`#${number} was judged from this session, so it cannot be handed to the train: start bstack:judge as a fresh session`);
  if (again) takeMarksOff(gh, repo, [{ pr: pr.number }]);
  gh(['api', '-X', 'POST', `repos/${repo}/issues/${pr.number}/labels`, '-f', `labels[]=${TRAIN_LABEL}`]);
  return { pr: pr.number, head: pr.headRefOid, base: pr.baseRefName };
}

// The open PRs into base that carry the mark, as { pr, head, at }, first handed over first.
export function handedOver(gh, repo, base) {
  const [owner, name] = repo.split('/');
  const out = gh(['api', 'graphql', '--paginate', '--jq', '.data.repository.pullRequests.nodes[] | tojson', '-f', `query=${MARKED_QUERY}`,
    '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `base=${base}`, '-f', `label=${TRAIN_LABEL}`]);
  return String(out).split('\n').filter(Boolean).map(line => JSON.parse(line)).map(node => ({
    pr: node.number,
    head: node.headRefOid,
    at: node.timelineItems.nodes.filter(e => e.label?.name === TRAIN_LABEL).at(-1)?.createdAt ?? '',
  })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.pr - b.pr);
}

// Why a PR cannot be a member yet, or null: its head needs green checks and a passing verdict, its own or
// one the merge gate carries to it, with no blocking result still open. Land asks whether a revert undoes a tier 2 change
// before it hands the PR over, so one that was judged after that has changed since, and its lane has to hand it over again.
function notReady(pr, at, repo, deps) {
  if (pr.isDraft) return 'it is a draft';
  if (!PLAIN_BRANCH.test(pr.baseRefName)) return `the base branch name ${JSON.stringify(pr.baseRefName)} cannot go into a GitHub API path as it is`;
  const ci = ciState(pr.statusCheckRollup);
  if (!ci.ok) return `its checks are not green: ${ci.detail}`;
  const { refused, risk, extraPaths, exposure } = prRisk(pr, repo, null, deps);
  if (refused) return refused;
  if (risk.tier === 0) return null;
  const gh = args => deps.gh(null, args);
  pr.comments = commentsBy(postingAccount(gh), pr.comments);
  pr.results = judgedResults(pr, repo, gh);
  const context = { cwd: null, deps, repo, extraPaths, exposure };
  const verdict = carrier(pr, risk, context)('verdict');
  if (!/^PASS/.test(verdict.result?.result ?? '')) return verdict.result ? `its verdict is ${verdict.result.result}` : `its head has no verdict${verdict.note ? `:${verdict.note}` : ''}`;
  const judgedAt = Math.max(...pr.results.filter(r => shaOf('verdict', r.body) === verdict.from).map(timeOf));
  if (risk.tier === 2 && !(Date.parse(at) >= judgedAt)) return 'it is a tier 2 change judged after it was handed over, so its lane has to hand it over again';
  const open = openBlocking(pr, context);
  return open ? `the ${open.label} on ${open.on.slice(0, 7)} is still open` : null;
}

// { members, leftOut } of the PRs handed over, both in that order.
export function readyMembers(gh, repo, base) {
  const deps = { gh: (_cwd, args) => gh(args) };
  const members = [];
  const leftOut = [];
  for (const { pr: number, at } of handedOver(gh, repo, base)) {
    const pr = JSON.parse(gh(['pr', 'view', String(number), '-R', repo, '--json', PR_FIELDS]));
    const entry = { pr: number, head: pr.headRefOid };
    const reason = notReady(pr, at, repo, deps);
    if (reason) leftOut.push({ ...entry, reason });
    else members.push({ ...entry, title: pr.title });
  }
  return { members, leftOut };
}

const IDENTITY = Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap(who => [[`GIT_${who}_NAME`, 'bstack train'], [`GIT_${who}_EMAIL`, 'bstack-train@localhost']]));
const gitError = e => String(e?.stderr || e?.message || e).trim().split('\n')[0];
const emptyTree = git => git(['mktree'], { input: '' }).trim();
export const commitOf = (git, tree, parent, message) => git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-F', '-'], { input: message, env: IDENTITY }).trim();
const jsonCommit = (git, value, parent) => commitOf(git, emptyTree(git), parent, `${JSON.stringify(value, null, 1)}\n`);

// Fetches the base and each PR head; a PR whose head on the remote is not the one that was read is left out.
export function fetchHeads(git, base, members) {
  const baseRef = `refs/heads/${base}`;
  const headRef = m => `refs/pull/${m.pr}/head`;
  const listed = new Map(git(['ls-remote', 'origin', baseRef, ...members.map(headRef)]).split('\n').filter(Boolean).map(line => line.split('\t').reverse()));
  const tip = listed.get(baseRef);
  if (!tip) throw new Error(`origin has no branch ${base}`);
  const onRemote = m => listed.get(headRef(m)) === m.head;
  const present = members.filter(onRemote);
  git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', 'origin', baseRef, ...present.map(headRef)]);
  return { tip, members: present, leftOut: members.filter(m => !onRemote(m)).map(m => ({ pr: m.pr, head: m.head, reason: 'its head moved since its checks and verdict were read' })) };
}

// Squashes each member onto the ones before it, as GitHub's squash merge does. Each squash has one parent, so
// the merge base of the next member stays the one it has with the base branch. A member that conflicts is
// left out, also one that changes a file an earlier member renames: GitHub does not follow renames when it
// merges, so -Xno-renames. Returns { tip, tree, commit, members: [{ pr, head, before, after }], leftOut }: before is the tree the
// base must have before the member merges, after the tree it has then.
export function buildCandidate(git, tip, members) {
  const treeOf = commit => git(['rev-parse', `${commit}^{tree}`]).trim();
  const candidate = { tip, tree: treeOf(tip), commit: tip, members: [], leftOut: [] };
  let before = candidate.tree;
  for (const { pr, head, title } of members) {
    let merged;
    try { merged = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-Xno-renames', candidate.commit, head]).trim(); }
    catch (e) {
      const files = e.status === 1 ? [...new Set(String(e.stdout).trim().split('\n').slice(1))] : [];
      candidate.leftOut.push({ pr, head, reason: files.length ? `it conflicts in ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}` : `git could not merge it: ${gitError(e)}` });
      continue;
    }
    candidate.commit = commitOf(git, merged, candidate.commit, `${title} (#${pr})\n`);
    candidate.members.push({ pr, head, before, after: merged });
    before = merged;
  }
  return candidate;
}

const leased = (ref, was, now) => [`--force-with-lease=${ref}:${was ?? ''}`, `${now ?? ''}:${ref}`];

// Every ref moves in one push or none does, and none does when one is not where its change expects it.
// --no-verify: a pre-push hook of the repo is for its branches, and these refs hold no code.
function moveRefs(git, changes) {
  const parts = changes.map(({ ref, was, now }) => leased(ref, was, now));
  git(['push', '-q', '--no-verify', '--atomic', ...parts.map(p => p[0]), 'origin', ...parts.map(p => p[1])]);
}

export const remoteRef = (git, ref) => git(['ls-remote', 'origin', ref]).split('\t')[0] || null;

function readJsonCommit(git, ref) {
  const sha = remoteRef(git, ref);
  if (!sha) return null;
  git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', 'origin', ref]);
  const [seconds, ...message] = git(['show', '-s', '--format=%ct%n%B', sha]).split('\n');
  let value = {};
  try { value = JSON.parse(message.join('\n')); } catch { value = {}; }
  return { sha, at: Number(seconds) * 1000, ...value };
}

const ageText = ms => `${Math.max(0, Math.round(ms / 60000))} min`;

const inUse = (holder, now) => (holder && now - holder.at <= CLAIM_LIMIT_MS ? { ...holder, age: ageText(now - holder.at), limit: ageText(CLAIM_LIMIT_MS) } : null);

// The train that has the base branch now, or null.
export const runningTrain = (git, base, now = Date.now()) => inUse(readJsonCommit(git, claimRef(base)), now);

// Takes the base branch for one train: { held } or { busy: holder }. A claim older than CLAIM_LIMIT_MS is replaced.
export function claimTrain(git, base, who, now = Date.now()) {
  const ref = claimRef(base);
  const holder = readJsonCommit(git, ref);
  const busy = inUse(holder, now);
  if (busy) return { busy };
  const held = jsonCommit(git, who);
  try { moveRefs(git, [{ ref, was: holder?.sha, now: held }]); }
  catch (e) {
    const winner = readJsonCommit(git, ref);
    if (winner?.sha === held) return { held, ref, who };
    if (winner && winner.sha !== holder?.sha) return { busy: { ...winner, age: ageText(now - winner.at), limit: ageText(CLAIM_LIMIT_MS) } };
    throw e;
  }
  return { held, ref, who, ...(holder ? { tookOver: holder } : {}) };
}

// Frees the claim while it is still this train's.
export function releaseTrain(git, claim) {
  if (remoteRef(git, claim.ref) !== claim.held) return false;
  moveRefs(git, [{ ref: claim.ref, was: claim.held }]);
  return true;
}

// Puts the record on the record ref, which keeps every earlier one as its parent. The claim moves in the same
// push, so a train that lost its claim records nothing. Returns the record commit.
export function pushRecord(git, base, claim, record) {
  const ref = recordRef(base);
  const last = readJsonCommit(git, ref)?.sha;
  const commit = jsonCommit(git, record, last);
  const renewed = jsonCommit(git, { ...claim.who, recorded: commit });
  try { moveRefs(git, [{ ref: claim.ref, was: claim.held, now: renewed }, { ref, was: last, now: commit }]); }
  catch (e) {
    const at = remoteRef(git, claim.ref);
    if (at !== renewed) throw at === claim.held ? e : new Error('another train took the claim over while this one ran, so nothing is recorded');
  }
  claim.held = renewed;
  return commit;
}

export function statusText(record, place, outcome) {
  const { base, members } = record;
  return `${place} of ${members.length} in a train onto ${base.branch} ${base.tip.slice(0, 7)}: ${outcome}`.slice(0, DESCRIPTION_MAX);
}

// One status per member, on the head that was checked: a head pushed since then has none. Returns those GitHub refused.
export function postStatuses(gh, repo, record, commit, outcome) {
  return record.members.flatMap(({ pr, head }, i) => {
    try {
      gh(['api', `repos/${repo}/statuses/${head}`, '-f', `state=${record.state === 'green' ? 'success' : 'failure'}`, '-f', `context=${TRAIN_CONTEXT}`,
        '-f', `description=${statusText(record, i + 1, outcome)}`, '-f', `target_url=https://github.com/${repo}/commit/${commit}`]);
      return [];
    } catch (e) { return [{ pr, head, error: gitError(e) }]; }
  });
}

// Returns the members GitHub did not take the mark off, which the next train would take again.
export function takeMarksOff(gh, repo, members) {
  return members.flatMap(({ pr }) => {
    try { gh(['api', '-X', 'DELETE', `repos/${repo}/issues/${pr}/labels/${TRAIN_LABEL}`]); return []; }
    catch (e) { return /HTTP 404/.test(`${e?.message}\n${e?.stderr}`) ? [] : [{ pr, error: gitError(e) }]; }
  });
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const PASSED_LINE = /^\s*(?:✔|✓|√|ok \d|PASS\b)|\.\.\. ok$|^\s*(?:\[gw\d+\] \[\s*\d+%\] )?PASSED \S+\.py::\S+$|^\s*\S+\.py::\S+ +PASSED(?: +\[[^\]]*\])?$/;
const FILE_HEADING = /^(?:[A-Za-z]:)?[^:]*[\\/][^:]*\.\w+$/;
const FAILURE_MARK = /^\s*(?:✖|✗|✘|×|●|not ok\b|(?:--- )?FAIL\b|ERROR\b|[Ee]rror\b|E {2,}\S|\d+:\d+\s+error\b)|\bFAILED\b|\b\w*Error\b|\berror(?: ?\w+|\[\w+\])?:|\bpanicked at\b/;
const LOCATION = /[\w/\\-]\.\w+[:(]\d+|\bline \d+\b|^\[(?:warn|error)\]|^Diff in /;
const FAILURE_WORD = /\b(?:errors?|fail(?:ed|ing|ures?)?|exception|assert\w*|cannot|not found)\b/i;
const NO_FAILURE = /\b0 (?:errors?|fail(?:ed|ures?)?)\b|\bfail(?:ed)? 0\b/i;
const WHOLE_LINES = 60;
const LINE_WIDTH = 200;

// Which lines of long output to keep: the first and the last `each` that match, with lines around them.
const PICKS = [
  { match: l => FAILURE_MARK.test(l) && !NO_FAILURE.test(l), each: 8, before: 2, after: 3 },
  { match: l => LOCATION.test(l), each: 5, before: 1, after: 0 },
  { match: l => FAILURE_WORD.test(l) && !NO_FAILURE.test(l), each: 5, before: 0, after: 0 },
  { match: () => true, each: 10, before: 0, after: 0 },
];

// ESLint prints a file once, above all of its messages, so a kept message can stand far below the file it is in.
function headingAbove(lines, at) {
  let above = at;
  while (above > 0 && /^\s/.test(lines[above])) above--;
  return FILE_HEADING.test(lines[above]) ? above : at;
}

// What a failed command's output says about the failure. Tools differ in how they name it, so short output is
// kept whole but for its passed tests; of longer output the failures, the places in files, the start and the end,
// with … where lines are left out.
export function decisiveLines(output) {
  const lines = String(output).replace(ANSI, '').split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim() && !PASSED_LINE.test(l)).map(l => l.slice(0, LINE_WIDTH));
  if (lines.length <= WHOLE_LINES) return lines;
  const keep = new Set();
  for (const { match, each, before, after } of PICKS) {
    const hits = lines.flatMap((l, i) => (match(l) ? [i] : []));
    for (const hit of [...hits.slice(0, each), ...hits.slice(-each)]) {
      for (let i = Math.max(0, hit - before); i <= Math.min(lines.length - 1, hit + after); i++) keep.add(i);
    }
  }
  for (const at of [...keep]) if (FAILURE_MARK.test(lines[at])) keep.add(headingAbove(lines, at));
  const kept = [...keep].sort((a, b) => a - b);
  return kept.flatMap((at, i) => (i && at > kept[i - 1] + 1 ? ['…', lines[at]] : [lines[at]]));
}
