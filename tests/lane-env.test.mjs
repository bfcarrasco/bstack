import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bashLane, cacheRoot, envFileLine, laneDirs, laneRoot, prepareLane, prune } from '../plugins/bstack/scripts/lane-env.mjs';

const HOOK = fileURLToPath(new URL('../plugins/bstack/scripts/lane-env.mjs', import.meta.url));
const CONTEXT = fileURLToPath(new URL('../plugins/bstack/scripts/context.mjs', import.meta.url));
const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const tempRoot = fs.realpathSync(tempFolder('bstack-lane-env-'));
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
async function waitFor(done, ms = 15000) {
  for (const until = Date.now() + ms; !done(); await new Promise(r => setTimeout(r, 50))) {
    if (Date.now() > until) assert.fail('timed out');
  }
}
const q = s => `'${s.replaceAll("'", "'\\''")}'`;

const NO_SHELL_STARTUP_FILES = { HOME: fresh('home'), SHLVL: '1', BASH_ENV: '', ENV: '' };
const shellEnv = { ...process.env, ...NO_SHELL_STARTUP_FILES };
const cacheEnv = (cache, extra = {}) => ({ ...shellEnv, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache, ...extra });

const bashLaneScript = (cwd, cache) => spawnSync(process.execPath, [HOOK, '--bash-lane', cwd], { encoding: 'utf8', env: cacheEnv(cache) });

const SESSION_START = JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' });
function writeEnvFile(cache, file = path.join(fresh('session-env'), 'sessionstart-hook-0.sh')) {
  const out = spawnSync(process.execPath, [HOOK, '--env-file'], { input: SESSION_START, encoding: 'utf8', env: cacheEnv(cache, { CLAUDE_ENV_FILE: file }) });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', '']);
  return file;
}
const inSession = (command, cache) => `. ${q(writeEnvFile(cache))}\n${command}`;
const runInSession = (command, cwd, cache, env = {}) =>
  spawnSync('bash', ['-c', inSession(command, cache)], { cwd, encoding: 'utf8', env: cacheEnv(cache, env) });

const bashPrefix = tmp => `__bstack_tmp=${q(tmp)}; `
  + 'if mkdir -p "$__bstack_tmp" 2>/dev/null && : 2>/dev/null >"$__bstack_tmp/.probe-$$"; '
  + 'then rm -f "$__bstack_tmp/.probe-$$"; export TMPDIR="$__bstack_tmp"; fi; unset __bstack_tmp; ulimit -Sc 0; ';

const SHOW_LANE = 'printf "%s|%s|%s\\n" "${CARGO_TARGET_DIR-unset}" "$TMPDIR" "$(ulimit -Sc)"';

test("#260: in every mode, a Bash call inside a worktree keeps the shared target dir and writes temp files in the lane, with its command text unchanged", { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('lane-a');
  const cache = fresh('cache');
  fs.mkdirSync(path.join(root, 'crates', 'app'), { recursive: true });
  const inherited = fresh('inherited-tmp');
  for (const cwd of [root, path.join(root, 'crates', 'app')]) {
    const out = runInSession(SHOW_LANE, cwd, cache, { CARGO_TARGET_DIR: '/shared', TMPDIR: inherited });
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, `/shared|${path.join(laneDir(cache, root), 'tmp')}|0\n`, ''], cwd);
  }
  const hard = spawnSync('bash', ['-c', 'ulimit -Hc'], { encoding: 'utf8', env: shellEnv }).stdout;
  assert.equal(runInSession('ulimit -Hc', root, cache).stdout, hard, 'only the soft core limit changes');
});

test('#260: no shell call is rewritten: the guard is the only shell hook, and the script given a tool call prints nothing', () => {
  const preToolUse = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse;
  for (const tool of ['Bash', 'PowerShell']) {
    const scripts = preToolUse.filter(e => new RegExp(e.matcher).test(tool)).flatMap(e => e.hooks.map(h => path.basename(h.args.at(-1))));
    assert.deepEqual(scripts, ['guard.mjs'], tool);
  }
  const root = fakeLane('no-rewrite');
  const cache = fresh('cache');
  for (const tool_name of ['Bash', 'PowerShell']) {
    for (const permission_mode of ['bypassPermissions', 'auto', 'default', 'dontAsk']) {
      const input = JSON.stringify({ tool_name, tool_input: { command: 'cargo build' }, cwd: root, permission_mode });
      const out = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: cacheEnv(cache) });
      assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', ''], `${tool_name} ${permission_mode}`);
    }
  }
  assert.equal(fs.existsSync(path.join(cache, 'bstack')), false);
});

