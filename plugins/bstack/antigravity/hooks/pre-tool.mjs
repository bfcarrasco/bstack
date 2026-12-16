#!/usr/bin/env node
// Antigravity's PreToolUse hook in the built plugin: asks guard.check about the command line of a
// run_command call and answers { decision: 'allow' } or { decision: 'deny', reason }. Every other tool
// is allowed, so a subagent prompt or a message that only mentions a denied command passes.
// run_command runs in PowerShell on Windows and in a POSIX shell elsewhere.
// Always exits 0 with valid JSON: on any failure it allows, as Antigravity does for a failing hook.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ALLOW = { decision: 'allow' };
const SHELL_TOOL = 'run_command';

export async function preTool(input, deps, platform = process.platform) {
  const call = input?.toolCall;
  const command = call?.args?.CommandLine;
  if (call?.name !== SHELL_TOOL || typeof command !== 'string') return ALLOW;
  const { guardCheck, realDeps } = await import('../scripts/guard.mjs');
  const cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
  const session = typeof input.conversationId === 'string' ? input.conversationId : undefined;
  return guardCheck({ kind: 'shell', command, dialect: platform === 'win32' ? 'powershell' : 'posix', cwd, timeoutMs: call.args.WaitMsBeforeAsync, session, provider: 'antigravity' }, deps ?? realDeps);
}

const realPath = p => {
  try { return fs.realpathSync(p); } catch { return null; }
};
const started = realPath(process.argv[1] ?? '');

function readInput() {
  try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return null; }
}

if (started !== null && started === realPath(fileURLToPath(import.meta.url))) {
  preTool(readInput())
    .then(out => process.stdout.write(JSON.stringify(out?.decision === 'deny' ? { decision: 'deny', reason: String(out.reason) } : ALLOW)))
    .catch(e => { process.stderr.write(`bstack pre-tool failed: ${e.message ?? e}\n`); process.stdout.write(JSON.stringify(ALLOW)); });
}
