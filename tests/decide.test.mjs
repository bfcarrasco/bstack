// #397: the guard's decisions are entry points that take a neutral request and return a neutral result,
// callable in-process or as a command with JSON on stdin; the Claude Code hook only translates to them.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardCheck } from '../plugins/bstack/scripts/guard.mjs';

const DECIDE = fileURLToPath(new URL('../plugins/bstack/scripts/decide.mjs', import.meta.url));
const CLAUDE_FIELDS = /tool_name|tool_input|subagent_type|hookSpecificOutput|updatedInput|run_in_background|file_path|notebook_path/;
const deps = { git: () => { throw new Error('no git'); }, gh: () => { throw new Error('no gh'); }, readFile: () => null, pending: { list: () => [], remove: () => {} } };

test('#397: guard.check allows and denies a shell command, a file write and an MCP call', () => {
  const shell = command => guardCheck({ kind: 'shell', command, dialect: 'posix', cwd: '/repo' }, deps);
  assert.equal(shell('git push origin main').decision, 'deny');
  assert.match(shell('git push origin main').reason, /Direct push to main is blocked/);
  assert.deepEqual(shell('git status'), { decision: 'allow' });
  assert.equal(guardCheck({ kind: 'shell', command: 'cmd /c git push origin main', dialect: 'powershell', cwd: 'C:\\repo' }, deps).decision, 'deny');
  assert.equal(guardCheck({ kind: 'shell', command: 'node checks.mjs', dialect: 'posix', cwd: '/repo', timeoutMs: 600000 }, deps).decision, 'deny');
  assert.deepEqual(guardCheck({ kind: 'shell', command: 'node checks.mjs', dialect: 'posix', cwd: '/repo', timeoutMs: 600000, background: true }, deps), { decision: 'allow' });
  assert.equal(guardCheck({ kind: 'write', path: path.join(os.homedir(), '.claude', 'bstack', 'pending-verdicts', 'x.json') }, deps).decision, 'deny');
  assert.deepEqual(guardCheck({ kind: 'write', path: '/repo/README.md' }, deps), { decision: 'allow' });
  assert.equal(guardCheck({ kind: 'mcp', tool: 'github.merge_pull_request', input: {} }, deps).decision, 'deny');
  assert.deepEqual(guardCheck({ kind: 'mcp', tool: 'github.get_issue', input: {} }, deps), { decision: 'allow' });
});

test('#397: guard.check denies a request it cannot read, so a wrong adapter does not switch the guard off', () => {
  for (const request of [{ kind: 'Shell', command: 'git status' }, { kind: 'shell', command: 'git status', dialect: 'pwsh' }, {}, null, []]) {
    const result = guardCheck(request, deps);
    assert.equal(result.decision, 'deny', JSON.stringify(request));
    assert.match(result.reason, /cannot read this request: kind must be shell, write or mcp/);
  }
  assert.deepEqual(guardCheck({ kind: 'shell', command: 'git status' }, deps), { decision: 'allow' });
});

function run(entry, request, env = process.env) {
  const out = spawnSync(process.execPath, [DECIDE, entry], { input: JSON.stringify(request), encoding: 'utf8', env });
  assert.equal(out.status, 0, out.stderr);
  assert.doesNotMatch(out.stdout, CLAUDE_FIELDS);
  return JSON.parse(out.stdout);
}

test('#397: each entry point runs as a command with a JSON request on stdin and prints a JSON result', () => {
  const cwd = tempFolder('bstack-decide-');
  const noGh = { ...process.env, PATH: cwd, Path: cwd };
  try {
    assert.equal(run('guard.check', { kind: 'shell', command: 'git push origin main', dialect: 'posix', cwd }).decision, 'deny');
    assert.deepEqual(run('guard.check', { kind: 'shell', command: 'git status', dialect: 'powershell', cwd }), { decision: 'allow' });
    const wait = run('guard.check', { kind: 'shell', command: 'node checks.mjs', dialect: 'posix', cwd, timeoutMs: 600000 });
    assert.equal(wait.decision, 'deny');
    assert.match(wait.reason, /Run it in the background or through node ".*bounded-run\.mjs" run/);
    const merge = run('merge.check', { pr: 5, repo: 'o/r', cwd }, noGh);
    assert.equal(merge.decision, 'deny');
    assert.match(merge.reason, /could not read the PR.*fails closed/);
    assert.deepEqual(run('judge.mayStart', { agent: 'bstack:worker', task: 'PR 5 in o/r', cwd }, noGh), { decision: 'allow' });
    assert.deepEqual(run('judge.mayStart', { agent: 'bstack:judge', task: 'no PR named', cwd }, noGh), { decision: 'allow' });
    assert.deepEqual(run('agent.plan', { agent: 'bstack:judge', task: 'no PR named', cwd }, noGh), { model: 'opus' });
    assert.deepEqual(run('agent.plan', { agent: 'bstack:worker', task: 'Build it.', model: 'haiku', cwd }, noGh), {});
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('#397: an unknown entry point or a malformed request exits non-zero with the reason on stderr', () => {
  const unknown = spawnSync(process.execPath, [DECIDE, 'nope'], { input: '{}', encoding: 'utf8' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /usage: decide\.mjs <guard\.check\|merge\.check\|judge\.mayStart\|agent\.plan\|verdict\.check\|verdict\.post\|context\.text>/);
  for (const name of ['constructor', 'toString', '__proto__']) {
    const inherited = spawnSync(process.execPath, [DECIDE, name], { input: '{}', encoding: 'utf8' });
    assert.equal(inherited.status, 1, name);
    assert.match(inherited.stderr, /usage: decide\.mjs/, name);
  }
  const malformed = spawnSync(process.execPath, [DECIDE, 'guard.check'], { input: '{', encoding: 'utf8' });
  assert.equal(malformed.status, 1);
  assert.equal(malformed.stdout, '');
});
