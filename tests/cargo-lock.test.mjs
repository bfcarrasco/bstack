import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WRAPPER = fileURLToPath(new URL('../plugins/bstack/scripts/cargo-lock.mjs', import.meta.url));
const LOCK_NAME = '.bstack-cargo.lock';

// Stands in for `cargo test`: "builds" this worktree's code into the shared target, then "runs" it once the
// other worktree has built too (or after 3 s, as it never does under the lock). It fails when the binary it
// runs is not the one its own worktree built.
const FAKE_CARGO_TEST = `
import fs from 'node:fs';
import path from 'node:path';
const binary = process.argv[2];
const mine = fs.readFileSync('branch.txt', 'utf8');
fs.writeFileSync(binary, mine);
fs.writeFileSync(binary + '.built-' + mine, '');
const builds = () => fs.readdirSync(path.dirname(binary)).filter(f => f.includes('.built-')).length;
for (const until = Date.now() + 3000; builds() < 2 && Date.now() < until;) await new Promise(r => setTimeout(r, 50));
const ran = fs.readFileSync(binary, 'utf8');
console.log(ran === mine ? 'ok ' + mine : 'FAILED: ' + mine + ' ran ' + ran);
process.exitCode = ran === mine ? 0 : 1;
`;

const tempRoot = tempFolder('bstack-cargo-lock-');
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
const tempDir = name => fs.mkdtempSync(path.join(tempRoot, `${name}-`));

function envWith(targetDir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'CARGO_TARGET_DIR'));
  return targetDir ? { ...env, CARGO_TARGET_DIR: targetDir } : env;
}

function wrapped(args, { cwd, targetDir, env = {}, onStderr = () => {} }) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [WRAPPER, ...args], { cwd, env: { ...envWith(targetDir), ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; onStderr(stderr); });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

function twoWorktrees() {
  const script = path.join(tempDir('bin'), 'fake-cargo-test.mjs');
  fs.writeFileSync(script, FAKE_CARGO_TEST);
  const target = tempDir('target');
  const trees = ['feat-a', 'feat-b'].map(branch => {
    const dir = tempDir(branch);
    fs.writeFileSync(path.join(dir, 'branch.txt'), branch);
    return dir;
  });
  const runBoth = targetDir => Promise.all(trees.map(cwd => wrapped([process.execPath, script, path.join(target, 'test-binary')], { cwd, targetDir })));
  return { target, runBoth };
}

test('two worktrees sharing a target dir each run their own build under the lock', async () => {
  const { target, runBoth } = twoWorktrees();
  const runs = await runBoth(target);
  assert.deepEqual(runs.map(r => [r.code, r.stdout.trim()]), [[0, 'ok feat-a'], [0, 'ok feat-b']]);
  assert.equal(runs.filter(r => /waiting for .*\.bstack-cargo\.lock, held by process \d+/.test(r.stderr)).length, 1);
  assert.equal(fs.existsSync(path.join(target, LOCK_NAME)), false);
});

test('without the lock the same two runs test each other\'s build', async () => {
  const { runBoth } = twoWorktrees();
  const runs = await runBoth(undefined);
  assert.ok(runs.some(r => r.code === 1 && /^FAILED: /.test(r.stdout)), JSON.stringify(runs));
});

test('a lock left by a process that is no longer running is taken over', async () => {
  const target = tempDir('target');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(path.join(target, LOCK_NAME), String(dead));
  const run = await wrapped([process.execPath, '-e', 'console.log("ran")'], { cwd: target, targetDir: target });
  assert.equal(run.code, 0);
  assert.equal(run.stdout.trim(), 'ran');
  assert.match(run.stderr, new RegExp(`taking over .* from process ${dead}, which is no longer running`));
  assert.equal(fs.existsSync(path.join(target, LOCK_NAME)), false);
});

test('a lock held by a running process is waited for, not taken over', async () => {
  const target = tempDir('target');
  const lock = path.join(target, LOCK_NAME);
  fs.writeFileSync(lock, String(process.pid));
  let released = false;
  const releaseOnWait = stderr => { if (!released && /waiting for/.test(stderr)) { released = true; setTimeout(() => fs.rmSync(lock), 500); } };
  const run = await wrapped([process.execPath, '-e', 'console.log("ran")'], { cwd: target, targetDir: target, onStderr: releaseOnWait });
  assert.equal(run.code, 0);
  assert.equal(run.stdout.trim(), 'ran');
  assert.match(run.stderr, new RegExp(`waiting for .*, held by process ${process.pid}`));
  assert.doesNotMatch(run.stderr, /taking over/);
});

