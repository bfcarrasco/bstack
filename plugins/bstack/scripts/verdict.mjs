#!/usr/bin/env node
// SubagentStop hook for bstack:judge, PreToolUse on its hand-back (see handbackCheck), and the verdict
// command a judge on another agent ends with (verdict.mjs post <report-file>). Each reads the judge's
// final report, checks that the SHA it judged is still the PR head or that only merges of the base
// branch followed it, and posts the result as a commit status on that SHA and the report as a PR
// comment with the verdict marker. The model never writes a status itself, so the merge gate reads only this output.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { BLOCKS_VALUES, FINDINGS_TAG, OUTCOME_VALUES, STATUS_CONTEXTS, commentBody, computeResult, disagreements, kindOf, unprovenText, parseReport, prRefs, readFindings, reasonedNote, resultText, statusArgs } from './lib/verdicts.mjs';
import { isHandback, reportTexts } from './transcripts.mjs';
import { postedOn, repeatNote } from './lib/rounds.mjs';
import { firstLine, pendingStore, repoOfUrl, transient } from './lib/pending.mjs';
import { prMergeInChain } from './lib/carry.mjs';
import { prRisk } from './lib/merge-gate.mjs';
import { isMain } from './lib/is-main.mjs';
import { loadPatterns } from './lib/private-names.mjs';


const LAST_LINE = 'bstack-judge: <PASS|PASS+NOTES|FAIL|UNPROVEN> pr=<number> sha=<40-char head sha>';

const OUTCOMES = OUTCOME_VALUES.join('|');
const SCHEMA = [
  `\`\`\`${FINDINGS_TAG}`,
  `[{"id": "F1", "title": "<one line>", "reproduction": "<command or file path>", "base": "${OUTCOMES}", "head": "${OUTCOMES}", "blocks": "${BLOCKS_VALUES.join('|')}", "criterion": "<quoted; only for blocks criterion>", "reason": "<only for blocks no: why it does not matter>", "files": ["<repo-relative files the defect lives in>"]}]`,
  '```',
  'regression: base pass and head fail. criterion: quotes the acceptance criterion that fails. weakened-check: reproduction names the check removed, skipped or unable to fail. no: a note; with base pass and head fail it needs reason, else it blocks.',
  '[] means no findings. For UNPROVEN: {"findings": [...], "missing": "<tool, device or access>"}.',
  'On a PR that changes a policy file, also: {"findings": [...], "loosens": {"answer": "yes|no", "why": "<one line>"}}; yes when in doubt.',
].join('\n');
const RESTATE = `End the report with this block, right before the result line, and end with the line again:\n${SCHEMA}`;

const ASKS = {
  restate: judged => [judged.problems.join(' '), RESTATE],
  findings: () => ['The result line claims a blocking result but the block lists no finding.', RESTATE],
  missing: () => ['UNPROVEN needs the object form with missing: the tool, device or access the proof needs.', RESTATE],
};

function hookNote(judged, sha) {
  if (judged.result.missing) return `Owner: ${unprovenText(judged.result.missing, sha)}. Nothing is asked of the builder.`;
  const raised = judged.raised.map(id => `${id} raised to blocking: passes on base, fails on head.`);
  return [...raised, ...(judged.blocking.length ? [`Blocking: ${judged.blocking.join(', ')}.`] : [])].join('\n');
}

const reasonNote = findings => findings.filter(reasonedNote)
  .map(f => `${f.id} does not block (${f.title.trim()}): ${f.reason.trim()}`.replace(/\s+/g, ' ')).join('\n');

// What a change to the safety checks means for the owner, from the judge's answer (#881).
function loosensNote({ policyChange, alwaysLooser }, loosens) {
  if (alwaysLooser) return `Loosens a check: this PR changes what decides who approves such a change, which always counts as looser.${loosens ? ` The judge says ${loosens.answer}: ${loosens.why.trim()}` : ''}`;
  if (!policyChange) return '';
  return loosens ? `Loosens a check: ${loosens.answer}. ${loosens.why.trim()}` : 'Loosens a check: the judge did not say, so it counts as looser.';
}

