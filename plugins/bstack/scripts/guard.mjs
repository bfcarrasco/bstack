#!/usr/bin/env node
// PreToolUse guard for Bash, PowerShell, file writes and MCP tools. It blocks what a rule in prose
// cannot hold: pushes to the default branch, skipped hooks, force-pushes, rebasing pushed branches,
// merges without green CI and a reviewer verdict for the head SHA (or one carried across merge-ins
// of the base branch that left the PR diff unchanged), merges through side doors
// (gh api, MCP), hand-written statuses and user-OK lines, cargo builds into a shared target dir
// without the target lock, and a second judge on a judged head.
// Exit 2 with a message that names the right alternative.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSIGNMENT, UNRESOLVED, commandsIn, parseGit, redirectTargets, words } from './lib/shell.mjs';
import { kindOf, latestFor, prRefs, statusArgs } from './lib/verdicts.mjs';
import { PENDING_NAME, pendingStore } from './lib/pending.mjs';
import { pathsOn } from './lib/paths.mjs';
import { cargoSubcommand } from './lib/cargo.mjs';
import { LABELS, ciState, judgedResults, mergeGate } from './lib/merge-gate.mjs';
import { cacheRoot, hasLane } from './lane-env.mjs';

const DEFAULT_BRANCH = /^(main|master)$/;
const READ_ONLY = new Set(['grep', 'rg', 'findstr', 'select-string', 'sls', 'cat', 'type', 'get-content', 'gc', 'jq', 'less', 'head', 'tail', 'wc']);
const STARTS_SUBAGENT = new Set(['Agent', 'Task']);

export function decide(input, deps) {
  const tool = String(input.tool_name ?? '');
  const cwd = input.cwd || process.cwd();
  if (tool.startsWith('mcp__')) return mcpRule(tool, input.tool_input ?? {});
  if (STARTS_SUBAGENT.has(tool)) return judgedHeadRule(input.tool_input ?? {}, cwd, deps);
  const host = withPaths(deps.host ?? REAL_HOST);
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) return writeRule(input.tool_input ?? {});
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const line = String(input.tool_input?.command ?? '');
  const dialect = tool === 'PowerShell' ? 'powershell' : 'posix';
  const hostDeps = { ...deps, host };
  const commands = located(commandsIn(line, 0, dialect), cwd, host);
  for (const [i, c] of commands.entries()) {
    const reason = hiddenRule(c) ?? pendingRule(c) ?? userOkRule(c, hostDeps, line) ?? cargoLockRule(c, host, input, commands.slice(0, i + 1)) ?? (c.cmd === 'git' ? gitRule(c, cwd, hostDeps) : null) ?? (c.cmd === 'gh' ? ghRule(c, cwd, hostDeps, line) : null);
    if (reason) return reason;
  }
  return null;
}

// Never refuses on doubt: another agent type, no single PR named, or a PR it cannot read all start.
function judgedHeadRule({ subagent_type: type, prompt }, cwd, deps) {
  const kind = typeof type === 'string' ? kindOf(type) : null;
  if (!kind || typeof prompt !== 'string') return null;
  const named = new Map(prRefs(prompt).map(ref => [`${ref.repo}#${ref.pr}`.toLowerCase(), ref]));
  if (named.size !== 1) return null;
  const [{ pr, repo }] = named.values();
  try {
    const view = JSON.parse(deps.gh(cwd, ['pr', 'view', pr, '-R', repo, '--json', 'number,url,headRefOid']));
    const { headRefOid } = view;
    const result = headRefOid ? latestFor(kind, judgedResults(view, repo, args => deps.gh(cwd, args)), headRefOid) : null;
    return result && result.result !== 'UNPROVEN' ? `PR ${pr} in ${repo} already has the ${LABELS[kind](result)} for head ${headRefOid.slice(0, 7)}, so ${type} is not started on it again. A new judge needs a new head: push the fix first, or merge.` : null;
  } catch {
    return null;
  }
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

function hiddenRule(c) {
  if (!c.hidden) return null;
  return `The guard cannot tell which command ${c.text.split(c.hidden)[0]}${c.hidden} runs, so it cannot check it. Drop the ${c.hidden} flag or run the command without the wrapper.`;
}

const SHARED_TARGET_WRITERS = /^(build|b|test|t|clippy|bench|nextest|llvm-cov|tarpaulin|miri)$/;
const CARGO_LOCK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cargo-lock.mjs').replace(/\\/g, '/');

const TARGET_DIR = 'CARGO_TARGET_DIR';
const POWERSHELL_TARGET_DIR = /^\$env:CARGO_TARGET_DIR(?:=(.*))?$/is;
const POWERSHELL_EMPTY = new Set(['', '$null']);
const EXPORT_FLAG = /^-\w*x/;

const exportsIn = c => c.cmd === 'export' || (/^(declare|typeset)$/.test(c.cmd) && c.args.some(a => EXPORT_FLAG.test(a)));
const assignsValue = args => args.some(a => ASSIGNMENT.exec(a)?.[1] === TARGET_DIR && ASSIGNMENT.exec(a)[2] !== '');
const reaches = (from, to) => to.scope === from.scope || (to.scope ?? '').startsWith(`${from.scope ?? ''}/`);

const PASSES_ON = new Set(['env', 'sudo']);

// The name and = may be quoted in an argument; reopening the quote after = gives the same value as an assignment.
function asAssignment(raw) {
  let quote = '';
  let name = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '=') return name === TARGET_DIR ? `${TARGET_DIR}=${quote}${raw.slice(i + 1)}` : null;
    if (ch === quote) quote = '';
    else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    else name += ch;
  }
  return null;
}