test('a lock whose wrapper died while its cargo still runs is waited for, not taken over', async () => {
  const target = tempDir('target');
  const lock = path.join(target, LOCK_NAME);
  const deadWrapper = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lock, `${deadWrapper} ${process.pid}`);
  let released = false;
  const releaseOnWait = stderr => { if (!released && /waiting for/.test(stderr)) { released = true; setTimeout(() => fs.rmSync(lock), 500); } };
  const run = await wrapped([process.execPath, '-e', 'console.log("ran")'], { cwd: target, targetDir: target, onStderr: releaseOnWait });
  assert.equal(run.code, 0);
  assert.match(run.stderr, new RegExp(`held by process ${deadWrapper} and ${process.pid}`));
  assert.doesNotMatch(run.stderr, /taking over/);
});

for (const [name, text] of [['an empty', ''], ['a garbage', 'not a pid']]) {
  test(`#176: ${name} lock is taken over after the delay its message names, and the command runs`, async () => {
    const target = tempDir('target');
    fs.writeFileSync(path.join(target, LOCK_NAME), text);
    const started = Date.now();
    const run = await wrapped([process.execPath, '-e', 'console.log("ran")'], { cwd: target, targetDir: target });
    assert.deepEqual([run.code, run.stdout.trim()], [0, 'ran'], run.stderr);
    const [, seconds] = /taking over .*\.bstack-cargo\.lock, unreadable for (\d+) s: it names no process/.exec(run.stderr) ?? [];
    assert.ok(seconds > 0 && Date.now() - started >= seconds * 1000, run.stderr);
    assert.deepEqual(fs.readdirSync(target), []);
  });

  test(`#176: ${name} takeover lock does not keep a dead process's lock in place`, async () => {
    const target = tempDir('target');
    const lock = path.join(target, LOCK_NAME);
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(lock, String(dead));
    fs.writeFileSync(`${lock}.takeover`, text);
    const run = await wrapped([process.execPath, '-e', 'console.log("ran")'], { cwd: target, targetDir: target });
    assert.deepEqual([run.code, run.stdout.trim()], [0, 'ran'], run.stderr);
    assert.match(run.stderr, /taking over .*\.takeover, unreadable for \d+ s: it names no process/);
    assert.equal(run.stderr.match(new RegExp(`from process ${dead}, which is no longer running`, 'g')).length, 1);
    assert.deepEqual(fs.readdirSync(target), []);
  });
}

test('#176: a takeover lock held by a running process is waited for, with a message that names it', async () => {
  const target = tempDir('target');
  const lock = path.join(target, LOCK_NAME);
  fs.writeFileSync(lock, String(spawnSync(process.execPath, ['-e', '']).pid));
  fs.writeFileSync(`${lock}.takeover`, String(process.pid));
  let released = false;
  const releaseOnWait = stderr => { if (!released && /waiting for/.test(stderr)) { released = true; setTimeout(() => fs.rmSync(`${lock}.takeover`), 500); } };
  const run = await wrapped([process.execPath, '-e', 'console.log("ran")'], { cwd: target, targetDir: target, onStderr: releaseOnWait });
  assert.deepEqual([run.code, run.stdout.trim()], [0, 'ran'], run.stderr);
  assert.equal(run.stderr.match(new RegExp(`waiting for .*\\.takeover, held by process ${process.pid}`, 'g')).length, 1);
});

test('#176: a lock that names a running process before the delay is over is waited for', async () => {
  const target = tempDir('target');
  const lock = path.join(target, LOCK_NAME);
  fs.writeFileSync(lock, '');
  setTimeout(() => fs.writeFileSync(lock, String(process.pid)), 400);
  let released = false;
  const releaseOnWait = stderr => { if (!released && /waiting for/.test(stderr)) { released = true; setTimeout(() => fs.rmSync(lock), 2500); } };
  const run = await wrapped([process.execPath, '-e', 'console.log("ran")'], { cwd: target, targetDir: target, onStderr: releaseOnWait });
  assert.deepEqual([run.code, run.stdout.trim()], [0, 'ran'], run.stderr);
  assert.match(run.stderr, new RegExp(`waiting for .*, held by process ${process.pid}`));
  assert.doesNotMatch(run.stderr, /taking over/);
});

