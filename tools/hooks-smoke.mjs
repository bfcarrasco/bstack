#!/usr/bin/env node
// Usage: node tools/hooks-smoke.mjs
// The session hook prints its context as valid JSON, and the guard stops a push to main, a merge without a verdict and
// every PowerShell call but lets git status through. gh is a stand-in: a copy of node that runs the file named by its first word.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const script = name => path.join(pluginRoot, 'scripts', name);
const run = (name, args, input) => spawnSync(process.execPath, [script(name), ...args], {
  input, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginRoot },
});
const guardInput = (tool, command) => JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: '.' });

const HEAD = 'a'.repeat(40);
const PR = { number: 5, url: 'https://github.com/o/r/pull/5', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', comments: [], labels: [], statusCheckRollup: [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
const DIFF = 'diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n+x = 1\n';
const GH = {
  pr: `process.stdout.write(process.argv[2] === 'diff' ? ${JSON.stringify(DIFF)} : ${JSON.stringify(JSON.stringify(PR))});`,
  api: `const asked = process.argv.join(' ');
if (asked.includes('/contents/')) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
process.stdout.write(asked.includes('/compare/') ? '{"ahead":0,"paths":[]}' : asked.includes('graphql') ? '' : asked.includes('user') ? 'poster' : 'o/r');`,
};

function mergeWithoutVerdict() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-smoke-'));
  try {
    fs.copyFileSync(process.execPath, path.join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh'));
    for (const [name, source] of Object.entries(GH)) fs.writeFileSync(path.join(dir, name), source);
    const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH');
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, [pathKey]: `${dir}${path.delimiter}${process.env[pathKey]}` };
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cd . && gh pr merge 5 -R o/r --squash' }, cwd: dir });
    return spawnSync(process.execPath, [script('guard.mjs')], { input, encoding: 'utf8', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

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
  ['the guard stops gh pr merge of a green PR without a verdict', () => refusedFor(mergeWithoutVerdict(), /no verdict for head aaaaaaa/)],
];

let failed = 0;
for (const [name, holds] of expectations) {
  const ok = holds();
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAILED'}: ${name}`);
}
process.exit(failed ? 1 : 0);