function readTranscript(file) {
  if (!file) return [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return raw.split('\n').flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

const blocks = entry => (Array.isArray(entry?.message?.content) ? entry.message.content : []);
const lastBlockOf = entries => blocks(entries.findLast(e => e.type === 'assistant')).at(-1);
const endsWithHandback = entries => Boolean(lastBlockOf(entries) && isHandback(lastBlockOf(entries)));
const sizeOf = file => { try { return fs.statSync(file).size; } catch { return -1; } };
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// SubagentStop can fire before the hand-back line reaches the transcript on disk (seen 170 ms after
// it on 2026-11-22). Re-read until the hand-back shows, the file has been quiet for `quiet` ms, or
// `limit` ms have passed.
export function readSettled(file, { pause = sleep, step = 100, quiet = 500, limit = 5000 } = {}) {
  let entries = readTranscript(file);
  let size = sizeOf(file);
  let still = 0;
  for (let waited = 0; file && !endsWithHandback(entries) && still < quiet && waited < limit; waited += step) {
    pause(step);
    const now = sizeOf(file);
    if (now === size) {
      still += step;
    } else {
      still = 0;
      size = now;
      entries = readTranscript(file);
    }
  }
  return entries;
}

// A run that ends with the SubagentHandback call arrives with no last_assistant_message.
const stopTexts = (input, entries) => [input.last_assistant_message, ...reportTexts(entries)].filter(Boolean);

// A directory as a pattern that matches it with any separators, also JSON-escaped ones and the
// /c/... form of a drive.
function dirPattern(dir) {
  const parts = String(dir ?? '').split(/[\\/]+/).filter(Boolean).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!parts.length) return null;
  const drive = /^([A-Za-z]):$/.exec(parts[0]);
  const first = drive ? `(?:${drive[1]}:|[\\\\/]${drive[1]})` : `(?:\\\\\\\\|[\\\\/])${parts[0]}`;
  return [first, ...parts.slice(1)].join('[\\\\/]+');
}

const PATH_END = '(?![\\w.-])';
const IN_WEB_URL = /https?:\/\/[^\s"'`<>]*$/i;
// The known machine dirs are replaced wherever they stand, also after file:/// or a colon. A path
// that only looks like a worktree starts at ~, a drive or a root slash, and never inside a web URL.
const replacing = (pattern, by, keepInUrl = false) => (pattern ? text => text.replace(new RegExp(`(?<![\\w.-])${pattern}${PATH_END}`, 'gi'),
  (match, ...rest) => (keepInUrl && IN_WEB_URL.test(rest.at(-1).slice(0, rest.at(-2))) ? match : by)) : text => text);
const WORKTREE = '(?:~|[A-Za-z]:|(?<=file:\\/\\/)\\/|(?<![:/\\\\])[\\\\/])[^\\s"\'`<>]*?[\\\\/]+\\.claude[\\\\/]+worktrees[\\\\/]+[\\w.@+-]+';

// Reports are posted on GitHub, where machine paths mean nothing and name the user: the session
// scratch dir, the temp dir, the home dir and agent worktrees are replaced first.
export function withoutMachinePaths(text, home = os.homedir(), tmp = os.tmpdir()) {
  const tmpDir = dirPattern(tmp);
  return [
    replacing(tmpDir && `${tmpDir}[\\\\/]+claude[^\\\\/\\s"'\`]*(?:[\\\\/]+[^\\\\/\\s"'\`]+)*?[\\\\/]+scratchpad`, '<scratchpad>'),
    replacing(tmpDir, '<tmp>'),
    replacing(dirPattern(home), '~'),
    replacing(WORKTREE, '<worktree>', true),
  ].reduce((out, replace) => replace(out), String(text));
}

export const PRIVATE_WORD = '<private>';
const FINDING_LABELS = new Set(['id', 'base', 'head', 'blocks', 'answer']);
const NO_NAMES = { patterns: [], invalid: [] };

function nameHider(patterns) {
  const global = patterns.map(p => new RegExp(p.source, 'gi'));
  const hider = text => global.reduce((out, re) => out.replace(re, match => {
    if (!match) return match;
    hider.hits += 1;
    return PRIVATE_WORD;
  }), String(text));
  hider.hits = 0;
  return hider;
}

const hideFields = (value, hide, key) => {
  if (typeof value === 'string') return FINDING_LABELS.has(key) ? value : hide(value);
  if (Array.isArray(value)) return value.map(v => hideFields(v, hide, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideFields(v, hide, k)]));
  return value;
};

// The findings block ends the report, so it starts at the last opening fence once readFindings accepts it.
function hideInBody(body, hide) {
  const read = readFindings(body);
  const start = read.error ? -1 : body.lastIndexOf(`\`\`\`${FINDINGS_TAG}`);
  if (start < 0) return hide(body);
  const json = body.slice(start).split('\n').slice(1, -1).join('\n');
  const before = hide.hits;
  const shown = hideFields(JSON.parse(json), hide);
  const block = hide.hits === before ? body.slice(start) : `\`\`\`${FINDINGS_TAG}\n${JSON.stringify(shown)}\n\`\`\``;
  return `${hide(body.slice(0, start))}${block}`;
}

const isPrivateRepo = (repo, cwd, gh) => {
  try {
    return String(gh(cwd, ['api', `repos/${repo}`, '--jq', '.private'])).trim() === 'true';
  } catch {
    return false;
  }
};

// On a repo not known to be private, every hit of the private-name list in the judge's own words
// becomes PRIVATE_WORD before it is posted, also in the missing text. The result line, tier, blocking
// count, SHA and each finding's id, base, head and blocks stay exact. repo null: visibility unknown.
export function publicView({ report, judged }, repo, names, cwd, gh) {
  if (!names.patterns.length || (repo && isPrivateRepo(repo, cwd, gh))) return { report, judged, hidden: 0, invalid: [] };
  const hide = nameHider(names.patterns);
  const body = hideInBody(report.body, hide);
  const { missing } = judged.result;
  const result = missing ? { ...judged.result, missing: hide(missing) } : judged.result;
  return { report: { ...report, body }, judged: { ...judged, result }, hidden: hide.hits, invalid: names.invalid };
}

export function privacyNote({ hidden = 0, invalid = [] }, repo) {
  const where = repo ?? 'the repo';
  return [
    ...(hidden ? [`bstack: ${hidden} hits of the private-name list in the report were posted as ${PRIVATE_WORD}, because ${where} is not private.`] : []),
    ...(invalid.length ? [`bstack: private-name patterns ${invalid.join(', ')} are not valid regular expressions and were not applied.`] : []),
  ].join(' ');
}

function promptText(entries) {
  const first = entries.find(e => e.type === 'user');
  const content = first?.message?.content;
  return typeof content === 'string' ? content : blocks(first).filter(b => b.type === 'text').map(b => b.text).join('\n');
}

function promptedPr(entries) {
  return /\bPR\s*#?\d+(?:\s+in\s+[\w.-]+\/[\w.-]*\w)?/i.exec(promptText(entries))?.[0] ?? 'its PR';
}

function repoFor(pr, texts) {
  for (const text of texts) {
    const named = prRefs(text).find(ref => ref.pr === pr);
    if (named) return named.repo;
  }
  return null;
}

const repoArgs = repo => (repo ? ['-R', repo] : []);

// { report, judged } when the newest report can be posted, or { sendBack: [problem, ask], problems }.
function readReport(kind, agentType, texts, byCommand = false) {
  const report = texts.map(text => parseReport(kind, text)).find(Boolean);
  if (!report) {
    const problem = `The ${agentType} report has no result line.`;
    const then = byCommand ? 'Then run the verdict command again.' : 'The bstack hook posts it; do not post it yourself.';
    return { sendBack: [problem, `End your report with exactly one line:\n${LAST_LINE}\n${then}`], problems: [problem] };
  }
  const judged = computeResult(kind, report);
  if (!judged.ask) return { report, judged };
  const sendBack = ASKS[judged.ask](judged);
  return { sendBack, problems: judged.problems ?? [sendBack[0]] };
}

export const HANDBACK_RETRIES = 2;
const SENT_BACK = 'bstack sent the report back before posting it.';

// The running subagent's transcript, beside the session transcript that PreToolUse names.
function subagentTranscript({ transcript_path: session, agent_id: id }) {
  if (!session || !id) return null;
  return path.join(path.dirname(session), path.basename(session, '.jsonl'), 'subagents', `agent-${id}.jsonl`);
}

const sentBackBefore = entries => entries.flatMap(blocks)
  .filter(b => b.type === 'tool_result' && b.is_error && JSON.stringify(b.content ?? '').includes(SENT_BACK)).length;

const handbackDecision = decision => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision } });

