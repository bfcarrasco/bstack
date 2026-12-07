// The hook posts each result twice: a comment and a status. Fakes of GitHub serve the statuses of the
// result comments they hold, as the merge gate's status read prints them.
import { KINDS, STATUS_CONTEXTS, shaOf, timeOf } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const RESULT_TEXT = /^bstack-\w+: (.*) sha=[0-9a-f]{40}$/m;

export const statusOf = (comment, prUrl) => {
  const kind = Object.keys(KINDS).find(k => shaOf(k, comment.body));
  if (!kind) return null;
  const text = RESULT_TEXT.exec(comment.body)[1];
  return { sha: shaOf(kind, comment.body), context: STATUS_CONTEXTS[kind], description: `${text} pr=${prUrl.split('/').at(-1)}`, targetUrl: comment.id ? `${prUrl}#issuecomment-${comment.id}` : prUrl, createdAt: new Date(timeOf(comment)).toISOString() };
};

export const statusLines = statuses => statuses.filter(Boolean).map(s => JSON.stringify(s)).join('\n');

export const resultStatuses = (comments, prUrl) => statusLines((comments ?? []).map(c => statusOf(c, prUrl)));

export const isStatusRead = args => args[0] === 'api' && args[1] === 'graphql' && args.includes('--paginate');

// The merge gate's read of whether the head contains the base tip, and its merge lock (#349). A fake
// GitHub that serves neither answers as a head with a fresh base and no other merge running.
export const BASE_TIP = 'f'.repeat(40);
export const isBaseRead = args => args[0] === 'api' && /\/compare\/.+\.\.\.[0-9a-f]{40}$/.test(args[1] ?? '') && String(args.at(-1)).includes('behind_by');
export const FREE_LOCK = { take: () => ({ held: { token: 'test' } }), release: () => {} };
export const freshBase = deps => ({ mergeLock: FREE_LOCK, ...deps, gh: (cwd, args) => (isBaseRead(args) ? `0\t${BASE_TIP}\n` : deps.gh(cwd, args)) });
