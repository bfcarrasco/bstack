// The merge gate: gh pr merge passes only for a head that contains the tip of its base branch, or that a merge train
// checked on exactly the base as it is now (docs/adr/0002), one merge at a time per repo, with green CI and a verdict
// for the head SHA, or one carried across merge-ins of the base branch that left the PR diff unchanged; tier 2 also
// needs an interrogate result, which a judge of a tier 2 head records (an adversary did before #254). One kind of PR
// needs no verdict: one that changes only UI files in an internal repo, which a scheduled batch judges after the merge.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSIGNMENT, words } from './shell.mjs';
import { INTERROGATE_ROUNDS, KINDS, STATUS_CONTEXTS, blockingRounds, commentsBy, docsOnlyStatusArgs, isAccount, latestFor, fastLaneStatusArgs, okStatusArgs, orchestratorOkFor, postingAccount, recordedAuthor, recordsOf, sessionKey, shaOf, statusRecords, timeOf, unprovenText, userOkShas } from './verdicts.mjs';
import { firstLine, repoOfUrl, transient } from './pending.mjs';
import { PLAIN_BRANCH, mergeInChain, prCommits, prMergeInChain, sameChange } from './carry.mjs';
import { policyLines, readBasePolicy } from './base-policy.mjs';
import { BASELINE } from '../comments.mjs';
import { BROWSER_CONTEXT, CHECKS_CONTEXT, TRAIN_CONTEXT } from './checks-context.mjs';
import { EXPOSURE, INTERNAL_TIER_2, RISK_PATHS, exposureOf, gatePlan, ghFileReader, parseDiff, riskTier, tierZeroDocs, uiOnly } from '../risk-tier.mjs';
import { rowFor } from './models.mjs';
import { fullCheckBasis, fullRunOf } from './fast-checks.mjs';

const CHECKS_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'checks.mjs').replace(/\\/g, '/');
const BROWSER_CHECK_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'verify', 'browser-check-run.mjs').replace(/\\/g, '/');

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

function prefixGhRepos(c, host) {
  const all = words(c.text, c.dialect, c.reading).map(w => w.text);
  const prefix = all.slice(0, all.length - c.args.length - 1);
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
  return mergeCheck({ pr: selector, repo, cwd, session: deps.session, provider: deps.provider }, deps);
}

// Whether the PR (a number, URL or branch; the branch checked out in cwd when absent) may merge now. A
// pass holds the repo's merge lock for the merge that follows. session: the asking session's id as its
// agent's hook names it, when it does; provider: that agent, when it is not Claude Code. expectedHead:
// the head the merge is tied to, when the caller names one.
export function mergeCheck({ pr: selector, repo, expectedHead, cwd, session, provider }, deps) {
  const target = [...(selector ? [String(selector)] : []), ...(repo ? ['-R', repo] : [])];
  let pr;
  try {
    pr = JSON.parse(deps.gh(cwd, ['pr', 'view', ...target, '--json', 'number,url,headRefOid,baseRefName,state,statusCheckRollup,comments,labels']));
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
    const reason = gate(pr, repo, cwd, { ...deps, provider, asking: askingSessions(session, deps.host) }) ?? dropFastLaneLabel(pr, lockRepo, cwd, deps);
    passed = !reason;
    return reason;
  } finally {
    if (!passed) deps.mergeLock.release(lockRepo, lock.held);
  }
}

const mergeBusy = (repo, holder, pr) => `Another merge in ${repo} holds the merge lock (${holder.pr}, head ${String(holder.head ?? '').slice(0, 7)}): bstack merges one PR at a time per repo. Wait a minute and retry. Once it has merged, ${pr.baseRefName} has a new tip: git fetch origin ${pr.baseRefName}, merge origin/${pr.baseRefName} into the branch, push, let the checks run on the new head, then merge.`;

// A head that lacks a commit of its base branch was checked and judged without it: a merge that GitHub
// shows as clean can still break the base (#349). Fails closed when GitHub does not answer. Null, or { reason }
// with the tip the head lacks when GitHub named it.
function staleBase(pr, repo, cwd, deps) {
  const base = pr.baseRefName;
  const short = pr.headRefOid.slice(0, 7);
  if (!PLAIN_BRANCH.test(base ?? '')) return { reason: `The base branch name ${JSON.stringify(base)} cannot go into a GitHub API path as it is, so bstack cannot check that ${short} contains its tip. The gate fails closed.` };
  let behind;
  let tip;
  try { [behind, tip] = String(deps.gh(cwd, ['api', `repos/${repo}/compare/${base}...${pr.headRefOid}`, '--jq', '[.behind_by, .base_commit.sha] | @tsv'])).trim().split('\t'); }
  catch (e) { return { reason: `bstack could not read whether ${short} contains the tip of ${base} (${firstLine(e)}). Retry the merge; the gate fails closed.` }; }
  if (behind === '0') return null;
  if (!/^\d+$/.test(behind ?? '')) return { reason: `bstack could not read whether ${short} contains the tip of ${base} (GitHub answered ${JSON.stringify(behind)}). Retry the merge; the gate fails closed.` };
  return { tip, reason: `Head ${short} lacks ${behind} commit${behind === '1' ? '' : 's'} of ${base} (tip ${String(tip).slice(0, 7)}): its checks and verdict prove the head, not what would land on ${base}. Get a fresh base: git fetch origin ${base}, merge origin/${base} into the branch, push, let the checks run on the new head (node "${CHECKS_SCRIPT}" in a repo with .github/bstack-checks.txt runs only its fast tier when the merge left the PR diff unchanged), then merge again. The verdict carries across that merge-in.` };
}

