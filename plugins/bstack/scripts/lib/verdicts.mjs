// The verdict format shared by the SubagentStop hook (which posts judge verdicts) and the guard (which
// reads their statuses before a merge). The verdict and interrogate kinds were written by the reviewer
// and adversary agents before #254; their stored statuses, comments and transcripts are still read.
import { createHash } from 'node:crypto';

export const KINDS = {
  verdict: {
    tag: '<!-- bstack-verdict v1 -->',
    report: /^\s*`?bstack-verdict:\s*(PASS\+NOTES|PASS|FAIL|UNPROVEN)\s+pr=#?(\S+?)\s+sha=([0-9a-f]{40})`?\s*$/gim,
    // The canonical line the hook writes into the comment.
    line: /^bstack-verdict: (PASS\+NOTES|PASS|FAIL|UNPROVEN)(?: missing=(?<missing>(?:(?! carried-from=).)+?))? sha=(?<sha>[0-9a-f]{40})$/m,
  },
  interrogate: {
    tag: '<!-- bstack-interrogate v1 -->',
    report: /^\s*`?bstack-interrogate:\s*confirmed=(\d+)(?:\s+blocking=(?<blocking>\d+))?\s+pr=#?(?<pr>\S+?)\s+sha=(?<sha>[0-9a-f]{40})`?\s*$/gim,
    line: /^bstack-interrogate: confirmed=(\d+)(?: blocking=(?<blocking>\d+))? sha=(?<sha>[0-9a-f]{40})$/m,
  },
  judge: {
    tag: '<!-- bstack-judge v1 -->',
    report: /^\s*`?bstack-judge:\s*(PASS\+NOTES|PASS|FAIL|UNPROVEN)\s+pr=#?(\S+?)\s+sha=([0-9a-f]{40})`?\s*$/gim,
    line: /^bstack-judge: (PASS\+NOTES|PASS|FAIL|UNPROVEN)(?: tier=(?<tier>[0-2]))?(?: loosens=(?<loosens>yes|no))?(?: blocking=(?<blocking>\d+))?(?: missing=(?<missing>(?:(?! carried-from=).)+?))? sha=(?<sha>[0-9a-f]{40})$/m,
  },
};

export const kindOf = agentType => (/^(bstack:)?judge$/.test(agentType) ? 'judge' : null);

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
  const all = String(text);
  const body = `${all.slice(0, last.index)}${all.slice(last.index + last[0].length)}`.trim();
  if (kind !== 'interrogate') return { result: last[1].toUpperCase(), pr: last[2], sha: last[3].toLowerCase(), body };
  return { result: findings(last), pr: last.groups.pr, sha: last.groups.sha.toLowerCase(), body };
}