// PreToolUse on SubagentHandback: a block at SubagentStop no longer reaches an agent that handed
// back, so a judge report that cannot be posted is refused here, while the judge still runs. After
// HANDBACK_RETRIES refusals, or with no transcript to count them in, the hand-back goes through
// with a line telling the caller that nothing was posted. With gh, the PR checks that lose a
// verdict at SubagentStop (an unreadable PR, a head moved by more than a merge-in) run here too.
export function handbackCheck(input, gh, names = loadPatterns()) {
  const kind = kindOf(String(input.agent_type ?? ''));
  if (!kind || input.tool_name !== 'SubagentHandback') return null;
  const message = String(input.tool_input?.message ?? '');
  const file = subagentTranscript(input);
  const entries = file && fs.existsSync(file) ? readTranscript(file) : null;
  const texts = [message, ...reportTexts(entries ?? [])];
  const read = readReport(kind, input.agent_type, texts);
  const named = read.sendBack ? null : repoFor(read.report.pr, [...texts, promptText(entries ?? [])]);
  const checked = !read.sendBack && gh ? judgedPr(read.report, named, input.cwd, gh) : {};
  const lost = checked.unread ? null : checked.lost;
  const { posted, problems } = read.sendBack || lost ? {} : disagreements(read.report, read.judged);
  if (!read.sendBack && !lost && !problems.length) {
    const repo = checked.pr ? named ?? repoOfUrl(checked.pr.url) : null;
    const note = privacyNote(publicView(read, repo, names, input.cwd, gh), repo);
    return note ? handbackDecision({ permissionDecision: 'allow', updatedInput: { ...input.tool_input, message: `${message}\n\n${note}` } }) : null;
  }
  const sendBack = read.sendBack ?? lost?.slice(1) ?? [problems.join(' '), 'The hook posts the result the findings block gives.'];
  if (entries && sentBackBefore(entries) < HANDBACK_RETRIES) {
    return handbackDecision({ permissionDecision: 'deny', permissionDecisionReason: `${SENT_BACK} ${sendBack.join(' ')}\nThen call SubagentHandback again with the whole report.` });
  }
  const pr = lost?.[0] ?? promptedPr(entries ?? []);
  const note = read.sendBack || lost ? `bstack: nothing was posted for ${pr}. ${sendBack[0]} Run a fresh ${input.agent_type} agent for it.`
    : `bstack: the hook posts ${posted} for ${pr}, not the result line above. ${sendBack[0]}`;
  return handbackDecision({ permissionDecision: 'allow', updatedInput: { ...input.tool_input, message: `${message}\n\n${note}` } });
}

