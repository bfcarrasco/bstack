// The fast tier of bstack/checks (#349): on a head whose only commits since a full run are merges of
// the base branch that leave the PR diff unchanged, the repo's fast commands (build or typecheck plus
// lint) stand in for the full list. A fast status links the commit of the full run it builds on.
import { PLAIN_BRANCH, prMergeInChain, sameChange } from './carry.mjs';
import { CHECKS_CONTEXT } from './checks-context.mjs';

export const FAST_CHECKS_FILE = '.github/bstack-checks-fast.txt';
const FULL_RUN_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/([0-9a-f]{40})$/;

export const fullRunUrl = (repo, sha) => `https://github.com/${repo}/commit/${sha}`;
export const fullRunOf = targetUrl => FULL_RUN_URL.exec(String(targetUrl ?? ''))?.[1] ?? null;
export const fastDescription = (sha, text) => `fast tier, full list on ${sha.slice(0, 7)}: ${text}`;

function checksOn(api, repo, sha) {
  const line = api([`repos/${repo}/commits/${sha}/status`, '--jq', `.statuses[] | select(.context == "${CHECKS_CONTEXT}") | [.state, (.target_url // "")] | @tsv`]).trim();
  if (!line) return null;
  const [state, targetUrl = ''] = line.split('\t');
  return { state, fast: Boolean(fullRunOf(targetUrl)) };
}

// The commit of the full run a fast run on the PR head builds on: the nearest commit before the head
// in its chain of base merges that has a full bstack/checks, when that run passed and the PR diff is the
// same on both. { from } or { refused }; throws when GitHub does not answer.
export function fullCheckBasis(api, repo, pr, isDocs) {
  const head = pr.headRefOid;
  const earlier = prMergeInChain(api, repo, pr.number, head).slice(1);
  if (!earlier.length) return { refused: `${head.slice(0, 7)} is not a merge of ${pr.baseRefName} into an earlier head of the PR` };
  const full = earlier.map(sha => ({ sha, run: checksOn(api, repo, sha) })).find(c => c.run && !c.run.fast);
  if (!full) return { refused: `no earlier head that only merges of ${pr.baseRefName} follow has a full ${CHECKS_CONTEXT} run` };
  if (full.run.state !== 'success') return { refused: `the full ${CHECKS_CONTEXT} run on ${full.sha.slice(0, 7)} is ${full.run.state}` };
  if (!PLAIN_BRANCH.test(pr.baseRefName ?? '')) throw new Error(`the base branch name ${JSON.stringify(pr.baseRefName)} cannot go into a GitHub API path as it is`);
  const diffAt = sha => api(['-H', 'Accept: application/vnd.github.diff', `repos/${repo}/compare/${pr.baseRefName}...${sha}`]);
  const change = sameChange(diffAt(full.sha), diffAt(head), isDocs);
  if (!change.same) return { refused: `the PR diff changed since the full run on ${full.sha.slice(0, 7)}${change.changed.length ? ` (${change.changed.slice(0, 3).join(', ')})` : ''}${change.binary.length ? ' or has binary files' : ''}` };
  return { from: full.sha };
}
