// The merge gate: gh pr merge passes only for a head that contains the tip of its base branch, one merge at a time per
// repo, with green CI and a verdict for the head SHA, or one carried across merge-ins of the base branch that left the PR
// diff unchanged; at tier 2 the judge must have judged it at tier 2. A PR below tier 2 in an internal repo needs no verdict
// when risk-tier.mjs says it takes the fast lane: a scheduled batch judges it after the merge.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSIGNMENT } from './shell.mjs';
import { JUDGE_CONTEXT, OLD_CONTEXT, RECORD_OK, ROUND_CAP, blockingRounds, commentResult, commentsBy, docsOnlyStatusArgs, fastLaneStatusArgs, loosensAnswers, okStatusArgs, orchestratorOkFor, ownerOkFor, postingAccount, resultOn, statusArgs, statusResults, unprovenText } from './verdicts.mjs';
import { firstLine, repoOfUrl } from './pending.mjs';
import { PLAIN_BRANCH, prMergeInChain, sameChange } from './carry.mjs';
import { policyLines, readBasePolicy } from './base-policy.mjs';
import { BROWSER_CONTEXT, CHECKS_CONTEXT } from './checks-context.mjs';
import { EXPOSURE, INTERNAL_TIER_2, RISK_PATHS, exposureOf, gatePlan, ghFileReader, parseDiff, riskTier, tierZeroDocs, fastLane } from '../risk-tier.mjs';
import { rowFor } from './models.mjs';
import { fullCheckBasis, fullRunOf } from './fast-checks.mjs';

const CHECKS_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'checks.mjs').replace(/\\/g, '/');

export const FAST_LANE = 'fast-lane';
export const FAST_LANE_JUDGED = 'fast-lane-judged';

const MERGE_VALUE_OPTS = new Set(['--repo', '--body', '--body-file', '--subject', '--match-head-commit', '--author-email']);
const MERGE_SHORT_VALUES = new Set(['R', 'b', 'F', 't', 'A']);
const SQUASH_FLAG = /^(?:-s|--squash)(?:=|$)/;
const SQUASH_ON = /^(?:-s|--squash)(?:=(?:1|t|T|true|TRUE|True))?$/;
const GH_REPO_NAME = /GH_REPO/gi;
const SHELL_QUOTING = /[\\'"`^]/g;
const GH_REPO_OFF_COMMAND = 'This line names GH_REPO outside a prefix on gh pr merge, and the guard does not follow shell variables, so it cannot tell which repository gh merges in. Write the repository out on the merge command: gh pr merge <n> -R owner/repo --squash --delete-branch.';

function mergeArgs(args) {
  const flags = [];
  let selector = null;
  let repo = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (MERGE_VALUE_OPTS.has(a)) { if (a === '--repo') repo = args[i + 1]; i++; continue; }
    if (a.startsWith('--repo=')) { repo = a.slice(7); continue; }
    if (/^-[^-]/.test(a)) {
      const end = [...a].findIndex((ch, j) => j > 0 && (ch === '=' || MERGE_SHORT_VALUES.has(ch)));
      const letters = [...a.slice(1, end < 0 ? a.length : end)].map(ch => `-${ch}`);
      if (a[end] === '=') { flags.push(...letters.slice(0, -1), `${letters.at(-1)}${a.slice(end)}`); continue; }
      flags.push(...letters);
      if (end < 0) continue;
      const value = end + 1 < a.length ? a.slice(end + 1).replace(/^=/, '') : args[++i];
      if (a[end] === 'R') repo = value;
      continue;
    }
    if (a.startsWith('-')) flags.push(a); else selector ??= a;
  }
  return { flags, selector, repo };
}

const isGhRepo = (name, host) => (host.platform === 'win32' ? name.toUpperCase() : name) === 'GH_REPO';

function prefixGhRepos({ prefix }, host) {
  const sets = prefix.map(w => ASSIGNMENT.exec(w));
  if (!sets.every((set, i) => set || prefix[i] === 'env')) return [];
  return sets.filter(set => set && isGhRepo(set[1], host)).map(set => set[2]);
}

function hookGhRepo(host) {
  return Object.entries(host.env ?? {}).find(([name]) => isGhRepo(name, host))?.[1] || null;
}

