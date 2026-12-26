#!/usr/bin/env node
// Runs a long command and returns within the prompt-cache lifetime (#594): with the exit code and the decisive lines of its
// log when it ended, or with a handle and the command that waits on it when it did not. The command belongs to a detached
// supervisor, so it goes on after this call.
//   node bounded-run.mjs run [--for <seconds>] <command> [args...]
//   node bounded-run.mjs wait [--for <seconds>] <handle>
// It exits with the command's own exit code, 75 while the command runs, and 2 when it refuses.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { guardCheck, realDeps } from './guard.mjs';
import { MAX_WAIT_MS } from './lib/cache.mjs';
import { decisiveLines, lastLines } from './lib/decisive.mjs';
import { isMain } from './lib/is-main.mjs';
import { quoted, readCommands } from './lib/shell.mjs';

const SELF = fileURLToPath(import.meta.url);
const RETURN_MARGIN_MS = 15 * 1000;
export const LONGEST_WAIT_S = (MAX_WAIT_MS - RETURN_MARGIN_MS) / 1000;
export const STILL_RUNNING = 75;
const REFUSED = 2;
const NOT_STARTED = 127;
const SUPERVISE = '--supervise';
const LAUNCH = '--launch';
const POLL_MS = 100;
const KEEP_RUNS_MS = 3 * 24 * 60 * 60 * 1000;
const HANDLE = /^[0-9a-f]{8}$/;
const USAGE = `usage: node bounded-run.mjs run [--for <seconds, at most ${LONGEST_WAIT_S}>] <command> [args...]
       node bounded-run.mjs wait [--for <seconds>] <handle>`;

class Refusal extends Error {}

export function cacheRoot(env = process.env, platform = process.platform) {
  if (platform === 'win32') return env.LOCALAPPDATA;
  const xdg = env.XDG_CACHE_HOME;
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.cache');
}

// The temp dir can differ between two calls of one session, so a run lives in the user's cache dir, where every call finds it
// (#852). A call that cannot write there (a sandbox) keeps its runs in its temp dir.
const NOT_WRITABLE = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EEXIST', 'ENOENT']);
const runsDirs = () => {
  const cache = cacheRoot();
  const inTemp = path.join(os.tmpdir(), `bstack-runs-${os.userInfo().username.replace(/[^\w.-]/g, '_')}`);
  return [...(cache ? [path.join(cache, 'bstack', 'runs')] : []), inTemp];
};

const handlesIn = dir => { try { return fs.readdirSync(dir).filter(name => HANDLE.test(name)); } catch { return []; } };

function makeRunDir(handle) {
  const dirs = runsDirs();
  for (const [i, dir] of dirs.entries()) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return fs.mkdirSync(path.join(dir, handle), { mode: 0o700 });
    } catch (e) { if (i === dirs.length - 1 || !NOT_WRITABLE.has(e.code)) throw e; }
  }
}

