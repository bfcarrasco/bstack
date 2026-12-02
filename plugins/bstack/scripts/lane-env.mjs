#!/usr/bin/env node
// Gives a shell call from inside an agent worktree its lane: it drops an inherited CARGO_TARGET_DIR, so cargo
// builds into the worktree's own ./target, and writes temp files in a lane folder outside every repo. When the
// command cannot write there (a sandbox), it keeps the TMPDIR it had.
// Bash: `--env-file` (session start) adds a line to CLAUDE_ENV_FILE, which Claude Code runs before every Bash call
// in every permission mode, so the command text stays as written; the line runs `--bash-lane` only inside a worktree.
// PowerShell: as a PreToolUse hook it prefixes the command, in bypass or auto mode only.
// Never sets a permission decision, and never fails: a lane it cannot prepare still drops the target dir.
// `--prune` (run at session start) removes the lanes of worktrees that no longer exist.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEP = path.sep === '\\' ? '[\\\\/]' : '/';
const NOT_SEP = path.sep === '\\' ? '[^\\\\/]' : '[^/]';
const INNERMOST_LANE = new RegExp(`^(.*${SEP}\\.claude${SEP}worktrees${SEP}${NOT_SEP}+)(?:${SEP}|$)`);
const WORKTREE_FILE = 'worktree';

const shQuote = s => `'${s.replaceAll("'", "'\\''")}'`;
const BASH_LANE = tmp => `unset CARGO_TARGET_DIR; __bstack_tmp=${shQuote(tmp)}; `
  + 'if mkdir -p "$__bstack_tmp" 2>/dev/null && : 2>/dev/null >"$__bstack_tmp/.probe-$$"; '
  + 'then rm -f "$__bstack_tmp/.probe-$$"; export TMPDIR="$__bstack_tmp"; fi; unset __bstack_tmp; ulimit -Sc 0; ';
const SHELLS = {
  PowerShell: tmp => `$env:CARGO_TARGET_DIR = $null; try { $bstackTmp = '${tmp.replaceAll("'", "''")}'; `
    + 'New-Item -ItemType Directory -Force -Path $bstackTmp -ErrorAction Stop | Out-Null; '
    + '$bstackProbe = Join-Path $bstackTmp ".probe-$PID"; [IO.File]::WriteAllText($bstackProbe, \'\'); '
    + 'Remove-Item -LiteralPath $bstackProbe -ErrorAction Stop; $env:TMP = $bstackTmp; $env:TEMP = $bstackTmp } catch {}; '
    + 'Remove-Variable bstackTmp, bstackProbe -ErrorAction SilentlyContinue; ',
};

const isDir = p => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

export function cacheRoot(env = process.env, platform = process.platform) {
  if (platform === 'win32') return env.LOCALAPPDATA;
  const xdg = env.XDG_CACHE_HOME;
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.cache');
}

export function laneRoot(cwd) {
  const root = INNERMOST_LANE.exec(cwd ?? '')?.[1];
  return root && isDir(cwd) ? root : null;
}

const lanesHome = cache => path.join(cache, 'bstack', 'lanes');

