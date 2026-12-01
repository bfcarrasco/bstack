// The verdict format shared by the SubagentStop hook (which posts verdicts) and the guard (which reads
// them before a merge). Only the hook may write the marker; the guard blocks it in agent commands.

export const MARKER = /bstack-(verdict|interrogate|user-ok)/i;

export const KINDS = {
  verdict: {
    tag: '<!-- bstack-verdict v1 -->',
    // What the reviewer agent ends its report with.
    report: /^\s*`?bstack-verdict:\s*(PASS\+NOTES|PASS|FAIL)\s+pr=#?(\S+?)\s+sha=([0-9a-f]{40})`?\s*$/gim,
    // The canonical line the hook writes into the comment.
    line: /^bstack-verdict: (PASS\+NOTES|PASS|FAIL) sha=(?<sha>[0-9a-f]{40})$/m,
  },
  interrogate: {
    tag: '<!-- bstack-interrogate v1 -->',
    report: /^\s*`?bstack-interrogate:\s*confirmed=(\d+)(?:\s+blocking=(?<blocking>\d+))?\s+pr=#?(?<pr>\S+?)\s+sha=(?<sha>[0-9a-f]{40})`?\s*$/gim,
    line: /^bstack-interrogate: confirmed=(\d+)(?: blocking=(?<blocking>\d+))? sha=(?<sha>[0-9a-f]{40})$/m,
  },
};

export function kindOf(agentType) {
  if (/(^|:)reviewer$/.test(agentType)) return 'verdict';
  if (/(^|:)adversary$/.test(agentType)) return 'interrogate';
  return null;
}

const REPO = String.raw`[\w.-]+\/[\w.-]*\w`;
const PR_REFS = [
  { re: new RegExp(String.raw`\bPR\s*#?(\d+)\s+in\s+(${REPO})`, 'gi'), pr: 1, repo: 2 },
  { re: new RegExp(String.raw`\b(${REPO})#(\d+)\b`, 'g'), pr: 2, repo: 1 },
  { re: new RegExp(String.raw`github\.com\/(${REPO})\/pull\/(\d+)`, 'gi'), pr: 2, repo: 1 },
];

export const prRefs = text => PR_REFS.flatMap(ref => [...String(text ?? '').matchAll(ref.re)].map(m => ({ pr: m[ref.pr], repo: m[ref.repo] })));

export const INTERROGATE_ROUNDS = 3;

const findings = m => ({ confirmed: Number(m[1]), blocking: Number(m.groups.blocking ?? m[1]) });

// Parse the last result line of an agent's report. Returns { result, pr, sha, body } or null.
export function parseReport(kind, text) {
  const re = new RegExp(KINDS[kind].report.source, 'gim');
  let last = null;
  for (const m of String(text ?? '').matchAll(re)) last = m;
  if (!last) return null;
  const body = String(text).replace(last[0], '').trim();
  if (kind === 'verdict') return { result: last[1].toUpperCase(), pr: last[2], sha: last[3].toLowerCase(), body };
  return { result: findings(last), pr: last.groups.pr, sha: last.groups.sha.toLowerCase(), body };
}

const JUDGED_AT = /^<!-- bstack-judged-at (\S+) -->$/;

const resultText = (kind, result) => (kind === 'verdict' ? result : `confirmed=${result.confirmed} blocking=${result.blocking}`);

function resultBody(kind, text, sha, report, judgedAt) {
  const stamp = judgedAt ? `<!-- bstack-judged-at ${judgedAt} -->\n` : '';
  return `${KINDS[kind].tag}\nbstack-${kind}: ${text} sha=${sha}\n${stamp}\n${String(report ?? '').slice(0, 60000)}\n`;
}

export const commentBody = (kind, result, sha, report, judgedAt) => resultBody(kind, resultText(kind, result), sha, report, judgedAt);

// Each verdict is also a commit status on the judged head, beside bstack/checks.
export const STATUS_CONTEXTS = { verdict: 'bstack/verdict', interrogate: 'bstack/interrogate' };

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;

// A status belongs to a commit that several PRs can share, so it names its PR in the description
// and as its target URL. A carried status names the commit it was judged on, and the gate skips it.
export function statusArgs(prUrl, sha, kind, latest, carriedFrom) {
  const [, repo, number] = PR_URL.exec(prUrl);
  const result = kind === 'verdict' ? latest.result : latest;
  const passed = kind === 'verdict' ? result !== 'FAIL' : result.blocking === 0;
  return ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${passed ? 'success' : 'failure'}`,
    '-f', `context=${STATUS_CONTEXTS[kind]}`, '-f', `description=${resultText(kind, result)}${carriedFrom ? ` carried-from=${carriedFrom}` : ''} pr=${number}`, '-f', `target_url=${prUrl}`];
}

// Statuses as { sha, context, description, targetUrl, createdAt }, turned into records shaped like the
// hook's comments, so the gate reads both alike. A carried status, one for another PR or one without a
// result is dropped.
export const statusRecords = (statuses, prUrl) => (statuses ?? []).flatMap(({ sha, context, description, targetUrl, createdAt }) => {
  const kind = Object.keys(STATUS_CONTEXTS).find(k => STATUS_CONTEXTS[k] === context);
  const suffix = ` pr=${PR_URL.exec(prUrl ?? '')?.[2]}`;
  const text = String(description ?? '');
  const ours = kind && targetUrl === prUrl && text.endsWith(suffix) && !/[\r\n]/.test(text);
  const body = ours && resultBody(kind, text.slice(0, -suffix.length), sha, '', createdAt);
  return body && shaOf(kind, body) === sha ? [{ body, createdAt }] : [];
});

export const timeOf = c => Date.parse(JUDGED_AT.exec(String(c.body ?? '').split('\n')[2] ?? '')?.[1] ?? c.createdAt ?? 0) || 0;

export const shaOf = (kind, body) => (String(body ?? '').startsWith(KINDS[kind].tag) ? KINDS[kind].line.exec(String(body))?.groups.sha ?? null : null);

export const blockingRounds = comments => new Set((comments ?? [])
  .filter(c => shaOf('interrogate', c.body) && findings(KINDS.interrogate.line.exec(String(c.body))).blocking > 0)
  .map(c => shaOf('interrogate', c.body))).size;

// The user writes `bstack-user-ok sha=<head>` on GitHub; the guard refuses the line from agents,
// and a hook comment quoting an agent's report never counts.
const USER_OK = /^\s*bstack-user-ok sha=([0-9a-f]{40})\s*$/gim;
const HOOK_TAG = '<!-- bstack-';

export const userOkFor = (comments, sha) => (comments ?? []).some(c => {
  const body = String(c.body ?? '');
  return !body.includes(HOOK_TAG) && [...body.matchAll(USER_OK)].some(m => m[1].toLowerCase() === sha);
});

// The newest result of a kind for exactly this head SHA, from `gh pr view --json comments`.
export function latestFor(kind, comments, sha) {
  const hits = (comments ?? [])
    .filter(c => shaOf(kind, c.body) === sha)
    .map(c => ({ at: timeOf(c), m: KINDS[kind].line.exec(String(c.body)) }))
    .sort((a, b) => a.at - b.at);
  if (!hits.length) return null;
  const m = hits.at(-1).m;
  return kind === 'verdict' ? { result: m[1] } : findings(m);
}
