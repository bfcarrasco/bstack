#!/usr/bin/env node
// Runs a command while holding an exclusive lock on <target dir>/.bstack-cargo.lock (the dir cargo builds into), build and run
// together. Cargo's own lock covers compiling only, so worktrees sharing one target dir otherwise rebuild
// each other's test binaries between build and run (#153). Worktrees of one workspace also get the same
// build hashes, and cargo judges freshness by mtime, so a worktree whose sources are older than another's
// build would run that build. So each worktree builds its workspace crates into a build slot of its own,
// next to the dependencies all of them share: cargo names a workspace member's artifacts after the path of
// RUSTC_WORKSPACE_WRAPPER too, and every slot has that pass-through program at its own path. Clippy, whose
// cargo command sets that variable itself, gets the slot as a --cfg, which it records with its result. A
// worktree that takes a slot over has its workspace sources marked as changed; so has a command that
// cannot use a slot, when another worktree built last. A program other than cargo, such as a shell that
// builds and copies the app, counts as one: the workspace of the current directory is marked.
// The app of a `cargo run` may run for hours and cargo builds every worktree's app at one path, so cargo starts this script as
// its runner: under the lock it starts a copy of the app just built, then releases the lock.
// With BSTACK_APP_RUNNER, a command as a JSON list, cargo hands the app to that command under the lock instead (the preview launcher, #528).
// Without a target dir, or for a cargo command that builds nothing, it only runs the command.
// Usage: node cargo-lock.mjs cargo test --workspace --locked
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildsNothing, cargoSubcommand, cfgRunners, configArgTargetDir, configFileTargetDir, isCargo, optionValues, ownRunner, runsApp, withConfig } from './lib/cargo.mjs';

const LOCK_NAME = '.bstack-cargo.lock';
const LAST_BUILDER_NAME = '.bstack-cargo.last';
const SLOTS_NAME = '.bstack-cargo.slots';
const SLOT_DIR = '.bstack-cargo-slots';
const SLOT_COUNT = Number(process.env.BSTACK_CARGO_SLOTS) || 6;
const EXE = process.platform === 'win32' ? '.exe' : '';
const BUILDS_WITH_RUSTC = /^(build|b|check|c|test|t|bench|doc|d|run|r|rustc)$/;
const PASS_THROUGH = `use std::process::{exit, Command};
fn main() {
    let mut args = std::env::args_os().skip(1);
    let rustc = args.next().expect("cargo passes rustc first");
    exit(Command::new(rustc).args(args).status().expect("rustc starts").code().unwrap_or(1));
}
`;
const RUN_BUILT_APP = '--run-built-app';
const COPY_IN_USE = /^(EBUSY|ETXTBSY|EPERM|EACCES)$/;
const MAX_COPIES = 64;
const CHILD_RECORD_WAIT_MS = 1000;
const POLL_MS = 250;
const UNREADABLE_WAIT_MS = 2000;
const WORKSPACE_SOURCES = ['src', 'tests', 'benches', 'examples', 'build.rs', 'Cargo.toml'];
const say = msg => process.stderr.write(`bstack cargo-lock: ${msg}\n`);

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// null when the file is gone or cannot be opened, [] when what it holds names no process.
function ownersOf(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\s+/).filter(word => /^[1-9]\d{0,9}$/.test(word)).map(Number);
  } catch {
    return null;
  }
}

const unreadableSince = new Map();

// Why nobody holds this lock, or null. One that names no process may still be changing, so it counts only after a wait.
function staleReason(file) {
  const owners = ownersOf(file);
  if (owners?.length !== 0) {
    unreadableSince.delete(file);
    return owners && !owners.some(alive) ? ` from process ${owners.join(' and ')}, which is no longer running` : null;
  }
  if (!unreadableSince.has(file)) unreadableSince.set(file, performance.now());
  return performance.now() - unreadableSince.get(file) >= UNREADABLE_WAIT_MS ? `, unreadable for ${UNREADABLE_WAIT_MS / 1000} s: it names no process` : null;
}

