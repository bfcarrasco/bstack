#!/usr/bin/env node
// PreToolUse guard for Bash, PowerShell, file writes and MCP tools. It blocks what a rule in prose
// cannot hold: pushes to the default branch, skipped hooks, force-pushes, rebasing pushed branches,
// merges without green CI and a reviewer verdict for the head SHA (or one carried across merge-ins
// of the base branch that left the PR diff unchanged), merges through side doors
// (gh api, MCP), forged verdicts, commits that add comment lines over a repo's comment baseline,
// cargo builds on a shared CARGO_TARGET_DIR outside the target lock, and a second judge on a judged head.
// Exit 2 with a message that names the right alternative.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSIGNMENT, ESCAPE, UNRESOLVED, commandsIn, loopBodies, parseGit, redirectTargets, tokenize, withoutHeredocBodies, words } from './lib/shell.mjs';
import { MARKER, kindOf, latestFor, prRefs, statusArgs } from './lib/verdicts.mjs';
import { PENDING_NAME, pendingStore } from './lib/pending.mjs';
import { commentRatchet } from './lib/ratchet.mjs';
import { pathsOn } from './lib/paths.mjs';
import { cargoSubcommand } from './lib/cargo.mjs';
import { LABELS, ciState, mergeGate } from './lib/merge-gate.mjs';

const DEFAULT_BRANCH = /^(main|master)$/;
const READ_ONLY = new Set(['grep', 'rg', 'findstr', 'select-string', 'sls', 'cat', 'type', 'get-content', 'gc', 'jq', 'less', 'head', 'tail', 'wc']);
const STARTS_SUBAGENT = new Set(['Agent', 'Task']);

