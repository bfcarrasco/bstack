// #525: a merge through T3 Code's pull_request_merge tool meets exactly the gate gh pr merge meets, and
// every other MCP merge tool stays refused.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decide } from '../plugins/bstack/scripts/guard.mjs';
import { mergeLock } from '../plugins/bstack/scripts/lib/merge-lock.mjs';
import { commentBody, statusArgs } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, isAccountRead, statusLines, statusOf } from './github-statuses.mjs';

const TOOL = 'mcp__t3-code__pull_request_merge';
const HEAD = '2'.repeat(40);
const OTHER = '3'.repeat(40);
const CALL = 'toolu_01';
const SESSION = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const { hooks: HOOKS } = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8'));
const GREEN = { __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' };
const DIFF = ['diff --git a/src/assets.rs b/src/assets.rs', 'index 1111111..2222222 100644', '--- a/src/assets.rs', '+++ b/src/assets.rs',
  '@@ -10,3 +10,4 @@', ' a', ' b', '+x = 1', ' c'].join('\n') + '\n';

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = tempFolder('bstack-t3-merge-'); tempDirs.push(dir); return dir; };

// GitHub for repo o/r, where PRs 5 and 7 have the same head: judged PASS, green and fresh unless told otherwise.
function github({ state = 'OPEN', checks = [GREEN], behind = 0, results = ['PASS'], by = '', dir = tempDir() } = {}) {
  const url = n => `https://github.com/o/r/pull/${n}`;
  const statuses = n => results.map((result, i) => {
    const on = i === results.length - 1 ? HEAD : String(4 + i).repeat(40);
    const status = statusOf({ body: commentBody('judge', { result, blocking: result === 'FAIL' ? 1 : 0, tier: 1 }, on, 'report'), createdAt: `2026-12-10T1${i}:00:00Z` }, url(n));
    return { ...status, description: status.description + by };
  });
  return {
    mergeLock: mergeLock(dir),
    host: { platform: 'linux', env: {}, tmpdir: () => os.tmpdir() },
    git: () => { throw new Error('no git'); },
    pending: { list: () => [], remove: () => {} },
    readFile: () => null,
    postComment: () => {},
    postStatus: () => {},
    gh: (_cwd, args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        const n = Number(/(\d+)$/.exec(args[2])[1]);
        return JSON.stringify({ number: n, url: url(n), headRefOid: HEAD, baseRefName: 'main', state, statusCheckRollup: checks, comments: [] });
      }
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      if (isAccountRead(args)) return ACCOUNT;
      if (args[0] === 'api' && args[1] === 'graphql') return statusLines(statuses(args.find(a => a.startsWith('number=')).slice(7)));
      const endpoint = args.find(a => String(a).startsWith('repos/')) ?? '';
      if (endpoint === 'repos/o/r') return 'o/r';
      if (/\/compare\/main\.\.\.[0-9a-f]{40}$/.test(endpoint)) return args.includes('--jq') ? `${behind}\t${'f'.repeat(40)}\n` : DIFF;
      throw new Error(`gh: Not Found (HTTP 404): ${args.join(' ')}`);
    },
  };
}

const input = (changes = {}) => ({ number: 5, repository: 'o/r', method: 'squash', expectedHeadSha: HEAD, ...changes });
const viaTool = (deps, changes, tool = TOOL) => decide({ tool_name: tool, tool_input: input(changes), cwd: '/repo', session_id: SESSION, tool_use_id: CALL }, deps);
const viaShell = (deps, n = 5) => decide({ tool_name: 'Bash', tool_input: { command: `gh pr merge ${n} -R o/r --squash --delete-branch` }, cwd: '/repo', session_id: SESSION, tool_use_id: 'toolu_02' }, deps);

const author = statusArgs('https://github.com/o/r/pull/5', HEAD, 'judge', { result: 'PASS', blocking: 0, tier: 1 }, null, null, '', null, { session: SESSION })
  .map(a => / by=\S+/.exec(a)?.[0]).find(Boolean);

test('#525: the merge tool gets the answer gh pr merge gets on the same PR', () => {
  const otherMerge = () => {
    const deps = github();
    assert.ok(deps.mergeLock.take('o/r', { pr: 'https://github.com/o/r/pull/7', head: OTHER }, () => false).held);
    return deps;
  };
  for (const [what, world, expected] of [
    ['ready', () => github(), null],
    ['already merged', () => github({ state: 'MERGED' }), null],
    ['no verdict', () => github({ results: [] }), /no verdict for head 2222222/],
    ['a FAIL verdict', () => github({ results: ['FAIL'] }), /is FAIL/],
    ['its own verdict', () => github({ by: author }), /the session asking to merge/],
    ['red checks', () => github({ checks: [{ ...GREEN, conclusion: 'FAILURE' }] }), /CI is not green/],
    ['no checks', () => github({ checks: [] }), /CI is not green/],
    ['a stale base', () => github({ behind: 2 }), /lacks 2 commits of main/],
    ['three blocking rounds', () => github({ results: ['FAIL', 'FAIL', 'FAIL'] }), /^3 rounds found blocking findings/],
    ['another merge running', otherMerge, /holds the merge lock/],
  ]) {
    const answer = viaTool(world());
    assert.equal(answer, viaShell(world()), what);
    if (expected) assert.match(answer, expected, what);
    else assert.equal(answer, null, what);
  }
});