// The checks a judge report passes before it is posted, the same for every agent. texts: what the
// judge wrote, newest first; the newest with a result line is the report. strict, for the verdict
// command: a result line the findings block disagrees with is sent back too. Returns
// { sendBack: [problem, ask], problems } or { lost: [where, problem, ask] } when nothing can be posted,
// { save } when GitHub did not answer, {} when the same comment is already on the PR, or { post }.
function readVerdict({ kind, agentType, texts, prompt = '', repo: named, cwd, by = null, strict = false, names = NO_NAMES }, gh) {
  const read = readReport(kind, agentType, texts, strict);
  if (read.sendBack) return { sendBack: read.sendBack, problems: read.problems };
  const disagree = strict ? disagreements(read.report, read.judged).problems : [];
  if (disagree.length) return { sendBack: [disagree.join(' '), 'bstack posts the result the findings block gives.'], problems: disagree };
  const repo = named || repoFor(read.report.pr, [...texts, prompt]);
  const { pr, lost, unread } = judgedPr(read.report, repo, cwd, gh);
  if (lost) return { lost };
  const shownRepo = unread ? null : repo ?? repoOfUrl(pr.url);
  const { report, judged, ...privacy } = publicView(read, shownRepo, names, cwd, gh);
  const note = privacyNote(privacy, shownRepo);
  const { findings = [], loosens } = readFindings(report.body);
  const notedFor = (head, open = [], plan = {}) => [loosensNote(plan, loosens), hookNote(judged, head), reasonNote(findings), repeatNote(findings, open), report.body].filter(Boolean).join('\n\n');
  if (unread) return { save: { kind, repo, pr: report.pr, sha: report.sha, result: judged.result, report: notedFor(report.sha), by }, note };
  const open = openPosted(pr, repo, report.sha, args => gh(cwd, args));
  const plan = planOf(pr, repo, cwd, gh);
  let text = notedFor(pr.headRefOid, open, plan);
  if (pr.headRefOid !== report.sha) {
    text = `Judged on ${report.sha}. The PR head has since moved to ${pr.headRefOid} by a merge-in of ${pr.baseRefName ?? 'the base branch'}.\n\n${text}`;
  }
  const result = { ...judged.result, ...(plan.tier === undefined ? {} : { tier: plan.tier }), ...(loosens && (plan.policyChange || plan.alwaysLooser) ? { loosens: loosens.answer } : {}) };
  const body = commentBody(kind, result, report.sha, text);
  if ((pr.comments ?? []).some(c => String(c.body ?? '').trim() === body.trim())) return {};
  return { post: { pr: pr.url, repo, body, kind, number: String(pr.number), sha: report.sha, head: pr.headRefOid, result, report: text, by }, note };
}