// The wrapper can only write the command's pid into the lock once the command has started, so the command
// reads the lock until it names two processes (or 10 s pass) instead of racing that write (#182).
const PRINT_LOCK_ONCE_IT_NAMES_TWO = `
const fs = require('fs');
const read = () => { try { return fs.readFileSync(process.argv[1], 'utf8').trim(); } catch { return ''; } };
let owners = read();
for (const until = Date.now() + 10000; owners.split(/\\s+/).length < 2 && Date.now() < until; owners = read()) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
console.log(owners + ' ' + process.pid);
`;

test('while the command runs, the lock names the wrapper and the command', async () => {
  const target = tempDir('target');
  const run = await wrapped([process.execPath, '-e', PRINT_LOCK_ONCE_IT_NAMES_TWO, path.join(target, LOCK_NAME)], { cwd: target, targetDir: target });
  const [wrapperPid, childPid, ownPid] = run.stdout.trim().split(/\s+/);
  assert.equal(childPid, ownPid);
  assert.notEqual(wrapperPid, ownPid);
});

test('without CARGO_TARGET_DIR the wrapper only runs the command and passes its exit code', async () => {
  const cwd = tempDir('plain');
  const run = await wrapped([process.execPath, '-e', 'console.log("out"); process.exit(3)'], { cwd, targetDir: undefined });
  assert.deepEqual([run.code, run.stdout.trim(), run.stderr], [3, 'out', '']);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

const hasCargo = spawnSync('cargo', ['--version']).status === 0;

function crateWorktree(lib, body = `"${lib}"`) {
  const dir = tempDir('crate');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "branchy"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(dir, 'src', 'lib.rs'), `pub fn status() -> &'static str { ${body} }\n`);
  fs.writeFileSync(path.join(dir, 'tests', 'own.rs'), '#[test]\nfn status_is_ok() { assert_eq!(branchy::status(), "ok"); }\n');
  return dir;
}

test('real cargo: a test that fails only on one worktree fails there, also when run after the other', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const passing = crateWorktree('ok');
  const failing = crateWorktree('broken');
  const cargoTest = cwd => wrapped(['cargo', 'test', '--offline', '--quiet'], { cwd, targetDir: target });
  const first = await cargoTest(passing);
  const second = await cargoTest(failing);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.notEqual(second.code, 0, second.stdout + second.stderr);
  assert.match(second.stdout + second.stderr, /left: "broken"/);
});

const libTime = dir => fs.statSync(path.join(dir, 'src', 'lib.rs')).mtimeMs;
const compiled = run => /Compiling branchy/.test(run.stderr);

test('real cargo: each worktree keeps its own build in the shared target, so going back to one builds nothing and marks nothing again', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const [passing, failing] = [crateWorktree('ok'), crateWorktree('broken')];
  const cargoTest = cwd => wrapped(['cargo', 'test', '--offline'], { cwd, targetDir: target });
  const firstRuns = [await cargoTest(passing), await cargoTest(failing)];
  const inSlots = [libTime(passing), libTime(failing)];
  const runs = [...firstRuns, await cargoTest(passing), await cargoTest(failing)];
  assert.deepEqual(runs.map(r => r.code === 0), [true, false, true, false], runs.map(r => r.stderr).join('\n'));
  assert.deepEqual(runs.map(compiled), [true, true, false, false]);
  assert.deepEqual([libTime(passing), libTime(failing)], inSlots);
  assert.equal(fs.existsSync(path.join(target, '.bstack-cargo.last')), false);
});

test('real cargo: with every slot in use, the worktree unused longest gives its slot up and the one that takes it is rebuilt from its own sources', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const [passing, failing] = [crateWorktree('ok'), crateWorktree('broken')];
  const cargoTest = cwd => wrapped(['cargo', 'test', '--offline'], { cwd, targetDir: target, env: { BSTACK_CARGO_SLOTS: '1' } });
  const first = await cargoTest(passing);
  const written = libTime(failing);
  await new Promise(r => setTimeout(r, 20));
  const second = await cargoTest(failing);
  const third = await cargoTest(passing);
  assert.deepEqual([first, second, third].map(r => r.code === 0), [true, false, true], second.stderr + third.stderr);
  assert.ok(libTime(failing) > written);
  assert.match(second.stderr, /build slot 0 goes from .* to .*, whose sources are marked as changed/);
  assert.deepEqual([second, third].map(compiled), [true, true]);
});