export const recordRef = base => `refs/bstack/train-record/${encodeURIComponent(base)}`;

const SHA = /^[0-9a-f]{40}$/;
const brief = sha => String(sha).slice(0, 7);

// What in a train's record does not fit this head merging onto a base with this tree, or null.
function recordDiffers(record, pr, tree) {
  const members = Array.isArray(record?.members) ? record.members : [];
  if (record?.version !== 1 || record.state !== 'green' || record.failures || !members.length) return 'its record is not the record of a passed check';
  if (record.base?.branch !== pr.baseRefName) return `its record is for ${record.base?.branch}, not ${pr.baseRefName}`;
  if (members.some((m, i) => ![m.before, m.after].every(t => SHA.test(t)) || m.before !== (i ? members[i - 1].after : record.base.tree))) return 'the trees in its record do not follow each other';
  const own = members.filter(m => m.pr === pr.number);
  if (own.length !== 1) return `its record names #${pr.number} ${own.length} times`;
  const [{ head, before }] = own;
  if (head !== pr.headRefOid) return `its record covers head ${brief(head)} of #${pr.number}`;
  if (before !== tree) return `${pr.baseRefName} has the tree ${brief(tree)}, and the record expects ${brief(before)} before #${pr.number}, member ${members.indexOf(own[0]) + 1} of ${members.length}`;
  return null;
}

