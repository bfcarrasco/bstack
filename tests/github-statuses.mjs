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