function linkInto(dir, name, to) {
  fs.symlinkSync(to, path.join(dir, name), 'junction');
}

function moveBehindLink(dir, name) {
  fs.renameSync(path.join(dir, name), path.join(dir, 'real'));
  linkInto(dir, name, path.join(dir, 'real'));
}

test('#176 real cargo: looping links end, and the files behind links are marked like the ones next to them', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const mine = crateWorktree('ok');
  const outside = tempDir('outside');
  const files = [path.join(outside, 'shared.rs'), ...['src/lib.rs', 'tests/own.rs'].map(file => path.join(mine, file))];
  fs.writeFileSync(files[0], '');
  const old = new Date('2020-01-01T00:00:00Z');
  for (const file of files) fs.utimesSync(file, old, old);
  for (const [name, to] of [['up', '.'], ['across', 'tests'], ['itself', 'src/itself'], ['gone', 'nowhere']]) linkInto(path.join(mine, 'src'), name, path.join(mine, to));
  linkInto(path.join(mine, 'tests'), 'back', path.join(mine, 'src'));
  linkInto(path.join(mine, 'tests'), 'outside', outside);
  const run = await wrapped(['cargo', 'test', '--offline', '--quiet'], { cwd: mine, targetDir: tempDir('cargo-target') });
  assert.equal(run.code, 0, run.stderr);
  for (const file of files) assert.ok(fs.statSync(file).mtimeMs > old.getTime(), file);
});

test('#176 real cargo: a worktree whose code is behind links tests its own code, also when a link leads to the target dir', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const layouts = {
    src: dir => moveBehindLink(dir, 'src'),
    tests: dir => moveBehindLink(dir, 'tests'),
    'a helper crate': (dir, says) => {
      const helper = path.join(dir, 'helper');
      fs.mkdirSync(path.join(helper, 'src'), { recursive: true });
      fs.writeFileSync(path.join(helper, 'Cargo.toml'), '[package]\nname = "helper"\nversion = "0.1.0"\nedition = "2021"\n');
      fs.writeFileSync(path.join(helper, 'src', 'lib.rs'), `pub fn status() -> &'static str { "${says}" }\n`);
      fs.appendFileSync(path.join(dir, 'Cargo.toml'), '[dev-dependencies]\nhelper = { path = "tests/helper" }\n');
      fs.writeFileSync(path.join(dir, 'src', 'lib.rs'), '');
      fs.writeFileSync(path.join(dir, 'tests', 'own.rs'), '#[test]\nfn status_is_ok() { assert_eq!(helper::status(), "ok"); }\n');
      linkInto(path.join(dir, 'tests'), 'helper', helper);
    },
    'the target dir': dir => linkInto(path.join(dir, 'src'), 'up', dir),
  };
  for (const [layout, change] of Object.entries(layouts)) {
    const [passing, failing] = ['ok', 'broken'].map(says => {
      const dir = crateWorktree(says);
      change(dir, says);
      return dir;
    });
    const target = path.join(failing, 'target');
    const runs = [];
    for (const cwd of [passing, failing, failing, passing]) runs.push(await wrapped(['cargo', 'test', '--offline', '--quiet'], { cwd, targetDir: target, env: { BSTACK_CARGO_SLOTS: '1' } }));
    assert.deepEqual(runs.map(r => r.code === 0), [true, false, false, true], `${layout}\n${runs.map(r => r.stdout + r.stderr).join('\n')}`);
  }
});

test('real cargo: a command outside the slots marks sources only when another worktree built last, and cargo fmt never does', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const [mine, other] = [crateWorktree('ok'), crateWorktree('ok')];
  const cargo = (cwd, ...args) => wrapped(['cargo', ...args], { cwd, targetDir: target });
  await cargo(mine, 'rustdoc', '--offline', '--quiet');
  const afterFirst = libTime(mine);
  await cargo(mine, 'rustdoc', '--offline', '--quiet');
  await cargo(mine, 'fmt', '--version');
  assert.equal(libTime(mine), afterFirst);
  await cargo(other, 'rustdoc', '--offline', '--quiet');
  await new Promise(r => setTimeout(r, 20));
  await cargo(mine, 'rustdoc', '--offline', '--quiet');
  assert.ok(libTime(mine) > afterFirst);
});

