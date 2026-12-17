// #399: the session-start text comes from one entry point, context.text, for a given scripts folder;
// the Claude Code hook is an adapter over it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextText } from '../plugins/bstack/scripts/context.mjs';

const DECIDE = fileURLToPath(new URL('../plugins/bstack/scripts/decide.mjs', import.meta.url));
const CONTEXT = fileURLToPath(new URL('../plugins/bstack/scripts/context.mjs', import.meta.url));
const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-context-'));
const decide = input => spawnSync(process.execPath, [DECIDE, 'context.text'], { input, encoding: 'utf8' });
const hook = (start, env = {}) => {
  const { CARGO_TARGET_DIR, ...rest } = process.env;
  const out = spawnSync(process.execPath, [CONTEXT, start], { encoding: 'utf8', env: { ...rest, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache, CLAUDE_PLUGIN_ROOT: PLUGIN, ...env } });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout).hookSpecificOutput;
};

test('#399: context.text as a command prints the session-start text naming the scripts folder it was given', () => {
  const out = decide(JSON.stringify({ scripts: 'C:\\Users\\a b\\plugins\\bstack\\scripts\\', start: 'session' }));
  assert.equal(out.status, 0, out.stderr);
  const { text } = JSON.parse(out.stdout);
  assert.match(text, /^# bstack: always-on rules/);
  assert.ok(text.includes('bstack scripts live in `C:/Users/a b/plugins/bstack/scripts`;'), text.slice(0, 300));
  assert.match(text, /# Answer style/);
  assert.doesNotMatch(text, /\{\{|CLAUDE_PLUGIN_ROOT/);
});

test('#399: a subagent gets the rules without the answer style; a shared cargo target adds the lock line for that folder', () => {
  const { text } = contextText({ scripts: '/opt/bstack/scripts', start: 'subagent', sharedCargoTarget: true });
  assert.doesNotMatch(text, /# Answer style/);
  assert.ok(text.includes('`node "/opt/bstack/scripts/cargo-lock.mjs" cargo test --workspace`'));
  assert.ok(text.includes('Wrong: `node "/opt/bstack/scripts/cargo-lock.mjs"; cargo test`'));
  assert.doesNotMatch(contextText({ scripts: '/opt/bstack/scripts' }).text, /cargo-lock/);
});

test('#399: context.text refuses a request without a scripts folder or with an unknown start', () => {
  for (const input of ['{}', '{"scripts":"/x","start":"main"}', 'not json']) {
    const out = decide(input);
    assert.equal(out.status, 1, input);
    assert.match(out.stderr, /bstack decide failed: /, input);
  }
});

test('#399: the Claude Code hook prints what context.text returns for its own scripts folder', () => {
  for (const [start, event] of [['session', 'SessionStart'], ['subagent', 'SubagentStart']]) {
    const out = hook(start, { CARGO_TARGET_DIR: '/shared' });
    assert.equal(out.hookEventName, event);
    assert.equal(out.additionalContext, contextText({ scripts: path.join(PLUGIN, 'scripts'), start, sharedCargoTarget: true }).text);
  }
  assert.equal(hook('session').additionalContext, contextText({ scripts: path.join(PLUGIN, 'scripts') }).text);
});

test('#602: the main session and a subagent both start with the line on batched reads', () => {
  for (const start of ['session', 'subagent']) {
    assert.match(hook(start).additionalContext, /^- Independent reads and commands go in one request; read files whole, not in slices\.$/m, start);
  }
});
