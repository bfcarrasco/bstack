#!/usr/bin/env node
// The always-on rules every session and subagent starts with, so they hold without anyone remembering
// to load a skill. One source: rules/core.md.
// Run directly, this is Claude Code's SessionStart and SubagentStart hook: node context.mjs <session|subagent>
// The session start also turns core dumps off for Bash calls inside an agent worktree, through CLAUDE_ENV_FILE, which
// Claude Code runs before every Bash call of the session and its subagents.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULES = path.join(PLUGIN, 'rules', 'core.md');
const ENV_FILE_MARK = '# bstack lane';
export const CORE_LIMIT_LINE = `case "$PWD/" in */.claude/worktrees/?*/*) ulimit -Sc 0 ;; esac ${ENV_FILE_MARK}\n`;

export function contextText({ scripts, sharedCargoTarget = false } = {}) {
  if (typeof scripts !== 'string' || !scripts) throw new Error('context.text needs scripts: the folder bstack scripts live in');
  const folder = scripts.replace(/\\/g, '/').replace(/\/+$/, '');
  let text = fs.readFileSync(RULES, 'utf8').trim().replaceAll('{{BSTACK_SCRIPTS}}', folder);
  if (sharedCargoTarget) text += `\n\nCargo: CARGO_TARGET_DIR is shared, so cargo build, test and clippy run as an argument of the lock script, in one command: \`node "${folder}/cargo-lock.mjs" cargo test --workspace\`. Wrong: \`node "${folder}/cargo-lock.mjs"; cargo test\`, a ; or a line break between them is two commands and is stopped.`;
  return { text };
}

function repoHasCargo(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard', '--', ':(top,glob)**/Cargo.toml'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) !== '';
  } catch {
    return fs.existsSync(path.join(dir, 'Cargo.toml'));
  }
}

// A session that is resumed has the line of its earlier start, perhaps an older version of it.
function writeCoreLimit(file) {
  const written = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const kept = written.split('\n').filter(line => !line.endsWith(ENV_FILE_MARK)).join('\n');
  fs.writeFileSync(file, `${kept}${kept && !kept.endsWith('\n') ? '\n' : ''}${CORE_LIMIT_LINE}`);
}

function claudeCodeHook() {
  const root = process.env.CLAUDE_PLUGIN_ROOT || PLUGIN;
  const start = process.argv[2] === 'subagent' ? 'subagent' : 'session';
  const { text } = contextText({ scripts: path.join(root, 'scripts'), sharedCargoTarget: Boolean(process.env.CARGO_TARGET_DIR) && repoHasCargo(process.cwd()) });
  if (start === 'session' && process.env.CLAUDE_ENV_FILE) {
    try { writeCoreLimit(process.env.CLAUDE_ENV_FILE); } catch { /* the rules matter more than the core limit */ }
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: start === 'session' ? 'SessionStart' : 'SubagentStart',
      additionalContext: text,
    },
  }));
}

if (isMain(import.meta.url)) claudeCodeHook();