export function mergeGate(args, cwd, deps, c, line) {
  const { flags, selector, repo: flagRepo } = mergeArgs(args);
  if (flags.includes('--auto')) return 'Auto-merge is blocked: it would merge later without the verdict check. Wait for CI and the verdict, then gh pr merge <n> --squash --delete-branch.';
  if (flags.includes('--admin')) return '--admin bypasses the repo rules. Merge normally once CI and the verdict are in.';
  if (!SQUASH_ON.test(flags.filter(f => SQUASH_FLAG.test(f)).at(-1) ?? '')) return 'Squash merge only: gh pr merge <n> --squash --delete-branch.';
  const prefixRepos = prefixGhRepos(c, deps.host);
  if (!flagRepo && (line.replace(SHELL_QUOTING, '').match(GH_REPO_NAME)?.length ?? 0) > prefixRepos.length) return GH_REPO_OFF_COMMAND;
  const repo = flagRepo || (prefixRepos.length ? prefixRepos.at(-1) || null : hookGhRepo(deps.host));
  if (repo && /[$%`()]/.test(repo)) return `The guard cannot see what ${flagRepo ? repo : `GH_REPO=${repo}`} holds, so it cannot read the verdict from that repository. Write the repository out: gh pr merge <n> -R owner/repo --squash --delete-branch.`;
  return mergeCheck({ pr: selector, repo, cwd }, deps);
}

// Whether the PR (a number, URL or branch; the branch checked out in cwd when absent) may merge now. A
// pass holds the repo's merge lock for the merge that follows. expectedHead: the head the merge is tied to, when the caller names one.
export function mergeCheck({ pr: selector, repo, expectedHead, cwd }, deps) {
  const target = [...(selector ? [String(selector)] : []), ...(repo ? ['-R', repo] : [])];
  let pr;
  try {
    pr = JSON.parse(deps.gh(cwd, ['pr', 'view', ...target, '--json', 'number,url,headRefOid,baseRefName,state,statusCheckRollup,comments']));
  } catch (e) {
    return `bstack could not read the PR to check the merge gate (${String(e.message ?? e).split('\n')[0]}). Fix that and retry; the gate fails closed.`;
  }
  if (expectedHead && expectedHead !== pr.headRefOid) return `The head of ${pr.url} is ${pr.headRefOid}, not the expected ${expectedHead}, so this merge is for a head the gate did not read. If that head is the one you mean to merge, send expectedHeadSha: "${pr.headRefOid}".`;
  if (pr.state && pr.state !== 'OPEN') return null;
  const lockRepo = repoOfUrl(pr.url);
  if (!lockRepo) return `bstack could not tell the repository of ${pr.url}, so it cannot hold the merge lock. Merge with the PR URL or -R owner/repo; the gate fails closed.`;
  try {
    pr.account = postingAccount(args => deps.gh(cwd, args));
    pr.comments = commentsBy(pr.account, pr.comments);
  }
  catch (e) { return `No verdict or OK comment on ${pr.url} counts: bstack could not check it, because the account gh is logged in as could not be read (${firstLine(e)}). Retry the merge once gh auth status is fine; the gate fails closed.`; }
  let lock;
  try { lock = deps.mergeLock.take(lockRepo, { pr: pr.url, head: pr.headRefOid, call: deps.call }, holder => JSON.parse(deps.gh(cwd, ['pr', 'view', holder.pr, '--json', 'state'])).state !== 'OPEN'); }
  catch (e) { return `bstack could not take the merge lock of ${lockRepo} (${firstLine(e)}). Retry the merge; the gate fails closed.`; }
  if (lock.busy) return mergeBusy(lockRepo, lock.busy, pr);
  let passed = false;
  try {
    const reason = gate(pr, repo, cwd, deps);
    passed = !reason;
    return reason;
  } finally {
    if (!passed) deps.mergeLock.release(lockRepo, lock.held);
  }
}

const mergeBusy = (repo, holder, pr) => `Another merge in ${repo} holds the merge lock (${holder.pr}, head ${String(holder.head ?? '').slice(0, 7)}): bstack merges one PR at a time per repo. Wait a minute and retry. Once it has merged, ${pr.baseRefName} has a new tip: git fetch origin ${pr.baseRefName}, merge origin/${pr.baseRefName} into the branch, push, let the checks run on the new head, then merge.`;

// A head that lacks a commit of its base branch was checked and judged without it: a merge that GitHub
// shows as clean can still break the base (#349). Fails closed when GitHub does not answer. Null, or why not.
function staleBase(pr, repo, cwd, deps) {
  const base = pr.baseRefName;
  const short = pr.headRefOid.slice(0, 7);
  if (!PLAIN_BRANCH.test(base ?? '')) return `The base branch name ${JSON.stringify(base)} cannot go into a GitHub API path as it is, so bstack cannot check that ${short} contains its tip. The gate fails closed.`;
  let behind;
  let tip;
  try { [behind, tip] = String(deps.gh(cwd, ['api', `repos/${repo}/compare/${base}...${pr.headRefOid}`, '--jq', '[.behind_by, .base_commit.sha] | @tsv'])).trim().split('\t'); }
  catch (e) { return `bstack could not read whether ${short} contains the tip of ${base} (${firstLine(e)}). Retry the merge; the gate fails closed.`; }
  if (behind === '0') return null;
  if (!/^\d+$/.test(behind ?? '')) return `bstack could not read whether ${short} contains the tip of ${base} (GitHub answered ${JSON.stringify(behind)}). Retry the merge; the gate fails closed.`;
  return `Head ${short} lacks ${behind} commit${behind === '1' ? '' : 's'} of ${base} (tip ${String(tip).slice(0, 7)}): its checks and verdict prove the head, not what would land on ${base}. Get a fresh base: git fetch origin ${base}, merge origin/${base} into the branch, push, let the checks run on the new head (node "${CHECKS_SCRIPT}" in a repo with .github/bstack-checks.txt runs only its fast tier when the merge left the PR diff unchanged), then merge again. The verdict carries across that merge-in.`;
}

// A fast bstack/checks run on the head counts only while it builds on a full run of the same PR diff
// that only merges of the base branch follow.
function fastChecksRefused(pr, repo, extraPaths, cwd, deps) {
  const run = (pr.statusCheckRollup ?? []).find(c => c.context === CHECKS_CONTEXT && c.state === 'SUCCESS' && fullRunOf(c.targetUrl));
  if (!run) return null;
  const short = pr.headRefOid.slice(0, 7);
  let basis;
  try { basis = fullCheckBasis(args => deps.gh(cwd, ['api', ...args]), repo, pr, tierZeroDocs(extraPaths)); }
  catch (e) { return `bstack could not check the full run the fast ${CHECKS_CONTEXT} on ${short} builds on (${firstLine(e)}). Retry the merge; the gate fails closed.`; }
  if (basis.refused) return `The ${CHECKS_CONTEXT} on ${short} ran only the fast tier, and it does not stand in for the full list: ${basis.refused}. Run node "${CHECKS_SCRIPT}" --full on the head.`;
  return null;
}

function gate(pr, repo, cwd, deps) {
  const sha = pr.headRefOid;
  const short = sha.slice(0, 7);
  const stale = staleBase(pr, repoOfUrl(pr.url), cwd, deps);
  if (stale) return stale;

  const assessed = prRisk(pr, repo, cwd, deps);
  if (assessed.refused) return assessed.refused;
  const { prRepo, extraPaths, exposure, risk, plan } = assessed;
  const ci = ciState(pr.statusCheckRollup);
  if (risk.tier === 0) return postDocsOnly(pr, cwd, deps);

  if (!ci.ok) return `CI is not green on ${short}: ${ci.detail}. node "${CHECKS_SCRIPT}" posts the status for the pushed head; a workflow is watched with gh pr checks ${pr.url} --watch. Flaky: rerun once. Caused by the change: fix it. Never weaken the check.`;
  const fastRefused = fastChecksRefused(pr, prRepo, extraPaths, cwd, deps);
  if (fastRefused) return fastRefused;
  const judgeRow = rowFor('judge', { tier: risk.tier, riskPath: plan.riskPath });
  if (!judgeRow || judgeRow.needed === false) return null;

  const why = risk.reasons.length ? ` (${risk.reasons.slice(0, 3).join('; ')})` : '';
  try { pr.results = judgedResults(pr, prRepo, args => deps.gh(cwd, args)); }
  catch (e) { return unreadStatuses(pr, e); }
  const commented = pr.comments.map(commentResult).filter(Boolean);
  const rounds = blockingRounds(pr.results);
  // A FAIL whose status GitHub refused is only in its comment.
  pr.results.unshift(...commented.filter(r => r.result === 'FAIL'));
  const gh = args => deps.gh(cwd, args);
  const diffAt = diffReader(pr, prRepo, gh);
  const capped = rounds >= ROUND_CAP;
  const verdict = carrier(pr, risk, { cwd, deps, repo: prRepo, extraPaths, exposure, diffAt });
  const from = verdict.from?.slice(0, 7);
  const ownerOk = ownerOkFor(pr, sha, verdict.from);
  const allow = (by = ownerOk ? 'owner' : null) => {
    postCarried(pr, verdict, cwd, deps);
    return postOk(pr, verdict, by, cwd, deps);
  };
  const atCap = () => {
    const by = ownerOk ? 'owner' : orchestratorOkFor(pr.comments, sha) ? 'orchestrator' : null;
    const refused = by === 'orchestrator' ? failedConditions(CAP_RISK_CONDITIONS, assessed) : [];
    if (by && !refused.length) return allow(by);
    const notHeld = refused.length ? ` The orchestrator's OK on ${short} does not hold: ${refused.join('; ')}.` : '';
    return `${rounds} rounds found blocking findings: stop and report to the user what is fixed, what is open and your recommendation; a lane stops with state capped and its open findings, and asks no one.${notHeld} The guard merges ${short} only after the orchestrator's OK or the owner's. ${RECORD_OK}`;
  };
  const unreadAtCap = () => `${rounds} rounds found blocking findings, and no verdict counts for head ${short}.${verdict.note} ${verdict.unread.cutOff
    ? 'No OK lets it through while bstack cannot tell which verdict carries: stop and report to the user; a lane stops with state capped and its open findings, and asks no one.'
    : 'Retry the merge; the gate fails closed.'}`;
  if (capped && !verdict.result) return verdict.unread ? unreadAtCap() : atCap();
  if (!verdict.result) {
    const lane = laneOf(pr, assessed, commented, cwd, deps);
    if (lane.open) return markFastLane(pr, prRepo, cwd, deps);
    return `Tier ${risk.tier}${why}: no verdict for head ${short}.${verdict.note ?? ''}${lane.note ?? ''} Run the bstack:judge agent on ${pr.url}; its hook posts the verdict.`;
  }
  if (!capped) {
    let failed;
    try { failed = openFail(pr, verdict, { diffAt, isDocs: tierZeroDocs(extraPaths) }); }
    catch (e) { return `bstack could not check whether a FAIL on an earlier commit of ${pr.url} is still open (${firstLine(e)}). Retry the merge; the gate fails closed.`; }
    if (failed) return `The verdict for ${failed.sha.slice(0, 7)} is FAIL, and it stays open until a commit changes the PR diff or a later judge passes it. Fix it, push, and run bstack:judge again.`;
    if (risk.tier === 2 && verdict.result.tier !== 2) return `Tier 2${why}: the verdict for ${from} did not judge it at tier 2. Push a new head (an empty commit is enough) and run bstack:judge on it.`;
  }
  if (verdict.result.result === 'UNPROVEN' && !ownerOk) return `The latest verdict for ${from} is UNPROVEN. Report this to the owner, and ask the builder for no fix. Owner: ${unprovenText(verdict.result.missing)}`;
  if (capped) return atCap();
  let looser;
  try { looser = whyLooser(plan, pr, verdict.from, { gh, repo: prRepo, extraPaths, diffAt }); }
  catch (e) { return `bstack could not read what the judges said about whether ${pr.url} loosens a check (${firstLine(e)}). Retry the merge; the gate fails closed.`; }
  if (looser && !ownerOk) return `${looser} The guard merges ${short} only after the owner's OK. ${RECORD_OK}`;
  return allow();
}

// The diff of the PR as it stood at a commit, each read once.
export function diffReader(pr, repo, gh) {
  const diffs = new Map();
  return sha => {
    if (!PLAIN_BRANCH.test(pr.baseRefName ?? '')) throw new Error(`the base branch name ${JSON.stringify(pr.baseRefName)} cannot go into a GitHub API path as it is`);
    if (!diffs.has(sha)) diffs.set(sha, gh(['api', '-H', 'Accept: application/vnd.github.diff', `repos/${repo}/compare/${pr.baseRefName}...${sha}`]));
    return diffs.get(sha);
  };
}

// The newest FAIL on this PR diff, on whatever commit, that no later PASS on the same diff clears, or null. Throws when
// GitHub does not answer.
export function openFail(pr, verdict, { diffAt, isDocs }) {
  const known = new Set([pr.headRefOid, verdict.from]);
  const sameDiff = sha => known.has(sha) || !sameChange(diffAt(sha), diffAt(pr.headRefOid), isDocs).changed.length;
  const newestFirst = pr.results.filter(r => r.result && r.result !== 'UNPROVEN').sort((a, b) => b.at - a.at || (a.result === 'FAIL' ? -1 : 1));
  const decided = newestFirst.find(r => sameDiff(r.sha));
  return [decided, verdict.result].find(r => r?.result === 'FAIL') ?? null;
}

// Why a change to the safety checks counts as looser, so that the owner has to OK it, or null (#881). plan: gatePlan's. from: the
// commit whose verdict counts for the head. Every judge of this PR diff has to have said no, on whatever commit: a later judge
// never clears what an earlier one said, only a commit that changes the PR diff does. Throws when GitHub does not answer.
export function whyLooser({ policyChange, alwaysLooser }, pr, from, { gh, repo, extraPaths, diffAt }) {
  if (alwaysLooser) return 'This PR changes the code or rule that decides who approves a change to the safety checks, which always counts as looser.';
  if (!policyChange) return null;
  const others = [...new Set(pr.results.filter(r => r.result && r.sha !== from).map(r => r.sha))];
  const headDiff = others.length ? diffAt(pr.headRefOid) : null;
  const sameDiff = others.filter(sha => sha === pr.headRefOid || !sameChange(diffAt(sha), headDiff, tierZeroDocs(extraPaths)).changed.length);
  const judged = [from, ...sameDiff];
  const posted = judged.flatMap(sha => judgeHistory(sha, pr.url, { gh, repo }));
  const said = loosensAnswers([...pr.results, ...posted], judged);
  if (loosensAnswers(pr.results, [from]).length && said.every(answer => answer === 'no')) return null;
  return `This PR changes ${RISK_PATHS} or ${EXPOSURE}, and ${said.includes('yes') ? 'a judge says it loosens a check' : 'a judge did not say whether it loosens a check, which counts as looser'}.`;
}

// Every judge result posted on a commit. judgedResults has only the newest: GitHub's GraphQL answer leaves out the replaced ones.
const HISTORY_LINES = `.[] | select(.context == "${JUDGE_CONTEXT}") | {context, description, targetUrl: .target_url, createdAt: .created_at} | tojson`;
const judgeHistory = (sha, prUrl, { gh, repo }) => statusResults(String(gh(['api', '--paginate', `repos/${repo}/commits/${sha}/statuses?per_page=100`, '--jq', HISTORY_LINES]))
  .split(/\r?\n/).filter(Boolean).map(line => ({ ...JSON.parse(line), sha })), prUrl);

// Whether a PR without a verdict takes the fast lane: { open: true } or, in an internal repo, { note },
// why it does not.
// Closed on every doubt: a read that fails closes the lane, never the gate.
function laneOf(pr, { diff, prRepo, readPolicy, readFile, extraPaths }, commented, cwd, deps) {
  try {
    const exposure = exposureOf(readPolicy(EXPOSURE));
    if (exposure !== 'internal') return {};
    const risk = riskTier(diff, { extraPaths, readFile, exposure, onFailedRead: e => { throw e; } });
    const { notFastLane } = fastLane(diff, risk, { exposure });
    if (notFastLane) return { note: ` It does not take the fast lane: ${notFastLane}.` };
    const unsettled = [...pr.results, ...commented].find(r => r.result && !/^PASS/.test(r.result));
    if (unsettled) return { note: ` It does not take the fast lane: ${unsettled.sha.slice(0, 7)} has the ${labelOf(unsettled)}.` };
    const branch = String(deps.gh(cwd, ['api', '--jq', '.default_branch', `repos/${prRepo}`])).trim();
    if (pr.baseRefName !== branch) return { note: ` It does not take the fast lane: the batch that judges it afterwards reads only ${branch || 'the default branch, which GitHub did not name'}.` };
  } catch (e) { return { note: ` bstack could not check whether it needs none (${firstLine(e)}).` }; }
  return { open: true };
}

export const labelOf = r => `judge verdict ${r.result}`;

// The label goes first: the batch finds its PRs by it alone.
function markFastLane(pr, repo, cwd, deps) {
  const labels = args => JSON.parse(deps.gh(cwd, ['api', '-X', ...args, '--jq', '[.[].name]']));
  try {
    const set = labels(['POST', `repos/${repo}/issues/${pr.number}/labels`, '-f', `labels[]=${FAST_LANE}`]);
    if (!set.includes(FAST_LANE)) throw new Error(`GitHub answered with the labels ${JSON.stringify(set)}`);
    if (set.includes(FAST_LANE_JUDGED)) labels(['DELETE', `repos/${repo}/issues/${pr.number}/labels/${FAST_LANE_JUDGED}`]);
  } catch (e) { return `bstack could not set the label ${FAST_LANE} on ${pr.url}, without ${FAST_LANE_JUDGED} (${firstLine(e)}), and the batch that judges it after the merge would never see it. Retry the merge; the gate fails closed.`; }
  try { deps.gh(cwd, fastLaneStatusArgs(pr.url, pr.headRefOid)); }
  catch (e) { return `bstack could not post the fast-lane ${JUDGE_CONTEXT} status on ${pr.headRefOid.slice(0, 7)} (${firstLine(e)}), and a repo that requires it refuses the merge without it. Retry the merge; the gate fails closed.`; }
  return null;
}

// The PR's risk tier and gate plan, from its diff and the base branch's policy files: { refused } when
// they cannot be read.
export function prRisk(pr, repo, cwd, deps) {
  const short = pr.headRefOid.slice(0, 7);
  let diff;
  try { diff = deps.gh(cwd, ['pr', 'diff', pr.url, ...(repo ? ['-R', repo] : [])]); }
  catch (e) { return { refused: `bstack could not read the PR diff to compute the risk tier (${String(e.message ?? e).split('\n')[0]}). The gate fails closed.` }; }
  if (!parseDiff(diff).length) return { refused: `The PR diff bstack read for ${short} names no file, so it could not be read or the PR changes nothing. Retry the merge; the gate fails closed.` };
  const prRepo = repoOfUrl(pr.url) ?? repo;
  const readPolicy = file => readBasePolicy(args => deps.gh(cwd, args), prRepo, pr.baseRefName, file);
  const unreadable = (file, e) => `bstack could not read ${file} from ${pr.baseRefName} in ${prRepo} (${String(e?.stderr || e?.message || e).trim().split('\n')[0]}). Retry the merge once gh auth status and the network are fine; the gate fails closed.`;
  let extraPaths;
  try { extraPaths = policyLines(readPolicy(RISK_PATHS)); }
  catch (e) { return { refused: unreadable(RISK_PATHS, e) }; }
  const readFile = ghFileReader(args => deps.gh(cwd, args), prRepo, pr.headRefOid);
  let exposure = 'external';
  let risk = riskTier(diff, { extraPaths, readFile });
  if (risk.tier === 2) {
    try { exposure = exposureOf(readPolicy(EXPOSURE)); }
    catch (e) { return { refused: unreadable(EXPOSURE, e) }; }
    if (exposure === 'internal') risk = riskTier(diff, { extraPaths, readFile, exposure });
  }
  return { diff, prRepo, readPolicy, extraPaths, exposure, risk, readFile, plan: gatePlan(diff, risk.tier, { extraPaths }) };
}

// The conditions of the orchestrator's OK at the cap that the PR diff decides (#327), each failing
// with what it found; the gate checks them again on the head the OK names.
export const CAP_RISK_CONDITIONS = [
  { name: 'the PR changes no policy file', fails: a => a.plan.policyChange && `it changes ${RISK_PATHS} or ${EXPOSURE}` },
  {
    name: 'the tier is below 2, or the repo is internal and the diff changes no schema and deletes no data',
    fails: a => {
      if (a.risk.tier < 2) return null;
      if (a.exposure !== 'internal') return `tier 2 in a repo whose exposure is ${a.exposure} (${a.risk.reasons.slice(0, 3).join('; ')})`;
      const own = riskTier(a.diff, { readFile: a.readFile, exposure: 'internal' });
      return own.tier >= 2 && own.reasons.filter(r => INTERNAL_TIER_2.has(r.split(':')[0])).slice(0, 3).join('; ');
    },
  },
];

export const failedConditions = (conditions, facts) => conditions.flatMap(c => {
  const found = c.fails(facts);
  return found ? [`${c.name}: ${found}`] : [];
});

const CONTEXTS = 'status{contexts{context description targetUrl createdAt}}';
const STATUSES_QUERY = `query($owner:String!,$name:String!,$number:Int!,$head:GitObjectID!,$endCursor:String){repository(owner:$owner,name:$name){object(oid:$head){...on Commit{oid ${CONTEXTS}}} pullRequest(number:$number){commits(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{commit{oid ${CONTEXTS}}}}}}}`;
const STATUS_LINES = '.data.repository | ([.object] + [.pullRequest.commits.nodes[].commit])[] | select(. != null) | .oid as $sha | (.status.contexts // [])[] | {sha: $sha} + . | tojson';

// Judge results of a PR, read from the statuses on every commit of the PR and on its head. A commit whose newest one is
// UNPROVEN gives its whole history, because that answer hides a FAIL before it. Throws when GitHub does not answer.
export function judgedResults(pr, repo, gh) {
  const [owner, name] = String(repo).split('/');
  const out = gh(['api', 'graphql', '--paginate', '--jq', STATUS_LINES, '-f', `query=${STATUSES_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
    '-f', `head=${pr.headRefOid}`, '-F', `number=${pr.number}`]);
  const lines = new Set(String(out).split(/\r?\n/).filter(Boolean));
  const results = statusResults([...lines].map(line => JSON.parse(line)), pr.url);
  const unproven = new Set(results.filter(r => r.result === 'UNPROVEN' && !r.old).map(r => r.sha));
  return [...results, ...[...unproven].flatMap(sha => judgeHistory(sha, pr.url, { gh, repo }))];
}

const unreadStatuses = (pr, e) => `bstack could not read the verdict statuses of ${pr.url} (${String(e.message ?? e).split('\n')[0]}). Retry the merge; the gate fails closed.`;

// The FAIL still open for this head: its own, or one on an earlier commit that the head carries with the same PR diff (only
// merges of the base branch followed it), as a result, or null. Throws when GitHub does not answer.
export function openBlocking(pr, { cwd, deps, repo, extraPaths }) {
  const head = pr.headRefOid;
  const own = resultOn(pr.results, head);
  if (own?.result === 'FAIL') return own;
  if (/^PASS/.test(own?.result) || !pr.results.some(r => r.result === 'FAIL')) return null;
  const diffAt = diffReader(pr, repo, args => deps.gh(cwd, args));
  const earlier = prMergeInChain(args => deps.gh(cwd, ['api', ...args]), repo, pr.number, head).slice(1).map(sha => resultOn(pr.results, sha)).find(r => r && r.result !== 'UNPROVEN');
  return earlier?.result === 'FAIL' && sameChange(diffAt(earlier.sha), diffAt(head), tierZeroDocs(extraPaths)).same ? earlier : null;
}

// --- results judged on an older head, carried across merge-ins of the base branch -------------------
const shortList = paths => paths.slice(0, 3).join(', ') + (paths.length > 3 ? ` and ${paths.length - 3} more` : '');

// The result that counts for the head: { result, from }, result null with a note when none does.
function carrier(pr, risk, { cwd, deps, repo, extraPaths, exposure, diffAt }) {
  const head = pr.headRefOid;
  const base = pr.baseRefName;
  const own = resultOn(pr.results, head);
  if (own) return { result: own, from: head };
  const judged = new Set(pr.results.filter(r => r.result).map(r => r.sha));
  if (!judged.size) return { result: null };

  const refusedFor = from => {
    const change = sameChange(diffAt(from), diffAt(head), tierZeroDocs(extraPaths));
    if (change.binary.length) return `the PR diff has binary files (${shortList(change.binary)})`;
    if (!change.same) return `the PR diff changed${change.changed.length ? ` in ${shortList(change.changed)}` : ''}`;
    const readFile = ghFileReader(args => deps.gh(cwd, args), repo, from);
    const onFailedRead = e => { throw e; };
    const tierBefore = riskTier(diffAt(from), { extraPaths, exposure, readFile, onFailedRead }).tier;
    if (risk.tier > tierBefore) return `the risk tier rose from ${tierBefore} to ${risk.tier}`;
    return risk.tier === 2 && change.overlap.length ? `${base} changed ${shortList(change.overlap)}, which this tier 2 PR also changes` : null;
  };

  const named = `The verdict on ${[...judged].map(s => s.slice(0, 7)).join(', ')} does not carry to ${head.slice(0, 7)}`;
  try {
    if (!PLAIN_BRANCH.test(base ?? '')) throw new Error(`the base branch name ${JSON.stringify(base)} cannot go into a GitHub API path as it is`);
    const from = prMergeInChain(args => deps.gh(cwd, ['api', ...args]), repo, pr.number, head).find(s => judged.has(s));
    if (!from) return { result: null, note: ` ${named}: the commits after it are not only merges of ${base}.` };
    const refused = refusedFor(from);
    if (refused) return { result: null, note: ` The verdict on ${from.slice(0, 7)} does not carry to ${head.slice(0, 7)}: ${refused}.` };
    return { result: resultOn(pr.results, from), from };
  } catch (e) {
    return { result: null, unread: e, note: ` ${named}: bstack could not check it (${firstLine(e)}); ${e.cutOff ? 'no retry helps' : 'a retry may be enough'}.` };
  }
}

function postDocsOnly(pr, cwd, deps) {
  try { deps.gh(cwd, docsOnlyStatusArgs(pr.url, pr.headRefOid)); }
  catch (e) { return `bstack could not post the docs-only ${JUDGE_CONTEXT} status on ${pr.headRefOid.slice(0, 7)} (${String(e.message ?? e).split('\n')[0]}), and a repo that requires it refuses the merge without it. Retry the merge; the gate fails closed.`; }
  return null;
}

// A merge the owner's or the orchestrator's OK lets through without a judge PASS. Keeps the judge's
// comment as the target, so the rounds reader still finds its findings; written once per head.
function postOk(pr, verdict, by, cwd, deps) {
  const head = pr.headRefOid;
  if (/^PASS/.test(verdict.result?.result ?? '') || !by || pr.results.some(r => r.okOn === head)) return null;
  const judged = verdict.result;
  const comment = judged?.comment;
  try { deps.gh(cwd, okStatusArgs(by, pr.url, head, judged, judged && verdict.from !== head ? verdict.from : null, comment && `${pr.url}#issuecomment-${comment}`)); }
  catch (e) { return `bstack could not post the ${by}-OK ${JUDGE_CONTEXT} status on ${head.slice(0, 7)} (${String(e.message ?? e).split('\n')[0]}), and a repo that requires it refuses the merge without it. Retry the merge; the gate fails closed.`; }
  return null;
}

// A carried verdict writes bstack/judge, the context a repo can require, on the head too. A failed post stops nothing here:
// the gate has the verdict, and land prints why.
function postCarried(pr, { result, from }, cwd, deps) {
  const head = pr.headRefOid;
  if (!/^PASS/.test(result?.result) || from === head || pr.results.some(r => r.okOn === head)) return;
  try { deps.gh(cwd, statusArgs(pr.url, head, result, { carriedFrom: from })); }
  catch (e) { deps.warn?.(`bstack could not post the ${JUDGE_CONTEXT} status carried from ${from.slice(0, 7)} on ${head.slice(0, 7)} (${firstLine(e)}); it stops nothing here, but a repo that requires it refuses the merge.`); }
}

const runKey = c => `${c.__typename ?? ''}|${c.workflowName ?? ''}|${c.name ?? c.context ?? 'check'}`;
const NEVER_STARTED = /^0001-01-01/;
const startTime = c => (!c.startedAt || NEVER_STARTED.test(c.startedAt) ? Infinity : Date.parse(c.startedAt) || Infinity);

const replacedBySuccess = (c, checks) =>
  c.conclusion === 'CANCELLED' &&
  checks.some(o => runKey(o) === runKey(c) && o.conclusion === 'SUCCESS' && startTime(o) > startTime(c));

const isCi = ({ context }) => context !== JUDGE_CONTEXT && context !== BROWSER_CONTEXT && !OLD_CONTEXT.test(context ?? '');

export function ciState(rollup) {
  const all = Array.isArray(rollup) ? rollup : [];
  const checks = all.filter(c => !replacedBySuccess(c, all) && isCi(c));
  if (!checks.length) return { ok: false, detail: 'no checks ran (a missing check is not a pass)' };
  const pending = [];
  const failed = [];
  let ran = 0;
  for (const c of checks) {
    const name = c.name ?? c.context ?? 'check';
    if (c.__typename === 'StatusContext' || (c.state && !c.status)) {
      if (c.state === 'SUCCESS') ran++;
      else if (c.state === 'PENDING' || c.state === 'EXPECTED') pending.push(name);
      else failed.push(name);
      continue;
    }
    if (c.status !== 'COMPLETED') { pending.push(name); continue; }
    if (c.conclusion === 'SUCCESS' || c.conclusion === 'NEUTRAL') ran++;
    else if (c.conclusion !== 'SKIPPED') failed.push(name);
  }
  if (failed.length) return { ok: false, detail: `failed: ${failed.join(', ')}` };
  if (pending.length) return { ok: false, detail: `still running: ${pending.join(', ')}` };
  if (!ran) return { ok: false, detail: 'every check was skipped' };
  return { ok: true };
}