test('#265: the env file runs the lane code, and only inside a worktree', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('same-code');
  const cache = fresh('cache');
  const out = spawnSync(process.execPath, [HOOK, '--bash-lane'], { cwd: root, encoding: 'utf8', env: cacheEnv(cache) });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, bashPrefix(path.join(laneDir(cache, root), 'tmp')), '']);
  const outside = spawnSync(process.execPath, [HOOK, '--bash-lane'], { cwd: tempRoot, encoding: 'utf8', env: cacheEnv(cache) });
  assert.deepEqual([outside.status, outside.stdout], [0, '']);
});

test('#238: from a worktree subfolder that links outside the worktree, the env-file line and the lane script see the lane', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('linked');
  const cache = fresh('cache');
  const elsewhere = fresh('elsewhere');
  const link = path.join(root, 'linked-crate');
  fs.symlinkSync(elsewhere, link);
  const out = runInSession(SHOW_LANE, link, cache, { CARGO_TARGET_DIR: '/shared', PWD: link });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, `/shared|${path.join(laneDir(cache, root), 'tmp')}|0\n`, '']);
});

test('#265: a Bash call outside agent worktrees, in the same session, keeps its environment', { skip: process.platform === 'win32' }, () => {
  const cache = fresh('cache');
  const repo = fresh('plain');
  fs.mkdirSync(path.join(repo, '.claude', 'worktrees', 'w1'), { recursive: true });
  const inherited = fresh('inherited-tmp');
  const core = spawnSync('bash', ['-c', 'ulimit -Sc'], { encoding: 'utf8', env: shellEnv }).stdout.trim();
  for (const cwd of [repo, path.join(repo, '.claude'), path.join(repo, '.claude', 'worktrees')]) {
    const out = runInSession(SHOW_LANE, cwd, cache, { CARGO_TARGET_DIR: '/shared', TMPDIR: inherited });
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, `/shared|${inherited}|${core}\n`, ''], cwd);
  }
  assert.equal(fs.existsSync(path.join(cache, 'bstack', 'lanes')), false);
});

test('#265: the session start adds the lane to the env file once, replaces a stale one, keeps what is there, and does nothing without one', () => {
  const cache = fresh('cache');
  const file = path.join(fresh('session-env'), 'sessionstart-hook-0.sh');
  const stale = envFileLine(path.join(tempRoot, 'removed-node'), path.join(tempRoot, 'old-plugin', 'lane-env.mjs'));
  fs.writeFileSync(file, `export OTHER=1\n${stale}export LAST=1\n`);
  writeEnvFile(cache, file);
  const once = fs.readFileSync(file, 'utf8');
  assert.equal(once, `export OTHER=1\nexport LAST=1\n${envFileLine()}`);
  writeEnvFile(cache, file);
  assert.equal(fs.readFileSync(file, 'utf8'), once);
  assert.equal(fs.existsSync(path.join(cache, 'bstack')), false, '#260: the guard no longer needs a session record');
  const nocache = fresh('cache');
  const without = spawnSync(process.execPath, [HOOK, '--env-file'], { input: SESSION_START, encoding: 'utf8', env: { ...cacheEnv(nocache), CLAUDE_ENV_FILE: '' } });
  assert.deepEqual([without.status, without.stdout, without.stderr], [0, '', '']);
  const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks.SessionStart.flatMap(h => h.hooks);
  assert.ok(hooks.some(h => h.args?.at(-1) === '--env-file' && h.args.some(a => a.endsWith('/scripts/lane-env.mjs'))), JSON.stringify(hooks));
});

function fakeCargo() {
  const bin = fresh('bin');
  fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\nout="${CARGO_TARGET_DIR:-target}/debug"; mkdir -p "$out" && '
    + `printf '#!/bin/sh\\necho app-ran\\n' > "$out/app" && chmod +x "$out/app"\n`, { mode: 0o755 });
  return bin;
}
const BUILD_AND_RUN = 'cargo build && ./target/debug/app';

