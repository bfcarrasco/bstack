import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheRoot, envFileLine, hasLane, laneCommand, laneRoot, prune } from '../plugins/bstack/scripts/lane-env.mjs';

const HOOK = fileURLToPath(new URL('../plugins/bstack/scripts/lane-env.mjs', import.meta.url));
const CONTEXT = fileURLToPath(new URL('../plugins/bstack/scripts/context.mjs', import.meta.url));
const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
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
const MODE = 'bypassPermissions';
const bash = (command, cwd, cache, permission_mode = MODE) => laneCommand({ tool_name: 'Bash', tool_input: { command }, cwd, permission_mode }, cache);
const pwsh = (command, cwd, cache, permission_mode = MODE) => laneCommand({ tool_name: 'PowerShell', tool_input: { command }, cwd, permission_mode }, cache);
async function waitFor(done, ms = 15000) {
  for (const until = Date.now() + ms; !done(); await new Promise(r => setTimeout(r, 50))) {
    if (Date.now() > until) assert.fail('timed out');
  }
}
const q = s => `'${s.replaceAll("'", "'\\''")}'`;

const cacheEnv = (cache, extra = {}) => ({ ...process.env, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache, ...extra });

function runHook(input, cache, raw) {
  const env = cacheEnv(cache);
  const out = spawnSync(process.execPath, [HOOK], { input: raw ?? JSON.stringify(input), encoding: 'utf8', env });
  assert.deepEqual([out.status, out.stderr], [0, '']);
  return out.stdout;
}
const pwshHookCommand = (command, cwd, cache) =>
  JSON.parse(runHook({ tool_name: 'PowerShell', tool_input: { command }, cwd, permission_mode: MODE }, cache)).hookSpecificOutput.updatedInput.command;

const SESSION_START = JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' });
function writeEnvFile(cache, file = path.join(fresh('session-env'), 'sessionstart-hook-0.sh')) {
  const out = spawnSync(process.execPath, [HOOK, '--env-file'], { input: SESSION_START, encoding: 'utf8', env: cacheEnv(cache, { CLAUDE_ENV_FILE: file }) });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, '', '']);
  return file;
}
const inSession = (command, cache) => `. ${q(writeEnvFile(cache))}\n${command}`;
const runInSession = (command, cwd, cache, env = {}) =>
  spawnSync('bash', ['-c', inSession(command, cache)], { cwd, encoding: 'utf8', env: cacheEnv(cache, env) });

const bashPrefix = tmp => `unset CARGO_TARGET_DIR; __bstack_tmp=${q(tmp)}; `
  + 'if mkdir -p "$__bstack_tmp" 2>/dev/null && : 2>/dev/null >"$__bstack_tmp/.probe-$$"; '
  + 'then rm -f "$__bstack_tmp/.probe-$$"; export TMPDIR="$__bstack_tmp"; fi; unset __bstack_tmp; ulimit -Sc 0; ';
const pwshPrefix = tmp => `$env:CARGO_TARGET_DIR = $null; try { $bstackTmp = '${tmp.replaceAll("'", "''")}'; `
  + 'New-Item -ItemType Directory -Force -Path $bstackTmp -ErrorAction Stop | Out-Null; '
  + '$bstackProbe = Join-Path $bstackTmp ".probe-$PID"; [IO.File]::WriteAllText($bstackProbe, \'\'); '
  + 'Remove-Item -LiteralPath $bstackProbe -ErrorAction Stop; $env:TMP = $bstackTmp; $env:TEMP = $bstackTmp } catch {}; '
  + 'Remove-Variable bstackTmp, bstackProbe -ErrorAction SilentlyContinue; ';

const SHOW_LANE = 'printf "%s|%s|%s\\n" "${CARGO_TARGET_DIR-unset}" "$TMPDIR" "$(ulimit -Sc)"';

