// #311: a plugin root reached through a symlink (or a Windows junction) still runs the hook scripts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from '../plugins/bstack/scripts/lib/is-main.mjs';

const SCRIPTS = fileURLToPath(new URL('../plugins/bstack/scripts', import.meta.url));
const SHA = 'c'.repeat(40);
const PR7 = 'https://github.com/o/r/pull/7';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-symlinked-root-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function linkedScripts() {
  const link = path.join(dir, 'linked-scripts');
  try {
    fs.symlinkSync(SCRIPTS, link, 'junction');
  } catch (e) {
    return { skip: `this machine cannot make a directory link (${e.code ?? e.message})` };
  }
  return { link };
}
const { link, skip } = linkedScripts();

// gh is node itself under that name, so the same fake works on Windows, where a gh.cmd is not found
// without a shell. `gh pr ...` and `gh api ...` then run the files pr and api in the hook's cwd.
function fakeGh() {
  const bin = path.join(dir, 'bin');
  const work = path.join(dir, 'work');
  const log = path.join(dir, 'gh.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(work);
  const gh = path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh');
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, gh);
  else fs.symlinkSync(process.execPath, gh);
  const record = cmd => `require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(cmd)} + ' ' + process.argv.slice(2).join(' ') + '\\n');\n`;
  const view = JSON.stringify({ number: 7, url: PR7, headRefOid: SHA, baseRefName: 'main', comments: [] });
  fs.writeFileSync(path.join(work, 'pr'), `${record('pr')}if (process.argv[2] === 'view') process.stdout.write(${JSON.stringify(view)});\n`);
  fs.writeFileSync(path.join(work, 'api'), record('api'));
  return { bin, work, log };
}

function judgeSession() {
  const main = path.join(dir, 'sess.jsonl');
  fs.writeFileSync(main, '');
  const agent = path.join(dir, 'sess', 'subagents', 'agent-a1.jsonl');
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  const report = `Works.\n\n\`\`\`json bstack-findings\n[]\n\`\`\`\n${['bstack', 'judge'].join('-')}: PASS pr=7 sha=${SHA}`;
  const entries = [
    { type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'SubagentHandback', input: { message: report } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '{"success":true}' }] }] } },
  ];
  fs.writeFileSync(agent, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  return agent;
}

test('#311: guard.mjs started through a linked scripts folder refuses a plain force-push to main', { skip }, () => {
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, cwd: dir });
  const run = spawnSync(process.execPath, [path.join(link, 'guard.mjs')], { input, encoding: 'utf8' });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /force-push/);
});

test('#311: verdict.mjs started through a linked scripts folder posts the judge verdict with gh', { skip }, () => {
  const { bin, work, log } = fakeGh();
  const input = JSON.stringify({ hook_event_name: 'SubagentStop', agent_type: 'bstack:judge', cwd: work, stop_hook_active: false, agent_transcript_path: judgeSession() });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: dir, USERPROFILE: dir };
  const run = spawnSync(process.execPath, [path.join(link, 'verdict.mjs')], { input, cwd: work, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(JSON.parse(run.stdout || 'null'), { systemMessage: `bstack: verdict posted on ${PR7}` }, run.stderr);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^pr view 7/m);
  assert.match(calls, /^api repos\/o\/r\/statuses\//m);
});

test('#311: isMain is false without a started script or when the started path does not exist', () => {
  const guard = new URL('../plugins/bstack/scripts/guard.mjs', import.meta.url);
  assert.equal(isMain(guard.href, undefined), false);
  assert.equal(isMain(guard.href, path.join(dir, 'missing.mjs')), false);
  assert.equal(isMain(guard.href, fileURLToPath(guard)), true);
});