test('B2: when the lane tmp cannot be written from inside the command, the inherited TMPDIR stays', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const root = fakeLane('ro-tmp');
  const cache = fresh('cache');
  const laneTmp = path.join(laneDir(cache, root), 'tmp');
  fs.mkdirSync(laneTmp, { recursive: true });
  const inherited = fresh('inherited-tmp');
  fs.chmodSync(laneTmp, 0o555);
  try {
    const out = runInSession('f=$(mktemp) && dirname "$f" && echo "[$__bstack_tmp]" && ulimit -Sc', root, cache, { TMPDIR: inherited });
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, `${inherited}\n[]\n0\n`, '']);
    assert.deepEqual(fs.readdirSync(laneTmp), []);
  } finally {
    fs.chmodSync(laneTmp, 0o755);
  }
});

const BWRAP = spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']).status === 0;
test('B2: in a sandbox that only allows the worktree and its own temp dir, temp files and ./target still work', { skip: !BWRAP && 'needs bwrap' }, () => {
  const root = fakeLane('sandboxed');
  const cache = fresh('cache');
  const sandboxTmp = fresh('sandbox-tmp');
  const command = inSession(`f=$(mktemp) && dirname "$f" && ${BUILD_AND_RUN}`, cache);
  const out = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', root, root,
    '--bind', sandboxTmp, sandboxTmp, '--setenv', 'TMPDIR', sandboxTmp, '--unsetenv', 'CARGO_TARGET_DIR', '--chdir', root,
    'bash', '-c', command], { encoding: 'utf8', env: cacheEnv(cache, { PATH: `${fakeCargo()}${path.delimiter}${process.env.PATH}` }) });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, `${sandboxTmp}\napp-ran\n`, '']);
});

test('a directory outside a worktree, or a removed worktree, has no lane', () => {
  const cache = fresh('cache');
  const repo = fresh('plain');
  fs.mkdirSync(path.join(repo, '.claude', 'worktrees'), { recursive: true });
  const gone = path.join(repo, '.claude', 'worktrees', 'removed');
  assert.equal(laneRoot(undefined), null);
  for (const cwd of [repo, path.join(repo, '.claude', 'worktrees'), gone, `${gone}/sub`]) {
    assert.equal(laneRoot(cwd), null, cwd);
    assert.equal(bashLane(cwd, cache), '', cwd);
  }
  assert.equal(fs.existsSync(path.join(cache, 'bstack')), false);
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

test("N1: the lane values are always set first, so a command's own assignment still wins for that command", { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('assign');
  const cache = fresh('cache');
  const lane = laneDir(cache, root);
  const out = runInSession('CARGO_TARGET_DIR=/own printenv CARGO_TARGET_DIR; echo "[$CARGO_TARGET_DIR]"; TMPDIR=/t printenv TMPDIR', root, cache, { CARGO_TARGET_DIR: '/shared' });
  assert.equal(out.stdout, '/own\n[/shared]\n/t\n');
  assert.ok(fs.statSync(path.join(lane, 'tmp')).isDirectory());
});

test("a worktree path with a quote stays one word", { skip: process.platform === 'win32' }, () => {
  const root = fakeLane("it's");
  const cache = fresh("ca'che");
  const tmp = path.join(laneDir(cache, root), 'tmp');
  const out = runInSession('printenv TMPDIR', root, cache);
  assert.equal(out.stdout.trim(), tmp);
});

test('a backslash in a worktree name on POSIX is part of the name', { skip: process.platform === 'win32' }, () => {
  const parent = path.dirname(fakeLane('fix'));
  const [a, b] = ['fix\\a', 'fix\\b'].map(name => path.join(parent, name));
  for (const dir of [a, b]) fs.mkdirSync(dir);
  assert.deepEqual([laneRoot(a), laneRoot(b)], [a, b]);
  const cache = fresh('cache');
  assert.notEqual(laneDirs(a, cache).tmp, laneDirs(b, cache).tmp);
});

test('a prune that cannot be started does not make the session start fail', () => {
  const script = `import(${JSON.stringify(new URL('../plugins/bstack/scripts/lib/prune-lanes.mjs', import.meta.url).href)})`
    + `.then(m => m.startPrune(${JSON.stringify(path.join(tempRoot, 'no-such-node'))}))`;
  const out = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.deepEqual([out.status, out.stderr], [0, '']);
});

test('findings 4 and 6: the lane creates nothing in the worktree, and nothing for a removed one', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('untouched');
  fs.mkdirSync(path.join(root, 'target'));
  fs.writeFileSync(path.join(root, 'target', 'keep.txt'), 'tracked');
  fs.writeFileSync(path.join(root, '.tmp'), 'a file');
  spawnSync('git', ['add', '-A'], { cwd: root });
  const cache = fresh('cache');
  assert.equal(runInSession('true', root, cache).status, 0);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.git', '.tmp', 'target']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'target')), ['keep.txt']);
  assert.ok(fs.statSync(path.join(laneDir(cache, root), 'tmp')).isDirectory());

  const gone = path.join(path.dirname(root), 'removed');
  const out = bashLaneScript(gone, cache);
  assert.deepEqual([out.status, out.stdout], [0, '']);
  assert.equal(fs.existsSync(gone), false);
});

test('finding 7: the lane script never fails, so it can never block a shell call', () => {
  const root = fakeLane('never-fails');
  const cacheFile = path.join(fresh('cache'), 'not-a-dir');
  fs.writeFileSync(cacheFile, '');
  const unprepared = bashLaneScript(root, cacheFile);
  assert.deepEqual([unprepared.status, unprepared.stderr], [0, '']);
  const notJson = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env: cacheEnv(fresh('cache')) });
  assert.deepEqual([notJson.status, notJson.stdout, notJson.stderr], [0, '', '']);
  if (process.platform === 'win32') return;
  const inherited = fresh('inherited-tmp');
  const out = runInSession('echo "$TMPDIR [${CARGO_TARGET_DIR-unset}]"', root, cacheFile, { TMPDIR: inherited, CARGO_TARGET_DIR: '/shared' });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, `${inherited} [/shared]\n`, ''], 'a lane that cannot be prepared keeps the inherited environment');
});