test("#265: in every mode, a Bash call inside a worktree builds in the worktree's own target and writes temp files in the lane, with its command text unchanged", { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('lane-a');
  const cache = fresh('cache');
  fs.mkdirSync(path.join(root, 'crates', 'app'), { recursive: true });
  const inherited = fresh('inherited-tmp');
  for (const cwd of [root, path.join(root, 'crates', 'app')]) {
    const out = runInSession(SHOW_LANE, cwd, cache, { CARGO_TARGET_DIR: '/shared', TMPDIR: inherited });
    assert.deepEqual([out.status, out.stdout, out.stderr], [0, `unset|${path.join(laneDir(cache, root), 'tmp')}|0\n`, ''], cwd);
  }
  for (const permission_mode of ['bypassPermissions', 'auto', 'default', 'acceptEdits', 'plan', 'dontAsk', undefined]) {
    assert.equal(bash('cargo build', root, cache, permission_mode), null, String(permission_mode));
    assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: root, permission_mode }, cache), '', String(permission_mode));
  }
});

test('#265: the env file runs the same lane code the PowerShell rewrite proved, and only inside a worktree', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('same-code');
  const cache = fresh('cache');
  const out = spawnSync(process.execPath, [HOOK, '--bash-lane'], { cwd: root, encoding: 'utf8', env: cacheEnv(cache) });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, bashPrefix(path.join(laneDir(cache, root), 'tmp')), '']);
  const outside = spawnSync(process.execPath, [HOOK, '--bash-lane'], { cwd: tempRoot, encoding: 'utf8', env: cacheEnv(cache) });
  assert.deepEqual([outside.status, outside.stdout], [0, '']);
});

test('#238: from a worktree subfolder that links outside the worktree, the env-file line, the lane script and the guard all see the lane', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('linked');
  const cache = fresh('cache');
  const elsewhere = fresh('elsewhere');
  const link = path.join(root, 'linked-crate');
  fs.symlinkSync(elsewhere, link);
  const out = runInSession(SHOW_LANE, link, cache, { CARGO_TARGET_DIR: '/shared', PWD: link });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, `unset|${path.join(laneDir(cache, root), 'tmp')}|0\n`, '']);
  assert.ok(hasLane({ tool_name: 'Bash', cwd: link, session_id: 's1' }, cache), 'the guard waives the lock only where the lane is set');
});

test('#265: a Bash call outside agent worktrees, in the same session, keeps its environment', { skip: process.platform === 'win32' }, () => {
  const cache = fresh('cache');
  const repo = fresh('plain');
  fs.mkdirSync(path.join(repo, '.claude', 'worktrees', 'w1'), { recursive: true });
  const inherited = fresh('inherited-tmp');
  const core = spawnSync('bash', ['-c', 'ulimit -Sc'], { encoding: 'utf8' }).stdout.trim();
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
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cache, 'bstack', 'sessions', 's1.json'), 'utf8')),
    { envFile: file, node: process.execPath, script: HOOK });
  const nocache = fresh('cache');
  const without = spawnSync(process.execPath, [HOOK, '--env-file'], { input: SESSION_START, encoding: 'utf8', env: { ...cacheEnv(nocache), CLAUDE_ENV_FILE: '' } });
  assert.deepEqual([without.status, without.stdout, without.stderr], [0, '', '']);
  assert.equal(fs.existsSync(path.join(nocache, 'bstack')), false, 'no env file, no record: the guard keeps the target lock');
  for (const input of ['not json', JSON.stringify({ session_id: '../../escape' })]) {
    const odd = spawnSync(process.execPath, [HOOK, '--env-file'], { input, encoding: 'utf8', env: cacheEnv(nocache, { CLAUDE_ENV_FILE: path.join(fresh('session-env'), 'f.sh') }) });
    assert.deepEqual([odd.status, odd.stderr], [0, ''], input);
  }
  assert.equal(fs.existsSync(path.join(nocache, 'bstack', 'sessions')), false);
  const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks.SessionStart.flatMap(h => h.hooks);
  assert.ok(hooks.some(h => h.args?.at(-1) === '--env-file' && h.args.some(a => a.endsWith('/scripts/lane-env.mjs'))), JSON.stringify(hooks));
});

