#!/usr/bin/env node
// PreToolUse hook on Bash|PowerShell: a shell call from inside an agent worktree builds and writes temp
// files inside that worktree, so parallel lanes never share a target dir. Never sets a permission decision.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LANE_ROOT = /^(.*?[\\/]\.claude[\\/]worktrees[\\/][^\\/]+)(?:[\\/]|$)/;
const LANE_DIRS = ['target', '.tmp'];
const inLane = (root, dir) => `${root}${root.includes('\\') ? '\\' : '/'}${dir}`;

const SHELLS = {
  Bash: {
    vars: root => ({ CARGO_TARGET_DIR: inLane(root, 'target'), TMPDIR: inLane(root, '.tmp') }),
    assigns: name => new RegExp(`\\b${name}=`),
    set: (name, value) => `export ${name}='${value.replaceAll("'", "'\\''")}'; `,
    tail: 'ulimit -c 0; ',
  },
  PowerShell: {
    vars: root => ({ CARGO_TARGET_DIR: inLane(root, 'target'), TMP: inLane(root, '.tmp'), TEMP: inLane(root, '.tmp') }),
    assigns: name => new RegExp(`\\$env:${name}\\s*=`, 'i'),
    set: (name, value) => `$env:${name} = '${value.replaceAll("'", "''")}'; `,
    tail: '',
  },
};

export const laneRoot = cwd => LANE_ROOT.exec(cwd ?? '')?.[1] ?? null;

export function laneCommand({ tool_name, tool_input, cwd }) {
  const shell = SHELLS[tool_name];
  const root = laneRoot(cwd);
  const command = tool_input?.command;
  if (!shell || !root || typeof command !== 'string') return null;
  const sets = Object.entries(shell.vars(root))
    .filter(([name]) => !shell.assigns(name).test(command))
    .map(([name, value]) => shell.set(name, value));
  if (!sets.length) return null;
  return sets.join('') + shell.tail + command;
}

// A `.gitignore` of `*` inside each folder hides it from git status, as cargo does for target/.
// `info/exclude` would not do: git shares it between all worktrees of a repo.
export function prepareLane(root) {
  for (const dir of LANE_DIRS) {
    const ignore = path.join(root, dir, '.gitignore');
    fs.mkdirSync(path.dirname(ignore), { recursive: true });
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const command = laneCommand(input);
  if (command !== null) {
    prepareLane(laneRoot(input.cwd));
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, command } },
    }));
  }
}