// A judge ends its report, right before the result line, with one fenced block tagged
// `json bstack-findings`: an array of findings, or { findings, missing } for UNPROVEN. Only the last
// such block is read; nothing else in the report is interpreted. The judge declares whether each
// finding blocks, and the hook checks that declaration against the finding's own fields; it ignores
// fields it does not know, so a PR that adds one can be judged by the installed hook. No line of the
// block starts with a fence, so an opening fence quoted in the prose never runs into the real block.
export const FINDINGS_TAG = 'json bstack-findings';
const FINDINGS_FENCE = /^```json bstack-findings[ \t]*\r?\n((?:(?!```)[^\n]*\n)*)```[ \t]*\r?$/gm;
export const OUTCOME_VALUES = ['pass', 'fail', 'not run'];
export const BLOCKS_VALUES = ['regression', 'criterion', 'weakened-check', 'no'];
const filled = value => typeof value === 'string' && value.trim() !== '';

const CONSISTENT = {
  regression: f => (f.base === 'pass' && f.head === 'fail' ? null : 'blocks regression needs base pass and head fail'),
  criterion: f => (filled(f.criterion) ? null : 'blocks criterion needs criterion, quoting the acceptance criterion that fails'),
  'weakened-check': () => null,
  no: () => null,
};

function findingProblems(f, i) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return [`finding ${i + 1} must be an object.`];
  const name = typeof f.id === 'string' && /^F\d+$/.test(f.id) ? f.id : null;
  const at = name ?? `finding ${i + 1}`;
  const problems = [
    ...(name ? [] : ['id must be F followed by a number']),
    ...(filled(f.title) ? [] : ['title must be a non-empty string']),
    ...(filled(f.reproduction) ? [] : ['reproduction must be a command or a file path']),
    ...['base', 'head'].filter(k => !OUTCOME_VALUES.includes(f[k])).map(k => `${k} must be one of ${OUTCOME_VALUES.join(', ')}`),
    ...(f.criterion === undefined || typeof f.criterion === 'string' ? [] : ['criterion must be a string']),
    ...(f.reason === undefined || typeof f.reason === 'string' ? [] : ['reason must be a string']),
    ...(f.files === undefined || (Array.isArray(f.files) && f.files.every(filled)) ? [] : ['files must be a list of repo-relative paths']),
    ...(Object.hasOwn(CONSISTENT, String(f.blocks)) ? [] : [`blocks must be one of ${BLOCKS_VALUES.join(', ')}`]),
  ];
  if (!problems.length && CONSISTENT[f.blocks](f)) problems.push(CONSISTENT[f.blocks](f));
  return problems.map(p => `${at}: ${p}.`);
}

// Whether a policy change loosens a check, in the judge's words: { answer: 'yes' | 'no', why }.
const LOOSENS_VALUES = ['yes', 'no'];
const answersLoosens = v => LOOSENS_VALUES.includes(v?.answer) && filled(v.why);
const BLOCK_FIELDS = ['findings', 'missing', 'loosens'];

// Returns { findings, missing }, with loosens when it is answered, from the last tagged block, or { error } saying what is wrong with it.
export function readFindings(text) {
  const body = String(text ?? '');
  const last = [...body.matchAll(FINDINGS_FENCE)].at(-1);
  if (!last) return { error: `There is no \`${FINDINGS_TAG}\` block.` };
  if (body.slice(last.index + last[0].length).trim()) return { error: 'The findings block must end the report, right before the result line.' };
  let value;
  try { value = JSON.parse(last[1]); }
  catch (e) { return { error: `The findings block is not valid JSON (${e.message}).` }; }
  const wrapped = value && typeof value === 'object' && !Array.isArray(value);
  const findings = wrapped ? value.findings : value;
  if (!Array.isArray(findings) || (wrapped && Object.keys(value).some(k => !BLOCK_FIELDS.includes(k)))) {
    return { error: 'The findings block must be an array of findings, or an object with findings and missing, or loosens.' };
  }
  const problems = findings.flatMap(findingProblems);
  const ids = findings.map(f => f?.id).filter(id => typeof id === 'string');
  problems.push(...[...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))].map(id => `${id} is used twice.`));
  if (wrapped && value.loosens !== undefined && !answersLoosens(value.loosens)) problems.push(`loosens must be {"answer": "${LOOSENS_VALUES.join('|')}", "why": "<one line>"}.`);
  if (problems.length) return { error: problems.join(' '), problems };
  return { findings, missing: wrapped && filled(value.missing) ? value.missing : null, ...(wrapped && value.loosens ? { loosens: value.loosens } : {}) };
}

// A regression labelled `no` blocks unless the judge gives a reason: the measured failure is a judge
// naming one and calling it non-blocking.
const regressed = f => f.base === 'pass' && f.head === 'fail';
export const reasonedNote = f => f.blocks === 'no' && filled(f.reason);
export const blocks = f => f.blocks !== 'no' || (regressed(f) && !reasonedNote(f));

