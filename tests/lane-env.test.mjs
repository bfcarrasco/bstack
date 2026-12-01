import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { laneCommand, laneRoot } from '../plugins/bstack/scripts/lane-env.mjs';

const HOOK = fileURLToPath(new URL('../plugins/bstack/scripts/lane-env.mjs', import.meta.url));
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-lane-env-')));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 }));
const fresh = name => fs.mkdtempSync(path.join(tempRoot, `${name}-`));

function fakeLane(name, { git = true } = {}) {
  const root = path.join(fresh('repo'), '.claude', 'worktrees', name);
  fs.mkdirSync(root, { recursive: true });
  if (git) assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  return root;
}
const laneDir = (cache, root) =>
  path.join(cache, 'bstack', 'lanes', `${path.basename(root)}-${crypto.createHash('sha256').update(root).digest('hex').slice(0, 8)}`);
const bash = (command, cwd, cache) => laneCommand({ tool_name: 'Bash', tool_input: { command }, cwd }, cache);
const pwsh = (command, cwd, cache) => laneCommand({ tool_name: 'PowerShell', tool_input: { command }, cwd }, cache);
const q = s => `'${s.replaceAll("'", "'\\''")}'`;

function runHook(input, cache, raw) {
  const env = { ...process.env, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache };
  const out = spawnSync(process.execPath, [HOOK], { input: raw ?? JSON.stringify(input), encoding: 'utf8', env });
  assert.deepEqual([out.status, out.stderr], [0, '']);
  return out.stdout;
}
const hookCommand = (command, cwd, cache) =>
  JSON.parse(runHook({ tool_name: 'Bash', tool_input: { command }, cwd }, cache)).hookSpecificOutput.updatedInput.command;

test("a Bash call inside a worktree builds and writes temp files in the lane's own folders outside the repo", () => {
  const root = fakeLane('lane-a');
  const cache = fresh('cache');
  const lane = laneDir(cache, root);
  const want = `export CARGO_TARGET_DIR=${q(path.join(lane, 'target'))}; export TMPDIR=${q(path.join(lane, 'tmp'))}; ulimit -c 0; cargo test`;
  assert.equal(bash('cargo test', root, cache), want);
  fs.mkdirSync(path.join(root, 'crates', 'app'), { recursive: true });
  assert.equal(bash('cargo test', path.join(root, 'crates', 'app'), cache), want);
});

test('a PowerShell call inside a worktree gets the same in PowerShell syntax, with TMP and TEMP', () => {
  const root = fakeLane('lane-ps');
  const cache = fresh('cache');
  const lane = laneDir(cache, root);
  const tmp = `'${path.join(lane, 'tmp')}'`;
  assert.equal(pwsh('cargo test', root, cache),
    `$env:CARGO_TARGET_DIR = '${path.join(lane, 'target')}'; $env:TMP = ${tmp}; $env:TEMP = ${tmp}; cargo test`);
});

test('a call outside a worktree, from another tool, or from a removed worktree is left alone', () => {
  const cache = fresh('cache');
  const repo = fresh('plain');
  fs.mkdirSync(path.join(repo, '.claude', 'worktrees'), { recursive: true });
  const gone = path.join(repo, '.claude', 'worktrees', 'removed');
  for (const cwd of [repo, path.join(repo, '.claude', 'worktrees'), gone, `${gone}/sub`, undefined]) {
    assert.equal(bash('cargo test', cwd, cache), null, cwd);
    assert.equal(pwsh('cargo test', cwd, cache), null, cwd);
  }
  const root = fakeLane('other-tool');
  assert.equal(laneCommand({ tool_name: 'Write', tool_input: { command: 'x' }, cwd: root }, cache), null);
  assert.equal(laneCommand({ tool_name: 'Bash', tool_input: {}, cwd: root }, cache), null);
});

test('finding 3: a worktree nested in another worktree is its own lane', () => {
  const outer = fakeLane('outer');
  const inner = path.join(outer, '.claude', 'worktrees', 'inner');
  fs.mkdirSync(path.join(inner, 'src'), { recursive: true });
  assert.equal(laneRoot(path.join(inner, 'src')), inner);
  assert.equal(laneRoot(path.join(outer, 'src')), null);
  fs.mkdirSync(path.join(outer, 'src'));
  assert.equal(laneRoot(path.join(outer, 'src')), outer);
});

test('finding 5: only a shell assignment of a variable keeps its own value; the name in other text does not', () => {
  const root = fakeLane('assign');
  const cache = fresh('cache');
  const both = /^export CARGO_TARGET_DIR=.*; export TMPDIR=.*; ulimit -c 0; /;
  for (const command of ['echo CARGO_TARGET_DIR=x TMPDIR=y', 'grep -r "TMPDIR=" .', 'cargo build --config TMPDIR=1', "echo 'export CARGO_TARGET_DIR=/x'"]) {
    assert.match(bash(command, root, cache), both, command);
  }
  for (const command of ['CARGO_TARGET_DIR=/x cargo build', 'export CARGO_TARGET_DIR=/x; cargo build', 'env CARGO_TARGET_DIR=/x cargo build',
    "A='1 2' CARGO_TARGET_DIR=/x cargo build", 'cd sub && CARGO_TARGET_DIR=/x cargo build']) {
    assert.match(bash(command, root, cache), /^export TMPDIR=.*; ulimit -c 0; /, command);
  }
  assert.match(pwsh("Write-Output '$env:TMP = 1'", root, cache), /^\$env:CARGO_TARGET_DIR = .*\$env:TMP = .*\$env:TEMP = /);
  assert.equal(pwsh("$ENV:Cargo_Target_Dir='D:\\t'; $env:TMP = 'x'; $env:TEMP='y'; cargo build", root, cache), null);
  assert.equal(bash(bash('cargo build', root, cache), root, cache), null);
});