test('finding 1: a temp dir made inside a lane is outside every repo', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('mktemp');
  const cache = fresh('cache');
  const out = runInSession('cd "$(mktemp -d)" && git rev-parse --show-toplevel', root, cache);
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stderr, /not a git repository/);
});

test('N5: a relative XDG_CACHE_HOME is ignored', () => {
  const home = path.join(os.homedir(), '.cache');
  assert.equal(cacheRoot({ XDG_CACHE_HOME: 'rel/cache' }, 'linux'), home);
  assert.equal(cacheRoot({ XDG_CACHE_HOME: '' }, 'linux'), home);
  assert.equal(cacheRoot({ XDG_CACHE_HOME: '/abs/cache' }, 'linux'), '/abs/cache');
});

const GONE = () => path.join(tempRoot, 'gone');
function staleLane(lanes, name, worktree = GONE()) {
  fs.mkdirSync(path.join(lanes, name, 'target', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(lanes, name, 'target', 'deep', 'f'), '');
  fs.writeFileSync(path.join(lanes, name, 'worktree'), worktree);
  return path.join(lanes, name);
}

test('round 4: the lane script never deletes and starts no child process', () => {
  const cache = fresh('cache');
  const stale = staleLane(path.join(cache, 'bstack', 'lanes'), 'old-00000000');
  assert.equal(bashLaneScript(fakeLane('no-cleanup'), cache).status, 0);
  assert.ok(fs.existsSync(path.join(stale, 'target', 'deep', 'f')));
  assert.doesNotMatch(fs.readFileSync(HOOK, 'utf8'), /child_process|lanes-deleting|spawn/);
});

test('prune removes lanes whose worktree is gone, keeps live lanes and entries that are not lanes', () => {
  const cache = fresh('cache');
  const lanes = path.join(cache, 'bstack', 'lanes');
  const live = fakeLane('live');
  prepareLane(live, cache);
  const keep = [path.basename(laneDir(cache, live)), 'notes', 'stale-but-oddly-named', 'short-0000'];
  for (const name of keep.slice(1)) staleLane(lanes, name);
  staleLane(lanes, 'dead-0123abcd');
  fs.mkdirSync(path.join(lanes, 'norecord-00000000'));
  keep.push('norecord-00000000');
  assert.deepEqual(prune(cache), { removed: 1, failed: 0 });
  assert.deepEqual(fs.readdirSync(lanes).sort(), keep.sort());
  assert.deepEqual(prune(fresh('empty-cache')), { removed: 0, failed: 0 });
});

test('#260: prune removes the session records the guard no longer reads, and keeps the rest of the cache', () => {
  const cache = fresh('cache');
  const sessions = path.join(cache, 'bstack', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 's1.json'), '{}');
  prepareLane(fakeLane('kept'), cache);
  prune(cache);
  assert.deepEqual(fs.readdirSync(path.join(cache, 'bstack')), ['lanes']);
});