// The result the hook posts, from the judge's line and its findings block. Returns { result, blocking,
// raised } with the ids of the blocking findings and of those the hook raised from a `no` label, or
// { ask } when the report has to be restated first.
export function computeResult(kind, report) {
  const read = readFindings(report.body);
  if (read.error) return { ask: 'restate', problems: read.problems ?? [read.error] };
  const blocking = read.findings.filter(blocks).map(f => f.id);
  const raised = read.findings.filter(f => f.blocks === 'no' && blocks(f)).map(f => f.id);
  const posted = result => ({ result, blocking, raised });
  const claimed = kind === 'interrogate' ? report.result.blocking > 0 : report.result === 'FAIL';
  if (claimed && !read.findings.length) return { ask: 'findings' };
  if (kind === 'interrogate') return posted({ confirmed: Math.max(report.result.confirmed, blocking.length), blocking: blocking.length });
  if (blocking.length) return posted({ result: 'FAIL', ...(kind === 'judge' ? { blocking: blocking.length } : {}) });
  if (kind === 'judge' && read.missing) return posted({ result: 'UNPROVEN', missing: missingText(read.missing) });
  if (report.result === 'FAIL' || (report.result === 'PASS' && read.findings.some(reasonedNote))) return posted({ result: 'PASS+NOTES' });
  if (report.result !== 'UNPROVEN') return posted({ result: report.result });
  return read.missing ? posted({ result: 'UNPROVEN', missing: missingText(read.missing) }) : { ask: 'missing' };
}

// Where a judge's own report disagrees with the result computeResult posts: a `no` label on a
// regression, or a result line other than the posted one. Returns { posted, problems }.
export function disagreements(report, judged) {
  const posted = resultText('judge', judged.result);
  const labels = judged.raised.map(id => `${id} says blocks no, but base pass and head fail is a regression, which blocks without a reason: set blocks to regression, correct base or head, or give the reason your instructions allow.`);
  const line = judged.result.result === report.result ? []
    : [`The result line says ${report.result}, but the findings block makes it ${posted}: make the line and the block agree.`];
  return { posted, problems: [...labels, ...line] };
}

const JUDGED_AT = /^<!-- bstack-judged-at (\S+) -->$/;

const oneLine = (s, max = 80) => String(s).replace(/\s+/g, ' ').trim().slice(0, max).trim();
// ` carried-from=` marks a carried status, which the result line never matches.
const missingText = s => oneLine(s).replaceAll(' carried-from=', ' carried-from ');
const verdictOf = r => (typeof r === 'string' ? { result: r } : r);

export function resultText(kind, result, room = Infinity) {
  if (kind === 'interrogate') return `confirmed=${result.confirmed} blocking=${result.blocking}`;
  const { result: said, missing, blocking, tier, loosens } = verdictOf(result);
  const judged = `${said}${tier === undefined ? '' : ` tier=${tier}`}${loosens ? ` loosens=${loosens}` : ''}`;
  if (blocking) return `${judged} blocking=${blocking}`;
  const head = `${judged} missing=`;
  return missing ? `${head}${oneLine(missing, Math.min(80, room - head.length))}` : judged;
}

// GitHub refuses a status description over 140 characters; the missing text gives way.
const STATUS_DESCRIPTION = 140;

// GitHub refuses a comment over 65536 characters; the result lines and the hook's notes fit in the rest.
const REPORT_LIMIT = 60000;
const BLOCK_LIMIT = REPORT_LIMIT - 2000;
const FIELD_LIMIT = 200;

const fence = value => `\`\`\`${FINDINGS_TAG}\n${JSON.stringify(value)}\n\`\`\``;
const shortened = f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === 'string' ? v.trim().slice(0, FIELD_LIMIT) : Array.isArray(v) ? v.slice(0, 10) : v]));

