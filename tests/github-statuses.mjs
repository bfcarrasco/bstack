// The hook posts each result twice: a comment and a status. Fakes of GitHub serve the statuses of the
// result comments they hold, as the merge gate's status read prints them.
import { JUDGE_CONTEXT, commentResult, resultText } from '../plugins/bstack/scripts/lib/verdicts.mjs';

export const statusOf = (comment, prUrl) => {
  const result = commentResult(comment);
  return result && { sha: result.sha, context: JUDGE_CONTEXT, description: `${resultText(result)} pr=${prUrl.split('/').at(-1)}`, targetUrl: comment.id ? `${prUrl}#issuecomment-${comment.id}` : prUrl, createdAt: new Date(result.at).toISOString() };
};

export const statusLines = statuses => statuses.filter(Boolean).map(s => JSON.stringify(s)).join('\n');

// The gate reads the statuses of all commits of the PR at once, and the whole history of one commit.
const historySha = args => /^repos\/[\w.-]+\/[\w.-]+\/commits\/([0-9a-f]{40})\/statuses\?/.exec(args[2] ?? '')?.[1];
export const isStatusRead = args => args[0] === 'api' && args.includes('--paginate') && (args[1] === 'graphql' || Boolean(historySha(args)));
export const resultStatuses = (comments, prUrl, args = []) => statusLines((comments ?? []).map(c => statusOf(c, prUrl)).filter(s => !historySha(args) || s?.sha === historySha(args)));

// The account gh is logged in as, which the merge gate asks for. A fake comment that names no author is
// that account's own (GitHub always names one).
export const ACCOUNT = 'poster';
export const isAccountRead = args => args[0] === 'api' && args[1] === 'user';
const withAuthors = out => {
  const pr = JSON.parse(out);
  return pr.comments ? JSON.stringify({ ...pr, comments: pr.comments.map(c => ({ author: { login: ACCOUNT }, ...c })) }) : out;
};
export const commentRead = comment => JSON.stringify({ author: comment.author?.login ?? ACCOUNT, body: comment.body });

// The merge gate's read of whether the head contains the base tip, and its merge lock (#349). A fake
// GitHub that serves neither answers as a head with a fresh base and no other merge running.
export const BASE_TIP = 'f'.repeat(40);
export const isBaseRead = args => args[0] === 'api' && /\/compare\/.+\.\.\.[0-9a-f]{40}$/.test(args[1] ?? '') && String(args.at(-1)).includes('behind_by');
export const FREE_LOCK = { take: () => ({ held: { token: 'test' } }), release: () => {} };
export const freshBase = deps => ({
  mergeLock: FREE_LOCK,
  ...deps,
  gh: (cwd, args) => {
    if (isBaseRead(args)) return `0\t${BASE_TIP}\n`;
    if (isAccountRead(args)) return `${ACCOUNT}\n`;
    const out = deps.gh(cwd, args);
    return args[0] === 'pr' && args[1] === 'view' ? withAuthors(out) : out;
  },
});