// The judge subagent's own id, not the session that started it, which is the builder's.
function hookAuthor(input, entries) {
  const model = entries.findLast(e => e.type === 'assistant' && e.message?.model)?.message.model;
  return model || input.agent_id ? { provider: 'claude-code', model, session: input.agent_id } : null;
}

// Returns { post: { pr, repo, body } }, { block: reason } for the agent, { warn: message } for the user, or {}.
export function handle(input, gh, read = readTranscript, names = NO_NAMES) {
  const kind = kindOf(String(input.agent_type ?? ''));
  if (!kind) return {};
  const entries = read(input.agent_transcript_path);
  // After a hand-back the run is over: a block reaches the agent only if someone resumes it.
  const heard = !input.stop_hook_active && !endsWithHandback(entries);
  const fail = (where, problem, ask) => (heard
    ? { block: `${problem} ${ask}` }
    : { warn: `bstack: nothing was posted for ${where}. ${problem} Run a fresh ${input.agent_type} agent for it.` });

  const texts = stopTexts(input, entries).map(text => withoutMachinePaths(text));
  const out = readVerdict({ kind, agentType: input.agent_type, texts, prompt: promptText(entries), cwd: input.cwd, by: hookAuthor(input, entries), names }, gh);
  if (out.sendBack) return fail(promptedPr(entries), ...out.sendBack);
  if (out.lost) return fail(...out.lost);
  return out;
}