// A findings block too large for a comment keeps what the next fix round reads: the findings that
// block, then their fields and the missing text cut short, then as many of them as fit. Returns
// { block, note }, or null for a block too large to keep that cannot be read, which is cut as prose.
function fitBlock(tail) {
  if (tail.length <= BLOCK_LIMIT) return { block: tail, note: '' };
  const read = readFindings(tail);
  if (read.error) return null;
  const wrapWith = missing => list => fence(missing ? { findings: list, missing } : list);
  const whole = wrapWith(read.missing);
  const cut = wrapWith(read.missing && oneLine(read.missing, FIELD_LIMIT));
  const blocking = read.findings.filter(blocks);
  const tries = [[read.findings, whole], [blocking, whole], [blocking.map(shortened), cut]];
  const step = tries.findIndex(([list, wrap]) => wrap(list).length <= BLOCK_LIMIT);
  if (step === 0) return { block: whole(read.findings), note: '' };
  const [fitting, wrap] = tries.at(step);
  let list = fitting;
  while (list.length && wrap(list).length > BLOCK_LIMIT) list = list.slice(0, -1);
  const parts = [
    ...(blocking.length < read.findings.length ? [`${read.findings.length - blocking.length} non-blocking findings left out`] : []),
    ...(step !== 1 ? [`long fields cut to ${FIELD_LIMIT} characters`] : []),
    ...(list.length < blocking.length ? [`${blocking.length - list.length} blocking findings left out`] : []),
  ];
  return { block: wrap(list), note: `[Findings block shortened to fit a GitHub comment: ${parts.join(', ')}.]` };
}

// A long report loses the middle of its prose; the findings block after it is kept whole while it fits.
function fitReport(report) {
  const text = String(report ?? '');
  if (text.length <= REPORT_LIMIT) return text;
  const fenced = [...text.matchAll(FINDINGS_FENCE)].at(-1)?.index ?? text.length;
  const fitted = fitBlock(text.slice(fenced));
  const at = fitted ? fenced : text.length;
  const { block, note } = fitted ?? { block: '', note: '' };
  const tail = note ? `\n\n${note}\n\n${block}` : block;
  const prose = text.slice(0, at);
  const room = Math.max(0, REPORT_LIMIT - tail.length - 40);
  if (prose.length <= room) return `${prose}${tail}`;
  const marker = `\n\n[${prose.length - room} characters cut]\n\n`;
  return `${prose.slice(0, Math.ceil(room / 2))}${marker}${prose.slice(prose.length - Math.floor(room / 2))}${tail}`;
}

function resultBody(kind, text, sha, report, judgedAt) {
  const stamp = judgedAt ? `<!-- bstack-judged-at ${judgedAt} -->\n` : '';
  return `${KINDS[kind].tag}\nbstack-${kind}: ${text} sha=${sha}\n${stamp}\n${fitReport(report)}\n`;
}

export const commentBody = (kind, result, sha, report, judgedAt) => resultBody(kind, resultText(kind, result), sha, report, judgedAt);

// Each verdict is also a commit status on the judged head, beside bstack/checks.
export const STATUS_CONTEXTS = { verdict: 'bstack/verdict', interrogate: 'bstack/interrogate', judge: 'bstack/judge' };

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;