test('a PowerShell call inside a worktree gets the same in PowerShell syntax, with TMP and TEMP', () => {
  const root = fakeLane('lane-ps');
  const cache = fresh('cache');
  assert.equal(pwsh('cargo test', root, cache), pwshPrefix(path.join(laneDir(cache, root), 'tmp')) + 'cargo test');
});

function fakeCargo() {
  const bin = fresh('bin');
  fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\nout="${CARGO_TARGET_DIR:-target}/debug"; mkdir -p "$out" && '
    + `printf '#!/bin/sh\\necho app-ran\\n' > "$out/app" && chmod +x "$out/app"\n`, { mode: 0o755 });
  return bin;
}
const BUILD_AND_RUN = 'cargo build && ./target/debug/app';

test('B1: in a worktree, ./target finds what cargo built even with a shared CARGO_TARGET_DIR inherited', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('target-here');
  const cache = fresh('cache');
  const shared = fresh('shared-target');
  const out = runInSession(BUILD_AND_RUN, root, cache, { PATH: `${fakeCargo()}${path.delimiter}${process.env.PATH}`, CARGO_TARGET_DIR: shared });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, 'app-ran\n', '']);
  assert.deepEqual(fs.readdirSync(shared), []);
});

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

test('a call outside a worktree, from another tool, or from a removed worktree is left alone', () => {
  const cache = fresh('cache');
  const repo = fresh('plain');
  fs.mkdirSync(path.join(repo, '.claude', 'worktrees'), { recursive: true });
  const gone = path.join(repo, '.claude', 'worktrees', 'removed');
  for (const cwd of [repo, path.join(repo, '.claude', 'worktrees'), gone, `${gone}/sub`, undefined]) {
    assert.equal(pwsh('cargo test', cwd, cache), null, cwd);
  }
  const root = fakeLane('other-tool');
  assert.equal(laneCommand({ tool_name: 'Write', tool_input: { command: 'x' }, cwd: root, permission_mode: MODE }, cache), null);
  assert.equal(laneCommand({ tool_name: 'PowerShell', tool_input: {}, cwd: root, permission_mode: MODE }, cache), null);
});

test('#259: only bypass and auto mode get the PowerShell rewrite; a mode that checks the rewritten command against permissions is left alone', () => {
  const root = fakeLane('modes');
  const cache = fresh('cache');
  for (const mode of ['bypassPermissions', 'auto']) assert.notEqual(pwsh('ls', root, cache, mode), null, String(mode));
  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk', undefined]) {
    const input = { tool_name: 'PowerShell', tool_input: { command: 'ls' }, cwd: root, permission_mode: mode };
    assert.equal(laneCommand(input, cache), null, String(mode));
    assert.equal(runHook(input, cache), '', String(mode));
  }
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
    assert.ok(pwsh(command, root, cache).endsWith(`-ErrorAction SilentlyContinue; ${command}`), command);
  }
  if (process.platform === 'win32') return;
  const out = runInSession('CARGO_TARGET_DIR=/own printenv CARGO_TARGET_DIR; echo "[$CARGO_TARGET_DIR]"; TMPDIR=/t printenv TMPDIR', root, cache, { CARGO_TARGET_DIR: '/shared' });
  assert.equal(out.stdout, '/own\n[]\n/t\n');
  assert.ok(fs.statSync(path.join(lane, 'tmp')).isDirectory());
});

test("a worktree path with a quote stays one word in either shell", () => {
  const root = fakeLane("it's");
  const cache = fresh("ca'che");
  const tmp = path.join(laneDir(cache, root), 'tmp');
  assert.ok(pwsh('true', root, cache).startsWith(pwshPrefix(tmp)));
  if (process.platform === 'win32') return;
  const out = runInSession('printenv TMPDIR', root, cache);
  assert.equal(out.stdout.trim(), tmp);
});

