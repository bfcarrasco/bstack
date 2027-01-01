#!/usr/bin/env node
// SubagentStop hook for bstack:judge, and PreToolUse on its hand-back (see handbackCheck). Each reads the judge's final
// report, checks that the SHA it judged is still the PR head or that only merges of the base branch followed it, and
// posts the result as a commit status on that SHA and the report as a PR comment with the verdict marker. The model never
// writes a status itself, so the merge gate reads only this output.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BLOCKS_VALUES, FINDINGS_TAG, COMMENT_LIMIT, OUTCOME_VALUES, commentBody, computeResult, disagreements, hideArgs, isJudge, unprovenText, parseReport, prRefs, readFindings, reasonedNote, shownVerdicts, statusArgs, tooLong } from './lib/verdicts.mjs';
import { isHandback, reportTexts } from './transcripts.mjs';
import { firstLine, repoOfUrl, transient } from './lib/pending.mjs';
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

// A run that ends with the SubagentHandback call has its report in that call: its last_assistant_message is missing, or
// is the handed-back message with what the hand-back hook added after the result line. A message that does not start
// with the newest text in the transcript is newer than the transcript, and is read first.
function stopTexts(input, entries) {
  const written = reportTexts(entries);
  const said = input.last_assistant_message;
  const edited = endsWithHandback(entries) && said && written[0] && said.startsWith(written[0]);
  return [...(edited ? [] : [said]), ...written].filter(Boolean);
}

// A directory as a pattern that matches it with any separators, also JSON-escaped ones and the
// /c/... form of a drive.
function dirPattern(dir) {
  const parts = String(dir ?? '').split(/[\\/]+/).filter(Boolean).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!parts.length) return null;
  const drive = /^([A-Za-z]):$/.exec(parts[0]);
  const first = drive ? `(?:${drive[1]}:|[\\\\/]${drive[1]})` : `(?:\\\\\\\\|[\\\\/])${parts[0]}`;
  return [first, ...parts.slice(1)].join('[\\\\/]+');
}

