#!/usr/bin/env node
// PreToolUse guard for Bash, PowerShell, file writes, subagents and MCP tools. It blocks what a rule
// in prose cannot hold: pushes to the default branch, skipped hooks, force-pushes, rebasing pushed
// branches, merges of a head without the tip of its base that no merge train checked on it, a second merge in a repo while one runs,
// merges without green CI and a judge verdict for the head SHA (or one carried across
// merge-ins of the base branch that left the PR diff unchanged), merges through side doors
// (gh api, MCP), hand-written statuses, edits of posted comments, user-OK and orchestrator-OK lines, cargo builds into a shared target dir
// without the target lock, foreground waits on cargo builds past the cache lifetime, a second judge on a judged head, and a judge after three blocking rounds.
// Exit 2 with a message that names the right alternative. It never changes a call: auto mode refuses one
// whose input changed after its review (#522). So a judge or worker that does not name the model from
// MODEL_TABLE is refused with that model, and as SubagentStart hook the guard tells a judge its fix round.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSIGNMENT, UNRESOLVED, detaches, guardedCommands, parseGit, redirectTargets, words } from './lib/shell.mjs';
import { INTERROGATE_ROUNDS, ORCHESTRATOR_OK_MARKER, blockingRounds, kindOf, latestFor, prRefs, statusArgs } from './lib/verdicts.mjs';
import { BRIEFS_NAME, briefStore, postedOn, prDiffChanges, roundBrief } from './lib/rounds.mjs';
import { PENDING_NAME, pendingStore } from './lib/pending.mjs';
import { LOCK_TTL_MS, MERGE_LOCK_NAME, mergeLock } from './lib/merge-lock.mjs';
import { pathsOn } from './lib/paths.mjs';
import { MAX_WAIT_MS } from './lib/cache.mjs';
import { cargoSubcommand, configArgTargetDir, configFileTargetDir, optionValues } from './lib/cargo.mjs';
import { LABELS, blockingOnHead, ciState, judgedResults, mergeCheck as mergeRule, mergeGate, openBlocking, prRisk } from './lib/merge-gate.mjs';
import { policyLines, readBasePolicy } from './lib/base-policy.mjs';
import { roleOf, rowFor } from './lib/models.mjs';
import { EXPOSURE, RISK_PATHS, exposureOf } from './risk-tier.mjs';
import { isMain } from './lib/is-main.mjs';

const DEFAULT_BRANCH = /^(main|master)$/;
const READ_ONLY = new Set(['grep', 'rg', 'findstr', 'select-string', 'sls', 'cat', 'type', 'get-content', 'gc', 'jq', 'less', 'head', 'tail', 'wc']);
const lists = c => c.cmd === 'ls' && c.dialect === 'posix';
const STARTS_SUBAGENT = new Set(['Agent', 'Task']);
const WRITES_FILE = /^(Write|Edit|MultiEdit|NotebookEdit)$/;
const SHELL_DIALECTS = { Bash: 'posix', PowerShell: 'powershell' };

// --- entry points: neutral JSON in and out, the same for every agent's adapter ----------------------
const verdictOf = reason => (reason ? { decision: 'deny', reason } : { decision: 'allow' });

const DIALECTS = new Set(['posix', 'powershell']);

// { kind: 'shell', command, dialect: 'posix'|'powershell', cwd, timeoutMs, background, backgroundOption, session, provider, call }
// | { kind: 'write', path } | { kind: 'mcp', tool, input, cwd, session, provider, call }. backgroundOption names the agent's own
// way to run a call in the background, for the reason text; session, the asking session's id when its hook
// names one, for the merge gate; provider, the agent asking when it is not Claude Code; call, the id the
// agent's hook gets again when this call is over, which then frees the merge lock (merge-ended.mjs). A
// request it cannot read is denied: it is an adapter's mistake, and allowing it would switch the guard off unseen.
export function guardCheck(request, deps) {
  const { kind } = request ?? {};
  if (kind === 'mcp') return verdictOf(mcpRule(request, deps));
  if (kind === 'write') return verdictOf(writeRule(request.path));
  if (kind === 'shell' && DIALECTS.has(request.dialect ?? 'posix')) return verdictOf(shellRule(request, deps));
  return verdictOf(`bstack guard.check cannot read this request: kind must be shell, write or mcp, and a shell dialect posix or powershell (got kind ${JSON.stringify(kind)}, dialect ${JSON.stringify(request?.dialect)}).`);
}

// { agent, task, cwd } or { agent, pr, repo, cwd }: may this agent start on the PR its task names.
export function judgeMayStart({ agent, task, pr, repo, cwd }, deps) {
  const named = pr && repo ? { pr: String(pr), repo } : null;
  return verdictOf(judgedHeadRule({ agent, task, named }, cwd || process.cwd(), deps));
}

// { pr, repo, cwd, session?, provider? }: may this PR merge now; a pass holds the repo's merge lock for the merge.
export function mergeCheck({ pr, repo, cwd, session, provider } = {}, deps) {
  return verdictOf(mergeRule({ pr, repo, cwd: cwd || process.cwd(), session, provider }, { ...deps, host: withPaths(deps.host ?? REAL_HOST) }));
}

// { agent, task, model, cwd } -> { model?, task? }: the model a judge or worker starts on and the task
// it starts with: the model whenever the table names one, the task only when a fix round adds to it. A
// model the caller names for a worker wins: it is a cost choice, not a gate.
export function agentPlan({ agent, task, model, cwd }, deps) {
  const role = roleOf(agent);
  if (!role || (role === 'worker' && model)) return {};
  const prompt = String(task ?? '');
  const at = cwd || process.cwd();
  const row = agentRow(role, prompt, at, deps);
  const brief = role === 'judge' ? fixRound(prompt, at, deps) : '';
  return { ...(row?.model ? { model: row.model } : {}), ...(brief ? { task: `${prompt}\n\n${brief}` } : {}) };
}

// --- Claude Code adapter: its PreToolUse payload to an entry point's request, and the result back ----
export function decide(input, deps) {
  const tool = String(input.tool_name ?? '');
  const given = input.tool_input ?? {};
  const cwd = input.cwd;
  const reasonOf = result => result.reason ?? null;
  if (tool.startsWith('mcp__')) return reasonOf(guardCheck({ kind: 'mcp', tool, input: given, cwd, session: input.session_id, call: input.tool_use_id }, deps));
  if (STARTS_SUBAGENT.has(tool)) return reasonOf(judgeMayStart({ agent: given.subagent_type, task: given.prompt, cwd }, deps)) ?? modelRule(given, cwd || process.cwd(), deps);
  if (WRITES_FILE.test(tool)) return reasonOf(guardCheck({ kind: 'write', path: given.file_path ?? given.notebook_path }, deps));
  if (!SHELL_DIALECTS[tool]) return null;
  return reasonOf(guardCheck({ kind: 'shell', command: given.command, dialect: SHELL_DIALECTS[tool], cwd, timeoutMs: given.timeout, background: given.run_in_background, backgroundOption: 'run_in_background', session: input.session_id, call: input.tool_use_id }, deps));
}