test('a backslash in a worktree name on POSIX is part of the name', { skip: process.platform === 'win32' }, () => {
  const parent = path.dirname(fakeLane('fix'));
  const [a, b] = ['fix\\a', 'fix\\b'].map(name => path.join(parent, name));
  for (const dir of [a, b]) fs.mkdirSync(dir);
  assert.deepEqual([laneRoot(a), laneRoot(b)], [a, b]);
  const cache = fresh('cache');
  assert.notEqual(pwsh('true', a, cache), pwsh('true', b, cache));
});

test('a prune that cannot be started does not make the session start fail', () => {
  const script = `import(${JSON.stringify(new URL('../plugins/bstack/scripts/lib/prune-lanes.mjs', import.meta.url).href)})`
    + `.then(m => m.startPrune(${JSON.stringify(path.join(tempRoot, 'no-such-node'))}))`;
  const out = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.deepEqual([out.status, out.stderr], [0, '']);
});

test('the hook output only replaces the command and never decides permission; outside a lane it prints nothing', () => {
  const root = fakeLane('decision');
  const cache = fresh('cache');
  const input = { tool_name: 'PowerShell', tool_input: { command: 'cargo test', description: 'Run tests' }, cwd: root, permission_mode: MODE };
  const out = JSON.parse(runHook(input, cache));
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(out.hookSpecificOutput), ['hookEventName', 'updatedInput']);
  assert.equal(out.hookSpecificOutput.updatedInput.description, 'Run tests');
  assert.equal(runHook({ ...input, cwd: tempRoot }, cache), '');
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
  assert.equal(runHook({ tool_name: 'PowerShell', tool_input: { command: 'true' }, cwd: gone, permission_mode: MODE }, cache), '');
  assert.equal(fs.existsSync(gone), false);
});

test('finding 7: the hook never fails, so it can never block a shell call', () => {
  const root = fakeLane('never-fails');
  const cacheFile = path.join(fresh('cache'), 'not-a-dir');
  fs.writeFileSync(cacheFile, '');
  assert.equal(runHook(null, fresh('cache'), 'not json'), '');
  assert.notEqual(pwshHookCommand('true', root, cacheFile), 'true');
  if (process.platform === 'win32') return;
  const inherited = fresh('inherited-tmp');
  const out = runInSession('echo "$TMPDIR [${CARGO_TARGET_DIR-unset}]"', root, cacheFile, { TMPDIR: inherited, CARGO_TARGET_DIR: '/shared' });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, `${inherited} [unset]\n`, ''], 'a lane that cannot be prepared still drops the shared target dir');
});

test('finding 1: a temp dir made inside a lane is outside every repo', { skip: process.platform === 'win32' }, () => {
  const root = fakeLane('mktemp');
  const cache = fresh('cache');
  const out = runInSession('cd "$(mktemp -d)" && git rev-parse --show-toplevel', root, cache);
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stderr, /not a git repository/);
});

