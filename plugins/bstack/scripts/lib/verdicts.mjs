// The judge's result: how its report is read, how the SubagentStop hook posts it, and how the guard reads it back
// before a merge. A result is { sha, result, at, blocking?, missing?, tier?, loosens?, comment? }.
const TAG = '<!-- bstack-judge v1 -->';
const REPORT = /^\s*`?bstack-judge:\s*(PASS\+NOTES|PASS|FAIL|UNPROVEN)\s+pr=#?(\S+?)\s+sha=([0-9a-f]{40})`?\s*$/gim;
const RESULT = String.raw`(?<result>PASS\+NOTES|PASS|FAIL|UNPROVEN)(?: tier=(?<tier>[0-2]))?(?: loosens=(?<loosens>yes|no))?(?: blocking=(?<blocking>\d+))?(?: missing=(?<missing>(?:(?! carried-from=).)+?))?`;
// The line the hook writes into the comment, and the same result in a status description.
const COMMENT_LINE = new RegExp(`^bstack-judge: ${RESULT} sha=(?<sha>[0-9a-f]{40})$`, 'm');
const STATUS_TEXT = new RegExp(`^${RESULT}$`);

export const isJudge = agentType => /^(bstack:)?judge$/.test(agentType);

const REPO = String.raw`[\w.-]+\/[\w.-]*\w`;
const PR_REFS = [
  { re: new RegExp(String.raw`\bPR\s*#?(\d+)\s+in\s+(${REPO})`, 'gi'), pr: 1, repo: 2 },
  { re: new RegExp(String.raw`\b(${REPO})#(\d+)\b`, 'g'), pr: 2, repo: 1 },
  { re: new RegExp(String.raw`github\.com\/(${REPO})\/pull\/(\d+)`, 'gi'), pr: 2, repo: 1 },
];

export const prRefs = text => PR_REFS.flatMap(ref => [...String(text ?? '').matchAll(ref.re)].map(m => ({ pr: m[ref.pr], repo: m[ref.repo] })));

export const ROUND_CAP = 3;

