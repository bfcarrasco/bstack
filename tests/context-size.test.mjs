// #948: the orchestrator reads the size of its own context from its transcript and hands over once it is large.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempFolder } from './temp.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'bstack', 'scripts', 'context-size.mjs');
const answer = (read, more = {}) => ({ type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 3000, cache_read_input_tokens: read, output_tokens: 1000 } }, ...more });

function run(entries, session = 'abc') {
  const config = tempFolder();
  const project = path.join(config, 'projects', '-some-folder');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(config, 'projects', '-another-folder'));
  fs.writeFileSync(path.join(project, 'abc.jsonl'), entries.map(e => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n'));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: session };
  return spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
}
const read = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

test('the newest answer counts: what it read from the cache, wrote to it, was given and wrote', () => {
  assert.deepEqual(read([answer(200_000), answer(40_000)]), { tokens: 44_002, next: 'go on' });
});

test('it says hand over from 150,000 tokens', () => {
  assert.deepEqual(read([answer(145_997)]), { tokens: 149_999, next: 'go on' });
  assert.deepEqual(read([answer(145_998)]), { tokens: 150_000, next: 'hand over' });
});

test('a subagent, an answer without tokens, a user message and a half-written line do not count', () => {
  const empty = { type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } };
  const lines = [answer(160_000), answer(10_000, { isSidechain: true }), empty, { type: 'user', message: { content: 'hi' } }, '{"type":"assis'];
  assert.deepEqual(read(lines), { tokens: 164_002, next: 'hand over' });
});

test('no transcript, or none with an answer, is an error and never a size', () => {
  for (const r of [run([answer(1)], 'other'), run([answer(1)], ''), run([{ type: 'user' }])]) {
    assert.deepEqual([r.status, r.stdout], [1, '']);
    assert.match(r.stderr, /no transcript with an answer/);
  }
});