test('real cargo: a cargo run builds in its worktree\'s slot and marks nothing after its first run', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const [mine, other] = ['mine', 'other'].map(says => appWorktree(`println!("${says}");`));
  const firstRun = await cargoRun(mine, target);
  const inSlot = libTime(mine);
  const runs = [firstRun, await cargoRun(other, target), await cargoRun(mine, target)];
  assert.deepEqual(runs.map(r => r.stdout.trim()), ['mine', 'other', 'mine'], runs.map(r => r.stderr).join('\n'));
  assert.equal(libTime(mine), inSlot);
  assert.equal(fs.existsSync(path.join(target, LOCK_NAME)), false);
});

test('real cargo: with a wrapper of the user\'s own, a cargo run counts as the last builder, so the next run of its worktree marks nothing', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const mine = crateWorktree('ok');
  await wrapped(['cargo', 'test', '--offline', '--quiet'], { cwd: mine, targetDir: target });
  const ownWrapper = path.join(target, '.bstack-cargo-slots', 'rustc-wrapper');
  const cargo = (...args) => wrapped(['cargo', ...args], { cwd: mine, targetDir: target, env: { RUSTC_WORKSPACE_WRAPPER: ownWrapper } });
  await cargo('test', '--offline', '--quiet');
  fs.writeFileSync(path.join(target, '.bstack-cargo.last'), 'another worktree');
  const beforeRun = libTime(mine);
  await cargo('run', '--offline', '--quiet');
  assert.ok(libTime(mine) > beforeRun);
  const afterRun = libTime(mine);
  await new Promise(r => setTimeout(r, 20));
  await cargo('test', '--offline', '--quiet');
  assert.equal(libTime(mine), afterRun);
});

const hasClippy = hasCargo && spawnSync('cargo', ['clippy', '--version']).status === 0;

test('real cargo: clippy reports each worktree\'s own code, also right after another worktree\'s clean run, and marks nothing after its first run', { skip: !hasClippy && 'cargo clippy is not installed' }, async () => {
  const target = tempDir('cargo-target');
  const flagged = crateWorktree('flagged', 'return "ok";');
  const clean = crateWorktree('ok');
  const clippy = cwd => wrapped(['cargo', 'clippy', '--offline', '--', '-D', 'warnings'], { cwd, targetDir: target });
  const firstRuns = [await clippy(clean), await clippy(flagged)];
  const inSlots = [libTime(clean), libTime(flagged)];
  const runs = [...firstRuns, await clippy(clean), await clippy(flagged)];
  assert.deepEqual(runs.map(r => r.code === 0), [true, false, true, false], runs.map(r => r.stderr).join('\n'));
  assert.match(runs[1].stderr, /needless.return/);
  assert.deepEqual([libTime(clean), libTime(flagged)], inSlots);
});
// A program named cargo that is node.
function fakeCargo() {
  const dir = tempDir('cargo-bin');
  const bin = path.join(dir, 'cargo');
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  return bin;
}

function appWorktree(main) {
  const dir = crateWorktree('ok');
  fs.writeFileSync(path.join(dir, 'src', 'main.rs'), `fn main() { ${main} }\n`);
  return dir;
}

const cargoRun = (cwd, targetDir, { args = [], ...options } = {}) => wrapped(['cargo', 'run', '--offline', '--quiet', ...args], { cwd, targetDir, ...options });

test('#317 real cargo: more worktrees than build slots start cargo run at once, and each runs its own app', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const numbers = ['1', '2', '3', '4'];
  const worktrees = numbers.map(n => appWorktree(`println!("${n}");`));
  for (let round = 1; round <= 5; round++) {
    const runs = await Promise.all(worktrees.map(cwd => cargoRun(cwd, target, { env: { BSTACK_CARGO_SLOTS: '2' } })));
    assert.deepEqual(runs.map(r => r.stdout.trim()), numbers, `round ${round}\n${runs.map(r => r.stderr).join('\n')}`);
  }
});

test('#861 real cargo: a shell command that builds and then runs the app under the lock gets its own worktree\'s app', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const trees = { first: appWorktree('println!("first")'), second: appWorktree('println!("second")') };
  const app = path.join(target, 'debug', process.platform === 'win32' ? 'branchy.exe' : 'branchy');
  const buildAndRun = `const run = (...a) => require('child_process').execFileSync(...a, { stdio: 'inherit' }); run('cargo', ['build', '--offline', '--quiet']); run(process.argv[1], []);`;
  const ran = [];
  for (const tree of ['first', 'second', 'first']) ran.push((await wrapped([process.execPath, '-e', buildAndRun, app], { cwd: trees[tree], targetDir: target })).stdout.trim());
  assert.deepEqual(ran, ['first', 'second', 'first']);
});