// Whether a merge train checked this head on a base with the tree the base has at tip: { holds }, { differs } with what
// does not fit, or neither when no train took the head. A read that fails is a difference.
function trainCovers(pr, repo, tip, cwd, deps) {
  const api = (...args) => String(deps.gh(cwd, ['api', ...args]));
  try {
    const status = JSON.parse(api(`repos/${repo}/commits/${pr.headRefOid}/statuses?per_page=100`)).find(s => s.context === TRAIN_CONTEXT);
    if (!status) return {};
    if (!isAccount(status.creator?.login, pr.account)) return { differs: `its ${TRAIN_CONTEXT} status is from ${status.creator?.login ?? 'an unknown account'}, not from ${pr.account}` };
    if (status.state !== 'success') return { differs: `its ${TRAIN_CONTEXT} status is ${status.state}` };
    const commit = /\/commit\/([0-9a-f]{40})$/.exec(status.target_url ?? '')?.[1];
    if (!commit || status.target_url !== `https://github.com/${repo}/commit/${commit}`) return { differs: `its ${TRAIN_CONTEXT} status links no record in ${repo}` };
    const [newest, message, tree] = [
      [`repos/${repo}/git/ref/${recordRef(encodeURIComponent(pr.baseRefName)).slice('refs/'.length)}`, '--jq', '.object.sha'],
      [`repos/${repo}/git/commits/${commit}`, '--jq', '.message'],
      [`repos/${repo}/git/commits/${tip}`, '--jq', '.tree.sha'],
    ].map(args => api(...args).trim());
    if (newest !== commit) return { differs: `its record ${brief(commit)} is not the newest train record of ${pr.baseRefName}` };
    const differs = recordDiffers(JSON.parse(message), pr, tree);
    return differs ? { differs } : { holds: true };
  } catch (e) { return { differs: `bstack could not read its record (${firstLine(e)})` }; }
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

// The asking session as a verdict records it: the id its hook names and the ones its environment names,
// read the way the verdict command reads its own.
export const askingSessions = (session, host) => [session, host?.env?.T3CODE_THREAD_ID, host?.env?.CLAUDE_CODE_SESSION_ID].map(sessionKey).filter(Boolean);

// A verdict recorded as written by the session asking to merge. Mistake-proof, not forgery-proof (#391):
// a verdict without a recorded session, or an asker that names none, passes. It comes before the branches
// that honour the owner's OK: that OK covers what a judge found, never a missing independent judge.
function selfJudged(verdict, asking, url) {
  const recorded = verdict.result.author?.session;
  if (!recorded || !asking.includes(recorded)) return null;
  return `The verdict for ${verdict.from.slice(0, 7)} was posted from session ${recorded}, the session asking to merge: whoever built a change never judges it. Start bstack:judge as a fresh session given only the PR, on ${url}; its verdict replaces this one. An OK comment does not lift this.`;
}

const howToJudge = (pr, provider) => (provider === 'antigravity'
  ? `Use the judge skill in a fresh session given only PR ${pr.number} in ${repoOfUrl(pr.url)}; it posts the verdict with verdict.mjs post <report-file>.`
  : `Run the bstack:judge agent on ${pr.url}; its hook posts the verdict.`);

function gate(pr, repo, cwd, deps) {
  const sha = pr.headRefOid;
  const short = sha.slice(0, 7);
  let risked;
  const assess = () => (risked ??= prRisk(pr, repo, cwd, deps));
  const unposted = postSaved(pr, cwd, deps, assess);
  if (unposted) return unposted;
  const stale = staleBase(pr, repoOfUrl(pr.url), cwd, deps);
  const train = stale?.tip ? trainCovers(pr, repoOfUrl(pr.url), stale.tip, cwd, deps) : {};
  if (stale && !train.holds) return `${stale.reason}${train.differs ? ` A merge train took this head, but it does not merge on that: ${train.differs}.` : ''}`;

  const assessed = assess();
  if (assessed.refused) return assessed.refused;
  const { prRepo, readPolicy, unreadable, extraPaths, exposure, risk, plan } = assessed;
  const ci = ciState(pr.statusCheckRollup);
  if (risk.tier === 0 && (ci.ok || !train.holds)) return postDocsOnly(pr, cwd, deps);

  if (!ci.ok) return `CI is not green on ${short}: ${ci.detail}. node "${CHECKS_SCRIPT}" posts the status for the pushed head; a workflow is watched with gh pr checks ${pr.url} --watch. Flaky: rerun once. Caused by the change: fix it. Never weaken the check.`;
  let baseline;
  try { baseline = readPolicy(BASELINE); }
  catch (e) { return unreadable(BASELINE, e); }
  const checked = pr.statusCheckRollup.some(c => c.context === CHECKS_CONTEXT && c.state === 'SUCCESS');
  if (baseline.trim() && !checked) return `${pr.baseRefName} carries ${BASELINE}, so the comment ratchet must pass on ${short}, and it has no ${CHECKS_CONTEXT} success. Run node "${CHECKS_SCRIPT}" on the pushed head; it posts ${CHECKS_CONTEXT}.`;
  const fastRefused = fastChecksRefused(pr, prRepo, extraPaths, cwd, deps);
  if (fastRefused) return fastRefused;
  const judgeRow = rowFor('judge', { tier: risk.tier, riskPath: plan.flow === 'rounds' });
  if (!judgeRow || judgeRow.needed === false) return null;

  const why = risk.reasons.length ? ` (${risk.reasons.slice(0, 3).join('; ')})` : '';
  try { pr.results ??= judgedResults(pr, prRepo, args => deps.gh(cwd, args)); }
  catch (e) { return unreadStatuses(pr, e); }
  const stillOpen = (maskedOnly, lead = '') => {
    let open;
    try { open = openBlocking(pr, { cwd, deps, repo: prRepo, extraPaths, maskedOnly }); }
    catch (e) { return `bstack could not check whether a blocking result on an earlier commit of ${pr.url} is still open (${String(e.message ?? e).split('\n')[0]}). Retry the merge; the gate fails closed.`; }
    return open && `${lead}The ${open.label} on ${open.on === sha ? 'head ' : ''}${open.on.slice(0, 7)} is blocking. No later result of another judge clears it, only a commit that changes the PR diff. Fix it, push a new head, and run bstack:judge on it.`;
  };
  const rounds = blockingRounds(pr.results);
  const capped = rounds >= INTERROGATE_ROUNDS;
  const masked = !capped && stillOpen(true);
  if (masked) return masked;
  const judged = carrier(pr, risk, { cwd, deps, repo: prRepo, extraPaths, exposure });
  const verdict = judged('verdict');
  let ownerOkd;
  const ownerOk = () => (ownerOkd ??= judged.carriedFrom(userOkShas(pr.comments), "owner's OK"));
  const ownerSaw = ({ from }) => Boolean(ownerOk().from) && !(ownerOk().merges ?? []).includes(from);
  const allow = (results, by = ownerOk().from ? 'owner' : null) => postCarried(pr, risk, results, cwd, deps) ?? postOk(pr, verdict, by, cwd, deps);
  const atCap = () => {
    const by = ownerOk().from ? 'owner' : orchestratorOkFor(pr.comments, sha) ? 'orchestrator' : null;
    const refused = by === 'orchestrator' ? failedConditions(CAP_RISK_CONDITIONS, assessed) : [];
    if (by && !refused.length) return allow(verdict.result ? [verdict] : [], by);
    const notHeld = `${ownerOk().note ?? ''}${refused.length ? ` The orchestrator's OK on ${short} does not hold: ${refused.join('; ')}.` : ''}`;
    return `${rounds} rounds found blocking findings: stop and report to the user what is fixed, what is open and your recommendation; a lane stops with state capped and its open findings, and asks no one.${notHeld} The guard merges ${short} only after the orchestrator's OK, or after the user comments this line on the PR: bstack-user-ok sha=${sha}`;
  };
  const unreadAtCap = () => `${rounds} rounds found blocking findings, and no verdict counts for head ${short}.${verdict.note} ${verdict.unread.cutOff
    ? 'No OK lets it through while bstack cannot tell which verdict carries: stop and report to the user; a lane stops with state capped and its open findings, and asks no one.'
    : 'Retry the merge; the gate fails closed.'}`;
  if (capped && !verdict.result) return verdict.unread ? unreadAtCap() : atCap();
  if (!verdict.result) {
    const lane = fastLane(pr, assessed, cwd, deps);
    if (lane.open && !train.holds) return lane.missing ?? markFastLane(pr, prRepo, cwd, deps);
    return `Tier ${risk.tier}${why}: no verdict for head ${short}.${verdict.note ?? ''}${lane.note ?? ''} ${howToJudge(pr, deps.provider)}`;
  }
  const self = selfJudged(verdict, deps.asking ?? [], pr.url);
  if (self) return self;
  if (verdict.result.result === 'FAIL' && !(capped && verdict.result.by === 'judge')) return `The latest verdict for ${verdict.from.slice(0, 7)} is FAIL. Fix it, push, and run bstack:judge again.`;
  if (verdict.result.result === 'UNPROVEN' && !ownerSaw(verdict)) return `The latest verdict for ${verdict.from.slice(0, 7)} is UNPROVEN.${ownerOk().from ? ` The owner's OK on ${ownerOk().from.slice(0, 7)} came before this verdict.` : ownerOk().note ?? ''} Report this to the owner, and ask the builder for no fix. Owner: ${unprovenText(verdict.result.missing, sha)}`;
  if (capped) return atCap();
  if (risk.tier === 2) {
    if (verdict.result.result === 'UNPROVEN' && verdict.result.by === 'judge') {
      return stillOpen(false, "The owner's OK covers the UNPROVEN judge verdict only. ") || allow([verdict]);
    }
    if (plan.flow === 'once') return interrogatedOnce(pr, verdict, why, { cwd, deps, repo: prRepo }) ?? allow([verdict]);
    const inter = judged('interrogate');
    if (!inter.result) return `Tier 2${why}: run bstack:judge on head ${short} before merging, and get the user's OK if a revert cannot undo it.${inter.note ?? ''}`;
    if (inter.result.blocking > 0) return `Interrogate found ${inter.result.blocking} blocking finding(s) on ${inter.from.slice(0, 7)}. Fix them through the bug-fix playbook, push, and run bstack:judge on the new head.`;
    if (plan.policyChange && !ownerOk().from) return `This PR changes ${RISK_PATHS} or ${EXPOSURE}.${ownerOk().note ?? ''} The guard merges ${short} only after the user comments this line on the PR: bstack-user-ok sha=${sha}`;
    return allow([verdict, inter]);
  }
  return allow([verdict]);
}

// Whether a PR without a verdict takes the fast lane: { open: true, missing } when its diff is UI only and
// nothing speaks against it, missing being what its head lacks; else { note }, why a UI-only PR does not.
// Closed on every doubt: a read that fails closes the lane, never the gate.
function fastLane(pr, { diff, prRepo, readPolicy, readFile, extraPaths }, cwd, deps) {
  try {
    const exposure = exposureOf(readPolicy(EXPOSURE));
    if (exposure !== 'internal') return {};
    const risk = riskTier(diff, { extraPaths, readFile, exposure, onFailedRead: e => { throw e; } });
    if (!uiOnly(diff, risk, { exposure }).uiOnly) return {};
    const unsettled = judgedNotPass(pr);
    if (unsettled) return { note: ` It changes only UI files, but ${unsettled}, so it needs a verdict.` };
    const branch = String(deps.gh(cwd, ['api', '--jq', '.default_branch', `repos/${prRepo}`])).trim();
    if (pr.baseRefName !== branch) return { note: ` It changes only UI files, but the batch that judges those afterwards reads only ${branch || 'the default branch, which GitHub did not name'}.` };
  } catch (e) { return { note: ` bstack could not check whether it needs none (${firstLine(e)}).` }; }
  return { open: true, missing: browserMissing(pr) };
}

const DROPPED = 'bstack dropped the ';
const UNPLACED = 'a judge result saved while GitHub did not answer is not on its head and not a PASS';
const notPass = (kind, result) => (kind === 'interrogate' ? result.blocking > 0 : !/^PASS/.test(result.result));

// A result of a judge that is not a PASS, on any commit of the PR, as text. The report comments count too: a
// result whose status GitHub refused is only there.
function judgedNotPass(pr) {
  if (pr.unplaced) return UNPLACED;
  for (const { body } of [...pr.results, ...pr.comments]) {
    if (String(body ?? '').startsWith(DROPPED)) return UNPLACED;
    for (const kind of Object.keys(KINDS)) {
      const sha = shaOf(kind, body);
      const result = sha && latestFor(kind, [{ body }], sha);
      if (result && notPass(kind, result)) return `${sha.slice(0, 7)} has the ${LABELS[kind](result)}`;
    }
  }
  return null;
}

function browserMissing(pr) {
  const short = pr.headRefOid.slice(0, 7);
  const states = pr.statusCheckRollup.filter(c => c.context === BROWSER_CONTEXT).map(c => String(c.state).toLowerCase());
  const bad = states.length ? states.find(state => state !== 'success') : 'missing';
  return bad ? `This PR changes only UI files, so it merges without a verdict, but ${BROWSER_CONTEXT} is ${bad} on ${short}. Run the app at the head and at its base, then node "${BROWSER_CHECK_SCRIPT}" <origin> <changed pages> --pr ${pr.number} --base <base origin>, and fix what it finds.` : null;
}

// The label goes first: the batch finds its PRs by it alone.
function markFastLane(pr, repo, cwd, deps) {
  const labels = args => JSON.parse(deps.gh(cwd, ['api', '-X', ...args, '--jq', '[.[].name]']));
  try {
    const set = labels(['POST', `repos/${repo}/issues/${pr.number}/labels`, '-f', `labels[]=${FAST_LANE}`]);
    if (!set.includes(FAST_LANE)) throw new Error(`GitHub answered with the labels ${JSON.stringify(set)}`);
    if (set.includes(FAST_LANE_JUDGED)) labels(['DELETE', `repos/${repo}/issues/${pr.number}/labels/${FAST_LANE_JUDGED}`]);
  } catch (e) { return `bstack could not set the label ${FAST_LANE} on ${pr.url}, without ${FAST_LANE_JUDGED} (${firstLine(e)}), and the batch that judges it after the merge would never see it. Retry the merge; the gate fails closed.`; }
  try { deps.gh(cwd, fastLaneStatusArgs(pr.url, pr.headRefOid)); }
  catch (e) { return `bstack could not post the fast-lane ${STATUS_CONTEXTS.judge} status on ${pr.headRefOid.slice(0, 7)} (${firstLine(e)}), and a repo that requires it refuses the merge without it. Retry the merge; the gate fails closed.`; }
  pr.inFastLane = true;
  return null;
}

// A label from an earlier try, or set by hand, would send a judged PR to the batch.
function dropFastLaneLabel(pr, repo, cwd, deps) {
  if (pr.inFastLane || !(pr.labels ?? []).some(l => l.name === FAST_LANE)) return null;
  try { deps.gh(cwd, ['api', '-X', 'DELETE', `repos/${repo}/issues/${pr.number}/labels/${FAST_LANE}`]); }
  catch (e) {
    if (!/HTTP 404/.test(`${e?.message ?? e}\n${e?.stderr ?? ''}`)) return `bstack could not remove the label ${FAST_LANE} from ${pr.url}, which merges through the normal gate (${firstLine(e)}). Retry the merge; the gate fails closed.`;
  }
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
  return { diff, prRepo, readPolicy, unreadable, extraPaths, exposure, risk, readFile, plan: gatePlan(diff, risk.tier, { extraPaths }) };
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

// Verdict and interrogate results of a PR, read from the statuses on every commit of the PR and on
// its head, shaped like the hook's comments. Throws when GitHub does not answer.
export function judgedResults(pr, repo, gh) {
  const [owner, name] = String(repo).split('/');
  const out = gh(['api', 'graphql', '--paginate', '--jq', STATUS_LINES, '-f', `query=${STATUSES_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
    '-f', `head=${pr.headRefOid}`, '-F', `number=${pr.number}`]);
  const lines = new Set(String(out).split(/\r?\n/).filter(Boolean));
  return statusRecords([...lines].map(line => JSON.parse(line)), pr.url);
}

const unreadStatuses = (pr, e) => `bstack could not read the verdict statuses of ${pr.url} (${String(e.message ?? e).split('\n')[0]}). Retry the merge; the gate fails closed.`;

// Flow once: a result on any commit of the PR counts. A blocking result stays open until a
// later clean result on the head, or until a PR commit outside the merge-in chain of the head follows
// it and a verdict is posted after it. A blocking result on a commit not in the PR stays open.
function interrogatedOnce(pr, verdict, why, { cwd, deps, repo }) {
  const head = pr.headRefOid;
  const results = pr.results.filter(c => shaOf('interrogate', c.body));
  let commits = [];
  if (results.some(c => shaOf('interrogate', c.body) !== head)) {
    try { commits = prCommits(args => deps.gh(cwd, ['api', ...args]), repo, pr.number); }
    catch (e) { return `bstack could not read the commits of ${pr.url} (${String(e.message ?? e).split('\n')[0]}). Retry the merge; the gate fails closed.`; }
  }
  const inPr = new Set([head, ...commits.map(c => c.sha)]);
  const chain = mergeInChain(commits, head);
  const judgedOn = c => shaOf('interrogate', c.body);
  const blockingOf = c => latestFor('interrogate', [c], judgedOn(c)).blocking;
  const lastAt = cs => Math.max(...cs.map(timeOf));
  const cleanOnHeadAt = lastAt(results.filter(c => judgedOn(c) === head && !blockingOf(c)));
  const verdictAt = lastAt(pr.results.filter(c => shaOf('verdict', c.body) === verdict.from));
  const fixed = c => inPr.has(judgedOn(c)) && !chain.includes(judgedOn(c)) && verdictAt > timeOf(c);
  const open = results.filter(c => blockingOf(c) && !(cleanOnHeadAt > timeOf(c)) && !fixed(c)).sort((a, b) => timeOf(b) - timeOf(a))[0];
  if (open) return `Interrogate found ${blockingOf(open)} blocking finding(s) on ${judgedOn(open).slice(0, 7)}. Fix each as a failing test that now passes, push, and run bstack:judge on the new head.`;
  if (!results.some(c => inPr.has(judgedOn(c)))) return `Tier 2${why}: run bstack:judge on head ${head.slice(0, 7)} before merging, and get the user's OK if a revert cannot undo it.`;
  return null;
}

const BLOCKS = { verdict: r => r?.result === 'FAIL', interrogate: r => r?.blocking > 0 };

// The newest result of each judge (the judge, and before #254 the reviewer and adversary) on exactly
// this head that blocks, as labels, with masked true when a newer result of another judge on the head does not block: a judge
// never clears another judge's blocking result on the same head.
export function blockingOnHead(results, sha) {
  return Object.keys(BLOCKS).flatMap(kind => {
    const mine = (results ?? []).filter(c => shaOf(kind, c.body) === sha);
    const masked = !BLOCKS[kind](latestFor(kind, mine, sha));
    return [...new Set(mine.map(c => c.by ?? kind))]
      .map(source => latestFor(kind, mine.filter(c => (c.by ?? kind) === source), sha))
      .filter(BLOCKS[kind]).map(r => ({ label: LABELS[kind](r), masked }));
  });
}

// The blocking result still open for this head: the newest of a judge on the head, or one on an
// earlier commit that the head carries with the same PR diff (only merges of the base branch followed
// it). Only a commit that changes the PR diff closes it. maskedOnly keeps only those a newer result of
// another judge on the same commit hides. Returns { label, on, masked } or null; throws when GitHub
// does not answer.
export function openBlocking(pr, { cwd, deps, repo, extraPaths, maskedOnly = false }) {
  const head = pr.headRefOid;
  const open = s => blockingOnHead(pr.results, s).filter(b => !maskedOnly || b.masked);
  if (open(head).length) return { ...open(head)[0], on: head };
  const blocked = new Set((pr.results ?? []).flatMap(c => Object.keys(BLOCKS).map(kind => shaOf(kind, c.body)))
    .filter(s => s && s !== head && open(s).length));
  if (!blocked.size) return null;
  if (!PLAIN_BRANCH.test(pr.baseRefName ?? '')) throw new Error(`the base branch name ${JSON.stringify(pr.baseRefName)} cannot go into a GitHub API path as it is`);
  const api = args => deps.gh(cwd, ['api', ...args]);
  const diffAt = s => api(['-H', 'Accept: application/vnd.github.diff', `repos/${repo}/compare/${pr.baseRefName}...${s}`]);
  const carried = prMergeInChain(api, repo, pr.number, head).slice(1).filter(s => blocked.has(s));
  if (!carried.length) return null;
  const headDiff = diffAt(head);
  const on = carried.find(s => sameChange(diffAt(s), headDiff, tierZeroDocs(extraPaths)).same);
  return on ? { ...open(on)[0], on } : null;
}

// --- results judged on an older head, carried across merge-ins of the base branch -------------------
export const LABELS = {
  verdict: r => `${r.by ?? 'reviewer'} verdict ${r.result}`,
  judge: r => `judge verdict ${r.result}`,
  interrogate: r => `interrogate result confirmed=${r.confirmed} blocking=${r.blocking}`,
};
const shortList = paths => paths.slice(0, 3).join(', ') + (paths.length > 3 ? ` and ${paths.length - 3} more` : '');

export function carrier(pr, risk, { cwd, deps, repo, extraPaths, exposure }) {
  const head = pr.headRefOid;
  const base = pr.baseRefName;
  const api = args => deps.gh(cwd, ['api', ...args]);
  const diffs = new Map();
  const diffAt = sha => {
    if (!diffs.has(sha)) diffs.set(sha, api(['-H', 'Accept: application/vnd.github.diff', `repos/${repo}/compare/${base}...${sha}`]));
    return diffs.get(sha);
  };
  const checks = new Map();
  let chain;

  const loadChain = () => {
    if (!PLAIN_BRANCH.test(base ?? '')) throw new Error(`the base branch name ${JSON.stringify(base)} cannot go into a GitHub API path as it is`);
    return prMergeInChain(api, repo, pr.number, head);
  };

  const check = (from, merges) => {
    const change = sameChange(diffAt(from), diffAt(head), tierZeroDocs(extraPaths));
    if (change.binary.length) return { refused: `the PR diff has binary files (${shortList(change.binary)})` };
    if (!change.same) return { refused: `the PR diff changed${change.changed.length ? ` in ${shortList(change.changed)}` : ''}` };
    const readFile = ghFileReader(args => deps.gh(cwd, args), repo, from);
    const onFailedRead = e => { throw e; };
    const tierBefore = riskTier(diffAt(from), { extraPaths, exposure, readFile, onFailedRead }).tier;
    if (risk.tier > tierBefore) return { refused: `the risk tier rose from ${tierBefore} to ${risk.tier}` };
    if (risk.tier === 2 && change.overlap.length) return { refused: `${base} changed ${shortList(change.overlap)}, which this tier 2 PR also changes` };
    return { merges, fingerprint: change.fingerprint, tierBefore };
  };

  const carriedFrom = (shas, what) => {
    if (shas.has(head)) return { from: head };
    if (!shas.size) return {};
    const named = `The ${what} on ${[...shas].map(s => s.slice(0, 7)).join(', ')} does not carry to ${head.slice(0, 7)}`;
    try {
      chain ??= loadChain();
      const at = chain.findIndex(s => shas.has(s));
      if (at < 0) return { note: ` ${named}: the commits after it are not only merges of ${base}.` };
      const from = chain[at];
      if (!checks.has(from)) checks.set(from, check(from, chain.slice(0, at)));
      const proof = checks.get(from);
      if (proof.refused) return { note: ` The ${what} on ${from.slice(0, 7)} does not carry to ${head.slice(0, 7)}: ${proof.refused}.` };
      return { from, ...proof };
    } catch (e) {
      return { unread: e, note: ` ${named}: bstack could not check it (${firstLine(e)}); ${e.cutOff ? 'no retry helps' : 'a retry may be enough'}.` };
    }
  };

  const judged = kind => {
    const own = latestFor(kind, pr.results, head);
    if (own) return { result: own, from: head };
    const carried = carriedFrom(new Set(pr.results.map(c => shaOf(kind, c.body)).filter(s => s && s !== head)), kind);
    return carried.from ? { result: latestFor(kind, pr.results, carried.from), kind, ...carried } : { result: null, ...carried };
  };
  return Object.assign(judged, { carriedFrom });
}

function carriedComment(pr, risk, carried) {
  const head = pr.headRefOid;
  const short = s => s.slice(0, 7);
  const lines = ['<!-- bstack-carried v1 -->', `The merge guard used results judged on an older head for head ${head}:`];
  for (const r of carried) lines.push(`- ${LABELS[r.kind](r.result)}, judged on ${r.from}`);
  for (const r of new Map(carried.map(c => [c.from, c])).values()) {
    lines.push('', `Why the result on ${short(r.from)} holds for ${short(head)}:`,
      `- Every commit after it is a merge of ${pr.baseRefName}: ${r.merges.map(short).join(', ')}.`,
      `- The PR diff is the same on both heads: ${r.fingerprint} (index lines and hunk headers left out; docs files by their added and removed lines).`,
      `- Risk tier ${r.tierBefore} on ${short(r.from)}, ${risk.tier} on ${short(head)}.`,
      ...(risk.tier === 2 ? [`- ${pr.baseRefName} changed none of the files this PR changes, other than docs.`] : []));
  }
  lines.push(`- CI is green on ${short(head)}.`);
  return `${lines.join('\n')}\n`;
}

function postDocsOnly(pr, cwd, deps) {
  try { deps.gh(cwd, docsOnlyStatusArgs(pr.url, pr.headRefOid)); }
  catch (e) { return `bstack could not post the docs-only ${STATUS_CONTEXTS.judge} status on ${pr.headRefOid.slice(0, 7)} (${String(e.message ?? e).split('\n')[0]}), and a repo that requires it refuses the merge without it. Retry the merge; the gate fails closed.`; }
  return null;
}

// A merge the owner's or the orchestrator's OK lets through without a judge PASS. Keeps the judge's
// comment as the target, so the rounds reader still finds its findings; written once per head.
function postOk(pr, verdict, by, cwd, deps) {
  const head = pr.headRefOid;
  if (/^PASS/.test(verdict.result?.result ?? '') || !by || pr.results.some(r => r.okOn === head)) return null;
  const judged = verdict.result && (latestFor('judge', pr.results, verdict.from) ?? verdict.result);
  const comment = judged && pr.results.find(r => r.comment && shaOf('judge', r.body) === verdict.from)?.comment;
  try { deps.gh(cwd, okStatusArgs(by, pr.url, head, judged, judged && verdict.from !== head ? verdict.from : null, comment && `${pr.url}#issuecomment-${comment}`)); }
  catch (e) { return `bstack could not post the ${by}-OK ${STATUS_CONTEXTS.judge} status on ${head.slice(0, 7)} (${String(e.message ?? e).split('\n')[0]}), and a repo that requires it refuses the merge without it. Retry the merge; the gate fails closed.`; }
  return null;
}

// A carried verdict also writes bstack/judge, the context a repo requires on GitHub, unless an OK
// already wrote it: the newest bstack/judge on a head the gate lets through stays a success.
const carriedStatuses = (carried, okd) => carried.flatMap(r => (r.kind === 'verdict' ? [r, ...(okd ? [] : [{ ...r, kind: 'judge' }])] : [r]));

function postCarried(pr, risk, results, cwd, deps) {
  const carried = results.filter(r => r.from !== pr.headRefOid);
  if (!carried.length) return null;
  const body = carriedComment(pr, risk, carried);
  try {
    if (!pr.comments.some(c => String(c.body ?? '').trim() === body.trim())) deps.postComment(cwd, pr.url, body);
    for (const r of carriedStatuses(carried, (pr.results ?? []).some(c => c.okOn === pr.headRefOid))) deps.postStatus(cwd, pr.url, pr.headRefOid, r.kind, r.result, r.from);
  }
  catch (e) { return `bstack could not post why the result on ${carried[0].from.slice(0, 7)} holds for ${pr.headRefOid.slice(0, 7)} (${String(e.message ?? e).split('\n')[0]}). Retry the merge; the gate fails closed.`; }
  return null;
}

// Verdicts the hook saved while GitHub did not answer: post the ones it accepted for this head or for
// a head it moved from only by merges of the base branch, drop other heads, empty entries, entries
// a verdict of the same kind posted since then has replaced and entries the merge does not need. A result
// for another head that is not a PASS stays saved, and keeps the PR out of the fast lane.
function postSaved(pr, cwd, deps, assess) {
  const repo = repoOfUrl(pr.url);
  if (!repo) return null;
  let chain;
  for (const { file, entry } of deps.pending.list(repo, String(pr.number))) {
    const body = String(entry.body ?? '');
    const savedHead = entry.head ?? entry.sha;
    const result = entry.kind in KINDS && latestFor(entry.kind, [{ body }], entry.sha);
    try { pr.results ??= judgedResults(pr, repo, args => deps.gh(cwd, args)); }
    catch (e) { return unreadStatuses(pr, e); }
    if (!result || replaced(entry, pr.results)) { deps.pending.remove(file); continue; }
    if (savedHead !== pr.headRefOid) {
      const { refused: unassessed, risk } = assess();
      if (unassessed) return unassessed;
      if (notNeeded(entry, result, risk.tier, pr)) { deps.pending.remove(file); continue; }
      try { chain ??= prMergeInChain(args => deps.gh(cwd, ['api', ...args]), repo, pr.number, pr.headRefOid); }
      catch (e) {
        if (e.cutOff) {
          const stopped = dropWithNote(pr, { file, entry, result, savedHead }, e, cwd, deps);
          if (stopped) return stopped;
          continue;
        }
        return `bstack could not read the commits of ${pr.url} to post the ${entry.kind} it saved for ${String(savedHead).slice(0, 7)} (${String(e.message ?? e).split('\n')[0]}). Retry the merge; the gate fails closed.`;
      }
      if (!chain.includes(savedHead)) {
        if (notPass(entry.kind, result)) pr.unplaced = true;
        else deps.pending.remove(file);
        continue;
      }
    }
    const unposted = e => `bstack could not post the ${entry.kind} it saved for ${String(savedHead).slice(0, 7)} (${String(e.message ?? e).split('\n')[0]}). Retry the merge; the gate fails closed.`;
    let refused = null;
    try { deps.postStatus(cwd, pr.url, entry.sha, entry.kind, result, null, entry.comment, entry.at, entry.by); }
    catch (e) {
      if (transient(e)) return unposted(e);
      refused = e;
    }
    try {
      const posted = entry.comment || pr.comments.some(c => String(c.body ?? '').trim() === body.trim());
      if (!posted) deps.postComment(cwd, pr.url, body);
      if (refused) deps.postComment(cwd, pr.url, commentOnlyNote(entry, refused));
    } catch (e) {
      if (transient(e)) return unposted(e);
      const kept = Boolean(refused) && notPass(entry.kind, result);
      if (!kept) deps.pending.remove(file);
      return commentRefused(pr, entry, e, refused, kept);
    }
    pr.results.push(...recordsOf(entry.kind, entry.sha, body, entry.at ?? new Date().toISOString(), recordedAuthor(entry.by)));
    deps.pending.remove(file);
  }
  return null;
}

// Whether the merge is decided without a result saved for an older head: a docs-only PR needs none, and
// the head's own result of the kind goes first. At tier 2 a blocking one stays open until a later PASS
// on the head.
function notNeeded(entry, result, tier, pr) {
  if (tier === 0) return true;
  const own = latestFor(entry.kind, pr.results, pr.headRefOid);
  if (!own) return false;
  const blocking = result.result === 'FAIL' || result.blocking > 0;
  if (tier < 2 || !blocking) return true;
  const ownAt = Math.max(...pr.results.filter(c => shaOf(entry.kind, c.body) === pr.headRefOid).map(timeOf));
  const passed = entry.kind === 'interrogate' ? own.blocking === 0 : /^PASS/.test(own.result);
  return passed && ownAt > timeOf({ body: entry.body, createdAt: entry.at });
}

// No retry can prove an entry on a PR whose commit list GitHub cuts off. Returns why the merge stops
// when the note could not be posted.
function dropWithNote(pr, { file, entry, result, savedHead }, cutOff, cwd, deps) {
  const note = `${DROPPED}${LABELS[entry.kind](result)} it saved for ${savedHead.slice(0, 7)}: ${firstLine(cutOff)}, so it cannot tell whether only merges of ${pr.baseRefName} followed that commit. The merge is decided without it.`;
  try { deps.postComment(cwd, pr.url, `${note}\n`); }
  catch (e) {
    if (transient(e)) return `bstack could not post why it drops the ${entry.kind} it saved for ${savedHead.slice(0, 7)} (${firstLine(e)}). Retry the merge; the gate fails closed.`;
    if (notPass(entry.kind, result)) { pr.unplaced = true; return null; }
    deps.pending.remove(file);
    return `${note} GitHub refused this note as a comment (${firstLine(e)}): retry the merge.`;
  }
  pr.comments.push({ body: note });
  deps.pending.remove(file);
  return null;
}

// A status GitHub refuses (a token without commit status permission) would refuse every later merge.
const commentOnlyNote = (entry, e) => `bstack could not post the ${STATUS_CONTEXTS[entry.kind]} status on ${entry.sha} (${firstLine(e)}), so this merge used the ${entry.kind} result saved for it from its comment only. Later merges read results from statuses: give the token permission to write commit statuses.\n`;

// A comment GitHub refuses for good would refuse every later merge, so its entry goes with this refusal.
// Kept is a FAIL or UNPROVEN whose status GitHub refused too: without its entry nothing would hold it.
const commentRefused = (pr, entry, e, statusRefused, kept) => `GitHub refused the ${entry.kind} comment saved for ${entry.sha.slice(0, 7)} (${firstLine(e)}), so bstack ${kept ? 'keeps it here, unused, until a later verdict replaces it' : 'removed the saved entry'}. ${statusRefused
  ? `GitHub refused its ${STATUS_CONTEXTS[entry.kind]} status too (${firstLine(statusRefused)}), so the result is lost: run a fresh bstack:judge agent for ${pr.url}.`
  : `Its ${STATUS_CONTEXTS[entry.kind]} status is posted, so the result holds without its report on the PR: retry the merge.`}`;

function replaced(entry, results) {
  const savedAt = Date.parse(entry.at ?? '') || 0;
  return results.some(c => shaOf(entry.kind, c.body) === entry.sha && timeOf(c) > savedAt);
}

const runKey = c => `${c.__typename ?? ''}|${c.workflowName ?? ''}|${c.name ?? c.context ?? 'check'}`;
const NEVER_STARTED = /^0001-01-01/;
const startTime = c => (!c.startedAt || NEVER_STARTED.test(c.startedAt) ? Infinity : Date.parse(c.startedAt) || Infinity);

const replacedBySuccess = (c, checks) =>
  c.conclusion === 'CANCELLED' &&
  checks.some(o => runKey(o) === runKey(c) && o.conclusion === 'SUCCESS' && startTime(o) > startTime(c));

const NOT_CI_CONTEXTS = new Set([...Object.values(STATUS_CONTEXTS), BROWSER_CONTEXT, TRAIN_CONTEXT]);

export function ciState(rollup) {
  const all = Array.isArray(rollup) ? rollup : [];
  const checks = all.filter(c => !replacedBySuccess(c, all) && !NOT_CI_CONTEXTS.has(c.context));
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