// Parse the last result line of a judge's report. Returns { result, pr, sha, body } or null.
export function parseReport(text) {
  const all = String(text ?? '');
  const last = [...all.matchAll(REPORT)].at(-1);
  if (!last) return null;
  const body = `${all.slice(0, last.index)}${all.slice(last.index + last[0].length)}`.trim();
  return { result: last[1].toUpperCase(), pr: last[2], sha: last[3].toLowerCase(), body };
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
export function computeResult(report) {
  const read = readFindings(report.body);
  if (read.error) return { ask: 'restate', problems: read.problems ?? [read.error] };
  const blocking = read.findings.filter(blocks).map(f => f.id);
  const raised = read.findings.filter(f => f.blocks === 'no' && blocks(f)).map(f => f.id);
  const posted = result => ({ result, blocking, raised });
  if (report.result === 'FAIL' && !read.findings.length) return { ask: 'findings' };
  if (blocking.length) return posted({ result: 'FAIL', blocking: blocking.length });
  if (read.missing) return posted({ result: 'UNPROVEN', missing: missingText(read.missing) });
  if (report.result === 'FAIL' || (report.result === 'PASS' && read.findings.some(reasonedNote))) return posted({ result: 'PASS+NOTES' });
  return report.result === 'UNPROVEN' ? { ask: 'missing' } : posted({ result: report.result });
}

// Where a judge's own report disagrees with the result computeResult posts: a `no` label on a
// regression, or a result line other than the posted one. Returns { posted, problems }.
export function disagreements(report, judged) {
  const posted = resultText(judged.result);
  const labels = judged.raised.map(id => `${id} says blocks no, but base pass and head fail is a regression, which blocks without a reason: set blocks to regression, correct base or head, or give the reason your instructions allow.`);
  const line = judged.result.result === report.result ? []
    : [`The result line says ${report.result}, but the findings block makes it ${posted}: make the line and the block agree.`];
  return { posted, problems: [...labels, ...line] };
}

const oneLine = (s, max = 80) => String(s).replace(/\s+/g, ' ').trim().slice(0, max).trim();
// ` carried-from=` marks a carried status, which the result line never matches.
const missingText = s => oneLine(s).replaceAll(' carried-from=', ' carried-from ');

export function resultText({ result: said, missing, blocking, tier, loosens }, room = Infinity) {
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

export const commentBody = (result, sha, report) => `${TAG}\nbstack-judge: ${resultText(result)} sha=${sha}\n\n${fitReport(report)}\n`;

// Each result is also a commit status on the judged head, beside bstack/checks.
export const JUDGE_CONTEXT = 'bstack/judge';
// Before one judge gave the whole result, a verdict and an interrogate result stood beside each other in statuses of their own.
export const OLD_CONTEXT = /^bstack\/(verdict|interrogate)$/;
const OLD_FINDINGS = /^confirmed=(\d+)(?: blocking=(\d+))?$/;

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;

// The id of a comment URL on the PR, or null.
export const commentOf = (prUrl, url) => (String(url ?? '').startsWith(`${prUrl}#issuecomment-`) ? /#issuecomment-(\d+)$/.exec(url)?.[1] ?? null : null);

// A status belongs to a commit that several PRs can share, so it names its PR in the description
// and as its target URL: the hook's own comment on that PR when it has one. A carried status names the
// commit it was judged on, and the gate skips it.
// lead: a passing bstack/judge the gate writes for a merge it lets through without a judge PASS, which
// a repo that requires the context needs. statusResults reads none of them as a PASS.
export function statusArgs(prUrl, sha, latest, { carriedFrom, commentUrl, lead = '' } = {}) {
  const [, repo, number] = PR_URL.exec(prUrl);
  const passed = lead || /^PASS/.test(latest.result);
  const suffix = `${carriedFrom ? ` carried-from=${carriedFrom}` : ''} pr=${number}`;
  const text = latest ? resultText(latest, STATUS_DESCRIPTION - suffix.length - lead.length) : '';
  return ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${passed ? 'success' : 'failure'}`,
    '-f', `context=${JUDGE_CONTEXT}`, '-f', `description=${lead}${text}${suffix}`, '-f', `target_url=${commentOf(prUrl, commentUrl) ? commentUrl : prUrl}`];
}

export const docsOnlyStatusArgs = (prUrl, sha) => statusArgs(prUrl, sha, null, { lead: 'docs only (tier 0), no judge needed' });
export const fastLaneStatusArgs = (prUrl, sha) => statusArgs(prUrl, sha, null, { lead: 'fast lane, judged after the merge' });

// The owner's or the orchestrator's OK on a head whose judge result is not a PASS. The text keeps that
// result after `judge=`, so the gate and the rounds reader read the head as before.
const OK_STATUS = /^(?:owner|orchestrator)-ok(?: judge=)?/;
export const okStatusArgs = (by, prUrl, sha, latest, carriedFrom, commentUrl) =>
  statusArgs(prUrl, sha, latest, { carriedFrom, commentUrl, lead: latest ? `${by}-ok judge=` : `${by}-ok` });

const resultOf = ({ result, missing, blocking, tier, loosens }) => ({
  result, ...(missing ? { missing } : {}), ...(blocking ? { blocking: Number(blocking) } : {}), ...(tier ? { tier: Number(tier) } : {}), ...(loosens ? { loosens } : {}),
});
const timeOf = text => Date.parse(text ?? '') || 0;

// What an older bstack wrote around a description: when a late post was judged, and who judged.
const OLD_EXTRAS = /^at=\S+ | by=[^\s/]+\/[^\s/]+\/[^\s/]+$/g;
const judgedAt = (description, createdAt) => Math.min(timeOf(createdAt), timeOf(/^at=(\S+) /.exec(description)?.[1]) || Infinity);

// An old verdict and the old findings of the same commit, as the one result they stand for: blocking findings are a FAIL, and
// a verdict beside findings that do not block was judged at tier 2.
function oldResults(olds) {
  return [...new Set(olds.map(o => o.sha))].flatMap(sha => {
    const on = olds.filter(o => o.sha === sha);
    const at = Math.max(...on.map(o => o.at));
    const verdict = on.findLast(o => o.result);
    const findings = on.findLast(o => o.confirmed);
    const blocking = Number(findings?.blocking ?? findings?.confirmed ?? 0);
    if (blocking) return [{ sha, at, old: true, result: 'FAIL', tier: 2, blocking }];
    return verdict ? [{ ...verdict, at, old: true, ...(findings ? { tier: 2 } : {}) }] : [];
  });
}

// Statuses as { sha, context, description, targetUrl, createdAt }, turned into results. A carried status, one for
// another PR or one without a result is dropped. An OK gives also { okOn: sha, at }.
export function statusResults(statuses, prUrl) {
  const suffix = ` pr=${PR_URL.exec(prUrl ?? '')?.[2]}`;
  const olds = [];
  const results = (statuses ?? []).flatMap(({ sha, context, description, targetUrl, createdAt }) => {
    const text = String(description ?? '').replace(OLD_EXTRAS, '');
    const old = OLD_CONTEXT.test(context);
    if (!(old || context === JUDGE_CONTEXT) || !(targetUrl === prUrl || commentOf(prUrl, targetUrl)) || !text.endsWith(suffix)) return [];
    const at = judgedAt(description, createdAt);
    const okd = old ? null : OK_STATUS.exec(text)?.[0];
    const said = text.slice(okd?.length ?? 0, -suffix.length);
    const parts = STATUS_TEXT.exec(said)?.groups;
    const comment = commentOf(prUrl, targetUrl);
    const found = parts && !(okd && /^PASS/.test(said)) ? [{ sha, at, ...resultOf(parts), ...(comment ? { comment } : {}) }] : [];
    if (old) {
      const [, confirmed, blocking] = OLD_FINDINGS.exec(said) ?? [];
      olds.push(...found, ...(confirmed ? [{ sha, at, confirmed, blocking }] : []));
      return [];
    }
    return okd ? [...found, { okOn: sha, at }] : found;
  });
  return [...results, ...oldResults(olds)];
}

// The result a judge's comment opens with, or null.
export function commentResult({ body, createdAt }) {
  const parts = String(body ?? '').startsWith(TAG) ? COMMENT_LINE.exec(body)?.groups : null;
  return parts ? { sha: parts.sha, at: timeOf(createdAt), ...resultOf(parts) } : null;
}

// The result that counts for one commit: the newest, but an UNPROVEN never hides a FAIL before it.
export function resultOn(results, sha) {
  const mine = (results ?? []).filter(r => r.sha === sha).sort((a, b) => a.at - b.at);
  const newest = mine.at(-1) ?? null;
  const decided = newest?.result === 'UNPROVEN' ? mine.findLast(r => r.result !== 'UNPROVEN') : null;
  return decided?.result === 'FAIL' ? decided : newest;
}

// A round is a head with blocking findings.
export const blockingRounds = results => new Set((results ?? []).filter(r => r.blocking > 0).map(r => r.sha)).size;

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
  const verdict = from && resultOn(results, from);
  const seenFrom = verdict && !/^PASS/.test(verdict.result) ? verdict.at : 0;
  const taken = results.some(r => r.okOn === head && r.at >= seenFrom);
  return okComments('owner', comments, head).some(c => taken || timeOf(c.createdAt) >= seenFrom);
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

// What each judge result of these commits says about whether the change loosens a check: 'yes', 'no' or undefined for no answer.
export const loosensAnswers = (results, shas) => results.filter(r => r.result && shas.includes(r.sha)).map(r => r.loosens);