// The last CARGO_TARGET_DIR= word, as written, so the lock command expands ~, $ and substitutions as the original did.
// A word env or sudo passes on stays one of theirs, since bash splits it as an argument, not as an assignment.
function carriedAssignment(c) {
  const all = words(c.text, c.dialect);
  const program = c.cmd === '' ? all.length : all.length - c.args.length - 1;
  let carried = { reason: 'the guard cannot read the assignment as written' };
  let passedOn = false;
  all.forEach((word, i) => {
    const declared = i > program && exportsIn(c);
    if (i < program && PASSES_ON.has(path.posix.basename(word.text))) passedOn = true;
    if ((i >= program && !declared) || ASSIGNMENT.exec(word.text)?.[1] !== TARGET_DIR) return;
    if (passedOn) { carried = { prefix: `env ${word.raw} ` }; return; }
    if (!declared && ASSIGNMENT.exec(word.unquoted)?.[1] !== TARGET_DIR) {
      carried = { reason: `${word.raw} is quoted, so bash runs it as a command, not an assignment` };
      return;
    }
    const assignment = asAssignment(word.raw);
    carried = assignment ? { prefix: `${assignment} ` } : { reason: `the guard cannot carry ${word.raw} into a command of its own` };
  });
  return carried;
}

function powershellValue(c) {
  const set = c.dialect === 'powershell' && POWERSHELL_TARGET_DIR.exec(c.program ?? '');
  return set ? set[1] ?? (c.args[0] === '=' ? c.args[1] : '') : undefined;
}

// Only adds: nothing in the line takes a session's target dir away, since the guard cannot tell whether an unset runs.
// A subshell in ( ) shares its parent's scope in the parser, so an assignment there counts too.
function lockPrefixFromLine(c, lineBefore) {
  if (c.env?.[TARGET_DIR]) return carriedAssignment(c);
  let given = null;
  let bare = null;
  let exported = false;
  for (const before of lineBefore.filter(b => reaches(b, c))) {
    const powershell = powershellValue(before);
    if (powershell !== undefined) {
      if (!POWERSHELL_EMPTY.has(powershell ?? '')) given = { prefix: `${before.text}; ` };
    } else if (before.cmd === '' && before.env?.[TARGET_DIR]) {
      bare = carriedAssignment(before);
      if (exported) given = bare;
    } else if (exportsIn(before) && assignsValue(before.args)) {
      given = carriedAssignment(before);
      exported = true;
    } else if (exportsIn(before) && before.args.includes(TARGET_DIR)) {
      exported = true;
      if (bare) given = bare;
    }
  }
  return given;
}

const sessionValue = (name, host) => Object.entries(host.env ?? {}).find(([key]) => key.toUpperCase() === name)?.[1];

