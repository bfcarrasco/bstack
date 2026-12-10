#!/usr/bin/env node
// Antigravity's SessionStart hook in the built plugin: injects context.text for this plugin's own
// scripts folder. A subagent's conversation has a rootConversationId other than its own id.
// Always exits 0: a failing session-start hook must not stop the session.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readInput() {
  try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return {}; }
}

async function main() {
  const input = readInput();
  const isSubagent = Boolean(input?.conversationId && input?.rootConversationId && input.conversationId !== input.rootConversationId);
  const { contextText } = await import('../scripts/context.mjs');
  const { text } = contextText({ scripts: path.join(ROOT, 'scripts'), start: isSubagent ? 'subagent' : 'session', sharedCargoTarget: Boolean(process.env.CARGO_TARGET_DIR) });
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

main()
  .then(out => process.stdout.write(JSON.stringify(out)))
  .catch(e => { process.stderr.write(`bstack session-start failed: ${e.message ?? e}\n`); process.stdout.write('{}'); });