test('real cargo: a wrapped cargo run of an app that keeps running does not hold up other worktrees, nor a second run of its own', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const worktree = appWorktree('println!("server listening"); if std::env::args().len() == 1 { std::io::stdin().read_line(&mut String::new()).unwrap(); println!("server stopped"); }');
  const other = appWorktree('println!("other");');
  const server = spawn(process.execPath, [WRAPPER, 'cargo', 'run', '--offline', '--quiet'], { cwd: worktree, env: envWith(target) });
  const closed = new Promise(resolve => server.on('close', resolve));
  let serverOut = '';
  try {
    await new Promise(resolve => server.stdout.on('data', d => { serverOut += d; resolve(); }));
    const otherTest = await wrapped(['cargo', 'test', '--offline', '--quiet'], { cwd: other, targetDir: target });
    assert.equal(otherTest.code, 0, otherTest.stderr);
    const runs = [await cargoRun(other, target), await cargoRun(worktree, target, { args: ['--', 'once'] })];
    assert.deepEqual(runs.map(r => r.stdout.trim()), ['other', 'server listening'], runs.map(r => r.stderr).join('\n'));
    assert.doesNotMatch(otherTest.stderr + runs.map(r => r.stderr).join(''), /waiting for/);
    assert.equal(server.exitCode, null);
  } finally {
    server.stdin.end('stop\n');
    await closed;
  }
  assert.match(serverOut, /server stopped/);
});

test('real cargo: stopping the wrapper of a cargo run stops the app', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const worktree = appWorktree('println!("started"); std::thread::sleep(std::time::Duration::from_secs(60)); println!("ended by itself");');
  const server = spawn(process.execPath, [WRAPPER, 'cargo', 'run', '--offline', '--quiet'], { cwd: worktree, env: envWith(target) });
  const closed = new Promise(resolve => server.on('close', resolve));
  let serverOut = '';
  await new Promise(resolve => server.stdout.on('data', d => { serverOut += d; resolve(); }));
  server.kill('SIGTERM');
  assert.notEqual(await closed, 0);
  assert.equal(serverOut, 'started\n');
});

test('real cargo: a wrapped cargo run waits for another worktree\'s build and then runs its own app', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const mine = appWorktree('println!("mine");');
  const other = appWorktree('println!("other");');
  fs.writeFileSync(path.join(other, 'build.rs'), 'fn main() { std::thread::sleep(std::time::Duration::from_secs(2)); }\n');
  const building = wrapped(['cargo', 'build', '--offline', '--quiet'], { cwd: other, targetDir: target });
  while (!fs.existsSync(path.join(target, LOCK_NAME))) await new Promise(r => setTimeout(r, 10));
  const run = await cargoRun(mine, target);
  assert.equal((await building).code, 0);
  assert.match(run.stderr, /waiting for .*\.bstack-cargo\.lock, held by process/);
  assert.equal(run.stdout.trim(), 'mine');
});

test('real cargo: the app gets its own arguments, name and exit code, and cargo the --config options before or after run', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const mine = appWorktree('println!("{} {:?}", env!("FROM_CONFIG"), std::env::args().collect::<Vec<_>>()); std::process::exit(7);');
  const config = ['--config', 'env.FROM_CONFIG="set"'];
  for (const args of [[...config, 'run', '--offline', '--quiet', 'a b', '--config', 'c'], ['run', '--offline', '--quiet', ...config, '--', 'a b', '--config', 'c']]) {
    const run = await wrapped(['cargo', ...args], { cwd: mine, targetDir: target });
    assert.equal(run.code, 7, run.stderr);
    assert.match(run.stdout.trim(), /^set \["[^"]*debug\/+branchy", "a b", "--config", "c"\]$/);
  }
});