// The judged PR as GitHub has it, { lost: [where, problem, ask] } when no verdict can be posted for
// the judged SHA, and unread when GitHub did not answer, which the stop hook's retries may yet settle.
function judgedPr(report, repo, cwd, gh) {
  let pr;
  try {
    pr = JSON.parse(gh(cwd, ['pr', 'view', report.pr, ...repoArgs(repo), '--json', 'number,url,headRefOid,baseRefName,comments']));
  } catch (e) {
    if (transient(e)) return { unread: true };
    const named = repo ? `PR ${report.pr} in ${repo}` : `PR ${report.pr}`;
    return { lost: [named, `bstack could not read ${named} (${String(e.message ?? e).split('\n')[0]}).`, 'Check the PR number and end with the line again.'] };
  }
  if (pr.headRefOid === report.sha) return { pr };
  const moved = `PR ${pr.number} head changed while the judge ran: it is now ${pr.headRefOid}, not the judged ${report.sha}`;
  const recheck = 'Check out the new head, re-check what changed, and end with the line for the new SHA.';
  let chain;
  try {
    chain = prMergeInChain(args => gh(cwd, ['api', ...args]), repo ?? repoOfUrl(pr.url), pr.number, pr.headRefOid);
  } catch (e) {
    return { unread: transient(e), lost: [pr.url, `${moved}, and bstack could not read its commits (${String(e.message ?? e).split('\n')[0]}) to check that only merges of the base branch followed.`, recheck] };
  }
  return chain.includes(report.sha) ? { pr } : { lost: [pr.url, `${moved}.`, recheck] };
}

// Findings earlier judges posted and that are still open; none when GitHub cannot say.
function openPosted(pr, repo, sha, gh) {
  try {
    return postedOn(pr, repo ?? repoOfUrl(pr.url), gh, sha).open;
  } catch {
    return [];
  }
}

// The risk tier of the judged PR, recorded with a judge result: only a judge of a tier 2 change is
// also its interrogate result. With it, whether the PR changes the safety checks. Nothing when it cannot be computed.
function planOf(pr, repo, cwd, gh) {
  try {
    const { risk, plan, refused } = prRisk(pr, repo, cwd, { gh });
    return refused ? {} : { ...plan, tier: risk.tier };
  } catch {
    return {};
  }
}

// The body goes to gh on stdin: a temp file cannot be written when the temp folder is full (#512).
export const commentArgs = post => ['pr', 'comment', post.pr, ...repoArgs(post.repo), '--body-file', '-'];

export { transient };

// Three tries over about 60 s: a 25 s gh timeout, then waits of 5 s and 15 s. hooks.json allows 210 s
// for the hook, enough for the PR read and the post to each use all three.
export function retrying(gh, { pause = sleep, delays = [5000, 15000] } = {}) {
  return (cwd, args, input) => {
    for (let i = 0; ; i++) {
      try {
        return gh(cwd, args, input);
      } catch (e) {
        if (i >= delays.length || !transient(e)) throw e;
        pause(delays[i]);
      }
    }
  };
}

