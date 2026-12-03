#!/usr/bin/env node
// SubagentStop hook for bstack:judge, and PreToolUse on its hand-back (see handbackCheck). It reads the judge's
// final report, checks that the SHA it judged is still the PR head or that only merges of the base
// branch followed it, and posts the result as a commit status on that SHA and the report as a PR
// comment with the verdict marker. The model never posts verdicts itself, so the merge gate reads only this output.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCKS_VALUES, FINDINGS_TAG, OUTCOME_VALUES, STATUS_CONTEXTS, commentBody, computeResult, disagreements, kindOf, unprovenText, parseReport, prRefs, readFindings, statusArgs } from './lib/verdicts.mjs';
import { postedOn, repeatNote } from './lib/rounds.mjs';
import { firstLine, pendingStore, repoOfUrl, transient } from './lib/pending.mjs';
import { prMergeInChain } from './lib/carry.mjs';
import { prRisk } from './lib/merge-gate.mjs';


const LAST_LINE = 'bstack-judge: <PASS|PASS+NOTES|FAIL|UNPROVEN> pr=<number> sha=<40-char head sha>';

const OUTCOMES = OUTCOME_VALUES.join('|');
const SCHEMA = [
  `\`\`\`${FINDINGS_TAG}`,
  `[{"id": "F1", "title": "<one line>", "reproduction": "<command or file path>", "base": "${OUTCOMES}", "head": "${OUTCOMES}", "blocks": "${BLOCKS_VALUES.join('|')}", "criterion": "<quoted; only for blocks criterion>", "files": ["<repo-relative files the defect lives in>"]}]`,
  '```',
  'regression: base pass and head fail. criterion: quotes the acceptance criterion that fails. weakened-check: reproduction names the check removed, skipped or unable to fail. no: a note.',
  '[] means no findings. For UNPROVEN: {"findings": [...], "missing": "<tool, device or access>"}.',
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
const isHandback = block => block.type === 'tool_use' && block.name === 'SubagentHandback';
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

// Everything the agent wrote or handed back, newest first. A run that ends with the SubagentHandback
// call arrives with no last_assistant_message, so the report is only in the transcript.
function reportTexts(input, entries) {
  const written = entries.filter(e => e.type === 'assistant').flatMap(blocks)
    .map(b => (b.type === 'text' ? b.text : isHandback(b) ? b.input?.message : null));
  return [input.last_assistant_message, ...written.reverse()].filter(Boolean);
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

const PATH_END = '(?![\\w.-])';
const IN_WEB_URL = /https?:\/\/[^\s"'`<>]*$/i;
// The known machine dirs are replaced wherever they stand, also after file:/// or a colon. A path
// that only looks like a worktree starts at ~, a drive or a root slash, and never inside a web URL.
const replacing = (pattern, by, keepInUrl = false) => (pattern ? text => text.replace(new RegExp(`(?<![\\w.-])${pattern}${PATH_END}`, 'gi'),
  (match, ...rest) => (keepInUrl && IN_WEB_URL.test(rest.at(-1).slice(0, rest.at(-2))) ? match : by)) : text => text);
const WORKTREE = '(?:~|[A-Za-z]:|(?<=file:\\/\\/)\\/|(?<![:/\\\\])[\\\\/])[^\\s"\'`<>]*?[\\\\/]+\\.claude[\\\\/]+worktrees[\\\\/]+[\\w.@+-]+';

// Reports are posted on GitHub, where machine paths mean nothing and name the user: the session
// scratch dir, the temp dir, the home dir and agent worktrees are replaced first.
function withoutMachinePaths(text, home = os.homedir(), tmp = os.tmpdir()) {
  const tmpDir = dirPattern(tmp);
  return [
    replacing(tmpDir && `${tmpDir}[\\\\/]+claude[^\\\\/\\s"'\`]*(?:[\\\\/]+[^\\\\/\\s"'\`]+)*?[\\\\/]+scratchpad`, '<scratchpad>'),
    replacing(tmpDir, '<tmp>'),
    replacing(dirPattern(home), '~'),
    replacing(WORKTREE, '<worktree>', true),
  ].reduce((out, replace) => replace(out), String(text));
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

// { report, judged } when the newest report can be posted, or { sendBack: [problem, ask] }.
function readReport(kind, agentType, texts) {
  const report = texts.map(text => parseReport(kind, text)).find(Boolean);
  if (!report) {
    return { sendBack: [`The ${agentType} report has no result line.`,
      `End your report with exactly one line:\n${LAST_LINE}\nThe bstack hook posts it; do not post it yourself.`] };
  }
  const judged = computeResult(kind, report);
  return judged.ask ? { sendBack: ASKS[judged.ask](judged) } : { report, judged };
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
export function handbackCheck(input, gh) {
  const kind = kindOf(String(input.agent_type ?? ''));
  if (!kind || input.tool_name !== 'SubagentHandback') return null;
  const message = String(input.tool_input?.message ?? '');
  const file = subagentTranscript(input);
  const entries = file && fs.existsSync(file) ? readTranscript(file) : null;
  const texts = [message, ...reportTexts({}, entries ?? [])];
  const read = readReport(kind, input.agent_type, texts);
  const checked = !read.sendBack && gh ? judgedPr(read.report, repoFor(read.report.pr, [...texts, promptText(entries ?? [])]), input.cwd, gh) : {};
  const lost = checked.unread ? null : checked.lost;
  const { posted, problems } = read.sendBack || lost ? {} : disagreements(read.report, read.judged);
  if (!read.sendBack && !lost && !problems.length) return null;
  const sendBack = read.sendBack ?? lost?.slice(1) ?? [problems.join(' '), 'The hook posts the result the findings block gives.'];
  if (entries && sentBackBefore(entries) < HANDBACK_RETRIES) {
    return handbackDecision({ permissionDecision: 'deny', permissionDecisionReason: `${SENT_BACK} ${sendBack.join(' ')}\nThen call SubagentHandback again with the whole report.` });
  }
  const pr = lost?.[0] ?? promptedPr(entries ?? []);
  const note = read.sendBack || lost ? `bstack: nothing was posted for ${pr}. ${sendBack[0]} Run a fresh ${input.agent_type} agent for it.`
    : `bstack: the hook posts ${posted} for ${pr}, not the result line above. ${sendBack[0]}`;
  return handbackDecision({ permissionDecision: 'allow', updatedInput: { ...input.tool_input, message: `${message}\n\n${note}` } });
}

// Returns { post: { pr, repo, body } }, { block: reason } for the agent, { warn: message } for the user, or {}.
export function handle(input, gh, read = readTranscript) {
  const kind = kindOf(String(input.agent_type ?? ''));
  if (!kind) return {};
  const entries = read(input.agent_transcript_path);
  // After a hand-back the run is over: a block reaches the agent only if someone resumes it.
  const heard = !input.stop_hook_active && !endsWithHandback(entries);
  const fail = (where, problem, ask) => (heard
    ? { block: `${problem} ${ask}` }
    : { warn: `bstack: nothing was posted for ${where}. ${problem} Run a fresh ${input.agent_type} agent for it.` });

  const texts = reportTexts(input, entries).map(text => withoutMachinePaths(text));
  const { report, judged, sendBack } = readReport(kind, input.agent_type, texts);
  if (sendBack) return fail(promptedPr(entries), ...sendBack);
  const notedFor = (head, open = []) => [hookNote(judged, head), repeatNote(readFindings(report.body).findings ?? [], open), report.body].filter(Boolean).join('\n\n');
  const repo = repoFor(report.pr, [...texts, promptText(entries)]);
  const { pr, lost, unread } = judgedPr(report, repo, input.cwd, gh);
  if (lost) return fail(...lost);
  if (unread) return { save: { kind, repo, pr: report.pr, sha: report.sha, result: judged.result, report: notedFor(report.sha) } };
  let text = notedFor(pr.headRefOid, openPosted(pr, repo, report.sha, args => gh(input.cwd, args)));
  if (pr.headRefOid !== report.sha) {
    text = `Judged on ${report.sha}. The PR head has since moved to ${pr.headRefOid} by a merge-in of ${pr.baseRefName ?? 'the base branch'}.\n\n${text}`;
  }
  const result = { ...judged.result, ...tierOf(pr, repo, input.cwd, gh) };
  const body = commentBody(kind, result, report.sha, text);
  if ((pr.comments ?? []).some(c => String(c.body ?? '').trim() === body.trim())) return {};
  return { post: { pr: pr.url, repo, body, kind, number: String(pr.number), sha: report.sha, head: pr.headRefOid, result, report: text } };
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
// also its interrogate result. Nothing when it cannot be computed.
function tierOf(pr, repo, cwd, gh) {
  try {
    const { risk, refused } = prRisk(pr, repo, cwd, { gh });
    return refused ? {} : { tier: risk.tier };
  } catch {
    return {};
  }
}

export const commentArgs = (post, file) => ['pr', 'comment', post.pr, ...repoArgs(post.repo), '--body-file', file];

export { transient };

// Three tries over about 60 s: a 25 s gh timeout, then waits of 5 s and 15 s. hooks.json allows 210 s
// for the hook, enough for the PR read and the post to each use all three.
export function retrying(gh, { pause = sleep, delays = [5000, 15000] } = {}) {
  return (cwd, args) => {
    for (let i = 0; ; i++) {
      try {
        return gh(cwd, args);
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

function postComment(cwd, post, gh) {
  const file = path.join(os.tmpdir(), `bstack-verdict-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(file, post.body, 'utf8');
  try {
    return String(gh(cwd, commentArgs(post, file)) ?? '').trim();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// Returns the hook's stdout object, or null when there is nothing to say.
export function deliver(input, { gh, read = readSettled, save = pendingStore().save, origin = originRepo, now = () => new Date().toISOString() }) {
  const out = handle(input, gh, read);
  if (out.block) return { decision: 'block', reason: out.block };
  if (out.warn) return { systemMessage: out.warn };
  let unposted = out.save;
  let failed = null;
  if (out.post) {
    const { kind, repo, number, sha, head, result, report, pr } = out.post;
    unposted = { kind, repo: repo ?? repoOfUrl(pr), pr: number, sha, head, result, report };
    let commentUrl;
    try { commentUrl = postComment(input.cwd, out.post, gh); }
    catch (e) { failed = { what: 'comment', e }; }
    if (!failed) {
      try {
        gh(input.cwd, statusArgs(pr, sha, kind, result, undefined, commentUrl));
        return { systemMessage: `bstack: verdict posted on ${pr}` };
      } catch (e) {
        failed = { what: `${STATUS_CONTEXTS[kind]} status`, e, after: ' If GitHub refuses the status again, that merge uses the posted comment only.' };
        unposted.comment = commentUrl || pr;
      }
    }
  }
  if (!unposted) return null;
  const { result, report, ...where } = unposted;
  const at = now();
  const saved = { ...where, repo: where.repo ?? origin(input.cwd), at, body: commentBody(where.kind, result, where.sha, report, at) };
  const why = failed && !transient(failed.e) ? `GitHub refused the ${failed.what} (${firstLine(failed.e)})` : 'GitHub did not answer';
  if (!saved.repo) {
    return { systemMessage: `bstack: ${why} and the repository of PR ${saved.pr} is unknown, so nothing was posted. Run a fresh ${input.agent_type} agent for it.` };
  }
  save(saved);
  return { systemMessage: `bstack: ${why}, so the ${saved.kind} for PR ${saved.pr} in ${saved.repo} (${saved.sha.slice(0, 7)}) was saved locally. The guard posts it at the next gh pr merge of that PR.${failed?.after ?? ''}` };
}

const ghCli = timeout => (cwd, args) => execFileSync('gh', args, { cwd: cwd || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: 64 << 20 });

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

async function main() {
  if (process.argv[2] === 'handback') return handbackMain();
  const input = await readInput();
  const gh = retrying(ghCli(25000));
  const out = deliver(input, { gh });
  if (out) process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { process.stderr.write(`bstack verdict hook failed: ${e.message ?? e}\n`); process.exit(1); });
}