// A judge names the table's model, and no other effort than the table's: without one the agent file gives
// it. A worker names the table's model or, as a cost choice, any other.
function modelRule({ subagent_type: type, prompt, model, effort }, cwd, deps) {
  const role = roleOf(type);
  if (!role || (role === 'worker' && model)) return null;
  const row = agentRow(role, String(prompt ?? ''), cwd, deps);
  const name = [
    row?.model && model !== row.model && `model: "${row.model}"`,
    row?.effort && effort && effort !== row.effort && `effort: "${row.effort}"`,
  ].filter(Boolean).join(', ');
  if (!name) return null;
  const choice = role === 'worker' ? ' Another model named on purpose also starts.' : '';
  return `bstack's model table decides what ${type} runs on, and this call does not match it. Nothing was started. Make the same call again with ${name} and everything else unchanged.${choice}`;
}

// The fix-round text of a judge about to start waits here until the judge's own start, where
// judgeBrief hands it over: SubagentStart gets no prompt, so every text says which PR it is for.
export function saveJudgeBrief(input, deps) {
  const { subagent_type: type, prompt } = input.tool_input ?? {};
  const task = String(prompt ?? '');
  const named = STARTS_SUBAGENT.has(input.tool_name) && roleOf(type) === 'judge' && singlePr(task);
  if (named) deps.briefs.save(input.session_id, named, fixRound(task, input.cwd || process.cwd(), deps));
}

export function judgeBrief({ session_id: session, agent_type: type }, { briefs }) {
  if (roleOf(type) !== 'judge') return '';
  return briefs.list(session).map(({ pr, repo, text }) => `This is for PR ${pr} in ${repo} only; skip it when you judge another PR.\n${text}`).join('\n\n');
}

// A line that does not run keeps no merge lock: a refusal or a crash gives back each one its merges took.
function shellRule(request, deps) {
  const taken = [];
  const take = (repo, ...merge) => {
    const lock = deps.mergeLock.take(repo, ...merge);
    if (lock.held) taken.push([repo, lock.held]);
    return lock;
  };
  let runs = false;
  try {
    const reason = lineRule(request, { ...deps, mergeLock: { ...deps.mergeLock, take } });
    runs = !reason;
    return reason;
  } finally {
    if (!runs) for (const [repo, held] of taken) deps.mergeLock.release(repo, held);
  }
}

function lineRule({ command, dialect, cwd: start, timeoutMs, background, backgroundOption, session, provider, call }, deps) {
  const cwd = start || process.cwd();
  const host = withPaths(deps.host ?? REAL_HOST);
  const line = String(command ?? '');
  // A merge the line detaches can outlive the call, so the end of the call must not free its lock.
  const hostDeps = { ...deps, host, session, provider, call: detaches(line, dialect ?? 'posix') ? undefined : call };
  // Every reading is checked, so one can only add refusals; a command two of them read alike runs its rules once.
  const checked = new Set();
  for (const read of guardedCommands(line, dialect ?? 'posix', keepsTextAsData)) {
    const commands = located(read, cwd, host);
    for (const [i, c] of commands.entries()) {
      const key = JSON.stringify([c.scope, c.text, c.env, c.cmd, c.args, c.cwd, c.cwdKnown]);
      if (checked.has(key)) continue;
      checked.add(key);
      const reason = hiddenRule(c) ?? pendingRule(c, commands) ?? userOkRule(c, hostDeps, line) ?? cargoLockRule(c, hostDeps, commands.slice(0, i + 1)) ?? foregroundWaitRule(c, timeoutMs, background, backgroundOption) ?? (c.cmd === 'git' ? gitRule(c, cwd, hostDeps) : null) ?? (c.cmd === 'gh' ? ghRule(c, cwd, hostDeps, line) : null);
      if (reason) return reason;
    }
  }
  return null;
}

const singlePr = prompt => {
  const named = new Map(prRefs(prompt).map(ref => [`${ref.repo}#${ref.pr}`.toLowerCase(), ref]));
  return named.size === 1 ? [...named.values()][0] : null;
};

// Never refuses on doubt: another agent type, no single PR named, or a PR it cannot read all start.
function judgedHeadRule({ agent: type, task: prompt, named: given }, cwd, deps) {
  const kind = typeof type === 'string' ? kindOf(type) : null;
  const named = kind && (given ?? (typeof prompt === 'string' ? singlePr(prompt) : null));
  if (!named) return null;
  const { pr, repo } = named;
  try {
    const view = JSON.parse(deps.gh(cwd, ['pr', 'view', pr, '-R', repo, '--json', 'number,url,headRefOid,baseRefName']));
    const { headRefOid } = view;
    if (!headRefOid) return null;
    const results = judgedResults(view, repo, args => deps.gh(cwd, args));
    const rounds = blockingRounds(results);
    if (rounds >= INTERROGATE_ROUNDS) return `PR ${pr} in ${repo} had ${rounds} rounds with blocking findings, so ${type} is not started on it. Report what is fixed, what is open and your recommendation; a lane stops with state capped and its open findings, and asks no one. The guard merges only after the orchestrator's OK, or after the owner comments this line on the PR: bstack-user-ok sha=${headRefOid}`;
    const own = latestFor(kind, results, headRefOid);
    const blocked = openBlockingOrNull({ ...view, results }, repo, cwd, deps);
    const label = blocked ? `${blocked.label} for ${blocked.on === headRefOid ? 'head ' : ''}${blocked.on.slice(0, 7)}, a blocking result` : own && own.result !== 'UNPROVEN' ? `${LABELS[kind](own)} for head ${headRefOid.slice(0, 7)}` : null;
    return label ? `PR ${pr} in ${repo} already has the ${label}, so ${type} is not started on it. A new judge needs a new head: push the fix first, or merge.` : null;
  } catch {
    return null;
  }
}

// A blocking result the head still carries; on any doubt null, so the judge starts and the gate decides.
function openBlockingOrNull(pr, repo, cwd, deps) {
  try {
    const extraPaths = policyLines(readBasePolicy(args => deps.gh(cwd, args), repo, pr.baseRefName, RISK_PATHS));
    return openBlocking(pr, { cwd, deps, repo, extraPaths });
  } catch {
    return blockingOnHead(pr.results, pr.headRefOid)[0] ? { ...blockingOnHead(pr.results, pr.headRefOid)[0], on: pr.headRefOid } : null;
  }
}

// A judge after the first on a PR gets the open posted findings and the range since the last judged
// head; on any doubt nothing, and the judge judges the whole PR.
function fixRound(prompt, cwd, deps) {
  const named = singlePr(prompt);
  if (!named) return '';
  const { pr, repo } = named;
  try {
    const view = JSON.parse(deps.gh(cwd, ['pr', 'view', pr, '-R', repo, '--json', 'number,url,headRefOid,baseRefName']));
    const { headRefOid, baseRefName } = view;
    const posted = postedOn(view, repo, args => deps.gh(cwd, args));
    if (!posted.last) return '';
    return roundBrief(posted, headRefOid, changedSince(posted.last, headRefOid, { repo, base: baseRefName }, cwd, deps));
  } catch {
    return '';
  }
}

