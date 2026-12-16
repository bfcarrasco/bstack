// #401: the Antigravity plugin's pre-tool hook asks guard.check about the command line of run_command
// calls only, with the reason text the Claude Code hook gives, and always exits 0 with valid JSON.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { build } from '../plugins/bstack/scripts/antigravity-plugin.mjs';
import { freshBase, isStatusRead, resultStatuses } from './github-statuses.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack antigravity pre-tool '));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const PLUGIN = path.join(temp, 'plugin');
build(PLUGIN, fileURLToPath(new URL('../plugins/bstack', import.meta.url)));
const builtModule = rel => import(pathToFileURL(path.join(PLUGIN, rel)).href);
const { preTool } = await builtModule('hooks/pre-tool.mjs');
// The Claude Code hook of the same copy, so a reason naming a scripts path names the same one.
const { decide } = await builtModule('scripts/guard.mjs');

const SHA = 'a'.repeat(40);
const PR = 'https://github.com/o/r/pull/5';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const RED = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'FAILURE' }];
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const PASS = { body: commentBody('verdict', 'PASS', SHA, 'report'), createdAt: '2026-11-22T10:00:00Z' };
const NOT_FOUND = () => { throw new Error('gh: Not Found (HTTP 404)'); };

const github = ({ checks = GREEN, comments = [] } = {}) => freshBase({
  git: (_cwd, args) => { if (args.join(' ') === 'rev-parse --abbrev-ref HEAD') return 'feat/x'; throw new Error('no upstream'); },
  gh: (_cwd, args) => {
    if (args[1] === 'view') return JSON.stringify({ number: 5, url: PR, headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: checks, comments });
    if (isStatusRead(args)) return resultStatuses(comments, PR);
    if (args[1] === 'diff') return CODE_DIFF;
    if (args[0] === 'api' && /^repos\/o\/r$/.test(args.at(-1))) return 'o/r';
    if (args[0] === 'api') return NOT_FOUND();
    throw new Error(`unexpected gh ${args.join(' ')}`);
  },
  readFile: () => null,
  pending: { list: () => [], remove: () => {} },
});

const DIALECTS = { linux: ['Bash', '/repo'], win32: ['PowerShell', 'C:\\repo'] };
const WINDOWS_HOST = { platform: 'win32', env: {}, tmpdir: () => 'C:\\Temp' };
const onPlatform = (platform, deps) => (platform === 'win32' ? { ...deps, host: WINDOWS_HOST } : deps);
const runCommand = (CommandLine, cwd) => ({ hookEventName: 'PreToolUse', cwd, conversationId: 'c', rootConversationId: 'c', toolCall: { name: 'run_command', id: 'call_1', args: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: 'run' } } });
const claudeReason = (platform, command, deps) => {
  const [tool, cwd] = DIALECTS[platform];
  return decide({ tool_name: tool, tool_input: { command }, cwd }, onPlatform(platform, deps));
};
const antigravity = (platform, command, deps) => preTool(runCommand(command, DIALECTS[platform][1]), onPlatform(platform, deps), platform);

const DENIED = [
  ['merge without green checks', 'gh pr merge 5 --squash --delete-branch', () => github({ checks: RED, comments: [PASS] })],
  ['non-squash merge', 'gh pr merge 5 --merge', () => github({ comments: [PASS] })],
  ['direct push to main', 'git push origin main', () => github()],
];
const WRAPPERS = [['bare', c => c], ['cmd /c', c => `cmd /c "${c}"`], ['cmd /s /c', c => `cmd /s /c "${c}"`], ['powershell -Command', c => `powershell -NoProfile -Command "${c}"`], ['pwsh -c', c => `pwsh -c "${c}"`]];