// A path starts where no name runs on before it, or right after a line break or tab that a findings block writes as \n, \r or \t.
const PATH_START = '(?:(?<![\\w.-])|(?<=(?<!\\\\)\\\\[nrt]))';
const PATH_END = '(?![\\w.-])';
const IN_WEB_URL = /https?:\/\/[^\s"'`<>]*$/i;
// The known machine dirs are replaced wherever they stand, also after file:/// or a colon. A path
// that only looks like a worktree starts at ~, a drive or a root slash, and never inside a web URL.
const replacing = (pattern, by, keepInUrl = false) => (pattern ? text => text.replace(new RegExp(`${PATH_START}${pattern}${PATH_END}`, 'gi'),
  (match, ...rest) => (keepInUrl && IN_WEB_URL.test(rest.at(-1).slice(0, rest.at(-2))) ? match : by)) : text => text);
const WORKTREE = '(?:~|[A-Za-z]:|(?<=file:\\/\\/)\\/|(?<![:/\\\\])[\\\\/])[^\\s"\'`<>]*?[\\\\/]+\\.claude[\\\\/]+worktrees[\\\\/]+[\\w.@+-]+';

// Claude Code names a project folder after its working directory, every other character a dash, so
// one under the home dir starts with the home dir written that way and goes on with the folder names.
const projectPattern = home => {
  const dashed = String(home ?? '').replace(/[^A-Za-z0-9]/g, '-');
  return /[A-Za-z0-9]/.test(dashed) ? `${dashed}(?![A-Za-z0-9])[\\w.-]*` : null;
};
const PROFILE = '~[\\\\/]+\\.claude-[\\w.-]+';

// Reports are posted on GitHub, where machine paths mean nothing and name the user: the session
// scratch dir, the temp dir, project folders, the home dir, a profile's config dir and agent
// worktrees are replaced first.
export function withoutMachinePaths(text, home = os.homedir(), tmp = os.tmpdir()) {
  const tmpDir = dirPattern(tmp);
  return [
    replacing(tmpDir && `${tmpDir}[\\\\/]+claude[^\\\\/\\s"'\`]*(?:[\\\\/]+[^\\\\/\\s"'\`]+)*?[\\\\/]+scratchpad`, '<scratchpad>'),
    replacing(tmpDir, '<tmp>'),
    replacing(projectPattern(home), '<project>'),
    replacing(dirPattern(home), '~'),
    replacing(PROFILE, '<claude-config>'),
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

// The findings block ends the report, so it starts at the last line opening it once readFindings accepts it.
function hideInBody(body, hide) {
  const read = readFindings(body);
  if (read.error) return hide(body);
  const start = body.lastIndexOf(`\n\`\`\`${FINDINGS_TAG}`) + 1;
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

// What an entry says itself, without what a tool answered.
const textOf = entry => (typeof entry?.message?.content === 'string' ? entry.message.content : blocks(entry).filter(b => b.type === 'text').map(b => b.text).join('\n'));
const promptText = entries => textOf(entries.find(e => e.type === 'user'));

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

// { report, judged } when the newest report can be posted, or { sendBack: [problem, ask] }.
function readReport(agentType, texts) {
  const report = texts.map(text => parseReport(text)).find(Boolean);
  if (!report) {
    const problem = `The ${agentType} report has no result line.`;
    return { sendBack: [problem, `End your report with exactly one line:\n${LAST_LINE}\nThe bstack hook posts it; do not post it yourself.`] };
  }
  const judged = computeResult(report);
  if (!judged.ask) return { report, judged };
  return { sendBack: ASKS[judged.ask](judged) };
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

// PreToolUse on SubagentHandback: nothing a SubagentStop hook says reaches an agent that handed back, or the session that
// started it, so the verdict is posted here, while the message to that session can still change. A judge report that cannot
// be posted is refused; after HANDBACK_RETRIES refusals, or with no transcript to count them in, the hand-back goes
// through with a line telling the session that nothing was posted, as when GitHub refuses the post.
export function handbackCheck(input, gh, names = loadPatterns()) {
  const agentType = input.agent_type;
  if (!isJudge(agentType) || input.tool_name !== 'SubagentHandback') return null;
  const message = String(input.tool_input?.message ?? '');
  const file = subagentTranscript(input);
  const entries = file && fs.existsSync(file) ? readTranscript(file) : null;
  const out = readVerdict({ agentType, texts: [message, ...reportTexts(entries ?? [])], prompt: promptText(entries ?? []), cwd: input.cwd, names }, gh);
  const { posted, problems = [] } = out.disagree ?? {};
  const sendBack = out.sendBack ?? out.lost?.slice(1) ?? (problems.length ? [problems.join(' '), 'The hook posts the result the findings block gives.'] : out.shorten ?? null);
  if (sendBack && entries && sentBackBefore(entries) < HANDBACK_RETRIES) {
    return handbackDecision({ permissionDecision: 'deny', permissionDecisionReason: `${SENT_BACK} ${sendBack.join(' ')}\nThen call SubagentHandback again with the whole report.` });
  }
  const pr = promptedPr(entries ?? []);
  const { unposted, unhidden } = out.sendBack || out.lost ? { unposted: nothingPosted(out.lost?.[0] ?? pr, sendBack[0], agentType) } : postVerdict(out, agentType, input.cwd, gh);
  const notes = [unposted ?? (problems.length ? `bstack: the hook posts ${posted} for ${pr}, not the result line above. ${sendBack[0]}` : ''), unhidden, out.note].filter(Boolean);
  return notes.length ? handbackDecision({ permissionDecision: 'allow', updatedInput: { ...input.tool_input, message: `${message}\n\n${notes.join(' ')}` } }) : null;
}

const nothingPosted = (where, why, agentType) => `bstack: nothing was posted for ${where}. ${why} Run a fresh ${agentType} agent for it.`;

// The checks a judge report passes before it is posted. texts: what the judge wrote, newest first; the newest with a result
// line is the report. Returns { sendBack: [problem, ask] } or { lost: [where, problem, ask] } when it cannot be posted,
// { unread } when GitHub did not answer, {} when the same comment is already on the PR, or { post }. shorten: what to tell a
// judge whose report is longer than its form allows; it is asked while it can still answer, and the report is posted after that.
function readVerdict({ agentType, texts: written, prompt = '', cwd, names = NO_NAMES }, gh) {
  const texts = written.map(text => withoutMachinePaths(text));
  const read = readReport(agentType, texts);
  if (read.sendBack) return read;
  const disagree = disagreements(read.report, read.judged);
  const shorten = tooLong(read.report.body, readFindings(read.report.body).findings.length)?.concat('End with the block and the result line again.');
  const repo = repoFor(read.report.pr, [...texts, prompt]);
  const { pr, lost, unread } = judgedPr(read.report, repo, cwd, gh);
  if (unread) return { unread: repo ? `PR ${read.report.pr} in ${repo}` : `PR ${read.report.pr}`, disagree };
  if (lost) return { lost };
  const shownRepo = repo ?? repoOfUrl(pr.url);
  const { report, judged, ...privacy } = publicView(read, shownRepo, names, cwd, gh);
  const note = privacyNote(privacy, shownRepo);
  const { findings = [], loosens } = readFindings(report.body);
  const plan = planOf(pr, repo, cwd, gh);
  let text = [loosensNote(plan, loosens), hookNote(judged, pr.headRefOid), reasonNote(findings), report.body].filter(Boolean).join('\n\n');
  if (pr.headRefOid !== report.sha) {
    text = `Judged on ${report.sha}. The PR head has since moved to ${pr.headRefOid} by a merge-in of ${pr.baseRefName ?? 'the base branch'}.\n\n${text}`;
  }
  const result = { ...judged.result, ...(plan.tier === undefined ? {} : { tier: plan.tier }), ...(loosens && (plan.policyChange || plan.alwaysLooser) ? { loosens: loosens.answer } : {}) };
  const body = commentBody(result, report.sha, text);
  if (body.length > COMMENT_LIMIT) return { sendBack: [`The report makes a comment of ${body.length} characters, and GitHub takes ${COMMENT_LIMIT}.`, 'Shorten it, keep every blocking finding, and end with the block and the result line again.'] };
  if ((pr.comments ?? []).some(c => String(c.body ?? '').trim() === body.trim())) return { disagree, note };
  return { post: { pr: pr.url, repo, body, sha: report.sha, head: pr.headRefOid, result, older: shownVerdicts(pr.comments) }, disagree, note, shorten };
}

// What readVerdict returns for a judge that stopped, or { block: reason } for the agent, or { warn } when it was asked before.
export function handle(input, gh, read = readTranscript, names = NO_NAMES) {
  if (!isJudge(input.agent_type)) return {};
  const entries = read(input.agent_transcript_path);
  const out = readVerdict({ agentType: input.agent_type, texts: stopTexts(input, entries), prompt: promptText(entries), cwd: input.cwd, names }, gh);
  const [where, problem, ask] = out.lost ?? (out.sendBack ? [promptedPr(entries), ...out.sendBack] : []);
  // After a hand-back the run is over: a block reaches the agent only if someone resumes it.
  const canAsk = !input.stop_hook_active && !endsWithHandback(entries);
  if (!problem) return out.shorten && canAsk ? { block: out.shorten.join(' ') } : out;
  return canAsk ? { block: `${problem} ${ask}` } : { warn: nothingPosted(where, problem, input.agent_type) };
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

// The risk tier of the judged PR, recorded with its result, and whether the PR changes the safety checks. Nothing when it
// cannot be computed.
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

const localError = e => typeof e?.code === 'string' && !transient(e);

function failureText(what, e) {
  if (transient(e)) return `GitHub did not answer (${firstLine(e)})`;
  return `${localError(e) ? 'this machine could not post' : 'GitHub refused'} the ${what} (${firstLine(e)})`;
}

// Posts what readVerdict returned: the comment, then the status. Returns { posted: prUrl }, { unposted: what the session
// must know } or, with nothing to post, {}.
function postVerdict({ post, unread }, agentType, cwd, gh) {
  if (unread) return { unposted: nothingPosted(unread, 'GitHub did not answer.', agentType) };
  if (!post) return {};
  const { pr, sha, result } = post;
  let commentUrl;
  try { commentUrl = String(gh(cwd, commentArgs(post), post.body) ?? '').trim(); }
  catch (e) { return { unposted: nothingPosted(pr, `${failureText('comment', e)}.`, agentType) }; }
  try { gh(cwd, statusArgs(pr, sha, result, { commentUrl })); }
  catch (e) {
    const left = result.result === 'FAIL' ? 'The FAIL in it still blocks the merge: fix it.' : `The merge gate does not read it: run a fresh ${agentType} agent for it.`;
    return { unposted: `bstack: only the comment was posted for ${pr}. ${failureText('status', e)}. ${left}` };
  }
  return { posted: pr, unhidden: hideOlder(post.older, cwd, gh) };
}

// Hides the older verdict comments, once the new verdict is whole on the PR: GitHub hanging here loses nothing. Returns what to say about those GitHub did not hide, which stay shown and count as before.
function hideOlder(ids = [], cwd, gh) {
  const failed = ids.flatMap(id => { try { gh(cwd, hideArgs(id)); return []; } catch (e) { return [firstLine(e)]; } });
  return failed.length ? `bstack: ${failed.length} older verdict${failed.length === 1 ? '' : 's'} could not be hidden as outdated (${failed[0]}).` : '';
}

// A session sees only the last message of the judge it started, so the judge says what the hook cannot.
const TELL = 'The session that started you does not see this. Answer with the line above alone, word for word.';

// A crash before anything is posted is told like any other verdict that was not posted.
function handled(input, gh, entries, names) {
  try {
    return handle(input, gh, () => entries, names);
  } catch (e) {
    return { warn: nothingPosted(promptedPr(entries), `The verdict hook failed (${firstLine(e)}).`, input.agent_type) };
  }
}

// Returns the hook's stdout object, or null when there is nothing to say.
export function deliver(input, { gh, read = readSettled, names = loadPatterns() }) {
  const entries = read(input.agent_transcript_path);
  if (textOf(entries.findLast(e => e.type === 'user' && textOf(e))).includes(TELL)) return null;
  const out = handled(input, gh, entries, names);
  if (out.block) return { decision: 'block', reason: out.block };
  const { posted, unposted, unhidden } = out.warn ? { unposted: out.warn } : postVerdict(out, input.agent_type, input.cwd, gh);
  if (unposted && !endsWithHandback(entries)) return { decision: 'block', reason: `${unposted}\n${TELL}` };
  const said = [unposted ?? (posted ? `bstack: verdict posted on ${posted}` : ''), unhidden, out.note].filter(Boolean).join(' ');
  return said && (posted || unposted) ? { systemMessage: said } : null;
}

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
    const decision = handbackCheck(await readInput(), retrying(ghCli(25000)));
    if (decision) process.stdout.write(JSON.stringify(decision));
  } catch (e) {
    process.stderr.write(`bstack hand-back check failed, hand-back let through: ${e.message ?? e}\n`);
  }
}

async function main() {
  if (process.argv[2] === 'handback') return handbackMain();
  const out = deliver(await readInput(), { gh: retrying(ghCli(25000)) });
  if (out) process.stdout.write(JSON.stringify(out));
}

// A hook that exits non-zero shows the session nothing, so the hook says it failed on stdout.
const hookFailure = e => ({ systemMessage: `bstack: the verdict hook failed (${firstLine(e)}), so the judge's verdict may not be posted. Run a fresh bstack:judge agent for it.` });

if (isMain(import.meta.url)) {
  main().catch(e => {
    process.stderr.write(`bstack verdict hook failed: ${e.message ?? e}\n`);
    process.stdout.write(JSON.stringify(hookFailure(e)));
  });
}