test('#525: an input the gate cannot vouch for is refused with what to send instead', () => {
  const FORM = /Call pull_request_merge with number, repository: "owner\/repo", method: "squash" and expectedHeadSha/;
  for (const [changes, why] of [
    [{ auto: true }, /Leave auto out/],
    [{ stack: true }, /Leave stack out/],
    ...[{ url: 'https://github.com/o/r/pull/7' }, { url: '' }, { host: 'gitlab.com' }, { host: ['github.com'] }].map(changes => [changes, /^url, and a host other than github\.com, are blocked/]),
    ...['merge', 'rebase', 'fast-forward', 'Squash', undefined].map(method => [{ method }, /send method: "squash"/]),
    ...[undefined, 0, -5, 5.5, '5', 'main', 'https://github.com/o/r/pull/7', [5]].map(number => [{ number }, /^number is missing or no PR number/]),
    ...[undefined, '', 'r', 'o/r/x', 'https://github.com/o/r', '$REPO', 'o/r\n', ['o/r']].map(repository => [{ repository }, /^repository is missing or not owner\/repo/]),
    ...[undefined, '', HEAD.slice(0, 7), 'main', [HEAD]].map(expectedHeadSha => [{ expectedHeadSha }, /^expectedHeadSha is missing or no full commit SHA/]),
  ]) {
    const deps = { ...github(), gh: () => { throw new Error('the gate reads nothing for an input it refuses'); } };
    const reason = viaTool(deps, changes);
    assert.match(reason ?? '', why, JSON.stringify(changes));
    assert.match(reason, FORM);
  }
  assert.equal(viaTool(github(), { auto: false, stack: false, host: 'github.com' }), null);
});

test('#525: an expectedHeadSha that is not the head the gate read is refused with the head, on a closed PR too', () => {
  for (const state of ['OPEN', 'MERGED']) {
    const deps = github({ state });
    assert.match(viaTool(deps, { expectedHeadSha: OTHER }), new RegExp(`is ${HEAD}, not the expected ${OTHER}.*send expectedHeadSha: "${HEAD}"`));
    assert.equal(viaShell(deps, 7), null, 'the refused call holds no lock');
  }
});

const hooksFor = (event, tool) => HOOKS[event].filter(group => new RegExp(group.matcher).test(tool)).flatMap(group => group.hooks);

test('#525: the merge lock is freed when the tool call ends, merged or failed', () => {
  for (const payload of [
    { hook_event_name: 'PostToolUse', tool_response: [{ type: 'text', text: '{"merged":true}' }] },
    { hook_event_name: 'PostToolUse', tool_response: '{"merged":true}' },
    { hook_event_name: 'PostToolUseFailure', error: 'the head moved', is_interrupt: false },
  ]) {
    const home = tempDir();
    const deps = github({ dir: path.join(home, '.claude', 'bstack', 'merge-locks') });
    assert.equal(viaTool(deps), null);
    assert.match(viaShell(deps, 7), /holds the merge lock/, 'another PR waits while the call runs');
    const hooks = hooksFor(payload.hook_event_name, TOOL);
    assert.equal(hooks.length, 1, payload.hook_event_name);
    const args = hooks[0].args.map(a => a.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN));
    const run = spawnSync(process.execPath, args, { input: JSON.stringify({ tool_name: TOOL, tool_use_id: CALL, ...payload }), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(viaShell(deps, 7), null, payload.hook_event_name);
  }
});

test('#525: one hook guards the merge tool, with the time the shell gate has, and it blocks when it fails', () => {
  const [shell] = hooksFor('PreToolUse', 'Bash');
  const guards = hooksFor('PreToolUse', TOOL);
  assert.deepEqual(guards, [shell]);
  assert.equal(shell.onFailure, 'block');
});

test('#525: every other MCP merge tool is still refused, whatever its input', () => {
  for (const tool of ['mcp__github__merge_pull_request', 'mcp__t3-code2__pull_request_merge', 'mcp__other__pull_request_merge', 'mcp__t3-code__pull_request_merge_all', 'mcp__T3-code__pull_request_merge']) {
    assert.match(viaTool(github(), {}, tool) ?? '', /Merging through an MCP tool skips the bstack gate/, tool);
  }
});