test("a worktree path with a quote stays one word in either shell", () => {
  const root = fakeLane("it's");
  const cache = fresh("ca'che");
  assert.match(bash('true', root, cache), /^export CARGO_TARGET_DIR='[^']*ca'\\''che-\w+\/bstack\/lanes\/it'\\''s-[0-9a-f]{8}\/target'; /);
  assert.match(pwsh('true', root, cache), /^\$env:CARGO_TARGET_DIR = '[^']*ca''che-\w+[\\/]bstack[\\/]lanes[\\/]it''s-[0-9a-f]{8}[\\/]target'; /);
});

test('the hook output only replaces the command and never decides permission; outside a lane it prints nothing', () => {
  const root = fakeLane('decision');
  const cache = fresh('cache');
  const input = { tool_name: 'Bash', tool_input: { command: 'cargo test', description: 'Run tests' }, cwd: root };
  const out = JSON.parse(runHook(input, cache));
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(out.hookSpecificOutput), ['hookEventName', 'updatedInput']);
  assert.equal(out.hookSpecificOutput.updatedInput.description, 'Run tests');
  assert.equal(runHook({ ...input, cwd: tempRoot }, cache), '');
});

test('findings 4 and 6: the hook creates nothing in the worktree, and nothing for a removed one', () => {
  const root = fakeLane('untouched');
  fs.mkdirSync(path.join(root, 'target'));
  fs.writeFileSync(path.join(root, 'target', 'keep.txt'), 'tracked');
  fs.writeFileSync(path.join(root, '.tmp'), 'a file');
  spawnSync('git', ['add', '-A'], { cwd: root });
  const cache = fresh('cache');
  hookCommand('true', root, cache);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.git', '.tmp', 'target']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'target')), ['keep.txt']);
  assert.ok(fs.statSync(path.join(laneDir(cache, root), 'tmp')).isDirectory());

  const gone = path.join(path.dirname(root), 'removed');
  assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'true' }, cwd: gone }, cache), '');
  assert.equal(fs.existsSync(gone), false);
});

test('finding 7: the hook never fails, so it can never block a shell call', () => {
  const root = fakeLane('never-fails');
  const cacheFile = path.join(fresh('cache'), 'not-a-dir');
  fs.writeFileSync(cacheFile, '');
  assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'true' }, cwd: root }, cacheFile), '');
  assert.equal(runHook(null, fresh('cache'), 'not json'), '');
});

test('a lane whose worktree is gone is removed on the next run; live lanes stay', () => {
  const cache = fresh('cache');
  const live = fakeLane('live');
  const dead = fakeLane('dead');
  hookCommand('true', dead, cache);
  fs.rmSync(path.dirname(path.dirname(path.dirname(dead))), { recursive: true });
  hookCommand('true', live, cache);
  assert.deepEqual(fs.readdirSync(path.join(cache, 'bstack', 'lanes')), [path.basename(laneDir(cache, live))]);
});

test('finding 1: a temp dir made inside a lane is outside every repo', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('mktemp');
  const cache = fresh('cache');
  const command = hookCommand('cd "$(mktemp -d)" && git rev-parse --show-toplevel', root, cache);
  const out = spawnSync('bash', ['-c', command], { cwd: root, encoding: 'utf8' });
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stderr, /not a git repository/);
});

test('proof: two lanes building at once do not share a build directory', { skip: process.platform === 'win32' }, async () => {
  const BUILD = 'mkdir -p "$CARGO_TARGET_DIR"; echo $$ > "$CARGO_TARGET_DIR/owner"; sleep 1; echo "$$ $(cat "$CARGO_TARGET_DIR/owner") $CARGO_TARGET_DIR $TMPDIR $(ulimit -c)"';
  const cache = fresh('cache');
  const lanes = ['a', 'b'].map(name => fakeLane(name));
  const results = await Promise.all(lanes.map(root => new Promise(resolve => {
    const child = spawn('bash', ['-c', hookCommand(BUILD, root, cache)], { cwd: root });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', () => resolve(out.trim().split(' ')));
  })));
  results.forEach(([pid, owner, target, tmp, core], i) => {
    assert.equal(owner, pid);
    assert.equal(target, path.join(laneDir(cache, lanes[i]), 'target'));
    assert.equal(tmp, path.join(laneDir(cache, lanes[i]), 'tmp'));
    assert.equal(core, '0');
  });
  assert.notEqual(results[0][0], results[1][0]);
});