function cargoLockRule(c, host, input, lineSoFar) {
  if (c.cmd !== 'cargo' || !SHARED_TARGET_WRITERS.test(cargoSubcommand(c.args) ?? '')) return null;
  const prefix = lockPrefixFromLine(c, lineSoFar.slice(0, -1));
  const fromSession = Boolean(sessionValue(TARGET_DIR, host)) && !hasLane(input, cacheRoot(host.env, host.platform));
  if (prefix === null && !fromSession) return null;
  const locked = `node "${CARGO_LOCK}" cargo ${c.args.join(' ')}`;
  const why = 'CARGO_TARGET_DIR is set, so another worktree sharing it can rebuild these binaries between build and run.';
  if (prefix?.reason) return `${why} Run it under the target lock, with the CARGO_TARGET_DIR assignment written unquoted in front of ${locked}. The guard cannot write that command for you: ${prefix.reason}.`;
  return `${why} Run it under the target lock: ${prefix?.prefix ?? ''}${locked}`;
}

// --- saved verdicts and the user-OK line --------------------------------------------------------
const SAVED_VERDICTS = 'Saved verdicts are written only by the bstack hook when GitHub does not answer; the guard posts them at the next merge. Run the bstack:reviewer or bstack:adversary agent instead.';
const USER_OK_MARKER = /bstack-user-ok/i;
const POSTS_TEXT = /^(pr (comment|review)|issue (comment|create|edit|close|reopen))$/;
const USER_OK_BY_HAND = 'Only the user writes the bstack-user-ok line on GitHub: it reopens a merge the guard stopped. Report to the user and ask them to comment it.';

function pendingRule(c) {
  if (READ_ONLY.has(c.cmd)) return null;
  return [...pathArgs(c), ...redirectTargets(c.text).map(w => w.text)].some(a => PENDING_PATH.test(a)) ? SAVED_VERDICTS : null;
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
  return [line, c.args.join(' '), ...bodies].some(text => USER_OK_MARKER.test(text ?? '')) ? USER_OK_BY_HAND : null;
}

const PENDING_PATH = new RegExp(String.raw`(^|[\\/>=])${PENDING_NAME.source}([\\/]|$)`, 'i');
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
    return `${branch} is already pushed, so rebasing rewrites shared history. Merge the default branch into it instead, and only when GitHub reports a conflict (a verdict carries across a merge-in that leaves the PR diff unchanged).`;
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
  const without = n => c.args.filter((_, i) => !at.slice(0, n).includes(i));
  if (group === 'pr' && action === 'merge') return mergeGate(without(2), cwd, deps, c, line);
  if (group === 'api') return apiRule(without(1));
  return null;
}

function hasWriteFields(args) {
  return args.some(a => /^-[a-zA-Z]*[fF]|^--(field|raw-field|input)(=|$)/.test(a)) ||
    apiWords(args).methods.some(m => !/^GET$/i.test(m));
}

const API_LONG_VALUES = new Set(['--method', '--header', '--raw-field', '--field', '--input', '--jq', '--template', '--hostname', '--cache', '--preview']);
const API_SHORT_VALUES = new Set(['X', 'H', 'f', 'F', 'q', 't', 'p']);

function apiWords(args) {
  const methods = [];
  let endpoint = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--method=')) { methods.push(a.slice(9)); continue; }
    if (API_LONG_VALUES.has(a)) { if (a === '--method') methods.push(args[i + 1] ?? ''); i++; continue; }
    if (a.startsWith('--')) continue;
    if (!a.startsWith('-')) { endpoint ||= a; continue; }
    const at = [...a].findIndex((ch, j) => j > 0 && API_SHORT_VALUES.has(ch));
    if (at < 0) continue;
    const value = at + 1 < a.length ? a.slice(at + 1).replace(/^=/, '') : (args[++i] ?? '');
    if (a[at] === 'X') methods.push(value);
  }
  return { methods, endpoint };
}

const STATUS_OR_CHECK = /(^|\/)(statuses\/|check-runs\b|check-suites\b)/i;
const percentDecoded = text => { try { return decodeURIComponent(text); } catch { return text; } };
const GITHUB_STATUS_WRITE = tool => /github/i.test(tool) && /status|check/i.test(tool) && /create|update|set|post|write|add/i.test(tool);
const onlyGet = methods => methods.length > 0 && methods.every(m => /^GET$/i.test(m));
const WRITES_STATUS_OR_CHECK = /(create|update|set|post|write)_?(commit_?status|check_?(run|suite))|(statuses|commit_?status|check_?(run|suite)s?)_(create|update|set|post|write)/i;
const GREEN_BY_HAND = 'A commit status or check run is what the merge gate reads as green CI, so an agent never writes one. Let the checks that ran post it.';