test('proof: two lanes building at once do not share a build directory', { skip: process.platform === 'win32' }, async () => {
  const BUILD = 'out="${CARGO_TARGET_DIR:-$PWD/target}"; mkdir -p "$out"; echo $$ > "$out/owner"; sleep 1; echo "$$ $(cat "$out/owner") $out $TMPDIR $(ulimit -Sc) $(ulimit -Hc)"';
  const cache = fresh('cache');
  const lanes = ['a', 'b'].map(name => fakeLane(name));
  const shared = fresh('shared-target');
  const results = await Promise.all(lanes.map(root => new Promise(resolve => {
    const child = spawn('bash', ['-c', inSession(BUILD, cache)], { cwd: root, env: cacheEnv(cache, { CARGO_TARGET_DIR: shared }) });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', () => resolve(out.trim().split(' ')));
  })));
  const hard = spawnSync('bash', ['-c', 'ulimit -Hc'], { encoding: 'utf8' }).stdout.trim();
  results.forEach(([pid, owner, target, tmp, core, hardCore], i) => {
    assert.equal(owner, pid);
    assert.equal(target, path.join(lanes[i], 'target'));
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

const GONE = () => path.join(tempRoot, 'gone');
function staleLane(lanes, name, worktree = GONE()) {
  fs.mkdirSync(path.join(lanes, name, 'target', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(lanes, name, 'target', 'deep', 'f'), '');
  fs.writeFileSync(path.join(lanes, name, 'worktree'), worktree);
  return path.join(lanes, name);
}

test('round 4: the shell hook never deletes and starts no child process', () => {
  const cache = fresh('cache');
  const stale = staleLane(path.join(cache, 'bstack', 'lanes'), 'old-00000000');
  runHook({ tool_name: 'PowerShell', tool_input: { command: 'true' }, cwd: fakeLane('no-cleanup'), permission_mode: MODE }, cache);
  assert.ok(fs.existsSync(path.join(stale, 'target', 'deep', 'f')));
  assert.doesNotMatch(fs.readFileSync(HOOK, 'utf8'), /child_process|lanes-deleting|spawn/);
});

test('#265: prune removes session records whose env file Claude Code has removed', () => {
  const cache = fresh('cache');
  const live = writeEnvFile(cache);
  const goneFile = path.join(fresh('session-env'), 'sessionstart-hook-0.sh');
  spawnSync(process.execPath, [HOOK, '--env-file'], { input: JSON.stringify({ session_id: 's2' }), env: cacheEnv(cache, { CLAUDE_ENV_FILE: goneFile }) });
  fs.rmSync(goneFile);
  const sessions = path.join(cache, 'bstack', 'sessions');
  fs.writeFileSync(path.join(sessions, 'notes.txt'), 'kept');
  prune(cache);
  assert.deepEqual(fs.readdirSync(sessions).sort(), ['notes.txt', 's1.json']);
  assert.ok(fs.existsSync(live));
});

test('#238: prune keeps a session record whose env file it cannot see for lack of permission; a missing one, or one under a file, is gone', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const cache = fresh('cache');
  const parent = fresh('locked-session-env');
  writeEnvFile(cache, path.join(parent, 'sessionstart-hook-0.sh'));
  const sessions = path.join(cache, 'bstack', 'sessions');
  const file = path.join(fresh('replaced'), 'was-a-folder');
  fs.writeFileSync(file, '');
  for (const [id, envFile] of [['missing', path.join(fresh('session-env'), 'gone.sh')], ['notdir', path.join(file, 'sessionstart-hook-0.sh')]]) {
    fs.writeFileSync(path.join(sessions, `${id}.json`), JSON.stringify({ envFile }));
  }
  fs.chmodSync(parent, 0o000);
  try {
    prune(cache);
  } finally {
    fs.chmodSync(parent, 0o755);
  }
  assert.deepEqual(fs.readdirSync(sessions), ['s1.json']);
});

test('prune removes lanes whose worktree is gone, keeps live lanes and entries that are not lanes', () => {
  const cache = fresh('cache');
  const lanes = path.join(cache, 'bstack', 'lanes');
  const live = fakeLane('live');
  runHook({ tool_name: 'PowerShell', tool_input: { command: 'true' }, cwd: live, permission_mode: MODE }, cache);
  const keep = [path.basename(laneDir(cache, live)), 'notes', 'stale-but-oddly-named', 'short-0000'];
  for (const name of keep.slice(1)) staleLane(lanes, name);
  staleLane(lanes, 'dead-0123abcd');
  fs.mkdirSync(path.join(lanes, 'norecord-00000000'));
  keep.push('norecord-00000000');
  assert.deepEqual(prune(cache), { removed: 1, failed: 0 });
  assert.deepEqual(fs.readdirSync(lanes).sort(), keep.sort());
  assert.deepEqual(prune(fresh('empty-cache')), { removed: 0, failed: 0 });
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
  for (const cache of [linkedLanes, linkedBstack, linkedEntry]) assert.deepEqual(prune(cache), { removed: 0, failed: 0 });
  assert.ok(fs.existsSync(path.join(victim, 'target', 'deep', 'f')));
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
