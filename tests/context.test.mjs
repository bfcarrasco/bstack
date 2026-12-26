// #399: the session-start text comes from one function, contextText, for a given scripts folder;
// the Claude Code hook is an adapter over it.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextText } from '../plugins/bstack/scripts/context.mjs';

const CONTEXT = fileURLToPath(new URL('../plugins/bstack/scripts/context.mjs', import.meta.url));
const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const cache = tempFolder('bstack-context-');
const hook = (start, env = {}, cwd = cache) => {
  const { CARGO_TARGET_DIR, ...rest } = process.env;
  const out = spawnSync(process.execPath, [CONTEXT, start], { cwd, encoding: 'utf8', env: { ...rest, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache, CLAUDE_PLUGIN_ROOT: PLUGIN, ...env } });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout).hookSpecificOutput;
};

test('#399: contextText gives the session-start text naming the scripts folder it was given', () => {
  const { text } = contextText({ scripts: 'C:\\Users\\a b\\plugins\\bstack\\scripts\\', start: 'session' });
  assert.match(text, /^# bstack: always-on rules/);
  assert.ok(text.includes('bstack scripts live in `C:/Users/a b/plugins/bstack/scripts`;'), text.slice(0, 300));
  assert.match(text, /# Answer style/);
  assert.doesNotMatch(text, /\{\{|CLAUDE_PLUGIN_ROOT/);
});

test('#399: a subagent gets the rules without the answer style; a shared cargo target adds the lock line for that folder', () => {
  const { text } = contextText({ scripts: '/opt/bstack/scripts', start: 'subagent', sharedCargoTarget: true });
  assert.match(text, /^# bstack: always-on rules/);
  assert.doesNotMatch(text, /# Answer style/);
  assert.ok(text.includes('`node "/opt/bstack/scripts/cargo-lock.mjs" cargo test --workspace`'));
  assert.ok(text.includes('Wrong: `node "/opt/bstack/scripts/cargo-lock.mjs"; cargo test`'));
  assert.doesNotMatch(contextText({ scripts: '/opt/bstack/scripts' }).text, /cargo-lock/);
});

test('#399: contextText refuses a request without a scripts folder or with an unknown start', () => {
  assert.throws(() => contextText({}), /needs scripts/);
  assert.throws(() => contextText({ scripts: '/x', start: 'main' }), /start must be session or subagent, not "main"/);
});

test('#399 #904: the Claude Code hook prints what contextText returns for its own scripts folder, with the cargo text only in a repo that has a Cargo.toml', () => {
  const [rust, other] = ['rust', 'other'].map(name => {
    const dir = path.join(cache, name);
    fs.mkdirSync(path.join(dir, 'src-tauri'), { recursive: true });
    spawnSync('git', ['init', '-q', dir]);
    return dir;
  });
  fs.writeFileSync(path.join(rust, 'src-tauri', 'Cargo.toml'), '');
  const shared = { CARGO_TARGET_DIR: '/shared' };
  for (const [start, event] of [['session', 'SessionStart'], ['subagent', 'SubagentStart']]) {
    const expected = sharedCargoTarget => contextText({ scripts: path.join(PLUGIN, 'scripts'), start, sharedCargoTarget }).text;
    assert.equal(hook(start, shared, rust).hookEventName, event);
    for (const cwd of [rust, path.join(rust, 'src-tauri')]) assert.equal(hook(start, shared, cwd).additionalContext, expected(true));
    for (const cwd of [other, cache]) assert.equal(hook(start, shared, cwd).additionalContext, expected(false));
    assert.equal(hook(start, {}, rust).additionalContext, expected(false));
  }
});