// The PR diffs compare from the merge base, so a merge of the base branch adds no file. The brief's `git diff
// last head` needs the last judged head as an ancestor; after a rebase or amend, or at the 300-file cap, null.
const COMPARE_FILES_CAP = 300;
function changedSince(last, head, { repo, base }, cwd, deps) {
  try {
    const compare = (from, to, jq) => deps.gh(cwd, ['api', `repos/${repo}/compare/${from}...${to}`, '--jq', jq]).split(/\r?\n/).filter(Boolean);
    const [status] = compare(last, head, '.status');
    const [atLast, atHead] = [last, head].map(sha => compare(base, sha, '.files[] | [.filename, .status, .patch // .sha] | @tsv'));
    return ['ahead', 'identical'].includes(status) && atLast.length < COMPARE_FILES_CAP && atHead.length < COMPARE_FILES_CAP ? prDiffChanges(atLast, atHead) : null;
  } catch {
    return null;
  }
}

// The MODEL_TABLE row for a judge or worker started with this prompt, or null when none applies.
export const agentRow = (role, prompt, cwd, deps) => (role === 'judge' ? rowFor(role, judgeFacts(prompt, cwd, deps)) : workerRow(prompt, cwd, deps));

const MAX_TICKET_REFS = 5;

function workerRow(prompt, cwd, deps) {
  const sessionRow = rowFor('worker', {});
  const refs = [...new Map([...prompt.matchAll(TICKET_REF)].map(m => [`${m[1] ?? m[3] ?? ''}#${m[2] ?? m[4]}`, m])).values()];
  if (!refs.length || refs.length > MAX_TICKET_REFS) return sessionRow;
  const exposures = new Map();
  const exposureOfRepo = repo => exposures.get(repo) ?? exposures.set(repo, repoExposure(repo, cwd, deps)).get(repo);
  let first = null;
  for (const ref of refs) {
    const row = rowFor('worker', workerFacts(ref, cwd, deps, exposureOfRepo));
    if (row === sessionRow || (first && row !== first)) return sessionRow;
    first ??= row;
  }
  return first;
}

function judgeFacts(prompt, cwd, deps) {
  const named = singlePr(prompt);
  if (!named) return { unknown: true };
  const { pr, repo } = named;
  try {
    const view = JSON.parse(deps.gh(cwd, ['pr', 'view', pr, '-R', repo, '--json', 'number,url,headRefOid,baseRefName']));
    const { risk, plan, refused } = prRisk(view, repo, cwd, deps);
    return refused ? { unknown: true } : { tier: risk.tier, riskPath: plan.flow === 'rounds' };
  } catch {
    return { unknown: true };
  }
}

const TICKET_REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b|(?:\b([\w.-]+\/[\w.-]*\w))?#(\d+)\b/g;
const EXPECTED_TIER = /^Expected tier:\s*([0-2])\b/m;