function originRepo(cwd) {
  try {
    const url = execFileSync('git', ['-C', cwd || process.cwd(), 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/i.exec(url)?.[1] ?? null;
  } catch {
    return null;
  }
}

const postComment = (cwd, post, gh) => String(gh(cwd, commentArgs(post), post.body) ?? '').trim();

const localError = e => typeof e?.code === 'string' && !transient(e);

function failureText(failed) {
  if (!failed || transient(failed.e)) return 'GitHub did not answer';
  return localError(failed.e) ? `this machine could not post the ${failed.what} (${firstLine(failed.e)})` : `GitHub refused the ${failed.what} (${firstLine(failed.e)})`;
}

// Posts what readVerdict returned: the comment, then the status. Returns { posted: prUrl }, { saved, why,
// after } when it is kept for the guard to post at the next merge, { unknownRepo, why } when it cannot
// be kept, or null when there was nothing to post.
function postVerdict(out, cwd, { gh, save = pendingStore().save, origin = originRepo, now = () => new Date().toISOString() }) {
  let unposted = out.save;
  let failed = null;
  if (out.post) {
    const { kind, repo, number, sha, head, result, report, pr, by } = out.post;
    unposted = { kind, repo: repo ?? repoOfUrl(pr), pr: number, sha, head, result, report, by };
    let commentUrl;
    try { commentUrl = postComment(cwd, out.post, gh); }
    catch (e) { failed = { what: 'comment', e }; }
    if (!failed) {
      try {
        gh(cwd, statusArgs(pr, sha, kind, result, undefined, commentUrl, '', null, by));
        return { posted: pr };
      } catch (e) {
        failed = { what: `${STATUS_CONTEXTS[kind]} status`, e, after: ' If GitHub refuses the status again, that merge uses the posted comment only.' };
        unposted.comment = commentUrl || pr;
      }
    }
  }
  if (!unposted) return null;
  const { result, report, ...where } = unposted;
  const at = now();
  const saved = { ...where, repo: where.repo ?? origin(cwd), at, body: commentBody(where.kind, result, where.sha, report, at) };
  const why = failureText(failed);
  if (!saved.repo) return { unknownRepo: saved, why };
  save(saved);
  return { saved, why, after: failed?.after ?? '' };
}

function sentText(sent, agentType) {
  if (sent.posted) return `bstack: verdict posted on ${sent.posted}`;
  if (sent.unknownRepo) return `bstack: ${sent.why} and the repository of PR ${sent.unknownRepo.pr} is unknown, so nothing was posted. Run a fresh ${agentType} agent for it.`;
  const { kind, pr, repo, sha } = sent.saved;
  return `bstack: ${sent.why}, so the ${kind} for PR ${pr} in ${repo} (${sha.slice(0, 7)}) was saved locally. The guard posts it at the next gh pr merge of that PR.${sent.after}`;
}

// Returns the hook's stdout object, or null when there is nothing to say.
export function deliver(input, deps) {
  const out = handle(input, deps.gh, deps.read ?? readSettled, deps.names ?? loadPatterns());
  if (out.block) return { decision: 'block', reason: out.block };
  if (out.warn) return { systemMessage: out.warn };
  const sent = postVerdict(out, input.cwd, deps);
  return sent && { systemMessage: [sentText(sent, input.agent_type), out.note].filter(Boolean).join(' ') };
}

// The verdict entry points for a judge that posts by command rather than through the Claude Code
// hook. Request: { report: the report text, repo?: owner/repo, cwd, by?: { provider, model, session } }.
const JUDGE = { kind: 'judge', agentType: 'bstack:judge', strict: true };
const commandRead = ({ report, repo, cwd, by }, gh, names = loadPatterns()) => readVerdict({ ...JUDGE, texts: [withoutMachinePaths(report ?? '')], repo, cwd, by, names }, gh);
const noted = (out, answer) => (out.note ? { ...answer, note: [answer.note, out.note].filter(Boolean).join(' ') } : answer);
const refusal = out => ({ refused: out.problems ?? [out.lost[1]], ask: (out.sendBack ?? out.lost.slice(1))[1] });

// verdict.check: { ok: true, pr, repo, sha, result } when the report would be posted as it is, or
// { ok: false, refused, ask }. Reads the PR, posts nothing.
export function verdictCheck(request, { gh, names }) {
  const out = commandRead(request, gh, names);
  if (out.sendBack || out.lost) return { ok: false, ...refusal(out) };
  const found = out.post ?? out.save;
  if (!found) return { ok: true, already: true };
  return noted(out, { ok: true, pr: found.number ?? found.pr, repo: found.repo ?? repoOfUrl(found.pr), sha: found.sha, result: resultText(found.kind, found.result) });
}

// verdict.post: { posted: prUrl }, { saved: { repo, pr, sha }, note }, { already: true } when the same
// comment is on the PR, or { refused, ask } with nothing posted.
export function verdictPost(request, deps) {
  const out = commandRead({ ...request, by: request.by ?? deps.author?.() ?? null }, deps.gh, deps.names);
  if (out.sendBack || out.lost) return refusal(out);
  const sent = postVerdict(out, request.cwd, deps);
  if (!sent) return { already: true };
  if (sent.posted) return noted(out, { posted: sent.posted });
  const { repo, pr, sha } = sent.saved ?? sent.unknownRepo;
  return sent.saved ? noted(out, { saved: { repo, pr, sha }, note: sentText(sent, 'bstack:judge') }) : { refused: [sentText(sent, 'bstack:judge')], ask: 'Name the repository (--repo owner/repo, or repo in the request) and run it again.' };
}

// Who runs the command, as far as the environment says.
export const envAuthor = (env = process.env) => ({
  provider: env.CLAUDECODE ? 'claude-code' : null,
  model: null,
  session: env.T3CODE_THREAD_ID || env.CLAUDE_CODE_SESSION_ID || null,
});

const ghCli = timeout => (cwd, args, input) => execFileSync('gh', args, { cwd: cwd || process.cwd(), encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout, maxBuffer: 64 << 20 });

async function readInput() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw || '{}');
}

