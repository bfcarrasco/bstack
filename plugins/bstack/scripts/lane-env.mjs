#!/usr/bin/env node
// PreToolUse hook on Bash|PowerShell: a shell call from inside an agent worktree builds and writes temp
// files in that lane's own folders outside every repo, so parallel lanes never share a target dir.
// Never sets a permission decision, and never fails: any error leaves the command as it is.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitSegments } from './lib/shell.mjs';

const INNERMOST_LANE = /^(.*[\\/]\.claude[\\/]worktrees[\\/][^\\/]+)(?:[\\/]|$)/;
const LEADING_ASSIGNMENTS = String.raw`^(?:(?:export|env)\s+)?(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+)*`;
const WORKTREE_FILE = 'worktree';

const SHELLS = {
  Bash: {
    dialect: 'posix',
    vars: lane => ({ CARGO_TARGET_DIR: lane.target, TMPDIR: lane.tmp }),
    assigns: name => new RegExp(`${LEADING_ASSIGNMENTS}${name}=`),
    set: (name, value) => `export ${name}='${value.replaceAll("'", "'\\''")}'; `,
    tail: 'ulimit -c 0; ',
  },
  PowerShell: {
    dialect: 'powershell',
    vars: lane => ({ CARGO_TARGET_DIR: lane.target, TMP: lane.tmp, TEMP: lane.tmp }),
    assigns: name => new RegExp(String.raw`^\$env:${name}\s*=`, 'i'),
    set: (name, value) => `$env:${name} = '${value.replaceAll("'", "''")}'; `,
    tail: '',
  },
};

const isDir = p => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

export const cacheRoot = (env = process.env, platform = process.platform) =>
  platform === 'win32' ? env.LOCALAPPDATA : env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');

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
  const segments = splitSegments(command, shell.dialect).map(s => s.trim());
  const sets = Object.entries(shell.vars(laneDirs(root, cache)))
    .filter(([name]) => !segments.some(s => shell.assigns(name).test(s)))
    .map(([name, value]) => shell.set(name, value));
  return sets.length ? sets.join('') + shell.tail + command : null;
}

function removeStaleLanes(lanes) {
  for (const key of fs.readdirSync(lanes)) {
    const worktree = path.join(lanes, key, WORKTREE_FILE);
    const recorded = fs.existsSync(worktree) && fs.readFileSync(worktree, 'utf8');
    if (recorded && !fs.existsSync(recorded)) fs.rmSync(path.join(lanes, key), { recursive: true, force: true });
  }
}

export function prepareLane(root, cache) {
  const lane = laneDirs(root, cache);
  fs.mkdirSync(lane.dir, { recursive: true });
  removeStaleLanes(path.dirname(lane.dir));
  fs.writeFileSync(path.join(lane.dir, WORKTREE_FILE), root);
  fs.mkdirSync(lane.target, { recursive: true });
  fs.mkdirSync(lane.tmp, { recursive: true });
}

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const cache = cacheRoot();
  const command = laneCommand(input, cache);
  if (command === null) return;
  prepareLane(laneRoot(input.cwd), cache);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, command } },
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(); } catch { process.exitCode = 0; }
}