// A run is a folder: run.json (what was asked and who supervises it), child.json (the command's pid), output.log, ended.json.
const filesOf = handle => {
  const dirs = runsDirs().map(runs => path.join(runs, handle));
  const dir = dirs.find(run => fs.existsSync(run)) ?? dirs[0];
  return { dir, run: path.join(dir, 'run.json'), child: path.join(dir, 'child.json'), log: path.join(dir, 'output.log'), ended: path.join(dir, 'ended.json') };
};

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function writeJson(file, value) {
  fs.writeFileSync(`${file}.new`, JSON.stringify(value));
  fs.renameSync(`${file}.new`, file);
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const isRunning = files => !readJson(files.ended) && (alive(readJson(files.run)?.supervisor) || alive(readJson(files.child)?.pid));

function parseArgs([action, ...rest]) {
  let seconds = LONGEST_WAIT_S;
  if (rest[0] === '--for') {
    seconds = Number(rest[1]);
    if (!(seconds > 0 && seconds <= LONGEST_WAIT_S)) throw new Refusal(USAGE);
    rest = rest.slice(2);
  }
  if (action === 'run' && rest.length) return { action, command: rest, seconds };
  if (action === 'wait' && rest.length === 1) return { action, handle: rest[0], seconds };
  throw new Refusal(USAGE);
}

// The guard's hook sees only this script, so the command inside is put through the guard here. A gh
// command stays a call of its own.
export function refusalOf(command, cwd, deps = realDeps) {
  const line = command.map(quoted).join(' ');
  if (readCommands(line).commands.some(c => c.cmd === 'gh')) return 'gh runs in a call of its own, where the guard sees it, not through bounded-run.';
  return guardCheck({ kind: 'shell', command: line, dialect: 'posix', cwd }, deps).reason ?? null;
}

// Null for a run this machine does not have; code is null while it runs, and after a supervisor that was stopped.
export function stateOf(handle) {
  const files = filesOf(handle);
  if (!readJson(files.run)) return null;
  const running = isRunning(files);
  const ended = running ? null : readJson(files.ended);
  return { running, code: ended ? ended.code ?? 1 : null, log: files.log };
}

// The runs of this machine that still go on: { handle, command, cwd }.
export function runningNow() {
  return runsDirs().flatMap(handlesIn).filter(handle => isRunning(filesOf(handle))).map(handle => ({ handle, ...readJson(filesOf(handle).run) })).filter(run => run.command && run.cwd);
}

function removeOldRuns(now = Date.now()) {
  for (const handle of runsDirs().flatMap(handlesIn)) {
    const files = filesOf(handle);
    try {
      if (now - fs.statSync(files.dir).mtimeMs > KEEP_RUNS_MS && !isRunning(files)) fs.rmSync(files.dir, { recursive: true, force: true });
    } catch { /* another run removes it at the same time, or still reads it */ }
  }
}

export const newHandle = () => randomBytes(4).toString('hex');

export function start(command, handle = newHandle()) {
  removeOldRuns();
  makeRunDir(handle);
  const files = filesOf(handle);
  fs.writeFileSync(files.log, '');
  const launched = spawnSync(process.execPath, [SELF, LAUNCH, handle, ...command], { encoding: 'utf8', windowsHide: true });
  writeJson(files.run, { command, cwd: process.cwd(), supervisor: Number(launched.stdout) || null, startedAt: Date.now() });
  return handle;
}

// A launcher that exits at once starts the supervisor, so the supervisor is no descendant of this call: a tree kill of the
// call (taskkill /T, which follows parent pids) does not reach it or the command (#609).
function launch(handle, command) {
  const supervisor = spawn(process.execPath, [SELF, SUPERVISE, handle, ...command], { detached: true, stdio: 'ignore', windowsHide: true });
  supervisor.unref();
  process.stdout.write(String(supervisor.pid ?? ''));
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function windowsScript(program) {
  if (process.platform !== 'win32') return null;
  const names = path.extname(program) ? [program] : ['.com', '.exe', '.bat', '.cmd'].map(ext => program + ext);
  const dirs = /[\\/]/.test(program) ? [''] : (process.env.PATH ?? '').split(path.delimiter);
  for (const dir of dirs) {
    const found = names.map(name => path.resolve(dir, name)).find(file => fs.existsSync(file));
    if (found) return /\.(bat|cmd)$/i.test(found) ? found : null;
  }
  return null;
}

// external: Windows starts npm.cmd and its like only through cmd.exe, which reads the arguments twice, so each is escaped twice.
function spawnCommand([program, ...args], options) {
  const script = windowsScript(program);
  if (!script) return spawn(program, args, options);
  const escaped = args.map(arg => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`.replace(CMD_META, '^$1').replace(CMD_META, '^$1'));
  const line = [script.replace(CMD_META, '^$1'), ...escaped].join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true });
}

function supervise(handle, command) {
  const files = filesOf(handle);
  const started = performance.now();
  const end = result => writeJson(files.ended, { ...result, ms: performance.now() - started });
  const log = fs.openSync(files.log, 'a');
  const child = spawnCommand(command, { stdio: ['ignore', log, log], windowsHide: true });
  if (child.pid) writeJson(files.child, { pid: child.pid });
  child.on('error', e => { if (!child.pid) end({ code: NOT_STARTED, error: e.message }); });
  child.on('exit', (code, signal) => end({ code, signal }));
}

const secondsOf = ms => `${(ms / 1000).toFixed(1)} s`;

function report(handle, files) {
  const { command, startedAt } = readJson(files.run);
  const head = [`bounded-run ${handle}: ${command.join(' ').slice(0, 200)}`, `full log: ${files.log}`];
  if (isRunning(files)) {
    return { code: STILL_RUNNING, lines: [`still running after ${secondsOf(Date.now() - startedAt)}`, ...head, ...lastLines(files.log, 5), `wait on it with: node "${SELF.replace(/\\/g, '/')}" wait ${handle}`] };
  }
  const ended = readJson(files.ended);
  if (!ended) return { code: 1, lines: ['ended, exit code unknown: its supervisor was stopped', ...head, ...decisiveLines(files.log, { failed: true })] };
  const code = ended.code ?? 1;
  const how = ended.error ? `could not start: ${ended.error}` : ended.signal ? `killed by ${ended.signal}` : `exit code ${code}`;
  return { code, lines: [`${how} after ${secondsOf(ended.ms)}`, ...head, ...decisiveLines(files.log, { failed: code !== 0 })] };
}

async function waitOn(handle, seconds) {
  const files = HANDLE.test(handle) ? filesOf(handle) : null;
  if (!files || !readJson(files.run)) throw new Refusal(`no run with handle ${handle} on this machine: a handle is kept for three days after its run`);
  while (isRunning(files) && performance.now() < seconds * 1000) await sleep(POLL_MS);
  return report(handle, files);
}

async function main(argv) {
  if (argv[0] === SUPERVISE) return supervise(argv[1], argv.slice(2));
  if (argv[0] === LAUNCH) return launch(argv[1], argv.slice(2));
  try {
    const asked = parseArgs(argv);
    const refusal = asked.action === 'run' && refusalOf(asked.command, process.cwd());
    if (refusal) throw new Refusal(refusal);
    const { code, lines } = await waitOn(asked.handle ?? start(asked.command), asked.seconds);
    console.log(lines.join('\n'));
    process.exitCode = code;
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    console.error(`bounded-run: ${e.message}`);
    process.exitCode = REFUSED;
  }
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