test('real cargo: a cargo run with a runner of the user\'s own for its target is refused, one for another target is not', { skip: !hasCargo && 'cargo is not on PATH' }, async () => {
  const target = tempDir('cargo-target');
  const mine = appWorktree('println!("mine");');
  const host = /^host: (.+)$/m.exec(spawnSync('cargo', ['-vV'], { encoding: 'utf8' }).stdout)[1].trim();
  const other = host === 'wasm32-unknown-unknown' ? 'wasm32-wasip1' : 'wasm32-unknown-unknown';
  const envRunner = triple => `CARGO_TARGET_${triple.toUpperCase().replaceAll('-', '_')}_RUNNER`;
  fs.mkdirSync(path.join(mine, '.cargo'));
  for (const [fileTriple, env, args, refusal, prints = ''] of [
    [host, {}, [], new RegExp(`refuses this cargo run: target\\.${host}\\.runner`)],
    [other, {}, [], null, 'mine'],
    [other, { [envRunner(host)]: 'echo' }, [], new RegExp(`refuses this cargo run: ${envRunner(host)}`)],
    [host, {}, ['--target', other], null],
    [host, {}, ['serve', '--target', 'prod'], new RegExp(`refuses this cargo run: target\\.${host}\\.runner`)],
    [host, {}, ['-qp', 'branchy', '--bin', 'branchy', 'serve', '--config', 'prod.toml'], new RegExp(`refuses this cargo run: target\\.${host}\\.runner`)],
    [other, {}, ['--bin', 'branchy', 'serve', '--config', 'prod.toml', '--target', other, '--target-dir', 'elsewhere'], null, 'mine'],
    [other, {}, ['--config', 'target."cfg(any(windows, unix))".runner="echo"'], /cargo refuses this run if target\.cfg\(any\(windows, unix\)\)\.runner applies[^]*several matching instances/],
  ]) {
    fs.writeFileSync(path.join(mine, '.cargo', 'config.toml'), `[target.${fileTriple}]\nrunner = "echo"\n`);
    const run = await cargoRun(mine, target, { args, env });
    if (refusal) assert.match(run.stderr, refusal);
    else assert.doesNotMatch(run.stderr, /refuses|does not tell its config/);
    if (refusal) assert.notEqual(run.code, 0);
    assert.equal(run.stdout.trim(), prints, run.stderr);
  }
});

test('#238: cargo --target-dir is the dir cargo builds into, so the lock is taken there and not on CARGO_TARGET_DIR', async () => {
  const cargo = fakeCargo();
  const fromEnv = tempDir('env-target');
  const given = tempDir('given-target');
  const underC = path.join(given, 'sub', 't');
  fs.mkdirSync(path.dirname(underC));
  const locked = `const fs = require('fs'); console.log(${JSON.stringify([given, fromEnv, underC])}.map(d => fs.existsSync(d + '/${LOCK_NAME}') ? 'locked' : '-').join(' '))`;
  for (const [args, targetDir, expected] of [
    [['build', '--target-dir', given], fromEnv, 'locked - -'],
    [['build', `--target-dir=${given}`], undefined, 'locked - -'],
    [['test', '--', '--target-dir', given], fromEnv, '- locked -'],
    [['build', '-C', 'sub', '--target-dir', 't'], fromEnv, '- - locked'],
    [['build', '-Csub', '--target-dir', 't'], fromEnv, '- - locked'],
  ]) {
    const run = await wrapped([cargo, '-e', locked, ...args], { cwd: given, targetDir });
    assert.deepEqual([run.code, run.stdout.trim()], [0, expected], `${args.join(' ')} with CARGO_TARGET_DIR=${targetDir}\n${run.stderr}`);
  }
});