// A crash lets the hand-back through, as a failed or timed-out hook does (onFailure continue); the
// SubagentStop hook still reads the report and says when nothing was posted.
async function handbackMain() {
  try {
    const decision = handbackCheck(await readInput(), ghCli(8000));
    if (decision) process.stdout.write(JSON.stringify(decision));
  } catch (e) {
    process.stderr.write(`bstack hand-back check failed, hand-back let through: ${e.message ?? e}\n`);
  }
}

const VERDICT_ENTRY_POINTS = {
  'verdict.check': { run: verdictCheck, deps: () => ({ gh: retrying(ghCli(25000)) }) },
  'verdict.post': { run: verdictPost, deps: () => ({ gh: retrying(ghCli(25000)), author: envAuthor }) },
};

const USAGE = 'usage: verdict.mjs <check|post> <report-file> [--repo owner/repo] [--provider name] [--model name] [--session id]';

// The judge's command: prints the entry point's JSON result, and on a refusal each problem on stderr
// with exit 1.
function commandMain(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(['repo', 'provider', 'model', 'session'].map(k => [k, { type: 'string' }])) });
  const [action, file] = positionals;
  if (!['check', 'post'].includes(action) || !file || positionals.length > 2) throw new Error(USAGE);
  const flags = { provider: values.provider, model: values.model, session: values.session };
  const by = Object.fromEntries(Object.entries(envAuthor()).map(([k, v]) => [k, flags[k] ?? v]));
  const request = { report: fs.readFileSync(file, 'utf8'), repo: values.repo, cwd: process.cwd(), by };
  const entry = VERDICT_ENTRY_POINTS[`verdict.${action}`];
  const out = entry.run(request, entry.deps());
  process.stdout.write(`${JSON.stringify(out)}\n`);
  if (out.refused) {
    process.stderr.write(`bstack: nothing was posted. Correct the report and run the command again.\n${out.refused.map(p => `- ${p}`).join('\n')}\n${out.ask}\n`);
    process.exitCode = 1;
  }
}

async function main() {
  if (process.argv[2] === 'handback') return handbackMain();
  if (process.argv.length > 2) return commandMain(process.argv.slice(2));
  const input = await readInput();
  const gh = retrying(ghCli(25000));
  const out = deliver(input, { gh });
  if (out) process.stdout.write(JSON.stringify(out));
}

// A hook that exits non-zero shows the session nothing, so the hook says it failed on stdout.
const hookFailure = e => ({ systemMessage: `bstack: the verdict hook failed (${firstLine(e)}), so the judge's verdict may not be posted. Run a fresh bstack:judge agent for it.` });

if (isMain(import.meta.url)) {
  const byCommand = process.argv.length > 2;
  main().catch(e => {
    process.stderr.write(`${byCommand ? 'bstack verdict' : 'bstack verdict hook failed'}: ${e.message ?? e}\n`);
    if (!byCommand) return process.stdout.write(JSON.stringify(hookFailure(e)));
    process.exit(1);
  });
}
