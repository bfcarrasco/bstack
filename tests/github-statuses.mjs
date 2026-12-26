// The hook posts each result twice: a comment and a status. Fakes of GitHub serve the statuses of the
// result comments they hold, as the merge gate's status read prints them.
import { mergeCheck } from '../plugins/bstack/scripts/lib/merge-gate.mjs';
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

// The merge gate's read of what the base changed that the head lacks, and its merge lock (#349). A fake GitHub that serves
// neither answers as a head with the base tip in it and no other merge running.
export const isBaseRead = args => args[0] === 'api' && String(args.at(-1)).includes('ahead_by');
export const BASE_MERGED = JSON.stringify({ ahead: 0, paths: [] });
export const FREE_LOCK = { take: () => ({ held: { token: 'test' } }), release: () => {} };
export const freshBase = deps => ({
  mergeLock: FREE_LOCK,
  ...deps,
  gh: (cwd, args) => {
    if (isBaseRead(args)) return `${BASE_MERGED}\n`;
    if (isAccountRead(args)) return `${ACCOUNT}\n`;
    const out = deps.gh(cwd, args);
    return args[0] === 'pr' && args[1] === 'view' ? withAuthors(out) : out;
  },
});

// The merge gate's answer for a PR, as land asks for it: null when it may merge.
export const gateAnswer = (deps, { pr = 5, repo = 'o/r', cwd = '/repo' } = {}) => mergeCheck({ pr, repo, cwd }, freshBase(deps));

// A blocking finding as a judge posts it, and the text of a report that holds these findings.
export const FINDING = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
export const WITHDRAWN = { ...FINDING, blocks: 'no', reason: 'The reproduction calls a removed helper.' };
export const reportWith = findings => `Report.\n\n\`\`\`json bstack-findings\n${JSON.stringify(findings)}\n\`\`\``;
// GitHub's REST read of one issue comment, or undefined for another read.
export const commentAt = (comments, args) => {
  const id = /\/issues\/comments\/(\d+)$/.exec(args[1] ?? '')?.[1];
  const found = id && comments.find(c => String(c.id) === id);
  return found ? commentRead(found) : undefined;
};