test('#238: prune keeps a lane whose worktree it cannot see for lack of permission; a missing worktree, or one under a file, is gone', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const cache = fresh('cache');
  const lanes = path.join(cache, 'bstack', 'lanes');
  const parent = fresh('locked');
  const worktree = path.join(parent, '.claude', 'worktrees', 'live');
  fs.mkdirSync(worktree, { recursive: true });
  staleLane(lanes, 'live-0123abcd', worktree);
  staleLane(lanes, 'dead-0123abcd');
  const file = path.join(fresh('replaced'), 'was-a-folder');
  fs.writeFileSync(file, '');
  staleLane(lanes, 'notdir-0123abcd', path.join(file, '.claude', 'worktrees', 'w'));
  fs.chmodSync(parent, 0o000);
  try {
    assert.deepEqual(prune(cache), { removed: 2, failed: 0 });
  } finally {
    fs.chmodSync(parent, 0o755);
  }
  assert.deepEqual(fs.readdirSync(lanes), ['live-0123abcd']);
});

test('prune follows no symlink: a linked bstack, lanes folder or lane entry is left alone', { skip: process.platform === 'win32' }, () => {
  const outside = fresh('outside');
  const victim = staleLane(path.join(outside, 'lanes'), 'victim-00000000');
  const linkedLanes = fresh('cache');
  fs.mkdirSync(path.join(linkedLanes, 'bstack'));
  fs.symlinkSync(path.join(outside, 'lanes'), path.join(linkedLanes, 'bstack', 'lanes'));
  const linkedBstack = fresh('cache');
  fs.symlinkSync(outside, path.join(linkedBstack, 'bstack'));
  const linkedEntry = fresh('cache');
  fs.mkdirSync(path.join(linkedEntry, 'bstack', 'lanes'), { recursive: true });
  fs.symlinkSync(victim, path.join(linkedEntry, 'bstack', 'lanes', 'link-00000000'));
  const linkedSessions = fresh('cache');
  fs.mkdirSync(path.join(linkedSessions, 'bstack'));
  fs.symlinkSync(victim, path.join(linkedSessions, 'bstack', 'sessions'));
  for (const cache of [linkedLanes, linkedBstack, linkedEntry, linkedSessions]) assert.deepEqual(prune(cache), { removed: 0, failed: 0 });
  assert.ok(fs.existsSync(path.join(victim, 'target', 'deep', 'f')));
  assert.ok(fs.lstatSync(path.join(linkedSessions, 'bstack', 'sessions')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(linkedEntry, 'bstack', 'lanes', 'link-00000000')).isSymbolicLink());
});

test('an undeletable lane is reported and the others are still pruned', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const cache = fresh('cache');
  const lanes = path.join(cache, 'bstack', 'lanes');
  const stuck = staleLane(lanes, 'stuck-00000000');
  staleLane(lanes, 'free-00000000');
  fs.chmodSync(path.join(stuck, 'target', 'deep'), 0o555);
  try {
    const out = spawnSync(process.execPath, [HOOK, '--prune'], { encoding: 'utf8', env: cacheEnv(cache) });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /removed 1, could not remove 1/);
    assert.deepEqual(fs.readdirSync(lanes), ['stuck-00000000']);
    assert.ok(fs.existsSync(path.join(stuck, 'worktree')), 'the record goes last, so a later prune finds the lane again');
  } finally {
    fs.chmodSync(path.join(stuck, 'target', 'deep'), 0o755);
  }
});

test('the session start prunes once, in the background, and still prints its context', async () => {
  const cache = fresh('cache');
  const stale = staleLane(path.join(cache, 'bstack', 'lanes'), 'old-00000000');
  const out = spawnSync(process.execPath, [CONTEXT, 'session'], { encoding: 'utf8', env: cacheEnv(cache, { CLAUDE_PLUGIN_ROOT: PLUGIN }) });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.hookEventName, 'SessionStart');
  await waitFor(() => !fs.existsSync(stale));
  const sub = fresh('cache');
  const kept = staleLane(path.join(sub, 'bstack', 'lanes'), 'old-00000000');
  spawnSync(process.execPath, [CONTEXT, 'subagent'], { encoding: 'utf8', env: cacheEnv(sub, { CLAUDE_PLUGIN_ROOT: PLUGIN }) });
  await new Promise(r => setTimeout(r, 500));
  assert.ok(fs.existsSync(kept));
});