for (const platform of Object.keys(DIALECTS)) {
  test(`#401: on ${platform}, the guard's deny cases are denied with the Claude Code hook's reason, bare and wrapped`, async () => {
    for (const [name, command, deps] of DENIED) {
      const reason = claudeReason(platform, command, deps());
      assert.ok(reason, `${name}: the Claude Code hook allows ${command}`);
      for (const [wrapper, wrap] of WRAPPERS) {
        assert.deepEqual(await antigravity(platform, wrap(command), deps()), { decision: 'deny', reason }, `${name}, ${wrapper}`);
      }
    }
  });

  test(`#401: on ${platform}, a squash merge with green checks and a verdict for the head is allowed`, async () => {
    assert.deepEqual(await antigravity(platform, 'gh pr merge 5 --squash --delete-branch', github({ comments: [PASS] })), { decision: 'allow' });
    assert.deepEqual(await antigravity(platform, 'git status', github()), { decision: 'allow' });
  });

  test(`#417: on ${platform}, a merge without a verdict names the judge each agent has`, async () => {
    const command = 'gh pr merge 5 --squash --delete-branch';
    const noVerdict = 'Tier 1: no verdict for head aaaaaaa.';
    assert.equal(claudeReason(platform, command, github()), `${noVerdict} Run the bstack:judge agent on ${PR}; its hook posts the verdict.`);
    const reason = `${noVerdict} Use the judge skill in a fresh session given only PR 5 in o/r; it posts the verdict with verdict.mjs post <report-file>.`;
    for (const [wrapper, wrap] of WRAPPERS) {
      assert.deepEqual(await antigravity(platform, wrap(command), github()), { decision: 'deny', reason }, wrapper);
    }
  });
}

const offline = { git: () => { throw new Error('no git'); }, gh: () => { throw new Error('no gh'); }, readFile: () => null, pending: { list: () => [], remove: () => {} } };

test('#401: a tool call that is not a shell command is allowed, even when its text names a denied command', async () => {
  const mention = 'Run git push origin main, then gh pr merge 5 --merge';
  for (const toolCall of [
    { name: 'invoke_subagent', args: { Prompt: mention } },
    { name: 'send_message', args: { Message: mention, Recipient: 'c' } },
    { name: 'read_file', args: { Path: '/repo/git push origin main' } },
    { name: 'write_to_file', args: { TargetFile: '/repo/x.sh', CodeContent: mention } },
  ]) {
    assert.deepEqual(await preTool({ hookEventName: 'PreToolUse', lastUserInput: mention, toolCall }, offline), { decision: 'allow' }, toolCall.name);
  }
});

const hook = (input, plugin = PLUGIN) => spawnSync(process.execPath, ['./hooks/pre-tool.mjs'], { cwd: plugin, input, encoding: 'utf8' });
const answer = res => {
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
};

test('#401: run as Antigravity runs it, from the plugin folder, the hook denies a push to main with the guard\'s reason', () => {
  const res = answer(hook(JSON.stringify(runCommand('cmd /c "git push origin main"', temp))));
  assert.equal(res.decision, 'deny');
  assert.match(res.reason, /^Direct push to main is blocked/);
  assert.deepEqual(answer(hook(JSON.stringify(runCommand('echo hello', temp)))), { decision: 'allow' });
});

test('#401: empty, malformed or unknown input exits 0 and allows', () => {
  for (const input of ['', 'not json', '{', 'null', '[1,2]', '42', '{}', '{"toolCall":null}', '{"toolCall":{"name":"run_command"}}', '{"toolCall":{"name":"run_command","args":{"CommandLine":7}}}', '{"toolCall":{"name":"mystery","args":{"CommandLine":"git push origin main"}}}']) {
    assert.deepEqual(answer(hook(input)), { decision: 'allow' }, JSON.stringify(input));
  }
});

test('#401: a broken install still exits 0 and allows', () => {
  const broken = path.join(temp, 'broken');
  build(broken, fileURLToPath(new URL('../plugins/bstack', import.meta.url)));
  fs.rmSync(path.join(broken, 'scripts'), { recursive: true });
  const res = hook(JSON.stringify(runCommand('git push origin main', temp)), broken);
  assert.deepEqual(answer(res), { decision: 'allow' });
  assert.match(res.stderr, /bstack pre-tool failed/);
});
