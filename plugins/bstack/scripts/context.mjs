#!/usr/bin/env node
// SessionStart and SubagentStart hook: injects the always-on rules (and, for the main session, the
// answer style) so they hold without anyone remembering to load a skill. One source: rules/*.md.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] === 'subagent' ? 'subagent' : 'session';
const read = name => fs.readFileSync(path.join(root, 'rules', name), 'utf8').trim();

let text = read('core.md').replaceAll('{{PLUGIN_ROOT}}', root.replace(/\\/g, '/'));
if (mode === 'session') text += `\n\n${read('style.md')}`;
if (mode === 'session') {
  try {
    spawn(process.execPath, [path.join(root, 'scripts', 'lane-env.mjs'), '--prune'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* pruning old lanes waits for the next session */ }
}

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: mode === 'session' ? 'SessionStart' : 'SubagentStart',
    additionalContext: text,
  },
}));
