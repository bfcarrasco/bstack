#!/usr/bin/env node
// Runs this worktree's app on fixture data, on a port of its own, so several worktrees run side by side.
// bstack:setup copies this file into a repo and replaces it when it changes: edit it in bstack, not here.
//   node .claude/preview.mjs start [--timeout <seconds>]   runs until the app ends or is stopped; default 120 s to answer, and as long to seed
//   node .claude/preview.mjs stop                          ends the app and its child processes from any shell
// Command, port and environment come from the first configuration in .claude/launch.json. Its extra key `seed`, a
// list like ["python", "tools/seed.py"], runs once per data folder with PREVIEW_URL set. When the app answers and the
// seed is done, .preview/server.json holds { url, port, pid }; pid is this launcher, which lives as long as the app.
// A launcher killed outright leaves the file with a dead pid, until the next start or stop removes it.
// A configuration that says `cargo run` is built first, under the lock of bstack's cargo-lock.mjs when bstack is on the
// machine, and a copy in .preview/app runs: worktrees that share a target dir build every app at one path. The time
// limit counts from the copy, so a cold build may take as long as it needs.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WINDOWS = process.platform === 'win32';
const FIRST_PORT = 20000;
const PORTS = 20000;
const LOOPBACK = [{ host: '127.0.0.1', name: '127.0.0.1' }, { host: '::1', name: 'localhost' }];
const SEED_MARK = '.preview-seeded';
const DEFAULT_DATA_DIR = '.preview/data';
const KEEP_APP = 'keep-built-app';
const APP_RUNNER = 'BSTACK_APP_RUNNER';
const BUILD_BEGAN = 'BSTACK_BUILD_BEGAN';
const CARGO_VALUED_OPTIONS = new Set(['--color', '--config', '--manifest-path', '-Z', '-C']);

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });
const say = text => console.log(`preview: ${text}`);
const expand = (text, root) => String(text).replaceAll('${workspaceFolder}', () => root);
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const BOM = String.fromCharCode(0xfeff);
export const parseJson = text => JSON.parse(text.startsWith(BOM) ? text.slice(1) : text);
const readJson = file => parseJson(fs.readFileSync(file, 'utf8'));
const remove = file => fs.rmSync(file, { force: true });

function writeJson(file, value) {
  const draft = `${file}.${process.pid}`;
  fs.writeFileSync(draft, `${JSON.stringify(value)}\n`);
  fs.renameSync(draft, file);
}

export function readConfig(root) {
  const file = path.join(root, '.claude', 'launch.json');
  if (!fs.existsSync(file)) return null;
  const bad = why => { throw new Error(`.claude/launch.json: ${why}`); };
  let found;
  try { found = readJson(file); } catch (e) { bad(`not valid JSON (${e.message})`); }
  const given = found?.configurations?.[0];
  if (!isObject(given)) bad('it has no configuration');
  const { runtimeExecutable, runtimeArgs = [], program, args = [], port, cwd = '.', env = {}, seed = [] } = given;
  const isList = list => Array.isArray(list) && list.every(item => typeof item === 'string');
  if (!isList(runtimeArgs) || !isList(args) || !isList(seed)) bad('runtimeArgs, args and seed must be lists of strings');
  if (!isObject(env)) bad('env must be an object');
  if (!runtimeExecutable && !program) bad('the first configuration has no runtimeExecutable');
  if (!Number.isInteger(port) || port < 1 || port > 65535) bad('the first configuration has no port');
  const folder = path.resolve(root, expand(cwd, root));
  const dataDir = path.resolve(folder, expand(env.DATA_DIR ?? path.join(root, DEFAULT_DATA_DIR), root));
  const inside = path.relative(root, dataDir);
  if (!inside || inside.split(path.sep)[0] === '..' || path.isAbsolute(inside)) bad('DATA_DIR must be a folder inside the repo, so each worktree has its own');
  return {
    root,
    port,
    cwd: folder,
    dataDir,
    command: [runtimeExecutable ?? 'node', ...runtimeArgs, ...(program ? [program] : []), ...args],
    seed,
    env,
  };
}