// The id of a comment URL on the PR, or null.
export const commentOf = (prUrl, url) => (String(url ?? '').startsWith(`${prUrl}#issuecomment-`) ? /#issuecomment-(\d+)$/.exec(url)?.[1] ?? null : null);

// A status belongs to a commit that several PRs can share, so it names its PR in the description
// and as its target URL: the hook's own comment on that PR when it has one. A carried status names the
// commit it was judged on, and the gate skips it.
// lead: a passing bstack/judge the gate writes for a merge it lets through without a judge PASS, which
// a repo that requires the context needs. statusRecords reads none of them as a PASS.
// judgedAt: the time a result saved during an outage was judged, written first as `at=<time> `, so a
// late post does not outrank a result judged after it.
// by: who wrote the result, { provider, model, session }, written last as ` by=<provider>/<model>/<session>`
// with ? for a part not known. When the result needs the room (RESULT_ROOM characters at most), the model gives way
// first, then the provider; the session, which the merge gate compares, only when it does not fit alone.
export function statusArgs(prUrl, sha, kind, latest, carriedFrom, commentUrl, lead = '', judgedAt = null, by = null) {
  const [, repo, number] = PR_URL.exec(prUrl);
  const passed = lead || (kind === 'interrogate' ? latest.blocking === 0 : /^PASS/.test(latest.result));
  const stamp = judgedAt && Date.parse(judgedAt) ? `at=${new Date(judgedAt).toISOString()} ` : '';
  const suffix = `${carriedFrom ? ` carried-from=${carriedFrom}` : ''} pr=${number}`;
  const room = STATUS_DESCRIPTION - suffix.length - lead.length - stamp.length;
  const needed = latest ? Math.min(RESULT_ROOM, resultText(kind, latest).length) : 0;
  const author = [by, { ...by, model: null }, { session: by?.session }].map(authorText).find(text => room - text.length >= needed) ?? '';
  const text = latest ? resultText(kind, latest, room - author.length) : '';
  return ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${passed ? 'success' : 'failure'}`,
    '-f', `context=${STATUS_CONTEXTS[kind]}`, '-f', `description=${stamp}${lead}${text}${suffix}${author}`, '-f', `target_url=${commentOf(prUrl, commentUrl) ? commentUrl : prUrl}`];
}

const RESULT_ROOM = 40;
const SESSION_MAX = 40;
const word = value => String(value ?? '').trim().replace(/[^\w.:@+-]+/g, '_');
// A T3 Code thread id runs to 130 characters with a shared prefix, so a long session id is recorded
// as a hash of it, which a later check can compute from the builder's id too.
export const sessionKey = session => {
  const id = String(session ?? '').trim();
  if (!id) return '';
  return word(id).length <= SESSION_MAX && word(id) === id ? id : `sha256:${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
};
const AUTHOR_PARTS = { provider: v => word(v).slice(0, 16), model: v => word(v).slice(0, 32), session: sessionKey };
export const authorText = by => (by && Object.keys(AUTHOR_PARTS).some(k => by[k])
  ? ` by=${Object.entries(AUTHOR_PARTS).map(([k, part]) => part(by[k]) || '?').join('/')}` : '');
const AUTHOR = / by=([^\s/]+)\/([^\s/]+)\/([^\s/]+)$/;
const unknown = part => (part === '?' ? null : part);

// The author a status description ends with, and the description without it.
export function authorOf(description) {
  const text = String(description ?? '');
  const m = AUTHOR.exec(text);
  if (!m) return { text, by: null };
  return { text: text.slice(0, m.index), by: { provider: unknown(m[1]), model: unknown(m[2]), session: unknown(m[3]) } };
}

// An author as a status records it, for a result that is read before its status is.
export const recordedAuthor = by => authorOf(authorText(by)).by;

const STAMP = /^at=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) /;

// The time a status stands for: its own, or the earlier judged time it names.
function stampOf(text, createdAt) {
  const stamp = STAMP.exec(text);
  const at = Date.parse(stamp?.[1] ?? '');
  return { text: stamp ? text.slice(stamp[0].length) : text, at: at && at < Date.parse(createdAt ?? '') ? stamp[1] : createdAt };
}

export const docsOnlyStatusArgs = (prUrl, sha) => statusArgs(prUrl, sha, 'judge', null, null, null, 'docs only (tier 0), no judge needed');
export const fastLaneStatusArgs = (prUrl, sha) => statusArgs(prUrl, sha, 'judge', null, null, null, 'fast lane, judged after the merge');

// The owner's or the orchestrator's OK on a head whose judge result is not a PASS. The text keeps that
// result after `judge=` and its author, so the gate and the rounds reader read the head as before.
const OK_STATUS = /^(?:owner|orchestrator)-ok(?: judge=)?/;
export const okStatusArgs = (by, prUrl, sha, latest, carriedFrom, commentUrl) =>
  statusArgs(prUrl, sha, 'judge', latest, carriedFrom, commentUrl, latest ? `${by}-ok judge=` : `${by}-ok`, null, latest?.author);

// A judge result is also the verdict of its head, and the interrogate result when it judged a tier 2
// change and is not UNPROVEN.
function servedByJudge(sha, judged, createdAt) {
  const { result, missing, blocking, tier } = latestFor('judge', [{ body: judged }], sha);
  const verdict = { body: resultBody('verdict', resultText('verdict', { result, missing }), sha, '', createdAt), createdAt, by: 'judge' };
  const count = blocking ?? 0;
  const interrogate = { body: resultBody('interrogate', resultText('interrogate', { confirmed: count, blocking: count }), sha, '', createdAt), createdAt, by: 'judge' };
  return result !== 'UNPROVEN' && tier === 2 ? [verdict, interrogate] : [verdict];
}

// Statuses as { sha, context, description, targetUrl, createdAt }, turned into records shaped like the
// hook's comments. A carried status, one for another PR or one without a
// result is dropped.
export const statusRecords = (statuses, prUrl) => (statuses ?? []).flatMap(({ sha, context, description, targetUrl, createdAt: postedAt }) => {
  const kind = Object.keys(STATUS_CONTEXTS).find(k => STATUS_CONTEXTS[k] === context);
  const suffix = ` pr=${PR_URL.exec(prUrl ?? '')?.[2]}`;
  const { text: described, by: author } = authorOf(description);
  const { text, at: createdAt } = stampOf(described, postedAt);
  const ours = kind && (targetUrl === prUrl || commentOf(prUrl, targetUrl)) && text.endsWith(suffix) && !/[\r\n]/.test(text);
  if (!ours) return [];
  const okd = kind === 'judge' ? OK_STATUS.exec(text)?.[0] : null;
  const result = text.slice(okd?.length ?? 0, -suffix.length);
  const body = !(okd && /^PASS/.test(result)) && resultBody(kind, result, sha, '', createdAt);
  const records = body && shaOf(kind, body) === sha ? recordsOf(kind, sha, body, createdAt, author).map((r, i) => ({ ...r, ...(i ? {} : { comment: commentOf(prUrl, targetUrl) }) })) : [];
  return okd ? [...records, { body: '', okOn: sha, createdAt }] : records;
});

// The records one result stands for: itself, and for a judge also its verdict and interrogate result.
export const recordsOf = (kind, sha, body, createdAt, author) => [{ body, createdAt }, ...(kind === 'judge' ? servedByJudge(sha, body, createdAt) : [])]
  .map(r => (author ? { ...r, author } : r));

export const timeOf = c => Date.parse(JUDGED_AT.exec(String(c.body ?? '').split('\n')[2] ?? '')?.[1] ?? c.createdAt ?? 0) || 0;

export const shaOf = (kind, body) => (String(body ?? '').startsWith(KINDS[kind].tag) ? KINDS[kind].line.exec(String(body))?.groups.sha ?? null : null);

// A round is a head with a blocking interrogate or judge result.
const blockedHead = c => {
  const body = String(c.body ?? '');
  if (shaOf('interrogate', body)) return findings(KINDS.interrogate.line.exec(body)).blocking > 0 ? shaOf('interrogate', body) : null;
  return Number(shaOf('judge', body) && KINDS.judge.line.exec(body).groups.blocking) > 0 ? shaOf('judge', body) : null;
};

export const blockingRounds = comments => new Set((comments ?? []).map(blockedHead).filter(Boolean)).size;

// An OK on one head is a comment that opens with its tag and its line: the owner's answer, which land writes as a quote, or the
// orchestrator's at the round cap (#327), which the cap-ok script writes with the conditions it checked.
const okOpening = (by, sha) => [`<!-- bstack-${by}-ok v1 -->`, `bstack-${by}-ok sha=${sha}`];
const okComments = (by, comments, sha) => (comments ?? []).filter(c => {
  const lines = String(c.body ?? '').split(/\r?\n/);
  return okOpening(by, sha).every((line, i) => lines[i] === line);
});
const okBody = (by, sha, lines) => `${[...okOpening(by, sha), '', ...lines].join('\n')}\n`;

export const orchestratorOkBody = (sha, evidence) => okBody('orchestrator', sha, evidence);
export const orchestratorOkFor = (comments, sha) => okComments('orchestrator', comments, sha).length > 0;

export const ownerOkBody = (sha, words) => okBody('owner', sha, words.trim().split(/\r?\n/).map(line => `> ${line}`));
// The owner's words recorded for exactly this head, or null.
export const ownerWordsOn = (comments, sha) => okComments('owner', comments, sha).at(-1)?.body.trim().split(/\r?\n/).slice(3).map(line => line.replace(/^> ?/, '')).join('\n') ?? null;

// Whether the owner's recorded answer lets the head merge. from: the commit whose verdict counts for it. A verdict other than
// PASS that came after the answer is one the owner has not seen, unless the gate already took the answer for it (okOn).
export function ownerOkFor({ comments, results }, head, from) {
  const verdict = from && latestFor('verdict', results, from);
  const judgedAt = verdict && !/^PASS/.test(verdict.result) ? Math.max(...results.filter(r => shaOf('verdict', r.body) === from).map(timeOf)) : 0;
  const taken = results.some(r => r.okOn === head && timeOf(r) >= judgedAt);
  return okComments('owner', comments, head).some(c => taken || timeOf(c) >= judgedAt);
}

export const RECORD_OK = 'A yes in the chat is enough: land.mjs --owner-said "<the owner\'s words>" records it on the PR and goes on.';

// UNPROVEN is for the owner: the builder has nothing to fix.
export const unprovenText = missing => `the proof could not be run here: ${missing}; run the judge on a machine that has it, or merge it unproven? ${RECORD_OK}`;

// Anyone who can comment on a PR can write a marker, so one counts only from the account bstack itself
// posts with (docs/adr/0001). Throws when GitHub does not name that account.
export function postingAccount(gh) {
  const login = String(gh(['api', 'user', '--jq', '.login']) ?? '').trim();
  if (!/^[\w-]+$/.test(login)) throw new Error(`gh api user answered ${JSON.stringify(login)}, not a login`);
  return login;
}

export const isAccount = (author, login) => Boolean(login) && String(author ?? '').toLowerCase() === login.toLowerCase();

export const commentsBy = (login, comments) => (comments ?? []).filter(c => isAccount(c.author?.login, login));

// The newest result of a kind for exactly this head SHA, from `gh pr view --json comments`.
export function latestFor(kind, comments, sha) {
  const hits = (comments ?? [])
    .filter(c => shaOf(kind, c.body) === sha)
    .map(c => ({ at: timeOf(c), m: KINDS[kind].line.exec(String(c.body)), by: c.by, author: c.author }))
    .sort((a, b) => a.at - b.at);
  if (!hits.length) return null;
  const { m, by, author } = hits.at(-1);
  const result = kind === 'interrogate' ? findings(m)
    : { result: m[1], ...(m.groups.missing ? { missing: m.groups.missing } : {}), ...(m.groups.blocking ? { blocking: Number(m.groups.blocking) } : {}), ...(m.groups.tier ? { tier: Number(m.groups.tier) } : {}), ...(m.groups.loosens ? { loosens: m.groups.loosens } : {}) };
  return { ...result, ...(by ? { by } : {}), ...(author ? { author } : {}) };
}

// What each judge result of these commits says about whether the change loosens a check: 'yes', 'no' or undefined for no answer.
export const loosensAnswers = (results, shas) => (results ?? []).filter(c => shas.includes(shaOf('judge', c.body)))
  .map(c => KINDS.judge.line.exec(String(c.body)).groups.loosens);
