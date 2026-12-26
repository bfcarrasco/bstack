#!/usr/bin/env node
// Usage: node tools/hooks-smoke.mjs
// The session hook prints its context as valid JSON, and the guard stops a push to main, gh pr merge and
// every PowerShell call but lets git status through.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const script = name => path.join(pluginRoot, 'scripts', name);
const run = (name, args, input) => spawnSync(process.execPath, [script(name), ...args], {
  input, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginRoot },
});
const guardInput = (tool, command) => JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: '.' });

const refusedFor = (result, why) => result.status === 2 && why.test(result.stderr);

function sessionContextLength() {
  try {
    return JSON.parse(run('context.mjs', ['session']).stdout).hookSpecificOutput.additionalContext.length;
  } catch {
    return 0;
  }
}

const expectations = [
  ['context.mjs session prints more than 500 characters of context as JSON', () => sessionContextLength() > 500],
  ['the guard stops git push origin main with exit 2', () => run('guard.mjs', [], guardInput('Bash', 'git push origin main')).status === 2],
  ['the guard lets git status through with exit 0', () => run('guard.mjs', [], guardInput('Bash', 'git status')).status === 0],
  ['the guard refuses a PowerShell call and names the Bash tool', () => refusedFor(run('guard.mjs', [], guardInput('PowerShell', 'git status')), /Bash tool/)],
  ['the guard stops gh pr merge and names land', () => refusedFor(run('guard.mjs', [], guardInput('Bash', 'cd . && gh pr merge 5 -R o/r --squash')), /Only land merges a PR/)],
];

let failed = 0;
for (const [name, holds] of expectations) {
  const ok = holds();
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAILED'}: ${name}`);
}
process.exit(failed ? 1 : 0);