function repoExposure(repo, cwd, deps) {
  try {
    return exposureOf(deps.gh(cwd, ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${EXPOSURE}`]));
  } catch {
    return 'external';
  }
}

function workerFacts(ref, cwd, deps, exposureOfRepo) {
  try {
    return ticketFacts(ref[2] ?? ref[4], ref[1] ?? ref[3], cwd, deps, exposureOfRepo);
  } catch {
    return {};
  }
}

// The expected tier and the exposure of a ticket's repo; throws when the ticket cannot be read.
export function ticketFacts(number, repo, cwd, deps, exposureOfRepo = home => repoExposure(home, cwd, deps)) {
  const issue = JSON.parse(deps.gh(cwd, ['issue', 'view', number, ...(repo ? ['-R', repo] : []), '--json', 'body,url']));
  const expectedTier = Number(EXPECTED_TIER.exec(String(issue.body ?? ''))?.[1] ?? NaN);
  const home = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/\d+$/.exec(String(issue.url ?? ''))?.[1];
  return { expectedTier, exposure: home ? exposureOfRepo(home) : 'external' };
}

const REAL_HOST = { platform: process.platform, env: process.env, tmpdir: () => os.tmpdir() };
const withPaths = host => ({ ...host, paths: pathsOn(host.platform) });

const DIR_MOVES = {
  cd: 'go', chdir: 'go', 'set-location': 'go', sl: 'go',
  pushd: 'push', 'push-location': 'push',
  popd: 'pop', 'pop-location': 'pop',
};
const HOME = /^~(?=$|[\\/])/;
const TILDE = /^~/;
const STACK_INDEX = /^[+-]\d+$/;
const LOCATION_HISTORY = /^[+-]$/;
const OPAQUE = /[$`]|%[^%\s]+%/;
const POSIX_TEMP = /^\/tmp(?=$|\/)/;

const UNKNOWN_DIR = null;

// Git Bash on Windows maps /tmp to the user's temp directory.
function inTempDir(word, dialect, host) {
  if (host.platform !== 'win32' || dialect !== 'posix' || !POSIX_TEMP.test(word ?? '')) return { word, dialect };
  return { word: host.tmpdir() + word.slice('/tmp'.length), dialect };
}

function located(commands, start, host) {
  const scopes = new Map();
  return commands.map(c => {
    const shell = shellState(scopes, c.scope ?? '', start);
    const at = { ...c, cwd: shell.here.dir, cwdKnown: shell.here.known };
    changeDir(shell, c, host);
    return at;
  });
}

function shellState(scopes, scope, start) {
  if (!scopes.has(scope)) {
    const parent = scope ? shellState(scopes, scope.slice(0, scope.lastIndexOf('/')), start) : { here: { dir: start, known: start !== UNKNOWN_DIR }, previous: undefined, stack: [] };
    scopes.set(scope, { ...parent, stack: [...parent.stack] });
  }
  return scopes.get(scope);
}

function changeDir(shell, c, host) {
  const move = DIR_MOVES[c.cmd];
  if (!move) return;
  if (c.args.some(a => STACK_INDEX.test(a) || (c.dialect === 'powershell' && LOCATION_HISTORY.test(a)))) return lostTrack(shell);
  if (move !== 'go' && c.dialect === 'posix' && c.args.includes('-n')) return stackOnly(shell, move);
  const at = c.args.findIndex(a => a === '-' || (!a.startsWith('-') && !/^\/d$/i.test(a)));
  const { word: target, dialect } = inTempDir(c.args[at], c.dialect, host);
  if (move === 'pop') {
    if (!shell.stack.length) return lostTrack(shell);
    [shell.previous, shell.here] = [shell.here, shell.stack.pop()];
  } else if (target === '-') {
    if (shell.previous === undefined) return lostTrack(shell);
    [shell.previous, shell.here] = [shell.here, shell.previous];
  } else {
    if (move === 'push') shell.stack.push(shell.here);
    shell.previous = shell.here;
    const dir = resolvedDir(target, shell.here.dir, dialect, host.paths);
    const opaque = target === undefined || c.expressions?.has(at) || OPAQUE.test(target) || TILDE.test(target);
    shell.here = { dir, known: dir !== UNKNOWN_DIR && !opaque && (shell.here.known || host.paths.isAbsolute(target, dialect)) };
  }
}

function stackOnly(shell, move) {
  if (move === 'push') shell.stack.push({ dir: UNKNOWN_DIR, known: false });
  else shell.stack.pop();
}

function lostTrack(shell) {
  const unknown = { dir: UNKNOWN_DIR, known: false };
  shell.here = unknown;
  shell.previous = unknown;
  shell.stack = shell.stack.map(() => unknown);
}

function resolvedDir(target, here, dialect, paths) {
  if (target === undefined) return here;
  if (UNRESOLVED.test(target)) return UNKNOWN_DIR;
  const literal = target.replace(HOME, os.homedir());
  if (here === UNKNOWN_DIR && !paths.isAbsolute(literal, dialect)) return UNKNOWN_DIR;
  return paths.resolvePath(here ?? '', literal, dialect);
}

// Programs that never run what they read. git is none of them: its hooks, aliases and config (core.fsmonitor, grep -O) run what the line wrote.
const KEEPS_INPUT_AS_DATA = new Set(['', 'cat', 'tee', 'grep', 'head', 'tail', 'wc', 'ls', 'cd', 'mkdir', 'cp', 'mv', 'rm', 'touch', 'chmod',
  'echo', 'printf', 'test', '[', 'true', 'false', 'sleep', 'for', 'done', 'fi']);
const GH_KEEPS_INPUT_AS_DATA = new Set(['pr create', 'pr view', 'pr comment', 'pr edit', 'pr list', 'pr checks', 'pr diff', 'pr review', 'pr ready',
  'issue create', 'issue view', 'issue comment', 'issue edit', 'issue list', 'issue close', 'issue reopen', 'api', 'run view', 'run list']);
const NAMED_BY_PATH_OR_VARIABLE = /[\\/$%`]/;
const ELEVATES = /(?:^|[\s;&|(`])(?:sudo|doas|pkexec|run0)(?=\s|$)/m;
const OPENS_BROWSER = /^(-w|--web)$/;
// gh runs git in the working tree, and git runs what the repo's config and hooks name, so next to gh no word may name one or hide its name.
const GIT_SETUP_NAME = /(?:^|[\\/=])(?:\.git\w*|config(?:\.\w+)?|HEAD|hooks|\.husky)(?:[\\/]|$)|^GIT_/;
const GLOB = /[*?[]|\{[^}]*(?:,|\.\.)/;
const INLINE_CODE = { node: new Set(['-e', '--eval', '-p', '--print']), python3: new Set(['-c']), python: new Set(['-c']) };
const ONLY_A_HEREDOC = /^<<-? ?[^<>&|\s]+$/;
// Words with which inline code can reach a file, its input, a module or code built at run time.
const REACHES_OUT = /require|import|process|global|constructor|prototype|module|eval|function|reflect|read|load|open|stdin|input|breakpoint|help|exec|compile|getattr|spawn|system|popen|subprocess|\b(?:this|fs|os|sys|vars|dir|io|pty|shutil|pathlib)\b|__|[[\\`]/i;

// An interpreter runs text it reads as its program, so only two forms count: python reading its program from the line's own heredoc
// (python3 - <<'E'), and inline code that cannot reach what the line wrote.
function interpreterKeepsData(c) {
  if (c.cmd !== 'node' && c.args[0] === '-') return !c.pipedFrom && ONLY_A_HEREDOC.test(c.args.slice(1).join(' '));
  return !c.pipedFrom && c.args.length === 2 && INLINE_CODE[c.cmd].has(c.args[0]) && !REACHES_OUT.test(c.args[1]);
}
const WRITES_ITS_WORDS = new Set(['cp', 'mv', 'tee']);

function keepsInputAsData(c) {
  if (NAMED_BY_PATH_OR_VARIABLE.test(c.program ?? '') || Object.keys(c.env ?? {}).length) return false;
  if (Object.hasOwn(INLINE_CODE, c.cmd)) return interpreterKeepsData(c);
  if (c.cmd !== 'gh') return KEEPS_INPUT_AS_DATA.has(c.cmd);
  const [group, action] = ghSubcommand(c.args);
  return GH_KEEPS_INPUT_AS_DATA.has(group === 'api' ? group : `${group} ${action}`) && !c.args.some(a => OPENS_BROWSER.test(a));
}

const hidesGitSetup = c => words(c.text, c.dialect, c.reading).some(w => w.expands || w.expression || GLOB.test(w.unquoted) || GIT_SETUP_NAME.test(w.text));

const lastPart = text => text.split(/[\\/]/).pop();
const writtenWords = c => [...redirectTargets(c.text, c.dialect, c.reading), ...(WRITES_ITS_WORDS.has(c.cmd) ? words(c.text, c.dialect, c.reading).slice(1) : [])];

// A file the line writes may be a program the line then runs by name, from a folder on PATH; gh runs git, and git runs git-* programs.
function plantsProgram(commands) {
  const runs = new Set(commands.map(c => c.cmd).filter(Boolean));
  const gh = runs.has('gh');
  return commands.flatMap(writtenWords).some(w => {
    const name = lastPart(w.text).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    return /[$`]/.test(name) || GLOB.test(lastPart(w.unquoted)) || runs.has(name) || (gh && /^git(-|$)/.test(name));
  });
}

const keepsTextAsData = (commands, line) => !ELEVATES.test(line) && commands.every(keepsInputAsData) && !plantsProgram(commands)
  && !(commands.some(c => c.cmd === 'gh') && commands.some(hidesGitSetup));

function hiddenRule(c) {
  if (!c.hidden) return null;
  return `The guard cannot tell which command ${c.text.split(c.hidden)[0]}${c.hidden} runs, so it cannot check it. Drop the ${c.hidden} flag or run the command without the wrapper.`;
}

const SHARED_TARGET_WRITERS = /^(build|b|test|t|clippy|bench|nextest|llvm-cov|tarpaulin|miri)$/;
const CARGO_LOCK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cargo-lock.mjs').replace(/\\/g, '/');

const TARGET_DIR = 'CARGO_TARGET_DIR';
const POWERSHELL_TARGET_DIR = /^\$(?:env:CARGO_TARGET_DIR|\{env:CARGO_TARGET_DIR\})(?:=(.*))?$/is;
const POWERSHELL_EMPTY = new Set(['', '$null']);
const EXPORT_FLAG = /^-\w*x/;

const exportsIn = c => c.cmd === 'export' || (/^(declare|typeset)$/.test(c.cmd) && c.args.some(a => EXPORT_FLAG.test(a)));
const assignsValue = args => args.some(a => ASSIGNMENT.exec(a)?.[1] === TARGET_DIR && ASSIGNMENT.exec(a)[2] !== '');
const reaches = (from, to) => to.scope === from.scope || (to.scope ?? '').startsWith(`${from.scope ?? ''}/`);

function powershellValue(c) {
  const set = c.dialect === 'powershell' && POWERSHELL_TARGET_DIR.exec(c.program ?? '');
  return set ? set[1] ?? (c.args[0] === '=' ? c.args[1] : '') : undefined;
}

// Only adds: nothing in the line takes a session's target dir away, since the guard cannot tell whether an unset runs.
// A subshell in ( ) shares its parent's scope in the parser, so an assignment there counts too.
function lineGivesTargetDir(c, lineBefore) {
  if (c.env?.[TARGET_DIR]) return true;
  let given = false;
  let bare = false;
  for (const before of lineBefore.filter(b => reaches(b, c))) {
    const powershell = powershellValue(before);
    if (powershell !== undefined) given ||= !POWERSHELL_EMPTY.has(powershell ?? '');
    else if (before.cmd === '' && before.env?.[TARGET_DIR]) bare = true;
    else if (exportsIn(before) && (assignsValue(before.args) || (before.args.includes(TARGET_DIR) && bare))) given = true;
  }
  return given;
}

const sessionValue = (name, host) => Object.entries(host.env ?? {}).find(([key]) => key.toUpperCase() === name)?.[1];

// A config file is looked up only from a working dir the guard knows; the lock reads the same files.
function configGivesTargetDir(c, deps) {
  if (!c.cwdKnown) return false;
  const { paths } = deps.host;
  const dir = optionValues(c.args, '-C')[0];
  if (UNRESOLVED.test(dir ?? '')) return false;
  const resolve = (base, p) => paths.resolvePath(base, p, c.dialect);
  const cargoHome = resolve(c.cwd, sessionValue('CARGO_HOME', deps.host) || path.join(os.homedir(), '.cargo'));
  return Boolean(configFileTargetDir(dir === undefined ? c.cwd : resolve(c.cwd, dir), { resolve, readFile: deps.readFile, cargoHome }));
}

const commandGivesTargetDir = c => optionValues(c.args, '--target-dir').length > 0 || Boolean(configArgTargetDir(c.args));

// The hint names only the wrapper: the agent's own command keeps every assignment exactly as bash reads it.
function cargoLockRule(c, deps, lineSoFar) {
  if (c.cmd !== 'cargo' || !SHARED_TARGET_WRITERS.test(cargoSubcommand(c.args) ?? '')) return null;
  const given = sessionValue(TARGET_DIR, deps.host) || lineGivesTargetDir(c, lineSoFar.slice(0, -1)) || commandGivesTargetDir(c) || configGivesTargetDir(c, deps);
  if (!given) return null;
  const lock = `node "${CARGO_LOCK}"`;
  const aloneBefore = lineSoFar.slice(0, -1).some(b => b.cmd === 'node' && /(?:^|[\\/])cargo-lock\.mjs$/.test(b.args[0] ?? '') && b.args.length === 1);
  const asOne = aloneBefore ? `The lock script and cargo are two commands here, and a ; or a line break between them does not hold the lock for cargo: they must be one command, with cargo as an argument of the lock script. ` : '';
  return `${asOne}A target dir is set (CARGO_TARGET_DIR, --target-dir, --config build.target-dir or a .cargo/config.toml), so another worktree sharing it can rebuild these binaries between build and run. Run it under the target lock: put ${lock} right before cargo in your own command and keep the rest of it as it is, so the lock reads the same target dir: ${lock} cargo ${c.args.join(' ')}`;
}

const BOUNDED_RUN = CARGO_LOCK.replace(/cargo-lock\.mjs$/, 'bounded-run.mjs');
const WAITS_ON_BUILDS = /(?:^|[\\/])(?:cargo-lock|checks)\.mjs$/;
const waitsOnBuilds = c => (c.cmd === 'node' && WAITS_ON_BUILDS.test(c.args[0] ?? '')) || (c.cmd === 'cargo' && /^(check|c)$/.test(cargoSubcommand(c.args) ?? ''));

function foregroundWaitRule(c, timeout, background, backgroundOption) {
  if (background || !(Number(timeout) > MAX_WAIT_MS) || !waitsOnBuilds(c)) return null;
  return `This call waits on cargo builds in the foreground for up to ${Math.round(Number(timeout) / 1000)} s, and a subagent's context is cached for five minutes, so a longer wait reloads all of it. Run it ${backgroundOption ? `with ${backgroundOption}` : 'in the background'} or through node "${BOUNDED_RUN}" run, which returns in time, or give it a timeout of at most ${MAX_WAIT_MS} ms.`;
}

// --- saved verdicts and the user-OK line --------------------------------------------------------
const SAVED_VERDICTS = 'Saved verdicts are written only by the bstack hook when GitHub does not answer; the guard posts them at the next merge. Run the bstack:judge agent instead.';
const POSTS_TEXT = /^(pr (comment|review)|issue (comment|create|edit|close|reopen))$/;
const ORCHESTRATOR_OK_BY_HAND = "Only the orchestrator's cap-ok script writes the bstack-orchestrator-ok line, outside the PR's checkout, after it checked the conditions. A lane at the cap stops with state capped and its open findings.";
const OK_LINES = [
  [/bstack-user-ok/i, 'Only the user writes the bstack-user-ok line on GitHub: it reopens a merge the guard stopped. Report to the user and ask them to comment it.'],
  [ORCHESTRATOR_OK_MARKER, ORCHESTRATOR_OK_BY_HAND],
];

const MERGE_LOCKS = `The merge locks are taken and freed only by the bstack guard: they let one merge at a time through per repo. Wait for the merge that holds it and retry; a lock frees itself once its merge call is over or its PR is no longer open, or after ${LOCK_TTL_MS / 60000} minutes.`;
const hookPath = name => new RegExp(String.raw`(^|[\\/>=])${name.source}([\\/]|$)`, 'i');
const JUDGE_BRIEFS = 'Only the bstack guard writes what a judge is told about its fix round; it reads it from the posted verdicts when the judge starts.';
const HOOK_PATHS = [[PENDING_NAME, SAVED_VERDICTS], [MERGE_LOCK_NAME, MERGE_LOCKS], [BRIEFS_NAME, JUDGE_BRIEFS]];
const SHELL_HOOK_PATHS = HOOK_PATHS.map(([name, reason]) => [hookPath(name), reason]);

const NULL_DEVICE = /^(\/dev\/null|nul|\$null)$/i;
const takesNamesFromElsewhere = d => !READ_ONLY.has(d.cmd) && !lists(d) && (d.pipedFrom || [d.program ?? '', ...d.args].some(a => UNRESOLVED.test(a)));

// A bash ls may name a guarded folder only when no other command of the line can take the names it prints as paths. A PowerShell
// listing is objects whose methods delete the files, as in (Get-ChildItem <folder>).Delete().
function pendingRule(c, commands) {
  const redirects = redirectTargets(c.text, c.dialect, c.reading).map(w => w.text);
  const listsOnly = lists(c) && redirects.every(t => NULL_DEVICE.test(t)) && !commands.some(takesNamesFromElsewhere);
  const readOnly = READ_ONLY.has(c.cmd) || listsOnly;
  const paths = [c.program ?? '', ...(readOnly ? [] : pathArgs(c)), ...redirects];
  return SHELL_HOOK_PATHS.find(([pattern]) => paths.some(a => pattern.test(a)))?.[1] ?? null;
}

// The whole line counts, so a heredoc or a command piped into gh is read too. A body file that cannot
// be read passes: the threat is a mistake, not an agent hiding the line.
function userOkRule(c, deps, line) {
  if (c.cmd !== 'gh') return null;
  const [group, action] = ghSubcommand(c.args);
  const posts = POSTS_TEXT.test(`${group} ${action}`) || (group === 'api' && hasWriteFields(c.args));
  if (!posts) return null;
  const bodies = bodyFiles(c.args).filter(f => f !== '-').map(file => {
    const { word, dialect } = inTempDir(file, c.dialect, deps.host);
    const target = resolvedDir(word, c.cwdKnown ? c.cwd : UNKNOWN_DIR, dialect, deps.host.paths);
    return target === UNKNOWN_DIR ? null : deps.readFile(target);
  });
  const texts = [line, c.args.join(' '), ...bodies];
  return OK_LINES.find(([marker]) => texts.some(text => marker.test(text ?? '')))?.[1] ?? null;
}

const MESSAGE_OPTS = new Set(['-m', '--message', '-b', '--body', '-t', '--title']);

function pathArgs({ cmd, args }) {
  if (cmd !== 'git' && cmd !== 'gh') return args;
  return args.filter((a, i) => !MESSAGE_OPTS.has(args[i - 1]) && !/^--(message|body|title)=/.test(a));
}

const GH_SHORT_F_IS_FIELD = new Set(['api', 'workflow run']);

function parseGh(args) {
  const at = [];
  for (let i = 0; i < args.length && at.length < 2; i++) {
    const a = args[i];
    if (a === '-R' || a === '--repo') i++;
    else if (a.startsWith('--repo=') || /^-R./.test(a)) continue;
    else if (a.startsWith('-')) return { at, flag: a };
    else at.push(i);
  }
  return { at, flag: null };
}

export function ghSubcommand(args) {
  return parseGh(args).at.map(i => args[i]);
}

function shortFIsField(args) {
  const [cmd, sub] = ghSubcommand(args);
  return GH_SHORT_F_IS_FIELD.has(cmd) || GH_SHORT_F_IS_FIELD.has(`${cmd} ${sub}`);
}

const GH_BOOLEAN_SHORTHANDS = 'acdefiprwy';

function flagValues(args, long, short) {
  const cluster = short && new RegExp(`^-[${GH_BOOLEAN_SHORTHANDS}]*[${short}](=?)(.*)$`, 's');
  const found = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const name = a.split('=')[0];
    const m = !a.startsWith('--') && cluster?.exec(a);
    if (a.startsWith('--') && long.includes(name)) found.push(a === name ? { at: ++i, value: args[i] } : { at: i, value: a.slice(name.length + 1) });
    else if (m) found.push(m[1] || m[2] ? { at: i, value: m[2] } : { at: ++i, value: args[i] });
  }
  return found.filter(f => f.value !== undefined);
}