export function decide(input, deps) {
  const tool = String(input.tool_name ?? '');
  const cwd = input.cwd || process.cwd();
  if (tool.startsWith('mcp__')) return mcpRule(tool, input.tool_input ?? {});
  if (STARTS_SUBAGENT.has(tool)) return judgedHeadRule(input.tool_input ?? {}, cwd, deps);
  const host = withPaths(deps.host ?? REAL_HOST);
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) return writeRule(input.tool_input ?? {}, deps);
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const line = String(input.tool_input?.command ?? '');
  const dialect = tool === 'PowerShell' ? 'powershell' : 'posix';
  const tempNames = commandsIn(withoutHeredocBodies(line), 0, dialect).some(changesEnv) ? NO_TEMP_NAMES : plainTempNames(line);
  const hostDeps = { ...deps, host: { ...host, tempNames } };
  const commands = located(commandsIn(line, 0, dialect), cwd, { ...host, tempNames: NO_TEMP_NAMES });
  const looped = loopBodies(line).some(body => commandsIn(body, 0, dialect).some(createsCommit));
  for (const [k, c] of commands.entries()) {
    const reason = hiddenRule(c) ?? markerRule(c, hostDeps) ?? cargoLockRule(c, host) ?? (c.cmd === 'git' ? gitRule(c, cwd, hostDeps, { tool, looped, prior: commands.slice(0, k) }) : null) ?? (c.cmd === 'gh' ? ghRule(c, cwd, hostDeps, line) : null);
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
    const { headRefOid, comments } = JSON.parse(deps.gh(cwd, ['pr', 'view', pr, '-R', repo, '--json', 'headRefOid,comments']));
    const result = headRefOid ? latestFor(kind, comments, headRefOid) : null;
    return result ? `PR ${pr} in ${repo} already has the ${LABELS[kind](result)} for head ${headRefOid.slice(0, 7)}, so ${type} is not started on it again. A new judge needs a new head: push the fix first, or merge.` : null;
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
const TEMP_PREFIX = {
  posix: /^(?:\/tmp|\$\{?(?<name>TMPDIR|TEMP|TMP)\}?)(?=$|\/)/,
  powershell: /^\$env:(?<name>TEMP|TMP)(?=$|[\\/])/i,
};

const UNKNOWN_DIR = null;
const PS_ENV = /^\$env:([A-Za-z_]\w*)\s*=\s*(.*)$/is;

const TEMP_NAME_MENTION = /(?<![\w$])(?:\$\{|\$env:|\$)?(TMPDIR|TEMP|TMP)(?!\w)/gi;
const PLAIN_TEMP_READ = /^(?:\$\{\w+\}|\$(?:env:)?\w+)(?:\s*(?:$|[;|&\n])|['"\\/])/i;
const NO_TEMP_NAMES = new Set();

const ENV_CHANGERS = new Set(['.', 'source', 'eval', 'export', 'declare', 'typeset', 'local', 'readonly', 'read', 'unset', 'mapfile', 'readarray', 'let', 'getopts', 'for',
  'set', 'set-variable', 'sv', 'new-variable', 'nv', 'remove-variable', 'rv', 'clear-variable', 'clv', 'invoke-expression', 'iex', 'import-module', 'ipmo', 'add-type']);
const DYNAMIC_COMMAND = /[$`]|%[^%]+%/;
const POWERSHELL_SCRIPT = /\.psm?1$/;
const INVOKED_BY_PATH = /[\\/]|^\./;
const STATIC_MEMBER = /::/;
const LEADING_ENV_READ = /^\$(\{env:\w+\}|env:\w+)/i;
const REACHES_ENV_DRIVE = /env:|environment::|[$`]/i;
const POWERSHELL_PATH_TAKERS = new Set(`remove-item ri rm del erase rd rmdir copy-item cp copy cpi move-item mv move mi rename-item ren rni new-item ni md mkdir
  set-content sc add-content ac clear-content clc out-file tee-object tee set-item si clear-item cli`.split(/\s+/));
const LITERAL_ASSIGNMENT = /^\$(\{[^}]+\}|[\w:]+)\s*=\s*('[^']*'|"[^"$`]*"|[\w.\\/:-]+)$/;

function changesEnv(c) {
  if (c.dialect === 'powershell' && LITERAL_ASSIGNMENT.test(c.text)) return false;
  if (ENV_CHANGERS.has(c.cmd) || DYNAMIC_COMMAND.test(c.cmd) || POWERSHELL_SCRIPT.test(c.cmd)) return true;
  if (c.cmd === 'printf') return c.args.some(a => a.startsWith('-v'));
  if (c.dialect !== 'powershell') return false;
  if (STATIC_MEMBER.test(c.text)) return true;
  if (INVOKED_BY_PATH.test(c.program ?? '')) return true;
  if (!POWERSHELL_PATH_TAKERS.has(c.cmd) && !Object.hasOwn(DIR_MOVES, c.cmd)) return false;
  return pathArguments(c).some(({ text, expression }) => expression || REACHES_ENV_DRIVE.test(text.replace(LEADING_ENV_READ, '')));
}

const POWERSHELL_DATA = `value encoding stream filter include exclude credential itemtype inputobject width variable erroraction ea warningaction wa
  informationaction infa outvariable ov errorvariable ev warningvariable wv informationvariable iv pipelinevariable pv outbuffer ob`.split(/\s+/);

function pathArguments(c) {
  const out = [];
  for (let i = 0; i < c.args.length; i++) {
    const expression = c.expressions?.has(i) ?? false;
    const option = !expression && /^-([a-z][\w-]*)(?::(.*))?$/is.exec(c.args[i]);
    if (!option) { out.push({ text: c.args[i], expression }); continue; }
    const data = namesParameter(`-${option[1]}`, POWERSHELL_DATA, 'powershell');
    if (option[2] !== undefined) { if (!data) out.push({ text: option[2], expression }); }
    else if (data) i++;
  }
  return out;
}

function plainTempNames(line) {
  const mentions = [...line.matchAll(TEMP_NAME_MENTION)];
  const names = new Set(mentions.map(m => m[1].toUpperCase()));
  for (const m of mentions) {
    if (!PLAIN_TEMP_READ.test(line.slice(m.index))) names.delete(m[1].toUpperCase());
  }
  return names;
}

function inTempDir(word, dialect, host) {
  const prefix = TEMP_PREFIX[dialect]?.exec(word ?? '');
  if (!prefix) return { word, dialect };
  const name = prefix.groups.name?.toUpperCase();
  if (name && !host.tempNames?.has(name)) return { word, dialect };
  const dir = tempDirNamed(name, host);
  if (!dir) return { word, dialect };
  return { word: dir + word.slice(prefix[0].length), dialect: 'posix' };
}

function tempDirNamed(name, host) {
  if (host.platform !== 'win32') return name && host.env[name];
  return name === 'TMPDIR' ? host.env.TMPDIR : host.tmpdir();
}

function located(commands, start, host) {
  const scopes = new Map();
  const placed = new Map();
  return commands.map(c => {
    const shell = shellState(scopes, c.scope ?? '', start);
    const at = { ...c, cwd: shell.here.dir, cwdKnown: shell.here.known, env: { ...shell.env, ...c.env }, pipedFrom: placed.get(c.pipedFrom) ?? c.pipedFrom };
    placed.set(c, at);
    changeDir(shell, c, host);
    setVariables(shell.env, c);
    return at;
  });
}

function shellState(scopes, scope, start) {
  if (!scopes.has(scope)) {
    const parent = scope ? shellState(scopes, scope.slice(0, scope.lastIndexOf('/')), start) : { here: { dir: start, known: start !== UNKNOWN_DIR }, previous: undefined, stack: [], env: {} };
    scopes.set(scope, { ...parent, stack: [...parent.stack], env: { ...parent.env } });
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

function setVariables(env, c) {
  if (c.cmd === '') Object.assign(env, c.env);
  if (c.cmd === 'export' || (c.cmd === 'set' && c.dialect === 'cmd')) {
    for (const set of c.args.map(a => ASSIGNMENT.exec(a)).filter(Boolean)) env[set[1]] = set[2];
  }
  const ps = PS_ENV.exec(c.text);
  if (ps) {
    const value = tokenize(ps[2]);
    env[ps[1].toUpperCase()] = value.length === 1 ? value[0] : '$';
  }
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

function cargoLockRule(c, host) {
  if (c.cmd !== 'cargo' || !inEnvironment('CARGO_TARGET_DIR', host)) return null;
  if (!SHARED_TARGET_WRITERS.test(cargoSubcommand(c.args) ?? '')) return null;
  return `CARGO_TARGET_DIR is set, so another worktree sharing it can rebuild these binaries between build and run. Run it under the target lock: node "${CARGO_LOCK}" cargo ${c.args.join(' ')}`;
}

// --- verdict marker: only the SubagentStop hook writes it -------------------------------------
const MOVED_BODY = 'The guard does not follow the directory change of env -C, env --chdir, sudo -D or sudo --chdir, so it cannot see which file the gh body is read from. Run gh from the target directory with a literal path instead.';
const SAVED_VERDICTS = 'Saved verdicts are written only by the bstack hook when GitHub does not answer; the guard posts them at the next merge. Run the bstack:reviewer or bstack:adversary agent instead.';

function markerRule(c, deps) {
  const [ghGroup, ghAction] = c.cmd === 'gh' ? ghSubcommand(c.args) : [];
  const readOnlyGh = c.cmd === 'gh' && (/^(view|checks|diff|list|status)$/.test(ghAction ?? '') || (ghGroup === 'api' && !hasWriteFields(c.args)));
  if (carriesMarker(c) && !READ_ONLY.has(c.cmd) && !readOnlyGh) {
    return 'Verdict and interrogate lines are posted by the bstack hook when the bstack:reviewer or bstack:adversary agent finishes, and only the user writes the user-OK line on GitHub. Run that agent or ask the user instead of writing the line yourself.';
  }
  if (!READ_ONLY.has(c.cmd) && [...pathArgs(c), ...redirectTargets(c.text).map(w => w.text)].some(a => PENDING_PATH.test(a))) return SAVED_VERDICTS;
  if (c.cmd !== 'gh') return null;
  const built = builtBody(c, ghGroup, ghAction);
  if (built) return `The ${built} text comes from a substitution or variable the guard cannot see, so it cannot check it for a bstack verdict line. Write the text to a file and pass the file (--body-file, --notes-file or -F body=@<path>).`;
  for (const file of bodyFiles(c.args)) {
    const sources = file === '-' ? stdinFiles(c) : [{ file, at: c }];
    if (c.movesDir || sources?.some(source => source.at.movesDir)) return MOVED_BODY;
    if (!sources) return 'The guard cannot see what reaches the body on stdin, so it cannot check it for a bstack verdict line. Redirect a file with < <path>, pipe one with cat <path> |, or give the body file as a path.';
    for (const source of sources) {
      const reason = bodyFileReason(source, deps);
      if (reason) return reason;
    }
  }
  return null;
}

function carriesMarker(c) {
  return MARKER.test(c.text) || MARKER.test(c.args.join(' ').replaceAll(ESCAPE[c.dialect], ''));
}

function bodyFileReason({ file, at }, deps) {
  const { word, dialect } = inTempDir(file, at.dialect, deps.host);
  const target = resolvedDir(word, at.cwdKnown ? at.cwd : UNKNOWN_DIR, dialect, deps.host.paths);
  const text = target === UNKNOWN_DIR ? null : deps.readFile(target);
  if (text === null) return `The guard cannot read the body file ${file} to check it for a bstack verdict line. Give a literal path to a file that exists.`;
  if (MARKER.test(text)) return `The body file ${file} contains a bstack verdict or user-OK line. Only the bstack hook and the user write those.`;
  return null;
}

const STDIN_FD = /^0*$/;
const OTHER_FD = /^\d+$/;
const REDIRECT_CHAR = /[<>]/;
const UNREADABLE_INPUT = /^[<&(>]/;
const STDIN_READERS = new Set(['cat', 'type', 'get-content', 'gc']);
const READER_VALUED = ['encoding', 'totalcount', 'head', 'first', 'tail', 'last', 'readcount', 'delimiter', 'stream', 'filter', 'include', 'exclude'];

function inputRedirects(text) {
  const all = words(text);
  const files = [];
  for (let i = 0; i < all.length; i++) {
    const { text: word, unquoted } = all[i];
    const at = unquoted.indexOf('<');
    if (at < 0) continue;
    const fd = unquoted.slice(0, at);
    if (REDIRECT_CHAR.test(fd + unquoted.slice(at + 1))) return null;
    if (!STDIN_FD.test(fd)) { if (OTHER_FD.test(fd)) continue; return null; }
    const target = at + 1 < word.length ? { text: word.slice(at + 1), unquoted: unquoted.slice(at + 1) } : all[++i];
    if (!target?.text || REDIRECT_CHAR.test(target.unquoted) || UNREADABLE_INPUT.test(target.text)) return null;
    files.push(target.text);
  }
  return files;
}

function stdinFiles(c) {
  const redirected = inputRedirects(c.text);
  if (redirected?.length) return redirected.map(file => ({ file, at: c }));
  const reader = c.pipedFrom;
  if (!redirected || !STDIN_READERS.has(reader?.cmd)) return null;
  const files = readerFiles(reader);
  return files?.length ? files.map(file => ({ file, at: reader })) : null;
}

function readerFiles(reader) {
  const files = inputRedirects(reader.text);
  if (!files) return null;
  const all = words(reader.text);
  const args = all.slice(all.length - reader.args.length);
  let operands = false;
  for (let i = 0; i < args.length; i++) {
    const { text: a, unquoted } = args[i];
    if (a === '-') return null;
    if (/^(\d*[<>]|&>)/.test(unquoted)) { if (/^(\d*[<>]{1,2}|&>>?)$/.test(unquoted)) i++; continue; }
    if (operands || !a.startsWith('-')) files.push(a);
    else if (a === '--') operands = true;
    else if (reader.dialect === 'powershell' && namesParameter(a, READER_VALUED, 'powershell')) i++;
  }
  return files;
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

const BODY_FLAGS = { body: [['--body'], 'b'], comment: [['--comment'], 'c'], notes: [['--notes'], 'n'] };
const BODY_TEXT = {
  'pr comment': 'body', 'pr create': 'body', 'pr edit': 'body', 'pr review': 'body',
  'issue comment': 'body', 'issue create': 'body', 'issue edit': 'body',
  'pr close': 'comment', 'issue close': 'comment', 'release create': 'notes', 'release edit': 'notes',
};

function builtBody(c, group, action) {
  const built = f => c.expands?.has(f.at) || c.expressions?.has(f.at);
  const kind = BODY_TEXT[`${group} ${action}`];
  if (kind && flagValues(c.args, ...BODY_FLAGS[kind]).some(built)) return BODY_FLAGS[kind][0][0];
  if (group === 'api' && flagValues(c.args, ['--field', '--raw-field'], 'fF').some(f => f.value.startsWith('body=') && built(f))) return 'body field';
  return null;
}

const inEnvironment = (name, host) => Object.keys(host.env ?? {}).some(key => key.toUpperCase() === name.toUpperCase());

function namesParameter(flag, names, dialect) {
  const name = /^-([a-z]+)$/i.exec(flag)?.[1].toLowerCase();
  if (!name) return false;
  return names.some(n => (dialect === 'powershell' ? n.startsWith(name) : n === name));
}

// --- git ------------------------------------------------------------------------------------------
const CONCLUDES_WITH_COMMIT = /^(merge|cherry-pick|revert|rebase|am)$/;
const AM_CONTINUE = /^(--resolved|-r)$/;
const AM_WITHOUT_COMMIT = /^(--abort|--quit|--show-current-patch(=.*)?)$/;

function commitKind(sub, rest) {
  if (sub === 'commit') return 'commit';
  if (CONCLUDES_WITH_COMMIT.test(sub) && rest.includes('--continue')) return 'continue';
  if (sub !== 'am') return null;
  if (rest.some(a => AM_CONTINUE.test(a))) return 'continue';
  return rest.some(a => AM_WITHOUT_COMMIT.test(a)) ? null : 'patches';
}

function createsCommit(c) {
  if (c.cmd !== 'git') return false;
  const { sub, rest } = parseGit(c.args, c.expressions);
  return commitKind(sub, rest) !== null;
}

function gitRule(c, cwd, deps, line) {
  const { dir, dirKnown, sub, rest } = parseGit(c.args, c.expressions);
  const repo = !dirKnown ? UNKNOWN_DIR : dir ? deps.host.paths.resolvePath(cwd, dir, c.dialect) : cwd;
  if (rest.includes('--no-verify') || (sub === 'commit' && rest.some(a => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a) && !a.startsWith('--')))) {
    return 'Do not skip git hooks (--no-verify / -n). Fix what the hook reports; it is part of the safety net.';
  }
  const commits = commitKind(sub, rest);
  if (commits) return commentRatchet({ command: c, rest: commits === 'commit' ? rest : [], unseen: commits === 'patches', ...line }, deps);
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

function writeRule(input, deps) {
  if (PENDING_NAME.test(String(input.file_path ?? input.notebook_path ?? ''))) return SAVED_VERDICTS;
  const text = [input.content, input.new_string, input.new_source, ...(input.edits ?? []).map(e => e.new_string)].filter(Boolean).join('\n');
  if (!MARKER.test(text)) return null;
  const file = String(input.file_path ?? input.notebook_path ?? '');
  if (deps.insideBstackSource(file)) return null;
  return 'Files must not carry bstack verdict or user-OK lines: only the bstack hook and the user write those.';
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
  git: (cwd, args, { env, input, buffer, timeout = 15000 } = {}) => execFileSync('git', ['-C', cwd, ...args], {
    encoding: buffer ? undefined : 'utf8', input, env: env ? { ...process.env, ...env } : undefined, timeout, maxBuffer: 256 << 20,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  }),
  gh,
  pending: pendingStore(),
  postComment: (cwd, url, body) => {
    const file = path.join(os.tmpdir(), `bstack-saved-verdict-${process.pid}-${Date.now()}.md`);
    fs.writeFileSync(file, body, 'utf8');
    try { gh(cwd, ['pr', 'comment', url, '--body-file', file]); } finally { fs.rmSync(file, { force: true }); }
  },
  postStatus: (cwd, prUrl, sha, kind, result, carriedFrom) => gh(cwd, statusArgs(prUrl, sha, kind, result, carriedFrom)),
  exists: file => fs.existsSync(file),
  readFile: file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
  insideBstackSource: file => {
    let dir = path.dirname(path.resolve(file));
    for (let i = 0; i < 12; i++) {
      if (fs.existsSync(path.join(dir, 'plugins', 'bstack', '.claude-plugin', 'plugin.json'))) return true;
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    return false;
  },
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