// A hard link appears atomically with the owner's pid already in it, so no reader sees an empty lock.
function claim(file) {
  const mine = `${file}.${process.pid}`;
  fs.writeFileSync(mine, String(process.pid));
  try {
    fs.linkSync(mine, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

// The lock names the child too, so a wrapper killed hard (which on Windows leaves cargo running) still holds it.
function recordChild(file, childPid) {
  const next = `${file}.${process.pid}`;
  try {
    fs.writeFileSync(next, `${process.pid} ${childPid}`);
    fs.renameSync(next, file);
  } catch {
    fs.rmSync(next, { force: true });
  }
}

function removeIfStale(file) {
  const reason = staleReason(file);
  if (!reason) return;
  say(`taking over ${file}${reason}`);
  fs.rmSync(file, { force: true });
}

// Only the holder of the takeover lock may delete a lock it did not create, and only after it read it as
// stale while holding it; so a lock taken over by a live process is never deleted by a second waiter.
// Returns the lock that stands in the way.
function takeOver(file) {
  const takeover = `${file}.takeover`;
  if (!claim(takeover)) {
    removeIfStale(takeover);
    return takeover;
  }
  try {
    removeIfStale(file);
  } finally {
    fs.rmSync(takeover, { force: true });
  }
  return file;
}

async function acquire(file) {
  const told = new Set();
  while (!claim(file)) {
    const held = staleReason(file) ? takeOver(file) : file;
    const owners = ownersOf(held);
    if (owners?.length && !told.has(held)) {
      say(`waiting for ${held}, held by process ${owners.join(' and ')}`);
      told.add(held);
    }
    await sleep(POLL_MS);
  }
}

function release(file, wrapperPid = process.pid) {
  if (ownersOf(file)?.[0] === wrapperPid) fs.rmSync(file, { force: true });
}

const optionValue = (args, name) => optionValues(args, name)[0];

const readOrNull = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

// Cargo's order: --target-dir, CARGO_TARGET_DIR, --config, CARGO_BUILD_TARGET_DIR, then config files.
function cargoTargetDir(args, env) {
  const cwd = path.resolve(optionValue(args, '-C') ?? '.');
  const fromCwd = optionValue(args, '--target-dir') || env.CARGO_TARGET_DIR || configArgTargetDir(args) || env.CARGO_BUILD_TARGET_DIR;
  if (fromCwd) return path.resolve(cwd, fromCwd);
  const cargoHome = env.CARGO_HOME ? path.resolve(env.CARGO_HOME) : path.join(os.homedir(), '.cargo');
  const file = configFileTargetDir(cwd, { resolve: path.resolve, readFile: readOrNull, cargoHome });
  return file ? path.resolve(file.base, file.dir) : undefined;
}

function workspaceOf(program, args) {
  const manifest = optionValue(args, '--manifest-path');
  const cwd = path.resolve(optionValue(args, '-C') ?? '.');
  const metadata = spawnSync(program, ['metadata', '--no-deps', '--format-version', '1', ...(manifest ? ['--manifest-path', manifest] : [])], { cwd, encoding: 'utf8' });
  if (metadata.status !== 0) return { root: null, members: [] };
  const { workspace_root: root, packages } = JSON.parse(metadata.stdout);
  return { root: root ?? null, members: packages.map(p => path.dirname(p.manifest_path)) };
}

function statOrNull(entry) {
  try {
    return fs.statSync(entry, { throwIfNoEntry: false }) ?? null;
  } catch (e) {
    if (e.code === 'ELOOP') return null;
    throw e;
  }
}

// external: only the native call tells one directory under two spellings (Windows drive or case), and it fails on RAM disks.
function realDir(dir) {
  try { return fs.realpathSync.native(dir); } catch { return fs.realpathSync(dir); }
}

function touch(entry, now, visited) {
  const stat = statOrNull(entry);
  if (!stat) return;
  if (!stat.isDirectory()) {
    fs.utimesSync(entry, now, now);
    return;
  }
  const dir = realDir(entry);
  if (visited.has(dir)) return;
  visited.add(dir);
  for (const name of fs.readdirSync(dir)) touch(path.join(dir, name), now, visited);
}

// Links are followed, as cargo compiles what is behind them. Artifacts marked as new as the sources would count as built
// from them, so the walk skips the target dir.
function touchSources(members, target) {
  const now = new Date();
  const visited = new Set([realDir(target)]);
  for (const member of members) {
    for (const name of WORKSPACE_SOURCES) touch(path.join(member, name), now, visited);
  }
}

function markSourcesChanged({ root, members }, target) {
  const lastBuilder = path.join(target, LAST_BUILDER_NAME);
  if (root && readOrNull(lastBuilder) === root) return;
  touchSources(members, target);
  if (root) fs.writeFileSync(lastBuilder, root);
  else fs.rmSync(lastBuilder, { force: true });
}

// The slot of this workspace root, or the one unused longest. `taken` says its artifacts are another worktree's.
function slotOf(target, root) {
  const file = path.join(target, SLOTS_NAME);
  let slots = [];
  try { slots = JSON.parse(fs.readFileSync(file, 'utf8')).slice(0, SLOT_COUNT); } catch { slots = []; }
  const used = i => slots[i]?.used ?? 0;
  const own = slots.findIndex(s => s?.root === root);
  const oldest = slots.reduce((least, _, i) => (used(i) < used(least) ? i : least), 0);
  const index = own >= 0 ? own : slots.length < SLOT_COUNT ? slots.length : oldest;
  const from = own < 0 ? slots[index]?.root : undefined;
  slots[index] = { root, used: Date.now() };
  fs.writeFileSync(file, JSON.stringify(slots));
  return { index, taken: own < 0, from };
}

// The pass-through program at the slot's own path, compiled once per target dir; null when rustc cannot build it.
function slotWrapper(target, index) {
  const dir = path.join(target, SLOT_DIR);
  const built = path.join(dir, `rustc-wrapper${EXE}`);
  const mine = path.join(dir, String(index), `rustc-wrapper${EXE}`);
  if (fs.existsSync(mine)) return mine;
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  if (!fs.existsSync(built)) {
    const source = path.join(dir, 'rustc-wrapper.rs');
    fs.writeFileSync(source, PASS_THROUGH);
    const rustc = spawnSync('rustc', ['-O', source, '-o', built], { cwd: dir, encoding: 'utf8' });
    if (rustc.status !== 0) {
      say(`no build slots, rustc could not build their wrapper: ${String(rustc.stderr || rustc.error?.message).trim().split(/\r?\n/)[0]}`);
      return null;
    }
  }
  fs.copyFileSync(built, mine);
  return mine;
}

const clippyInSlot = (args, index) => [...args, ...(args.includes('--') ? [] : ['--']), `--cfg=bstack_slot_${index}`];

// What to run so that this worktree builds its own artifacts: the command in its slot, or as given with the sources marked.
function ownBuild(program, args, target) {
  const subcommand = cargoSubcommand(args);
  const workspace = workspaceOf(program, args);
  const env = process.env;
  const wraps = BUILDS_WITH_RUSTC.test(subcommand ?? '') && !env.RUSTC_WORKSPACE_WRAPPER && !env.CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER;
  if (workspace.root && (wraps || subcommand === 'clippy')) {
    const slot = slotOf(target, workspace.root);
    const wrapper = wraps ? slotWrapper(target, slot.index) : null;
    if (slot.taken) {
      if (slot.from) say(`build slot ${slot.index} goes from ${slot.from} to ${workspace.root}, whose sources are marked as changed`);
      touchSources(workspace.members, target);
    }
    if (wrapper) return { args, env: { ...env, RUSTC_WORKSPACE_WRAPPER: wrapper } };
    if (!wraps) return { args: clippyInSlot(args, slot.index), env };
  }
  markSourcesChanged(workspace, target);
  return { args, env };
}

function ownBuildInside(args, target) {
  markSourcesChanged(workspaceOf('cargo', []), target);
  return { args, env: process.env };
}

function run(program, args, onSpawn = () => {}, env = process.env, argv0 = undefined) {
  return new Promise(resolve => {
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => child.kill('SIGTERM'));
    const child = spawn(program, args, { stdio: 'inherit', env, argv0 });
    if (child.pid) onSpawn(child.pid);
    child.on('error', e => { say(`${program}: ${e.message}`); resolve(127); });
    child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

// external: `cargo config get` is unstable, and RUSTC_BOOTSTRAP=1 opens it on a stable cargo (checked with cargo 1.100).
function cargoConfig(program, args) {
  const toolchain = args.filter((a, i) => i === 0 && a.startsWith('+'));
  const cwd = path.resolve(optionValue(args, '-C') ?? '.');
  const given = optionValues(args, '--config').flatMap(value => ['--config', value]);
  const got = spawnSync(program, [...toolchain, '-Zunstable-options', 'config', 'get', '--format', 'json', ...given], { cwd, encoding: 'utf8', env: { ...process.env, RUSTC_BOOTSTRAP: '1' } });
  if (got.status === 0) return JSON.parse(got.stdout);
  say('cargo does not tell its config, so a runner set there is not seen');
  return {};
}

const hostTriple = program => /^host: (\S+)/m.exec(spawnSync(program, ['-vV'], { encoding: 'utf8' }).stdout ?? '')?.[1];

const ownAppRunner = lock => JSON.stringify([process.execPath, fileURLToPath(import.meta.url), RUN_BUILT_APP, lock, String(process.pid)]);
const runnerSetting = runner => `target."cfg(not(any()))".runner=${runner}`;

// A copy next to the app, under the first name no running app has, so it finds the files beside it and is never overwritten while it runs.
function copyOfApp(app) {
  for (let i = 0; ; i++) {
    const copy = path.join(path.dirname(app), `bstack-run-${i}-${path.basename(app)}`);
    try {
      // external: macOS lets a running program be overwritten, Linux (ETXTBSY) and Windows (EBUSY) do not.
      if (process.platform === 'darwin') fs.rmSync(copy, { force: true });
      fs.copyFileSync(app, copy, fs.constants.COPYFILE_FICLONE);
      return copy;
    } catch (e) {
      if (!COPY_IN_USE.test(e.code) || i + 1 === MAX_COPIES) throw e;
    }
  }
}

// What cargo starts as the runner of a wrapped `cargo run`, while the wrapper still holds the lock.
async function runBuiltApp([lock, wrapperPid, app, ...args]) {
  for (const until = Date.now() + CHILD_RECORD_WAIT_MS; ownersOf(lock)?.length === 1 && Date.now() < until;) await sleep(10);
  return run(copyOfApp(path.resolve(app)), args, () => release(lock, Number(wrapperPid)), process.env, app);
}

async function main([program, ...args]) {
  if (program === RUN_BUILT_APP) return runBuiltApp(args);
  if (!program) {
    say('usage: node cargo-lock.mjs cargo <subcommand> [args...]');
    return 2;
  }
  const target = isCargo(program) ? cargoTargetDir(args, process.env) : process.env.CARGO_TARGET_DIR;
  const startsApp = isCargo(program) && runsApp(cargoSubcommand(args));
  const givenRunner = startsApp ? process.env.BSTACK_APP_RUNNER : undefined;
  if ((!target && !givenRunner) || (isCargo(program) && buildsNothing(cargoSubcommand(args)))) return run(program, args);
  const config = startsApp ? cargoConfig(program, args) : {};
  const runner = startsApp && ownRunner(args, process.env, config, () => hostTriple(program));
  if (runner) {
    say(`refuses this cargo run: ${runner} would start the app at the path every worktree builds to, with the build lock held. Build it with cargo build, then start the runner on a copy of the app.`);
    return 2;
  }
  for (const name of cfgRunners(config)) say(`cargo refuses this run if ${name} applies to it, as the wrapper needs the runner to start this worktree's own app`);
  if (!target) return run(program, withConfig(args, runnerSetting(givenRunner)));
  const lock = path.join(path.resolve(target), LOCK_NAME);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  await acquire(lock);
  try {
    const own = isCargo(program) ? ownBuild(program, startsApp ? withConfig(args, runnerSetting(givenRunner || ownAppRunner(lock))) : args, path.dirname(lock)) : ownBuildInside(args, path.dirname(lock));
    return await run(program, own.args, childPid => recordChild(lock, childPid), own.env);
  } finally {
    release(lock);
  }
}

process.exitCode = await main(process.argv.slice(2));