export function onPort(config, port) {
  const written = new RegExp(`(?<!\\d|\\d\\.)${config.port}(?!\\d|\\.\\d)`, 'g');
  const move = text => expand(String(text).replace(written, String(port)), config.root);
  const env = Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, move(value)]));
  return {
    ...config,
    port,
    command: config.command.map(move),
    seed: config.seed.map(move),
    env: { PORT: String(port), ...env, DATA_DIR: config.dataDir },
  };
}

export function firstPort(root) {
  const key = WINDOWS ? root.toLowerCase() : root;
  return FIRST_PORT + crypto.createHash('sha256').update(key).digest().readUInt32BE(0) % PORTS;
}

const NO_SUCH_ADDRESS = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL']);
const canListen = (port, host) => new Promise(resolve => {
  const server = net.createServer();
  server.once('error', e => resolve(NO_SUCH_ADDRESS.has(e.code)));
  server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
});

// Windows lets two programs share a port when one listens on every address, so each address is tried.
async function isFree(port) {
  for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) {
    if (!await canListen(port, host)) return false;
  }
  return true;
}

async function freePort(root) {
  const first = firstPort(root) - FIRST_PORT;
  for (let i = 0; i < PORTS; i++) {
    const port = FIRST_PORT + (first + i) % PORTS;
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port from ${FIRST_PORT} to ${FIRST_PORT + PORTS - 1}`);
}

function mergedEnv(extra, base = process.env) {
  if (!WINDOWS) return { ...base, ...extra };
  const own = new Set(Object.keys(extra).map(key => key.toUpperCase()));
  return { ...Object.fromEntries(Object.entries(base).filter(([key]) => !own.has(key.toUpperCase()))), ...extra };
}

const valueOf = (env, name) => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] ?? '';

export const isCargo = ([program]) => /^cargo(\.exe)?$/i.test(path.basename(program));

// Where `run` stands in a command that says `cargo run`, else -1.
export function cargoRunAt(command) {
  if (!isCargo(command)) return -1;
  let at = 1;
  while (/^[-+]/.test(command[at] ?? '')) at += CARGO_VALUED_OPTIONS.has(command[at]) ? 2 : 1;
  return /^(run|r)$/.test(command[at] ?? '') ? at : -1;
}

// cargo-lock.mjs of an installed bstack that hands over the app it built; one from before #528 would run the app itself.
function cargoLock() {
  const profiles = [process.env.CLAUDE_CONFIG_DIR].filter(Boolean);
  try {
    const home = os.homedir();
    profiles.push(...fs.readdirSync(home).filter(name => name.startsWith('.claude')).map(name => path.join(home, name)));
  } catch { say('the home folder cannot be read'); }
  for (const dir of profiles) {
    try {
      for (const install of readJson(path.join(dir, 'plugins', 'installed_plugins.json')).plugins['bstack@bstack']) {
        const file = path.join(String(install?.installPath), 'scripts', 'cargo-lock.mjs');
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(APP_RUNNER)) return file;
      }
    } catch { continue; }
  }
  return null;
}

// external: cargo ignores every --config before the subcommand when one follows it (cargo 1.100), so those are repeated after it.
function withRunner(command, at, runner) {
  const before = command.slice(1, at).flatMap((arg, i, args) => (arg === '--config' ? [arg, args[i + 1]] : arg.startsWith('--config=') ? [arg] : []));
  return [...command.slice(0, at + 1), ...before, '--config', `target."cfg(not(any()))".runner=${JSON.stringify(runner)}`, ...command.slice(at + 1)];
}

const CARGO_FOLDERS = /^(deps|build|incremental|examples|\.fingerprint)$/;
const CARGO_FILES = /^(\.cargo-.*|bstack-run-.*)$|\.(d|rlib|rmeta|pdb)$/;

const PROGRAM_STARTS = ['4d5a', '7f454c46', 'cffaedfe'];

function startsAsProgram(file) {
  const start = Buffer.alloc(4);
  const open = fs.openSync(file, 'r');
  try { fs.readSync(open, start); } finally { fs.closeSync(open); }
  return PROGRAM_STARTS.some(hex => start.toString('hex').startsWith(hex));
}

// What a build script or a library put beside the app, where the app may look for it; not cargo's own files and the other programs it built.
function besideApp(built) {
  const entries = fs.readdirSync(path.dirname(built), { withFileTypes: true });
  const programs = entries.filter(e => e.isFile() && e.name.endsWith('.d')).map(e => e.name.slice(0, -2));
  // Also one that was renamed because it was running, such as web.exe.old.
  const isProgram = name => programs.some(program => name === program + path.extname(built)
    || (name.startsWith(`${program}.`) && !/\.(dll|so|dylib)$/.test(name) && startsAsProgram(path.join(path.dirname(built), name))));
  return entries.filter(e => (e.isFile() ? e.name !== path.basename(built) && !CARGO_FILES.test(e.name) && !isProgram(e.name) : !CARGO_FOLDERS.test(e.name))).map(e => e.name);
}

// Links become what they lead to: Windows lets only some users create one.
function copyTree(from, to, above = []) {
  if (!fs.statSync(from).isDirectory()) return fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  const real = fs.realpathSync(from);
  if (above.includes(real)) return undefined;
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) copyTree(path.join(from, name), path.join(to, name), [...above, real]);
  return undefined;
}

// ctime, as a copied file can keep the modification time of its source.
function isOlder(file, time) {
  const stat = fs.lstatSync(file);
  return stat.isDirectory() ? fs.readdirSync(file).some(name => isOlder(path.join(file, name), time)) : stat.ctimeMs < time;
}

const handoverOf = dir => `${dir}.json`;

// What cargo starts in place of the app it built, while the build lock is held.
function keepBuiltApp([dir, given, ...args]) {
  const built = path.resolve(given);
  const file = path.join(dir, path.basename(built));
  fs.copyFileSync(built, file, fs.constants.COPYFILE_FICLONE);
  const older = [];
  for (const name of besideApp(built)) {
    const source = path.join(path.dirname(built), name);
    try {
      copyTree(source, path.join(dir, name));
      if (isOlder(source, Number(process.env[BUILD_BEGAN]))) older.push(name);
    } catch (e) { say(`${name} beside the app was not copied: ${e.message}`); }
  }
  fs.writeFileSync(handoverOf(dir), JSON.stringify({ file, built, older, args: args.length, env: process.env }), { mode: 0o600 });
  return 0;
}

const isInside = (dir, file) => !/^\.\.([\\/]|$)/.test(path.relative(dir, file)) && !path.isAbsolute(path.relative(dir, file));

// Cargo runs a build script again when its source is newer. Returns whether the workspace has any.
function markBuildScripts({ CARGO, CARGO_MANIFEST_DIR }) {
  const got = spawnSync(CARGO, ['metadata', '--no-deps', '--format-version', '1', '--manifest-path', path.join(CARGO_MANIFEST_DIR, 'Cargo.toml')], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  if (got.status !== 0) return false;
  const scripts = JSON.parse(got.stdout).packages.flatMap(p => p.targets).filter(target => target.kind.includes('custom-build')).map(target => target.src_path);
  for (const script of scripts) fs.utimesSync(script, new Date(), new Date());
  return scripts.length > 0;
}

// The command and environment that build the app into `dir`, and what then starts it as `cargo run` would.
function cargoBuild(config, at, dir) {
  const { command, env } = onPort(config, config.port);
  const runner = [process.execPath, fileURLToPath(import.meta.url), KEEP_APP, dir];
  const handover = handoverOf(dir);
  const lock = cargoLock();
  if (!lock) say('no bstack with a build lock to share on this machine: building with only cargo\'s own lock, so a build in another worktree at the same moment can replace this app before it is copied');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  remove(handover);
  fs.mkdirSync(dir, { recursive: true });
  const buildEnv = { ...env, [APP_RUNNER]: JSON.stringify(runner), [BUILD_BEGAN]: String(Date.now()) };
  return {
    command: lock ? [process.execPath, lock, ...command] : withRunner(command, at, runner),
    env: buildEnv,
    isKept: () => fs.existsSync(handover),
    // Cargo runs no build script when nothing changed, so in a shared target dir files it did not write now may be another worktree's.
    needsItsFiles() {
      const { built, older, env: cargoEnv } = readJson(handover);
      if (!older.length || isInside(config.root, built) || !markBuildScripts(cargoEnv)) return false;
      say(`building again, as another worktree may have written what is beside the app: ${older.join(', ')}`);
      return true;
    },
    appOnPort(port) {
      const kept = readJson(handover);
      remove(handover);
      const nameOf = key => (WINDOWS ? key.toUpperCase() : key);
      const given = new Map(Object.entries(mergedEnv(buildEnv)).map(([key, value]) => [nameOf(key), value]));
      const fromCargo = Object.fromEntries(Object.entries(kept.env).filter(([key, value]) => key !== BUILD_BEGAN && value !== given.get(nameOf(key))));
      const app = onPort({ ...config, command: config.command.slice(config.command.length - kept.args) }, port);
      return { ...app, command: [kept.file, ...app.command], env: mergedEnv(fromCargo, app.env) };
    },
  };
}

// npm and npx are .cmd files on Windows, which Node only starts through cmd.exe.
function batchFile(file, env, cwd) {
  const dirs = /[\\/]/.test(file) ? [''] : valueOf(env, 'PATH').split(';').filter(Boolean);
  const endings = (valueOf(env, 'PATHEXT') || '.EXE;.CMD;.BAT').split(';').filter(Boolean);
  const names = endings.some(end => file.toLowerCase().endsWith(end.toLowerCase())) ? [file] : endings.map(end => file + end);
  const hit = dirs.flatMap(dir => names.map(name => path.resolve(cwd, dir, name)))
    .find(candidate => fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() === false);
  return hit && /\.(cmd|bat)$/i.test(hit) ? hit : null;
}

const quoted = text => `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;

function launch([file, ...args], extraEnv, cwd) {
  const env = mergedEnv(extraEnv);
  // stdin stays open: some dev servers stop when theirs ends.
  const options = { cwd, env, stdio: ['pipe', 'inherit', 'inherit'], detached: !WINDOWS, windowsHide: true };
  const batch = WINDOWS && batchFile(file, env, cwd);
  const child = batch
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[batch, ...args].map(quoted).join(' ')}"`], { ...options, windowsVerbatimArguments: true })
    : spawn(file, args, options);
  child.stdin?.on('error', () => {});
  const ended = new Promise(resolve => {
    child.once('error', e => resolve({ ok: false, how: `could not start: ${e.message}` }));
    child.once('exit', (code, signal) => resolve({ ok: code === 0, how: signal ? `was ended by ${signal}` : `exited with code ${code}` }));
  });
  return { pid: child.pid, ended };
}

function rows(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  if (result.error || result.status !== 0) throw new Error(`cannot list processes: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/));
}

const CIM = 'Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }';

function startedFrom(etime, now) {
  const [, days = 0, hours = 0, minutes, seconds] = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  return now - (((+days * 24 + +hours) * 60 + +minutes) * 60 + +seconds) * 1000;
}

function processes() {
  if (WINDOWS) {
    return rows('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', CIM])
      .map(([pid, parent, started]) => ({ pid: +pid, parent: +parent, started: +started }));
  }
  const now = Date.now();
  return rows('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'etime='])
    .filter(([, , stat]) => !stat.startsWith('Z'))
    .map(([pid, group, , etime]) => ({ pid: +pid, group: +group, started: startedFrom(etime, now) }));
}

// ps counts whole seconds.
const CLOCK_SLACK = WINDOWS ? 0 : 2000;
const startedBefore = run => p => p.started <= run.seen + CLOCK_SLACK;

// A pid is used again after its process ends: one that started after the launcher last saw its own process is a stranger.
function membersOf(run, table = processes()) {
  const known = startedBefore(run);
  if (!WINDOWS) {
    return run.roots.flatMap(root => {
      const group = table.filter(p => p.group === root);
      return group.some(known) ? group : [];
    });
  }
  const isRoot = p => run.roots.includes(p.pid) || (run.roots.includes(p.parent) && p.started >= run.began);
  const members = new Set(table.filter(p => known(p) && isRoot(p)));
  for (const member of members) {
    for (const p of table) if (p.parent === member.pid && p.started >= member.started) members.add(p);
  }
  return [...members];
}

const launcherOf = (run, table = processes()) => table.filter(p => p.pid === run.launcher && startedBefore(run)(p));

const signal = (pid, name) => {
  try { process.kill(pid, name); return true; } catch (e) { return e.code === 'EPERM'; }
};

async function end(find) {
  let left = find();
  for (const name of ['SIGTERM', 'SIGKILL']) {
    if (!left.length) break;
    for (const p of left) signal(p.pid, name);
    const until = Date.now() + 3000;
    while (Date.now() < until && left.some(p => signal(p.pid, 0))) await sleep(50);
    left = find();
  }
  if (left.length) throw new Error(`could not end process ${left.map(p => p.pid).join(', ')}`);
}

const filesOf = root => {
  const dir = path.join(root, '.preview');
  return { dir, run: path.join(dir, 'run.json'), server: path.join(dir, 'server.json') };
};

function readRun(file) {
  try {
    const run = readJson(file);
    return Array.isArray(run.roots) ? run : null;
  } catch { return null; }
}

async function stop(root) {
  const files = filesOf(root);
  const run = readRun(files.run);
  if (run) {
    await end(() => {
      const table = processes();
      return [...launcherOf(run, table), ...membersOf(run, table)];
    });
  }
  remove(files.server);
  remove(files.run);
  say(run ? 'stopped' : 'nothing runs');
  return 0;
}

// Only one of two starts at the same moment can make the link.
async function claim(files, run) {
  const draft = `${files.run}.${process.pid}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    fs.writeFileSync(draft, JSON.stringify(run));
    try {
      fs.linkSync(draft, files.run);
      return null;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally {
      remove(draft);
    }
    const other = readRun(files.run);
    if (other && launcherOf(other).length) return other;
    if (other) await end(() => membersOf(other));
    remove(files.server);
    remove(files.run);
  }
  throw new Error('another start keeps taking this worktree');
}

const answers = (host, port) => new Promise(resolve => {
  const request = http.get({ host, port, path: '/', agent: false, timeout: 10000 }, response => { response.destroy(); resolve(true); });
  request.on('timeout', () => request.destroy());
  request.on('error', () => resolve(false));
});

async function urlOf(port) {
  const answered = await Promise.all(LOOPBACK.map(({ host }) => answers(host, port)));
  const at = answered.indexOf(true);
  return at < 0 ? null : `http://${LOOPBACK[at].name}:${port}`;
}

async function firstAnswer(port, until) {
  while (Date.now() < until) {
    const url = await urlOf(port);
    if (url) return url;
    await sleep(200);
  }
  return null;
}

async function start(root, seconds) {
  const config = readConfig(root);
  if (!config) throw new Error('there is no .claude/launch.json to start the app from');
  const files = filesOf(root);
  fs.mkdirSync(files.dir, { recursive: true });
  fs.writeFileSync(path.join(files.dir, '.gitignore'), '*\n');
  const run = { launcher: process.pid, roots: [], began: Date.now(), seen: Date.now() };
  if (await claim(files, run)) {
    say(fs.existsSync(files.server) ? `already running at ${readJson(files.server).url}` : 'already starting');
    return 0;
  }

  const record = () => { run.seen = Date.now(); writeJson(files.run, run); };
  const begin = (command, env, cwd) => {
    const child = launch(command, env, cwd);
    if (child.pid) run.roots.push(child.pid);
    record();
    return child;
  };
  const retire = async child => {
    await end(() => membersOf({ ...run, roots: [child.pid], seen: Date.now() }));
    run.roots = run.roots.filter(pid => pid !== child.pid);
    record();
  };
  const asked = new Promise(resolve => {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => resolve({ asked: true }));
  });

  const runApp = async () => {
    remove(files.server);
    fs.mkdirSync(config.dataDir, { recursive: true });
    const runAt = cargoRunAt(config.command);
    let build = null;
    for (let round = 1; runAt >= 0 && round <= 2; round++) {
      build = cargoBuild(config, runAt, path.join(files.dir, 'app'));
      const cargo = begin(build.command, build.env, config.cwd);
      const built = await Promise.race([asked, cargo.ended]);
      if (built.asked) return built;
      if (!built.ok) return { why: `the build ${built.how}` };
      if (!build.isKept()) return { why: 'cargo did not hand over the app it built; a runner in the cargo configuration may have taken it' };
      run.roots = [];
      record();
      if (round === 1 && !build.needsItsFiles()) break;
    }
    const port = await freePort(root);
    const app = build ? build.appOnPort(port) : onPort(config, port);
    const child = begin(app.command, app.env, app.cwd);
    const gone = Promise.race([asked, child.ended.then(({ how }) => ({ why: `the app ${how}` }))]);

    const late = { why: `the app did not answer on port ${app.port} within ${seconds} seconds; it must listen on the port in its launch configuration or in PORT` };
    const answer = await Promise.race([
      gone,
      sleep(seconds * 1000).then(() => late),
      firstAnswer(app.port, Date.now() + seconds * 1000).then(url => (url ? { url } : late)),
    ]);
    if (!answer.url) return answer;
    record();

    const mark = path.join(app.dataDir, SEED_MARK);
    if (app.seed.length && !fs.existsSync(mark)) {
      const seed = begin(app.seed, { ...app.env, PREVIEW_URL: answer.url }, app.cwd);
      const seeded = await Promise.race([gone, seed.ended, sleep(seconds * 1000).then(() => ({ ok: false, how: `did not finish within ${seconds} seconds` }))]);
      if (seeded.why || seeded.asked) return seeded;
      if (seeded.ok) fs.writeFileSync(mark, '');
      else say(`the seed ${seeded.how}; the app runs on, and the next start seeds again`);
      if (seed.pid) await retire(seed);
    }
    writeJson(files.server, { url: answer.url, port: app.port, pid: process.pid });
    say(`running at ${answer.url}`);
    return gone;
  };

  let result;
  try {
    result = await runApp();
  } finally {
    remove(files.server);
    run.seen = Date.now();
    await end(() => membersOf(run));
    remove(files.run);
  }
  if (result.asked) {
    say('stopped');
    return 0;
  }
  throw new Error(result.why);
}

async function main(args) {
  const root = path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), '..');
  const [verb, flag, value] = args;
  if (verb === KEEP_APP) return keepBuiltApp(args.slice(1));
  if (verb === 'stop' && args.length === 1) return stop(root);
  const seconds = args.length === 1 ? 120 : Number(value);
  if (verb === 'start' && (args.length === 1 || (flag === '--timeout' && args.length === 3)) && seconds > 0 && seconds <= 86400) return start(root, seconds);
  console.error('usage: node .claude/preview.mjs start [--timeout <seconds>] | stop');
  return 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(e => { console.error(`preview: ${e.message}`); return 1; }).then(code => process.exit(code));
}
