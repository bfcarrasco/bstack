import { repoOfUrl } from './pending.mjs';

export const CHECKS_CONTEXT = 'bstack/checks';
export const BROWSER_CONTEXT = 'bstack/browser';
export const TRAIN_CONTEXT = 'bstack/train';

const PR_FIELDS = 'number,url,title,headRefOid,baseRefName,baseRefOid,state';
const short = sha => String(sha).slice(0, 7);

export const ghFirstLine = err => String(err?.stderr || err?.message || err).trim().split(/\r?\n/)[0];

export function headState({ pr, repo }, { git, gh }) {
  const state = { head: git(['rev-parse', 'HEAD']).trim(), dirty: git(['status', '--porcelain']).trim() !== '', pr: null, prError: '' };
  try {
    state.pr = JSON.parse(gh(['pr', 'view', ...(pr ? [pr] : []), ...(repo ? ['-R', repo] : []), '--json', PR_FIELDS]));
  } catch (err) {
    state.prError = ghFirstLine(err);
  }
  return state;
}

export function postBlocker({ head, dirty, pr, prError }) {
  if (!pr) return `no PR (${prError})`;
  if (pr.state !== 'OPEN') return `no open PR (#${pr.number} is ${String(pr.state).toLowerCase()})`;
  if (!repoOfUrl(pr.url)) return `no repo in the PR url ${pr.url}`;
  if (head !== pr.headRefOid) return `head ${short(head)} differs from the PR head ${short(pr.headRefOid)}`;
  if (dirty) return 'uncommitted or untracked changes';
  return null;
}