function fieldFile(value) {
  const v = value.slice(value.indexOf('=') + 1);
  return value.includes('=') && v.startsWith('@') ? v.slice(1) : null;
}

function bodyFiles(args) {
  const fieldShort = shortFIsField(args) ? 'F' : null;
  const files = flagValues(args, ['--body-file', '--input', '--notes-file'], fieldShort ? null : 'F').map(f => f.value);
  const fields = flagValues(args, ['--field'], fieldShort).map(f => fieldFile(f.value));
  return [...files, ...fields].filter(Boolean);
}


// --- git ------------------------------------------------------------------------------------------
function gitRule(c, cwd, deps) {
  const { dir, dirKnown, sub, rest } = parseGit(c.args, c.expressions);
  const repo = !dirKnown ? UNKNOWN_DIR : dir ? deps.host.paths.resolvePath(cwd, dir, c.dialect) : cwd;
  if (rest.includes('--no-verify') || (sub === 'commit' && rest.some(a => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a) && !a.startsWith('--')))) {
    return 'Do not skip git hooks (--no-verify / -n). Fix what the hook reports; it is part of the safety net.';
  }
  if (sub === 'push') return pushRule(rest, i => c.expressions?.has(c.args.length - rest.length + i), repo, deps);
  if (sub === 'rebase' && !rest.some(a => /^--(abort|continue|skip|quit|edit-todo|show-current-patch)$/.test(a))) return rebaseRule(repo, deps);
  if (sub === 'pull' && rest.some(a => a === '--rebase' || a === '-r' || a.startsWith('--rebase='))) return rebaseRule(repo, deps);
  return null;
}