function apiRule(args) {
  const { endpoint, methods } = apiWords(args);
  const writes = hasWriteFields(args);
  const text = args.join(' ');
  if (endpoint === 'graphql' && /mergePullRequest|enablePullRequestAutoMerge|updateRef|deleteRef|createCommitOnBranch/.test(text)) {
    return 'Merging or moving refs through GraphQL skips the bstack gate. Use gh pr merge <n> --squash --delete-branch.';
  }
  if (endpoint === 'graphql' && /(create|update)Check(Run|Suite)/.test(text)) return GREEN_BY_HAND;
  if (!writes) return null;
  if (STATUS_OR_CHECK.test(percentDecoded(endpoint)) && !onlyGet(methods)) return GREEN_BY_HAND;
  if (/\/pulls\/\d+\/merge\b|\/merges\b/.test(endpoint)) return 'Merging through gh api skips the bstack gate. Use gh pr merge <n> --squash --delete-branch.';
  if (/git\/refs\/heads\/(main|master)\b/.test(endpoint)) return 'Moving the default branch through gh api is blocked. Land changes through a PR.';
  if (/\/contents\//.test(endpoint) && !args.some(a => /^branch=(?!main$|master$)/.test(a))) {
    return 'Writing files through the contents API commits straight to the default branch. Commit on a branch and open a PR.';
  }
  return null;
}

export { ciState };

// --- MCP and file writes ----------------------------------------------------------------------------
function mcpRule(tool, input) {
  if (WRITES_STATUS_OR_CHECK.test(tool) || GITHUB_STATUS_WRITE(tool)) return GREEN_BY_HAND;
  if (/merge/i.test(tool) && /(pull|_pr|pr_)/i.test(tool)) return 'Merging through an MCP tool skips the bstack gate. Use gh pr merge <n> --squash --delete-branch.';
  if (/(push_files|create_or_update_file|delete_file|update_ref|create_commit)/i.test(tool) && DEFAULT_BRANCH.test(String(input.branch ?? input.ref ?? 'main').replace(/^refs\/heads\//, ''))) {
    return 'Writing to the default branch through an MCP tool is blocked. Commit on a branch and open a PR.';
  }
  return null;
}

function writeRule(input) {
  return PENDING_NAME.test(String(input.file_path ?? input.notebook_path ?? '')) ? SAVED_VERDICTS : null;
}

// --- wiring -----------------------------------------------------------------------------------------
// hooks.json gives the shell guard 300 s: the PR read, the diff and one saved-verdict post at 30 + 60 s each.
export function retryOnTimeout(run, timeouts = [30000, 60000]) {
  return (cwd, args) => {
    try {
      return run(cwd, args, timeouts[0]);
    } catch (e) {
      if (e?.code !== 'ETIMEDOUT') throw e;
      return run(cwd, args, timeouts[1]);
    }
  };
}

const envWithoutGhRepo = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'GH_REPO'));
const gh = retryOnTimeout((cwd, args, timeout) => execFileSync('gh', args, { cwd, env: envWithoutGhRepo(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: 64 << 20 }));

export const realDeps = {
  git: (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }),
  gh,
  pending: pendingStore(),
  postComment: (cwd, url, body) => {
    const file = path.join(os.tmpdir(), `bstack-saved-verdict-${process.pid}-${Date.now()}.md`);
    fs.writeFileSync(file, body, 'utf8');
    try { gh(cwd, ['pr', 'comment', url, '--body-file', file]); } finally { fs.rmSync(file, { force: true }); }
  },
  postStatus: (cwd, prUrl, sha, kind, result, carriedFrom) => gh(cwd, statusArgs(prUrl, sha, kind, result, carriedFrom)),
  readFile: file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
};

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw || '{}');
  const reason = decide(input, realDeps);
  if (reason) {
    process.stderr.write(`bstack guard: ${reason}\n`);
    process.exit(2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { process.stderr.write(`bstack guard failed: ${e.stack ?? e}\n`); process.exit(2); });
}
