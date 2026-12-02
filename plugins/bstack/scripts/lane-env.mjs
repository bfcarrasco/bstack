#!/usr/bin/env node
// PreToolUse hook on Bash|PowerShell: in bypass or auto mode, a shell call from inside an agent worktree drops an inherited
// CARGO_TARGET_DIR, so cargo builds into the worktree's own ./target, and writes temp files in a lane
// folder outside every repo. When the command cannot write there (a sandbox), it keeps the TMPDIR it had.
// Never sets a permission decision, and never fails: a lane it cannot prepare still gets the rewrite.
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

const SHELLS = {
  Bash: tmp => `unset CARGO_TARGET_DIR; __bstack_tmp='${tmp.replaceAll("'", "'\\''")}'; `
    + 'if mkdir -p "$__bstack_tmp" 2>/dev/null && : 2>/dev/null >"$__bstack_tmp/.probe-$$"; '
    + 'then rm -f "$__bstack_tmp/.probe-$$"; export TMPDIR="$__bstack_tmp"; fi; unset __bstack_tmp; ulimit -Sc 0; ',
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

const LANE_NAME = /^.+-[0-9a-f]{8}$/;
const isRealDir = p => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

function isStale(lane) {
  const record = path.join(lane, WORKTREE_FILE);
  const worktree = fs.lstatSync(record, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(record, 'utf8');
  return Boolean(worktree) && !fs.existsSync(worktree);
}

// The record goes last, so a lane that is only half removed is found again by the next prune.
function removeLane(lane) {
  for (const name of fs.readdirSync(lane)) {
    if (name !== WORKTREE_FILE) fs.rmSync(path.join(lane, name), { recursive: true, force: true });
  }
  fs.rmSync(lane, { recursive: true, force: true });
}

export function prune(cache) {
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
    if (process.argv[2] !== '--prune') main();
    else {
      const { removed, failed } = prune(cacheRoot());
      process.stdout.write(`lanes: removed ${removed}, could not remove ${failed}\n`);
    }
  } catch { process.exitCode = 0; }
}
