#!/usr/bin/env node
// The always-on rules (and, for the main session, the answer style) every session and subagent starts
// with, so they hold without anyone remembering to load a skill. One source: rules/*.md.
// Run directly, this is Claude Code's SessionStart and SubagentStart hook: node context.mjs <session|subagent>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { startPrune } from './lib/prune-lanes.mjs';

const RULES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'rules');
const readRule = name => fs.readFileSync(path.join(RULES, name), 'utf8').trim();

export function contextText({ scripts, start = 'session', sharedCargoTarget = false } = {}) {
  if (typeof scripts !== 'string' || !scripts) throw new Error('context.text needs scripts: the folder bstack scripts live in');
  if (!['session', 'subagent'].includes(start)) throw new Error(`context.text: start must be session or subagent, not ${JSON.stringify(start)}`);
  const folder = scripts.replace(/\\/g, '/').replace(/\/+$/, '');
  let text = readRule('core.md').replaceAll('{{BSTACK_SCRIPTS}}', folder);
  if (sharedCargoTarget) text += `\n\nCargo: CARGO_TARGET_DIR is shared, so cargo build, test and clippy run as an argument of the lock script, in one command: \`node "${folder}/cargo-lock.mjs" cargo test --workspace\`. Wrong: \`node "${folder}/cargo-lock.mjs"; cargo test\`, a ; or a line break between them is two commands and is stopped.`;
  if (start === 'session') text += `\n\n${readRule('style.md')}`;
  return { text };
}

function repoHasCargo(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard', '--', ':(top,glob)**/Cargo.toml'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) !== '';
  } catch {
    return fs.existsSync(path.join(dir, 'Cargo.toml'));
  }
}

function claudeCodeHook() {
  const root = process.env.CLAUDE_PLUGIN_ROOT || path.dirname(RULES);
  const start = process.argv[2] === 'subagent' ? 'subagent' : 'session';
  const { text } = contextText({ scripts: path.join(root, 'scripts'), start, sharedCargoTarget: Boolean(process.env.CARGO_TARGET_DIR) && repoHasCargo(process.cwd()) });
  if (start === 'session') {
    try { startPrune(); } catch { /* pruning old lanes waits for the next session */ }
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: start === 'session' ? 'SessionStart' : 'SubagentStart',
      additionalContext: text,
    },
  }));
}

if (isMain(import.meta.url)) claudeCodeHook();
