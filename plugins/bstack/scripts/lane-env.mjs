#!/usr/bin/env node
// PreToolUse hook on Bash|PowerShell: a shell call from inside an agent worktree builds and writes temp
// files in that lane's own folders outside every repo, so parallel lanes never share a target dir.
// Never sets a permission decision, and never fails: any error leaves the command as it is.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INNERMOST_LANE = /^(.*[\\/]\.claude[\\/]worktrees[\\/][^\\/]+)(?:[\\/]|$)/;
const WORKTREE_FILE = 'worktree';
const DELETING = '.deleting-';
const CLEANUP_BUDGET_MS = 1000;

const SHELLS = {
  Bash: {
    vars: lane => ({ CARGO_TARGET_DIR: lane.target, TMPDIR: lane.tmp }),
    set: (name, value) => `export ${name}='${value.replaceAll("'", "'\\''")}'; `,
    tail: 'ulimit -Sc 0; ',
  },
  PowerShell: {
    vars: lane => ({ CARGO_TARGET_DIR: lane.target, TMP: lane.tmp, TEMP: lane.tmp }),
    set: (name, value) => `$env:${name} = '${value.replaceAll("'", "''")}'; `,
    tail: '',
  },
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

export function laneDirs(root, cache) {
  const key = `${path.basename(root)}-${crypto.createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
  const dir = path.join(cache, 'bstack', 'lanes', key);
  return { dir, target: path.join(dir, 'target'), tmp: path.join(dir, 'tmp') };
}

export function laneCommand({ tool_name, tool_input, cwd }, cache = cacheRoot()) {
  const shell = SHELLS[tool_name];
  const command = tool_input?.command;
  const root = shell && typeof command === 'string' ? laneRoot(cwd) : null;
  if (!root || !cache) return null;
  const sets = Object.entries(shell.vars(laneDirs(root, cache))).map(([name, value]) => shell.set(name, value));
  return sets.join('') + shell.tail + command;
}

function staleLane(lanes, key) {
  if (key.startsWith(DELETING)) return path.join(lanes, key);
  const record = path.join(lanes, key, WORKTREE_FILE);
  const worktree = fs.existsSync(record) && fs.readFileSync(record, 'utf8');
  if (!worktree || fs.existsSync(worktree)) return null;
  const doomed = path.join(lanes, `${DELETING}${key}-${process.pid}`);
  fs.renameSync(path.join(lanes, key), doomed);
  return doomed;
}

// Renaming first makes a half-finished delete visible as `.deleting-*`, so a later run finishes it.
export function removeStaleLanes(lanes, deadline) {
  for (const key of fs.readdirSync(lanes)) {
    if (Date.now() > deadline) return;
    try {
      const doomed = staleLane(lanes, key);
      if (doomed) fs.rmSync(doomed, { recursive: true, force: true });
    } catch { /* a lane that cannot be removed now is tried again on a later run */ }
  }
}

export function prepareLane(root, cache) {
  const lane = laneDirs(root, cache);
  fs.mkdirSync(lane.target, { recursive: true });
  fs.mkdirSync(lane.tmp, { recursive: true });
  fs.writeFileSync(path.join(lane.dir, WORKTREE_FILE), root);
  return lane;
}

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const cache = cacheRoot();
  const command = laneCommand(input, cache);
  if (command === null) return;
  const lane = prepareLane(laneRoot(input.cwd), cache);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, command } },
  }));
  removeStaleLanes(path.dirname(lane.dir), Date.now() + CLEANUP_BUDGET_MS);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(); } catch { process.exitCode = 0; }
}