export function laneDirs(root, cache) {
  const key = `${path.basename(root)}-${crypto.createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
  const dir = path.join(lanesHome(cache), key);
  return { dir, tmp: path.join(dir, 'tmp') };
}

// Other modes check the rewritten command against permission rules, and the prefix never passes.
const MODES_THAT_ACCEPT_THE_PREFIX = new Set(['bypassPermissions', 'auto']);

export function laneCommand({ tool_name, tool_input, cwd, permission_mode }, cache = cacheRoot()) {
  const prefix = MODES_THAT_ACCEPT_THE_PREFIX.has(permission_mode) && SHELLS[tool_name];
  const command = tool_input?.command;
  const root = prefix && typeof command === 'string' ? laneRoot(cwd) : null;
  if (!root || !cache) return null;
  return prefix(laneDirs(root, cache).tmp) + command;
}

const ENV_FILE_MARK = '# bstack lane';
const SCRIPT = fileURLToPath(import.meta.url);
const posixPath = p => p.replaceAll('\\', '/');
const sessionsHome = cache => path.join(cache, 'bstack', 'sessions');
const sessionRecord = (cache, id) => (/^[\w-]{1,128}$/.test(id ?? '') ? path.join(sessionsHome(cache), `${id}.json`) : null);
const isFile = p => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

export function envFileLine(node = process.execPath, script = SCRIPT) {
  const lane = `${shQuote(posixPath(node))} ${shQuote(posixPath(script))} --bash-lane "$PWD" 2>/dev/null`;
  return `case "$PWD/" in */.claude/worktrees/?*/*) eval "$(${lane})" ;; esac ${ENV_FILE_MARK}\n`;
}

// The record lets the guard check that this session's env file runs a lane line whose node and script still exist.
export function writeEnvFile({ file = process.env.CLAUDE_ENV_FILE, sessionId, cache = cacheRoot(), node = process.execPath, script = SCRIPT } = {}) {
  if (!file) return;
  const written = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const kept = written.split('\n').filter(line => !line.endsWith(ENV_FILE_MARK)).join('\n');
  const next = `${kept}${kept && !kept.endsWith('\n') ? '\n' : ''}${envFileLine(node, script)}`;
  if (next !== written) fs.writeFileSync(file, next);
  const record = cache && sessionRecord(cache, sessionId);
  if (!record) return;
  fs.mkdirSync(sessionsHome(cache), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ envFile: file, node, script }));
}

function laneLineInPlace(cache, sessionId) {
  try {
    const { envFile, node, script } = JSON.parse(fs.readFileSync(sessionRecord(cache, sessionId), 'utf8'));
    return isFile(node) && isFile(script) && fs.readFileSync(envFile, 'utf8').includes(envFileLine(node, script));
  } catch {
    return false;
  }
}

export function hasLane(input, cache = cacheRoot()) {
  if (input?.tool_name === 'Bash') return Boolean(cache && laneRoot(input.cwd) && laneLineInPlace(cache, input.session_id));
  return laneCommand(input ?? {}, cache) !== null;
}

function pruneSessions(cache) {
  const home = sessionsHome(cache);
  if (!isRealDir(home)) return;
  for (const name of fs.readdirSync(home).filter(n => n.endsWith('.json'))) {
    try {
      const record = path.join(home, name);
      if (!fs.existsSync(JSON.parse(fs.readFileSync(record, 'utf8')).envFile)) fs.rmSync(record);
    } catch {}
  }
}

export function bashLane(cwd = process.cwd(), cache = cacheRoot()) {
  const root = laneRoot(cwd);
  if (!root || !cache) return '';
  try { prepareLane(root, cache); } catch {}
  return BASH_LANE(laneDirs(root, cache).tmp);
}

const LANE_NAME = /^.+-[0-9a-f]{8}$/;
const isRealDir = p => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

function isStale(lane) {
  const record = path.join(lane, WORKTREE_FILE);
  const worktree = fs.lstatSync(record, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(record, 'utf8');
  return Boolean(worktree) && isGone(worktree);
}

const GONE_CODES = new Set(['ENOENT', 'ENOTDIR']);

function isGone(p) {
  try {
    fs.statSync(p);
    return false;
  } catch (error) {
    return GONE_CODES.has(error.code);
  }
}

// The record goes last, so a lane that is only half removed is found again by the next prune.
function removeLane(lane) {
  for (const name of fs.readdirSync(lane)) {
    if (name !== WORKTREE_FILE) fs.rmSync(path.join(lane, name), { recursive: true, force: true });
  }
  fs.rmSync(lane, { recursive: true, force: true });
}

export function prune(cache) {
  if (isRealDir(path.join(cache, 'bstack'))) pruneSessions(cache);
  const lanes = lanesHome(cache);
  const result = { removed: 0, failed: 0 };
  if (![path.join(cache, 'bstack'), lanes].every(isRealDir)) return result;
  for (const name of fs.readdirSync(lanes)) {
    const lane = path.join(lanes, name);
    try {
      if (!LANE_NAME.test(name) || !isRealDir(lane) || !isStale(lane)) continue;
      removeLane(lane);
      result.removed++;
    } catch {
      result.failed++;
    }
  }
  return result;
}

export function prepareLane(root, cache) {
  const lane = laneDirs(root, cache);
  fs.mkdirSync(lane.tmp, { recursive: true });
  fs.writeFileSync(path.join(lane.dir, WORKTREE_FILE), root);
}

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const cache = cacheRoot();
  const command = laneCommand(input, cache);
  if (command === null) return;
  try { prepareLane(laneRoot(input.cwd), cache); } catch {}
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, command } },
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2];
    if (mode === '--env-file') writeEnvFile({ sessionId: JSON.parse(fs.readFileSync(0, 'utf8'))?.session_id });
    else if (mode === '--bash-lane') process.stdout.write(bashLane(process.argv[3] || process.cwd()));
    else if (mode !== '--prune') main();
    else {
      const { removed, failed } = prune(cacheRoot());
      process.stdout.write(`lanes: removed ${removed}, could not remove ${failed}\n`);
    }
  } catch { process.exitCode = 0; }
}