const UNKNOWN_BRANCH = null;
const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

function pushRule(rest, isExpression, repo, deps) {
  const flags = [];
  const positional = [];
  const unresolved = new Set();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (PUSH_VALUE_OPTS.has(a)) { i++; continue; }
    if (a.startsWith('-')) { flags.push(a); continue; }
    const dst = a.split(':').pop();
    if (UNRESOLVED.test(dst) || /[()]/.test(dst) || (isExpression(i) && !a.includes(':'))) unresolved.add(positional.length);
    positional.push(a);
  }
  if (flags.some(f => f === '--all' || f === '--mirror' || f === '--branches')) {
    return 'Push one branch at a time (no --all/--mirror), so the default branch only changes through a merged PR.';
  }
  const lease = flags.some(f => f.startsWith('--force-with-lease'));
  const force = flags.some(f => f === '--force' || f === '--force-if-includes' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f)) || positional.slice(1).some(r => r.startsWith('+'));
  if (force && !lease) {
    return 'Plain force-push can destroy commits. If you must rewrite your own unshared branch, use --force-with-lease; on a shared branch, merge instead.';
  }
  const refspecs = positional.slice(1);
  const current = () => {
    if (repo === UNKNOWN_DIR) return UNKNOWN_BRANCH;
    try { return deps.git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch { return ''; }
  };
  const targets = refspecs.length ? refspecs.map((r, i) => {
    if (unresolved.has(i + 1)) return current();
    let dst = r.includes(':') ? r.split(':').pop() : r;
    dst = dst.replace(/^\+/, '').replace(/^refs\/heads\//, '');
    return dst === 'HEAD' || dst === '' ? (r.startsWith(':') ? r.slice(1) : current()) : dst;
  }) : [current()];
  if (targets.includes(UNKNOWN_BRANCH)) return unlocatedRepo('which branch this push sends');
  if (flags.includes('--delete') || flags.includes('-d')) {
    return targets.some(t => DEFAULT_BRANCH.test(t)) ? 'Never delete the default branch.' : null;
  }
  const hit = targets.find(t => DEFAULT_BRANCH.test(t));
  if (hit) {
    return `Direct push to ${hit} is blocked. Push a branch and open a PR: git switch -c <type>/<topic>, git push -u origin HEAD, gh pr create.`;
  }
  return null;
}

function unlocatedRepo(what) {
  return `bstack cannot tell ${what}: the git -C path is not literal, so the guard cannot locate the repository. Write the path out, or cd there in its own call.`;
}

function rebaseRule(repo, deps) {
  if (repo === UNKNOWN_DIR) return unlocatedRepo('whether this rebase rewrites a pushed branch');
  let branch = '';
  let upstream = '';
  try {
    branch = deps.git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    upstream = deps.git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim();
  } catch { return null; }
  if (upstream && upstream.split('/').slice(1).join('/') === branch) {
    return `${branch} is already pushed, so rebasing rewrites shared history. Merge the default branch into it instead: on a conflict, and as the fresh base right before the merge (a verdict carries across a merge-in that leaves the PR diff unchanged).`;
  }
  return null;
}

// --- gh -------------------------------------------------------------------------------------------
const GH_COMMANDS = new Set(['auth', 'browse', 'codespace', 'discussion', 'gist', 'issue', 'org', 'pr', 'project', 'release', 'repo', 'skill', 'cache', 'run', 'workflow', 'agent-task', 'alias', 'api', 'attestation', 'completion', 'config', 'extension', 'gpg-key', 'label', 'licenses', 'preview', 'ruleset', 'search', 'secret', 'ssh-key', 'status', 'variable', 'help', 'version']);
const GH_SINGLE_WORD = new Set(['api', 'browse', 'completion', 'help', 'licenses', 'status', 'version']);
const GH_TOP_FLAGS = new Set(['--help', '-h', '--version']);
const GH_HIDDEN_SUBCOMMAND = 'The guard cannot tell which gh command this runs (an alias, an extension, or a flag before the subcommand can hide gh pr merge), so it fails closed. Write the full command with the subcommand first: gh pr merge <n> --squash --delete-branch, gh pr view <n>, and so on.';
const GH_COPILOT = 'gh copilot starts an agent that can run gh pr merge or git push outside this hook, so the guard cannot gate what it does. Run the gh or git command yourself.';

function ghRule(c, cwd, deps, line) {
  const { at, flag } = parseGh(c.args);
  const [group, action] = at.map(i => c.args[i]);
  if (group === 'copilot') return GH_COPILOT;
  if (group === undefined ? flag !== null && !GH_TOP_FLAGS.has(flag) : !GH_COMMANDS.has(group)) return GH_HIDDEN_SUBCOMMAND;
  if (action === undefined && flag !== null && !GH_SINGLE_WORD.has(group) && !GH_TOP_FLAGS.has(flag)) return GH_HIDDEN_SUBCOMMAND;
  const without = (n, of = a => a) => c.args.map(of).filter((_, i) => !at.slice(0, n).includes(i));
  if (group === 'pr' && action === 'merge') return mergeGate(without(2), cwd, deps, c, line);
  if (/^(pr|issue)$/.test(group) && action === 'comment' && c.args.some(a => CHANGES_LAST_COMMENT.test(a))) return POSTED_COMMENT_STAYS;
  if (group === 'api') return apiRule(without(1), without(1, (_, i) => Boolean(c.expands?.has(i) || c.expressions?.has(i))));
  return null;
}

function hasWriteFields(args) {
  return args.some(a => /^-[a-zA-Z]*[fF]|^--(field|raw-field|input)(=|$)/.test(a)) ||
    apiWords(args).methods.some(m => !/^GET$/i.test(m));
}

const API_LONG_VALUES = new Set(['--method', '--header', '--raw-field', '--field', '--input', '--jq', '--template', '--hostname', '--cache', '--preview']);
const API_SHORT_VALUES = new Set(['X', 'H', 'f', 'F', 'q', 't', 'p']);

function apiWords(args, filled = []) {
  const methods = [];
  const queries = [];
  let endpoint = '';
  let input = false;
  const take = (flag, value, at) => {
    if (flag === '--method' || flag === 'X') methods.push(value);
    const typed = flag === '--field' || flag === 'F';
    if ((typed || flag === '--raw-field' || flag === 'f') && value.startsWith('query=')) queries.push({ typed, value, filled: Boolean(filled[at]) });
    if (flag === '--input') input = true;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const long = a.match(/^(--[a-z-]+)=(.*)$/s);
    if (long && API_LONG_VALUES.has(long[1])) { take(long[1], long[2], i); continue; }
    if (API_LONG_VALUES.has(a)) { take(a, args[++i] ?? '', i); continue; }
    if (a.startsWith('--')) continue;
    if (!a.startsWith('-')) { endpoint ||= a; continue; }
    const at = [...a].findIndex((ch, j) => j > 0 && API_SHORT_VALUES.has(ch));
    if (at < 0) continue;
    take(a[at], at + 1 < a.length ? a.slice(at + 1).replace(/^=/, '') : (args[++i] ?? ''), i);
  }
  return { methods, endpoint, queries, input };
}

const STATUS_OR_CHECK = /(^|\/)(statuses\/|check-runs\b|check-suites\b)/i;
const asciiEscapesDecoded = run => run.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const percentDecoded = text => text.replace(/(%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run); } catch { return asciiEscapesDecoded(run); } });
const GITHUB_STATUS_WRITE = tool => /github/i.test(tool) && /status|check/i.test(tool) && /create|update|set|post|write|add/i.test(tool);
const onlyGet = methods => methods.length > 0 && methods.every(m => /^GET$/i.test(m));
const WRITES_STATUS_OR_CHECK = /(create|update|set|post|write)_?(commit_?status|check_?(run|suite))|(statuses|commit_?status|check_?(run|suite)s?)_(create|update|set|post|write)/i;
const RULESETS = /(^|\/)rulesets(\/|$|[?#])/i;
const RULESETS_BY_OWNER = 'Only the owner changes rulesets: they are the GitHub-side merge gate. Report the change you need and ask the owner to make it.';
const BRANCH_PROTECTION = /(^|\/)branches\/(?![^?#]*\/rename\/*([?#]|$)).+\/protection(\/|$|[?#])/i;
const BRANCH_PROTECTION_BY_OWNER = 'Only the owner changes branch protection: it is the GitHub-side merge gate. Report the change you need and ask the owner to make it.';
const GREEN_BY_HAND = 'A commit status or check run is what the merge gate reads as green CI, so an agent never writes one. Let the checks that ran post it.';
const POSTED_COMMENT = /(?<!repos\/([^/]+\/[^/]+|[^/]*\$[^/]*)\/contents(\/.*)?)(^|\/)(issues|pulls)\/comments(?![^?#]*\/reactions(\/|$|[?#]))(\/|$|[?#])/i;
const CHANGES_LAST_COMMENT = /^--(delete|edit)-last(=|$)/;
const POSTED_COMMENT_STAYS = 'A posted comment stays as it is: judge reports, findings and OK lines are comments, so editing or deleting one can lift a FAIL or reset the round count. Post a new comment that corrects it (gh pr comment <n> --body-file <file>), or ask the user to remove it.';
const GRAPHQL_REFUSALS = [
  [/mergePullRequest|enablePullRequestAutoMerge|updateRef|deleteRef|createCommitOnBranch/, 'Merging or moving refs through GraphQL skips the bstack gate. Use gh pr merge <n> --squash --delete-branch.'],
  [/(create|update)Check(Run|Suite)/, GREEN_BY_HAND],
  [/(create|update|delete)RepositoryRuleset/, RULESETS_BY_OWNER],
  [/(create|update|delete)BranchProtectionRule/, BRANCH_PROTECTION_BY_OWNER],
  [/(update|delete)(IssueComment|PullRequestReviewComment)/, POSTED_COMMENT_STAYS],
];
const GRAPHQL_ENDPOINT = /^(https?:\/\/[^/]+)?(\.{0,2}\/)*(api\/)?graphql\/*([?#]|$)/i;
const GRAPHQL_UNREAD = 'The guard reads a GraphQL query only from the command line, so a query from a file, stdin or the shell (-F query=@file, --input, "$Q", "$(cat file)") could hide a merge or ruleset mutation. Inline it: gh api graphql -f query=\'...\'.';
const GATE_ENDPOINTS = [[STATUS_OR_CHECK, GREEN_BY_HAND], [RULESETS, RULESETS_BY_OWNER], [BRANCH_PROTECTION, BRANCH_PROTECTION_BY_OWNER], [POSTED_COMMENT, POSTED_COMMENT_STAYS]];

function apiRule(args, filled = []) {
  const { endpoint, methods, queries, input } = apiWords(args, filled);
  const writes = hasWriteFields(args);
  const text = args.join(' ');
  if (GRAPHQL_ENDPOINT.test(percentDecoded(endpoint))) {
    if (input || queries.some(q => q.filled || (q.typed && q.value.startsWith('query=@')))) return GRAPHQL_UNREAD;
    return GRAPHQL_REFUSALS.find(([mutation]) => mutation.test(text))?.[1] ?? null;
  }
  if (!writes) return null;
  const gate = GATE_ENDPOINTS.find(([path]) => path.test(percentDecoded(endpoint)));
  if (gate && !onlyGet(methods)) return gate[1];
  if (/\/pulls\/\d+\/merge\b|\/merges\b/.test(endpoint)) return 'Merging through gh api skips the bstack gate. Use gh pr merge <n> --squash --delete-branch.';
  if (/git\/refs\/heads\/(main|master)\b/.test(endpoint)) return 'Moving the default branch through gh api is blocked. Land changes through a PR.';
  if (/\/contents\//.test(endpoint) && !args.some(a => /^branch=(?!main$|master$)/.test(a))) {
    return 'Writing files through the contents API commits straight to the default branch. Commit on a branch and open a PR.';
  }
  return null;
}

export { ciState };

// --- MCP and file writes ----------------------------------------------------------------------------
const T3_MERGE_TOOL = 'mcp__t3-code__pull_request_merge';
const T3_MERGE_FORM = 'Call pull_request_merge with number, repository: "owner/repo", method: "squash" and expectedHeadSha: the full SHA of the PR\'s head.';
const T3_MERGE_INPUT = [
  [({ auto }) => !auto, 'auto is blocked: it would merge later without the verdict check. Leave auto out and merge once CI and the verdict are in.'],
  [({ stack }) => !stack, 'stack is blocked: it merges PRs the gate did not check. Leave stack out and merge one PR at a time.'],
  [({ url, host }) => url === undefined && (host === undefined || host === 'github.com'), 'url, and a host other than github.com, are blocked: they can name another PR than the one the gate reads. Leave url out, and send host: "github.com" if T3 Code asks for a host.'],
  [({ method }) => method === 'squash', 'Squash merge only: send method: "squash".'],
  [({ number }) => Number.isInteger(number) && number > 0, 'number is missing or no PR number, so the gate cannot tell which PR merges.'],
  [({ repository }) => typeof repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repository), 'repository is missing or not owner/repo, so the gate cannot tell which PR merges.'],
  [({ expectedHeadSha }) => typeof expectedHeadSha === 'string' && /^[0-9a-f]{40}$/.test(expectedHeadSha), 'expectedHeadSha is missing or no full commit SHA, so the merge is not tied to the head the gate checks.'],
];

function t3MergeRule({ input, cwd, session, provider, call }, deps) {
  const refused = T3_MERGE_INPUT.find(([holds]) => !holds(input))?.[1];
  if (refused) return `${refused} ${T3_MERGE_FORM}`;
  const { number: pr, repository: repo, expectedHeadSha: expectedHead } = input;
  return mergeRule({ pr, repo, expectedHead, cwd: cwd || process.cwd(), session, provider }, { ...deps, call, host: withPaths(deps.host ?? REAL_HOST) });
}

function mcpRule(request, deps) {
  const tool = String(request.tool ?? '');
  const input = request.input ?? {};
  if (WRITES_STATUS_OR_CHECK.test(tool) || GITHUB_STATUS_WRITE(tool)) return GREEN_BY_HAND;
  if (ORCHESTRATOR_OK_MARKER.test(JSON.stringify(input))) return ORCHESTRATOR_OK_BY_HAND;
  if (tool === T3_MERGE_TOOL) return t3MergeRule({ ...request, input }, deps);
  if (/merge/i.test(tool) && /(pull|_pr|pr_)/i.test(tool)) return 'Merging through an MCP tool skips the bstack gate. Use gh pr merge <n> --squash --delete-branch.';
  if (/(push_files|create_or_update_file|delete_file|update_ref|create_commit)/i.test(tool) && DEFAULT_BRANCH.test(String(input.branch ?? input.ref ?? 'main').replace(/^refs\/heads\//, ''))) {
    return 'Writing to the default branch through an MCP tool is blocked. Commit on a branch and open a PR.';
  }
  return null;
}

function writeRule(target) {
  const file = String(target ?? '');
  return HOOK_PATHS.find(([name]) => name.test(file))?.[1] ?? null;
}

// --- wiring -----------------------------------------------------------------------------------------
// hooks.json gives the shell and MCP guards, which run the merge gate, 300 s: the PR read, the diff and one
// saved-verdict post at 30 + 60 s each.
export function retryOnTimeout(run, timeouts = [30000, 60000]) {
  return (cwd, args, input) => {
    try {
      return run(cwd, args, timeouts[0], input);
    } catch (e) {
      if (e?.code !== 'ETIMEDOUT') throw e;
      return run(cwd, args, timeouts[1], input);
    }
  };
}

const envWithoutGhRepo = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'GH_REPO'));
const runGh = (cwd, args, timeout, input) => execFileSync('gh', args, { cwd, env: envWithoutGhRepo(), encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], timeout, maxBuffer: 64 << 20 });
const gh = retryOnTimeout(runGh);

// Before an agent starts, each GitHub read gets one short try: a stall gives the safe default (start
// it, on the larger judge model) within the hook's 120 s instead of blocking the start.
export const agentDeps = run => ({ ...realDeps, gh: (cwd, args) => run(cwd, args, 10000) });

export const realDeps = {
  git: (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }),
  gh,
  pending: pendingStore(),
  mergeLock: mergeLock(),
  briefs: briefStore(),
  postComment: (cwd, url, body) => gh(cwd, ['pr', 'comment', url, '--body-file', '-'], body),
  postStatus: (cwd, prUrl, sha, kind, result, carriedFrom, commentUrl, judgedAt, by) => gh(cwd, statusArgs(prUrl, sha, kind, result, carriedFrom, commentUrl, '', judgedAt, by)),
  readFile: file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
};

const agentStartDeps = () => agentDeps(runGh);
export const ENTRY_POINTS = {
  'guard.check': { run: guardCheck, deps: () => realDeps },
  'merge.check': { run: mergeCheck, deps: () => realDeps },
  'judge.mayStart': { run: judgeMayStart, deps: agentStartDeps },
  'agent.plan': { run: agentPlan, deps: agentStartDeps },
};

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw || '{}');
  if (input.hook_event_name === 'SubagentStart') {
    const additionalContext = judgeBrief(input, realDeps);
    if (additionalContext) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext } }));
    return;
  }
  const deps = STARTS_SUBAGENT.has(String(input.tool_name ?? '')) ? agentStartDeps() : realDeps;
  const reason = decide(input, deps);
  if (reason) {
    process.stderr.write(`bstack guard: ${reason}\n`);
    process.exit(2);
  }
  saveJudgeBrief(input, deps);
}

if (isMain(import.meta.url)) {
  main().catch(e => { process.stderr.write(`bstack guard failed: ${e.stack ?? e}\n`); process.exit(2); });
}
