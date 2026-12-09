#!/usr/bin/env node
// SessionStart and SubagentStart hook: injects the always-on rules (and, for the main session, the
// answer style) so they hold without anyone remembering to load a skill. One source: rules/*.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_WAIT_MS } from './lib/cache.mjs';
import { startPrune } from './lib/prune-lanes.mjs';

const root = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] === 'subagent' ? 'subagent' : 'session';
const read = name => fs.readFileSync(path.join(root, 'rules', name), 'utf8').trim();

let text = read('core.md').replaceAll('{{PLUGIN_ROOT}}', root.replace(/\\/g, '/'));
if (process.env.CARGO_TARGET_DIR) text += `\n\nCargo: CARGO_TARGET_DIR is shared, so put \`node "${root.replace(/\\/g, '/')}/scripts/cargo-lock.mjs"\` right before every cargo build, test and clippy, with run_in_background or a timeout of at most ${MAX_WAIT_MS} ms.`;
if (mode === 'session') text += `\n\n${read('style.md')}`;
if (mode === 'session') {
  try { startPrune(); } catch { /* pruning old lanes waits for the next session */ }
}

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: mode === 'session' ? 'SessionStart' : 'SubagentStart',
    additionalContext: text,
  },
}));
