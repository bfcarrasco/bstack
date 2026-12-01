// The verdict format shared by the SubagentStop hook (which posts verdicts) and the guard (which reads
// their statuses before a merge).

export const KINDS = {
  verdict: {
    tag: '<!-- bstack-verdict v1 -->',
    // What the reviewer agent ends its report with.
    report: /^\s*`?bstack-verdict:\s*(PASS\+NOTES|PASS|FAIL|UNPROVEN)\s+pr=#?(\S+?)\s+sha=([0-9a-f]{40})`?\s*$/gim,
    // The canonical line the hook writes into the comment.
    line: /^bstack-verdict: (PASS\+NOTES|PASS|FAIL|UNPROVEN)(?: missing=(?<missing>(?:(?! carried-from=).)+?))? sha=(?<sha>[0-9a-f]{40})$/m,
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

// A finding in a judge report, one block each, before any heading for dropped hypotheses:
//   F1 <one-line title>
//   Reproduction: <command or file path>
//   Base: pass | fail | not run
//   Head: pass | fail | not run
//   Fails criterion: <the acceptance criterion, quoted>   (only when one fails)
//   Blocks: regression | criterion | weakened-check | no
// The judge declares whether it blocks; the hook only checks the declaration against the other fields.
const LEAD = String.raw`^\s*(?:(?:[-*]|\d+[.)])\s+)?`;
const BLOCK_ID = new RegExp(String.raw`${LEAD}(?:#{1,6}\s+)?\**([A-Z]{1,2}\d+)\b\**[.:)]?\**\s*(.*)$`);
const FIELD = new RegExp(String.raw`${LEAD}\**(Reproduction|Base|Head|Fails criterion|Blocks)\**:\**\s*(.*?)\s*$`, 'i');
const MISSING = new RegExp(String.raw`${LEAD}\**Missing\**:\**\s*(.*?)\s*$`, 'im');
const HEADING = /^\s*(?:#{1,6}\s+.*|\*\*[^*]+\*\*:?|[A-Z][^:]{0,60}:)\s*$/;
const NOT_FINDINGS = /\b(?:dropped|discarded|rejected|refuted|ruled[- ]out|unconfirmed|not confirmed)\b/i;
const OUTCOMES = [['not run', /^not[ -]run\b/], ['pass', /^pass(?:es|ed|ing)?\b/], ['fail', /^fail(?:s|ed|ing|ure)?\b/]];
const NO_VALUE = new Set(['', 'none', 'n a', 'no', 'not applicable', 'nothing']);

const plain = value => String(value ?? '').toLowerCase().replace(/^[^a-z]+/, '').replace(/[`*_]+/g, '').trim();
const outcome = value => OUTCOMES.find(([, re]) => re.test(plain(value)))?.[0] ?? null;
const words = value => String(value ?? '').replace(/\([^)]*\)/g, ' ').toLowerCase().replace(/[^a-z]+/g, ' ').trim();

export function parseFindings(text) {
  const found = [];
  let current = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (HEADING.test(line) && NOT_FINDINGS.test(line)) break;
    const id = BLOCK_ID.exec(line);
    if (id) {
      current = /^F\d+$/.test(id[1]) ? { id: id[1], title: id[2].replace(/\*+/g, '').trim() } : null;
      if (current) found.push(current);
      continue;
    }
    const field = current && FIELD.exec(line);
    if (field) current[field[1].toLowerCase()] = field[2];
  }
  return found.map(({ 'fails criterion': criterion, blocks: declared, ...f }) => ({
    ...f,
    base: outcome(f.base),
    head: outcome(f.head),
    criterion: NO_VALUE.has(words(criterion)) ? null : criterion,
    blocks: declared === undefined ? null : plain(declared).replace(/\s+/g, '-'),
  }));
}

export const BLOCKS_VALUES = ['regression', 'criterion', 'weakened-check', 'no'];

const CONSISTENT = {
  regression: f => (f.base === 'pass' && f.head === 'fail' ? null : 'Blocks: regression needs Base: pass and Head: fail'),
  criterion: f => (f.criterion ? null : 'Blocks: criterion needs a Fails criterion line quoting the criterion'),
  'weakened-check': f => (f.reproduction?.trim() ? null : 'Blocks: weakened-check needs a Reproduction naming the test or check that was removed, skipped or can no longer fail'),
  no: () => null,
};

export const findingProblem = f => (Object.hasOwn(CONSISTENT, f.blocks ?? '') ? CONSISTENT[f.blocks](f) : `Blocks must be one of ${BLOCKS_VALUES.join(', ')}`);

export const blocks = f => f.blocks !== 'no' && !findingProblem(f);

// The result the hook posts, from the judge's line and its finding blocks. Returns { result, blocking }
// with the ids of the blocking findings, or { ask } when the report has to be restated first.
export function computeResult(kind, report) {
  const found = parseFindings(report.body);
  const problems = found.flatMap(f => (findingProblem(f) ? [`${f.id}: ${findingProblem(f)}.`] : []));
  if (problems.length) return { ask: 'restate', problems };
  const blocking = found.filter(blocks).map(f => f.id);
  const claimed = kind === 'verdict' ? report.result === 'FAIL' : report.result.blocking > 0;
  if (claimed && !found.length) return { ask: 'findings' };
  if (kind === 'interrogate') return { result: { confirmed: Math.max(report.result.confirmed, blocking.length), blocking: blocking.length }, blocking };
  if (blocking.length) return { result: { result: 'FAIL' }, blocking };
  if (report.result === 'FAIL') return { result: { result: 'PASS+NOTES' }, blocking };
  if (report.result !== 'UNPROVEN') return { result: { result: report.result }, blocking };
  const missing = oneLine(MISSING.exec(report.body)?.[1] ?? '');
  return missing ? { result: { result: 'UNPROVEN', missing }, blocking } : { ask: 'missing' };
}

const JUDGED_AT = /^<!-- bstack-judged-at (\S+) -->$/;

const oneLine = (s, max = 80) => String(s).replace(/\s+/g, ' ').trim().slice(0, max).trim();
const verdictOf = r => (typeof r === 'string' ? { result: r } : r);

function resultText(kind, result, room = Infinity) {
  if (kind === 'interrogate') return `confirmed=${result.confirmed} blocking=${result.blocking}`;
  const { result: said, missing } = verdictOf(result);
  const head = `${said} missing=`;
  return missing ? `${head}${oneLine(missing, Math.min(80, room - head.length))}` : said;
}

// GitHub refuses a status description over 140 characters; the missing text gives way.
const STATUS_DESCRIPTION = 140;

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
  const passed = kind === 'verdict' ? /^PASS/.test(latest.result) : latest.blocking === 0;
  const suffix = `${carriedFrom ? ` carried-from=${carriedFrom}` : ''} pr=${number}`;
  return ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${passed ? 'success' : 'failure'}`,
    '-f', `context=${STATUS_CONTEXTS[kind]}`, '-f', `description=${resultText(kind, latest, STATUS_DESCRIPTION - suffix.length)}${suffix}`, '-f', `target_url=${prUrl}`];
}

// Statuses as { sha, context, description, targetUrl, createdAt }, turned into records shaped like the
// hook's comments. A carried status, one for another PR or one without a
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

// The user writes `bstack-user-ok sha=<head>` on GitHub as the whole comment; the guard refuses the
// line from agents, and a comment that quotes it among other text never counts.
const USER_OK = /^bstack-user-ok sha=([0-9a-f]{40})$/i;

// UNPROVEN is for the owner: the builder has nothing to fix.
export const unprovenText = (missing, sha) => `the proof could not be run here: ${missing}; run the judge on a machine that has it, or give the owner's OK line as the whole PR comment: bstack-user-ok sha=${sha}`;

export const userOkFor = (comments, sha) => (comments ?? []).some(c => USER_OK.exec(String(c.body ?? '').trim())?.[1].toLowerCase() === sha);

// The newest result of a kind for exactly this head SHA, from `gh pr view --json comments`.
export function latestFor(kind, comments, sha) {
  const hits = (comments ?? [])
    .filter(c => shaOf(kind, c.body) === sha)
    .map(c => ({ at: timeOf(c), m: KINDS[kind].line.exec(String(c.body)) }))
    .sort((a, b) => a.at - b.at);
  if (!hits.length) return null;
  const m = hits.at(-1).m;
  return kind === 'verdict' ? { result: m[1], ...(m.groups.missing ? { missing: m.groups.missing } : {}) } : findings(m);
}
