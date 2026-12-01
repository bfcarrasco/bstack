import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { laneCommand } from '../plugins/bstack/scripts/lane-env.mjs';

const HOOK = fileURLToPath(new URL('../plugins/bstack/scripts/lane-env.mjs', import.meta.url));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-lane-env-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 }));

const LANE = '/repo/.claude/worktrees/lane-a';
const bash = (command, cwd) => laneCommand({ tool_name: 'Bash', tool_input: { command }, cwd });
const pwsh = (command, cwd) => laneCommand({ tool_name: 'PowerShell', tool_input: { command }, cwd });

test('a Bash call inside a worktree builds, writes temp files and keeps no core dumps inside that worktree', () => {
  const want = "export CARGO_TARGET_DIR='/repo/.claude/worktrees/lane-a/target'; "
    + "export TMPDIR='/repo/.claude/worktrees/lane-a/.tmp'; ulimit -c 0; cargo test";
  assert.equal(bash('cargo test', LANE), want);
  assert.equal(bash('cargo test', `${LANE}/crates/app`), want);
});

test('a PowerShell call inside a worktree gets the same, in PowerShell syntax', () => {
  const lane = 'C:\\w\\repo\\.claude\\worktrees\\lane-a';
  assert.equal(pwsh('cargo test', `${lane}\\src`),
    `$env:CARGO_TARGET_DIR = '${lane}\\target'; $env:TMP = '${lane}\\.tmp'; $env:TEMP = '${lane}\\.tmp'; cargo test`);
});

test('a call outside a worktree, or from another tool, is left alone', () => {
  for (const cwd of ['/repo', '/repo/.claude/worktrees', '/repo/.claude/worktreesx/a', undefined]) {
    assert.equal(bash('cargo test', cwd), null, cwd);
    assert.equal(pwsh('cargo test', cwd), null, cwd);
  }
  assert.equal(laneCommand({ tool_name: 'Write', tool_input: { command: 'x' }, cwd: LANE }), null);
  assert.equal(laneCommand({ tool_name: 'Bash', tool_input: {}, cwd: LANE }), null);
});

test('a command that sets one of the variables keeps its own value', () => {
  assert.equal(bash('CARGO_TARGET_DIR=/shared cargo build', LANE),
    "export TMPDIR='/repo/.claude/worktrees/lane-a/.tmp'; ulimit -c 0; CARGO_TARGET_DIR=/shared cargo build");
  assert.equal(pwsh("$ENV:Cargo_Target_Dir='D:\\t'; $env:TMP = 'x'; $env:TEMP='y'; cargo build", LANE), null);
  const once = bash('cargo build', LANE);
  assert.equal(bash(once, LANE), null);
});

test("a worktree path with a quote stays one word in either shell", () => {
  const lane = "/repo/.claude/worktrees/it's";
  assert.match(bash('true', lane), /^export CARGO_TARGET_DIR='\/repo\/\.claude\/worktrees\/it'\\''s\/target'; /);
  assert.match(pwsh('true', lane), /^\$env:CARGO_TARGET_DIR = '\/repo\/\.claude\/worktrees\/it''s\/target'; /);
});

function runHook(input) {
  const out = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

function fakeLane(name) {
  const root = path.join(tempRoot, 'repo', '.claude', 'worktrees', name);
  fs.mkdirSync(root, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  return root;
}

test('the hook output only replaces the command and never decides permission; outside a lane it prints nothing', () => {
  const root = fakeLane('decision');
  const input = { tool_name: 'Bash', tool_input: { command: 'cargo test', description: 'Run tests' }, cwd: root };
  const out = JSON.parse(runHook(input));
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(out.hookSpecificOutput), ['hookEventName', 'updatedInput']);
  assert.equal(out.hookSpecificOutput.updatedInput.description, 'Run tests');
  assert.equal(runHook({ ...input, cwd: tempRoot }), '');
});

test("the lane's target and temp folders exist and are invisible to git status, with no tracked file touched", () => {
  const root = fakeLane('status');
  runHook({ tool_name: 'Bash', tool_input: { command: 'true' }, cwd: root });
  fs.writeFileSync(path.join(root, 'target', 'app'), 'binary');
  fs.writeFileSync(path.join(root, '.tmp', 'scratch'), 'temp');
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
  assert.equal(status.stdout, '');
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false);
});

test('proof: two lanes building at once do not share a build directory', { skip: process.platform === 'win32' }, async () => {
  const BUILD = 'echo $$ > "$CARGO_TARGET_DIR/owner"; sleep 1; echo "$$ $(cat "$CARGO_TARGET_DIR/owner") $CARGO_TARGET_DIR $TMPDIR $(ulimit -c)"';
  const lanes = ['a', 'b'].map(fakeLane);
  const runs = lanes.map(root => {
    const { command } = JSON.parse(runHook({ tool_name: 'Bash', tool_input: { command: BUILD }, cwd: root })).hookSpecificOutput.updatedInput;
    return new Promise(resolve => {
      const child = spawn('bash', ['-c', command], { cwd: root });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.on('close', () => resolve(out.trim().split(' ')));
    });
  });
  const results = await Promise.all(runs);
  results.forEach(([pid, owner, target, tmp, core], i) => {
    assert.equal(owner, pid);
    assert.equal(target, path.join(lanes[i], 'target'));
    assert.equal(tmp, path.join(lanes[i], '.tmp'));
    assert.equal(core, '0');
  });
  assert.notEqual(results[0][0], results[1][0]);
});