// The order and the bases checked against `cargo metadata`'s target_directory with cargo 1.100.
test('#238: cargo-lock locks the target dir cargo reads from --config, CARGO_BUILD_TARGET_DIR and the nearest .cargo/config.toml, in cargo\'s order', async () => {
  const cargo = fakeCargo();
  const root = tempDir('config-target');
  const crate = path.join(root, 'ws', 'crate');
  const cargoHome = path.join(root, 'cargo-home');
  for (const dir of [path.join(root, 'ws', '.cargo'), path.join(crate, 'sub'), cargoHome]) fs.mkdirSync(dir, { recursive: true });
  const writeConfig = (dir, text) => (text === null ? fs.rmSync(path.join(dir, 'config.toml'), { force: true }) : fs.writeFileSync(path.join(dir, 'config.toml'), text));
  const at = {
    file: path.join(root, 'ws', 'from-file'), home: path.join(root, 'from-home'), cli: path.join(crate, 'from-cli'),
    buildEnv: path.join(crate, 'from-build-env'), env: path.join(crate, 'from-env'), sub: path.join(crate, 'sub', 'from-cli'),
  };
  const report = `const fs = require('fs'); const at = ${JSON.stringify(at)}; console.log(Object.keys(at).filter(k => fs.existsSync(at[k] + '/${LOCK_NAME}')).join(' ') || '-')`;
  const run = (args, env = {}) => new Promise(resolve => {
    const child = spawn(process.execPath, [WRAPPER, cargo, '-e', report, ...args], { cwd: crate, env: { ...envWith(undefined), CARGO_BUILD_TARGET_DIR: '', CARGO_HOME: cargoHome, ...env } });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', () => resolve(out.trim()));
  });
  const fileSays = "[profile.dev]\ndebug = 1\n\n[build]\njobs = 2\ntarget-dir = 'from-file'\n";
  for (const [file, home, args, env, expected] of [
    [fileSays, null, ['build'], {}, 'file'],
    ['build.target-dir = "from-file"\n', null, ['test'], {}, 'file'],
    ['build = { jobs = 2, target-dir = "from-file" }\n', null, ['build'], {}, 'file'],
    [null, '[build]\ntarget-dir = "from-home"\n', ['build'], {}, 'home'],
    [fileSays, '[build]\ntarget-dir = "from-home"\n', ['build'], {}, 'file'],
    [fileSays, null, ['build'], { CARGO_BUILD_TARGET_DIR: 'from-build-env' }, 'buildEnv'],
    [fileSays, null, ['build', '--config', "build.target-dir='from-cli'"], { CARGO_BUILD_TARGET_DIR: 'from-build-env' }, 'cli'],
    [fileSays, null, ['test', "--config=build.target-dir = 'x'", '--config', 'build.target-dir="from-cli"'], {}, 'cli'],
    [fileSays, null, ['build', '--config', "build.target-dir='from-cli'"], { CARGO_TARGET_DIR: at.env }, 'env'],
    [fileSays, null, ['build', '-C', 'sub', '--config', "build.target-dir='from-cli'"], {}, 'sub'],
    [fileSays, null, ['build', '--', '--config', "build.target-dir='from-cli'"], {}, 'file'],
    ['[target.x]\ntarget-dir = "from-file"\n# [build] target-dir = "from-file"\n', null, ['build'], {}, '-'],
  ]) {
    writeConfig(path.join(root, 'ws', '.cargo'), file);
    writeConfig(cargoHome, home);
    assert.equal(await run(args, env), expected, `${args.join(' ')} ${JSON.stringify(env)}\n${file}\n${home}`);
  }
});

test('under the lock the command\'s exit code passes through and the lock is released', async () => {
  const target = tempDir('target');
  const run = await wrapped([process.execPath, '-e', 'process.exit(4)'], { cwd: target, targetDir: target });
  assert.deepEqual([run.code, run.stderr], [4, '']);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('#594 real cargo: a test run given to bounded-run through the lock gives a handle, then the failed test, its panic and the result', { skip: !hasCargo && 'cargo is not on PATH' }, () => {
  const crate = tempDir('bounded');
  fs.mkdirSync(path.join(crate, 'src'));
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "bounded"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), '#[test] fn good() {}\n#[test] fn bad() { assert_eq!(1, 2, "numbers differ"); }\n#[test] fn slow() { std::thread::sleep(std::time::Duration::from_secs(3)); }\n');
  const runs = tempDir('runs');
  const env = { ...envWith(tempDir('target')), TMPDIR: runs, TEMP: runs, TMP: runs, XDG_CACHE_HOME: runs, LOCALAPPDATA: runs };
  const bounded = (...args) => spawnSync(process.execPath, [path.join(path.dirname(WRAPPER), 'bounded-run.mjs'), ...args], { cwd: crate, encoding: 'utf8', env });
  const first = bounded('run', '--for', '1', process.execPath, WRAPPER, 'cargo', 'test');
  assert.equal(first.status, 75, first.stdout + first.stderr);
  const done = bounded('wait', / wait ([0-9a-f]{8})\s*$/.exec(first.stdout)[1]);
  assert.equal(done.status, 101, done.stdout + done.stderr);
  for (const line of [/^test bad \.\.\. FAILED$/m, /panicked at/, /numbers differ/, /^test result: FAILED\. 2 passed; 1 failed/m]) assert.match(done.stdout, line);
  assert.doesNotMatch(done.stdout, /test good/);
});
