import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheRoot, laneCommand, laneRoot, retireStaleLanes, sweep } from '../plugins/bstack/scripts/lane-env.mjs';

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
async function waitFor(done, ms = 15000) {
  for (const until = Date.now() + ms; !done(); await new Promise(r => setTimeout(r, 50))) {
    if (Date.now() > until) assert.fail('timed out');
  }
}
const entries = dir => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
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
  const want = `export CARGO_TARGET_DIR=${q(path.join(lane, 'target'))}; export TMPDIR=${q(path.join(lane, 'tmp'))}; ulimit -Sc 0; cargo test`;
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

test("N1: the lane values are always set first, so a command's own assignment still wins for that command", () => {
  const root = fakeLane('assign');
  const cache = fresh('cache');
  const lane = laneDir(cache, root);
  for (const command of ['CARGO_TARGET_DIR=/x cargo build', 'echo TMPDIR=y', "$ENV:Cargo_Target_Dir='D:\\t'"]) {
    assert.match(bash(command, root, cache), /^export CARGO_TARGET_DIR=.*; export TMPDIR=.*; ulimit -Sc 0; /, command);
    assert.match(pwsh(command, root, cache), /^\$env:CARGO_TARGET_DIR = .*\$env:TMP = .*\$env:TEMP = /, command);
  }
  if (process.platform === 'win32') return;
  const out = spawnSync('bash', ['-c', hookCommand('CARGO_TARGET_DIR=/own printenv CARGO_TARGET_DIR; echo "$CARGO_TARGET_DIR"', root, cache)], { encoding: 'utf8' });
  assert.equal(out.stdout, `/own\n${path.join(lane, 'target')}\n`);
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

test('a lane whose worktree is gone is removed after the next run; live lanes stay', async () => {
  const cache = fresh('cache');
  const live = fakeLane('live');
  const dead = fakeLane('dead');
  hookCommand('true', dead, cache);
  fs.rmSync(path.dirname(path.dirname(path.dirname(dead))), { recursive: true });
  hookCommand('true', live, cache);
  assert.deepEqual(fs.readdirSync(path.join(cache, 'bstack', 'lanes')), [path.basename(laneDir(cache, live))]);
  await waitFor(() => entries(path.join(cache, 'bstack', 'lanes-deleting')).length === 0);
});

test("round 3 B1: a worktree named like a folder being deleted keeps its lane", () => {
  const cache = fresh('cache');
  const root = fakeLane('.deleting-x');
  hookCommand('true', root, cache);
  fs.writeFileSync(path.join(laneDir(cache, root), 'target', 'built'), '');
  hookCommand('true', root, cache);
  assert.ok(fs.existsSync(path.join(laneDir(cache, root), 'target', 'built')));
});

test('round 3 N1: the hook returns at once and a detached sweep removes a large stale lane', { skip: process.platform === 'win32' }, async () => {
  const cache = fresh('cache');
  const stale = path.join(cache, 'bstack', 'lanes', 'big-00000000');
  fs.mkdirSync(path.join(stale, 'target'), { recursive: true });
  fs.writeFileSync(path.join(stale, 'worktree'), path.join(tempRoot, 'gone'));
  for (let i = 0; i < 40000; i++) fs.writeFileSync(path.join(stale, 'target', `f${i}`), '');
  const root = fakeLane('beside-big');
  const started = Date.now();
  hookCommand('true', root, cache);
  const took = Date.now() - started;
  const deleting = path.join(cache, 'bstack', 'lanes-deleting');
  assert.equal(entries(deleting).length, 1, 'the hook returned before its sweep finished');
  assert.ok(took < 1000, `hook took ${took} ms`);
  assert.equal(fs.existsSync(stale), false);
  await waitFor(() => entries(deleting).length === 0);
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
  const BUILD = 'mkdir -p "$CARGO_TARGET_DIR"; echo $$ > "$CARGO_TARGET_DIR/owner"; sleep 1; echo "$$ $(cat "$CARGO_TARGET_DIR/owner") $CARGO_TARGET_DIR $TMPDIR $(ulimit -Sc) $(ulimit -Hc)"';
  const cache = fresh('cache');
  const lanes = ['a', 'b'].map(name => fakeLane(name));
  const results = await Promise.all(lanes.map(root => new Promise(resolve => {
    const child = spawn('bash', ['-c', hookCommand(BUILD, root, cache)], { cwd: root });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', () => resolve(out.trim().split(' ')));
  })));
  const hard = spawnSync('bash', ['-c', 'ulimit -Hc'], { encoding: 'utf8' }).stdout.trim();
  results.forEach(([pid, owner, target, tmp, core, hardCore], i) => {
    assert.equal(owner, pid);
    assert.equal(target, path.join(laneDir(cache, lanes[i]), 'target'));
    assert.equal(tmp, path.join(laneDir(cache, lanes[i]), 'tmp'));
    assert.equal(core, '0');
    assert.equal(hardCore, hard);
  });
  assert.notEqual(results[0][0], results[1][0]);
});

test('N5: a relative XDG_CACHE_HOME is ignored', () => {
  const home = path.join(os.homedir(), '.cache');
  assert.equal(cacheRoot({ XDG_CACHE_HOME: 'rel/cache' }, 'linux'), home);
  assert.equal(cacheRoot({ XDG_CACHE_HOME: '' }, 'linux'), home);
  assert.equal(cacheRoot({ XDG_CACHE_HOME: '/abs/cache' }, 'linux'), '/abs/cache');
});

test('B1: a stale lane that cannot be deleted does not turn the rewrite off', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const cache = fresh('cache');
  const stuck = path.join(cache, 'bstack', 'lanes', 'stuck-00000000');
  fs.mkdirSync(path.join(stuck, 'tmp', 'locked'), { recursive: true });
  fs.writeFileSync(path.join(stuck, 'tmp', 'locked', 'f'), '');
  fs.writeFileSync(path.join(stuck, 'worktree'), path.join(tempRoot, 'gone'));
  fs.chmodSync(path.join(stuck, 'tmp', 'locked'), 0o555);
  try {
    const root = fakeLane('beside-stuck');
    assert.match(hookCommand('true', root, cache), /^export CARGO_TARGET_DIR=/);
    sweep(cache);
    assert.match(hookCommand('true', root, cache), /^export CARGO_TARGET_DIR=/);
  } finally {
    for (const home of ['lanes', 'lanes-deleting']) {
      for (const dir of entries(path.join(cache, 'bstack', home))) {
        const locked = path.join(cache, 'bstack', home, dir, 'tmp', 'locked');
        if (fs.existsSync(locked)) fs.chmodSync(locked, 0o755);
      }
    }
  }
});

test('stale lanes move aside atomically, and a sweep that died is finished by the next one', () => {
  const cache = fresh('cache');
  const lanes = path.join(cache, 'bstack', 'lanes');
  const deleting = path.join(cache, 'bstack', 'lanes-deleting');
  const live = fakeLane('kept');
  for (const [name, worktree] of [['one-00000000', path.join(tempRoot, 'gone')], ['kept-00000000', live]]) {
    fs.mkdirSync(path.join(lanes, name, 'target', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(lanes, name, 'worktree'), worktree);
  }
  fs.mkdirSync(path.join(deleting, 'half-00000000-1-0', 'target'), { recursive: true });
  retireStaleLanes(cache);
  assert.deepEqual(fs.readdirSync(lanes), ['kept-00000000']);
  assert.equal(fs.readdirSync(deleting).length, 2);
  sweep(cache);
  assert.deepEqual(fs.readdirSync(deleting), []);
});
