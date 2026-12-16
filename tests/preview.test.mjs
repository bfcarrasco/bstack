// #527: the preview launcher runs one app per worktree, on a port and data folder of its own, and leaves nothing
// behind. Each test starts real processes in a fixture repo whose path has a space in it.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstPort, onPort, readConfig } from '../plugins/bstack/skills/setup/preview.mjs';

const LAUNCHER = fileURLToPath(new URL('../plugins/bstack/skills/setup/preview.mjs', import.meta.url));
const WINDOWS = process.platform === 'win32';
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bstack preview-')));
const roots = [];
after(() => {
  for (const root of roots) if (fs.existsSync(launcherIn(root))) run(root, 'stop');
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const APP = `import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
const mode = process.env.MODE;
if (mode === 'exit') { console.error('no database'); process.exit(3); }
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync('.preview/pids.json', JSON.stringify([process.pid, helper.pid]));
if (mode === 'silent') setInterval(() => {}, 1000);
else http.createServer((req, res) => {
  if (req.url === '/crash') process.exit(5);
  res.statusCode = req.url === '/' ? 500 : 200;
  res.end(JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
}).listen(Number(process.argv[2].split('=')[1]), mode === 'v6' ? '::1' : '127.0.0.1');
`;

const SEED = `import fs from 'node:fs';
fs.appendFileSync('.preview/seeds.jsonl', JSON.stringify({ url: process.env.PREVIEW_URL, data: process.env.DATA_DIR, ready: fs.existsSync('.preview/server.json') }) + '\\n');
const response = await fetch(process.env.PREVIEW_URL + '/seed');
process.exit(response.ok && !fs.existsSync('seed-fails') ? 0 : 4);
`;

const launcherIn = root => path.join(root, '.claude', 'preview.mjs');

function configuration(extra = {}) {
  const { env, ...rest } = extra;
  return {
    name: 'app', runtimeExecutable: process.execPath, runtimeArgs: ['app.mjs', '--port=8765'], port: 8765,
    env: { DATA_DIR: '.preview/data', PUBLIC_URL: 'http://localhost:8765/x', ...env }, ...rest,
  };
}

function repo(name, extra) {
  const root = path.join(temp, name);
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.copyFileSync(LAUNCHER, launcherIn(root));
  fs.writeFileSync(path.join(root, 'app.mjs'), APP);
  fs.writeFileSync(path.join(root, 'seed.mjs'), SEED);
  fs.writeFileSync(path.join(root, '.claude', 'launch.json'), JSON.stringify({ version: '0.0.1', configurations: [configuration(extra)] }));
  roots.push(root);
  return root;
}

function scriptRepo(name, runtimeArgs) {
  const root = repo(name, { runtimeExecutable: WINDOWS ? 'tool' : './tool.sh', runtimeArgs, env: { PATH: `${path.join(temp, name)}${path.delimiter}${process.env.PATH}` } });
  fs.writeFileSync(path.join(root, 'tool.cmd'), `@"${process.execPath}" app.mjs %*\r\n`);
  fs.writeFileSync(path.join(root, 'tool.sh'), `#!/bin/sh\n"${process.execPath}" app.mjs "$@"\n`, { mode: 0o755 });
  return root;
}

const run = (root, ...args) => spawnSync(process.execPath, [launcherIn(root), ...args], { cwd: temp, encoding: 'utf8', timeout: 60000 });
const serverFile = root => path.join(root, '.preview', 'server.json');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const lines = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));

async function until(what, check) {
  for (const end = Date.now() + 60000; Date.now() < end; await new Promise(r => { setTimeout(r, 50); })) {
    const value = check();
    if (value) return value;
  }
  throw new Error(`timed out: ${what}`);
}

function start(root, ...args) {
  const child = spawn(process.execPath, [launcherIn(root), 'start', ...args], { cwd: temp, stdio: ['ignore', 'pipe', 'pipe'] });
  const started = { child, output: '', code: undefined };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', d => { started.output += d; });
  child.once('close', (code, signal) => { started.code = code ?? signal; });
  started.ended = () => until(`launcher to end: ${started.output}`, () => started.code !== undefined);
  started.server = () => until(`server.json: ${started.output}`, () => {
    if (started.code !== undefined) throw new Error(`the launcher ended: ${started.output}`);
    return fs.existsSync(serverFile(root)) && readJson(serverFile(root));
  });
  return started;
}

const isAlive = pid => {
  try {
    process.kill(pid, 0);
    return WINDOWS || !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).startsWith('Z');
  } catch { return false; }
};
const appPids = root => readJson(path.join(root, '.preview', 'pids.json'));
const assertNothingLeft = root => {
  assert.deepEqual(appPids(root).filter(isAlive), []);
  assert.deepEqual(fs.readdirSync(path.join(root, '.preview')).filter(f => /^(server|run)\.json/.test(f)), []);
};
const ask = async url => (await fetch(url)).json();

test('two worktrees run at once, each on its own port and data folder, and stop leaves them removable', async () => {
  const one = repo('repo');
  const git = (...args) => execFileSync('git', ['-C', one, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init');
  const two = path.join(temp, 'worktree two');
  git('worktree', 'add', '-q', '-b', 'two', two);
  roots.push(two);

  const runs = [start(one), start(two)];
  const [a, b] = await Promise.all(runs.map(r => r.server()));
  assert.notEqual(a.port, b.port);
  for (const [root, server] of [[one, a], [two, b]]) {
    assert.deepEqual(Object.keys(server), ['url', 'port', 'pid']);
    assert.equal(server.port, firstPort(root));
    assert.ok(server.port >= 20000 && server.port <= 39999);
    const { argv, env } = await ask(`${server.url}/env`);
    assert.deepEqual(argv, [`--port=${server.port}`]);
    assert.equal(env.PUBLIC_URL, `http://localhost:${server.port}/x`);
    assert.equal(env.PORT, String(server.port));
    assert.equal(env.DATA_DIR, path.join(root, '.preview', 'data'));
  }
  assert.equal(git('status', '--porcelain'), '');

  assert.match(run(two, 'start').stdout, /already running at http:/);
  for (const root of [one, two]) {
    const stopped = run(root, 'stop');
    assert.equal(stopped.status, 0, stopped.stderr);
    assertNothingLeft(root);
  }
  await Promise.all(runs.map(r => r.ended()));
  git('worktree', 'remove', two);
  assert.equal(fs.existsSync(two), false);

  const again = start(one);
  assert.equal((await again.server()).port, a.port);
  run(one, 'stop');
  await again.ended();
});

for (const host of ['127.0.0.1', '0.0.0.0', '::']) {
  test(`a port another program holds on ${host} is skipped`, async t => {
    const root = repo(`taken-${host.replaceAll(/\W/g, '_')}`);
    const other = net.createServer();
    const listening = await new Promise(resolve => {
      other.once('error', () => resolve(false));
      other.listen(firstPort(root), host, () => resolve(true));
    });
    if (!listening) return t.skip(`cannot listen on ${host}`);
    const started = start(root);
    const { port } = await started.server();
    assert.notEqual(port, firstPort(root));
    assert.equal(run(root, 'stop').status, 0);
    other.close();
    await started.ended();
  });
}

test('an app that listens on ::1 only is reached by name', async t => {
  const probe = net.createServer();
  const hasV6 = await new Promise(resolve => {
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => probe.close(() => resolve(true)));
  });
  if (!hasV6) return t.skip('no ::1');
  const root = repo('v6', { env: { MODE: 'v6' } });
  const started = start(root);
  const server = await started.server();
  assert.equal(server.url, `http://localhost:${server.port}`);
  run(root, 'stop');
  await started.ended();
});

test('an app that exits or never answers is reported with a non-zero exit and no server.json', async () => {
  const exits = repo('exits', { env: { MODE: 'exit' } });
  fs.mkdirSync(path.join(exits, '.preview'));
  fs.writeFileSync(serverFile(exits), '{"url":"http://127.0.0.1:1"}');
  const failed = run(exits, 'start');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /no database[\s\S]*the app exited with code 3/);
  assert.equal(fs.existsSync(serverFile(exits)), false);

  const silent = repo('silent', { env: { MODE: 'silent' } });
  const late = run(silent, 'start', '--timeout', '2');
  assert.equal(late.status, 1);
  assert.match(late.stderr, /did not answer on port \d+ within 2 seconds/);
  assertNothingLeft(silent);

  const missing = run(repo('missing', { runtimeExecutable: 'no-such-program-527' }), 'start');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /the app could not start|exited with code/);
});

test('an app that dies later takes server.json and its child processes with it', async () => {
  const root = repo('dies');
  const started = start(root);
  const { url } = await started.server();
  await fetch(`${url}/crash`).catch(() => {});
  await started.ended();
  assert.equal(started.code, 1);
  assert.match(started.output, /the app exited with code 5/);
  assertNothingLeft(root);
});

test('the seed runs once per data folder, before server.json, and again after it failed', async () => {
  const root = repo('seeded', { seed: [process.execPath, 'seed.mjs'] });
  const seeds = path.join(root, '.preview', 'seeds.jsonl');
  const cycle = async () => {
    const started = start(root);
    const server = await started.server();
    assert.equal((await fetch(`${server.url}/`)).status, 500);
    assert.equal(run(root, 'stop').status, 0);
    await started.ended();
    return { server, output: started.output };
  };
  fs.writeFileSync(path.join(root, 'seed-fails'), '');
  const failed = await cycle();
  assert.match(failed.output, /the seed exited with code 4; the app runs on/);
  assert.deepEqual(lines(seeds), [{ url: failed.server.url, data: path.join(root, '.preview', 'data'), ready: false }]);
  fs.rmSync(path.join(root, 'seed-fails'));
  await cycle();
  await cycle();
  assert.equal(lines(seeds).length, 2);
  fs.rmSync(path.join(root, '.preview', 'data'), { recursive: true });
  await cycle();
  assert.equal(lines(seeds).length, 3);
});

// On Windows the app Node starts directly dies with the launcher; one behind a .cmd file lives on.
test('a launcher killed the hard way is cleaned up by stop, and by the next start', async () => {
  const root = scriptRepo('killed', ['--port=8765']);
  for (const next of ['stop', 'start']) {
    const { pid } = await start(root).server();
    process.kill(pid, 'SIGKILL');
    await until('the launcher to die', () => !isAlive(pid));
    const old = appPids(root);
    assert.ok(old.some(isAlive));
    if (next === 'stop') {
      assert.equal(run(root, 'stop').status, 0);
      assertNothingLeft(root);
      continue;
    }
    const again = start(root);
    await until('the new app', () => fs.existsSync(serverFile(root)) && readJson(serverFile(root)).pid !== pid);
    assert.deepEqual(old.filter(isAlive), []);
    run(root, 'stop');
    await again.ended();
  }
});

test('stop leaves a process alone that got the pid of one that ended', () => {
  const root = repo('reused');
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: !WINDOWS });
  fs.mkdirSync(path.join(root, '.preview'));
  const hourAgo = Date.now() - 3600000;
  fs.writeFileSync(path.join(root, '.preview', 'run.json'), JSON.stringify({ launcher: stranger.pid, roots: [stranger.pid], began: hourAgo, seen: hourAgo }));
  assert.equal(run(root, 'stop').status, 0);
  assert.ok(isAlive(stranger.pid));
  stranger.kill('SIGKILL');
});

test('stop succeeds when nothing runs, also without a .preview folder', () => {
  const root = repo('idle');
  for (let i = 0; i < 2; i++) {
    const stopped = run(root, 'stop');
    assert.equal(stopped.status, 0);
    assert.match(stopped.stdout, /nothing runs/);
  }
  assert.equal(fs.existsSync(path.join(root, '.preview')), false);
});

test('stop while the app is still starting ends it', async () => {
  const root = repo('starting', { env: { MODE: 'silent' } });
  const started = start(root);
  await until('the app', () => fs.existsSync(path.join(root, '.preview', 'pids.json')));
  assert.equal(run(root, 'stop').status, 0);
  await started.ended();
  assertNothingLeft(root);
});

test('two starts at once give one app', async () => {
  const root = repo('double');
  const both = [start(root), start(root)];
  await until('server.json', () => fs.existsSync(serverFile(root)));
  await until('one to give up', () => both.some(s => s.code !== undefined));
  assert.deepEqual(both.map(s => s.code).filter(c => c !== undefined), [0]);
  run(root, 'stop');
  await Promise.all(both.map(s => s.ended()));
});

test('a .cmd or script launcher such as npm starts, with its arguments whole', async () => {
  const root = scriptRepo('batch', ['--port=8765', 'a b & c']);

  const started = start(root);
  const { url, port } = await started.server();
  assert.deepEqual((await ask(`${url}/env`)).argv, [`--port=${port}`, 'a b & c']);
  assert.equal(run(root, 'stop').status, 0);
  assertNothingLeft(root);
  await started.ended();
});

test('the port is replaced as a number of its own, and not in the data folder', () => {
  const root = repo('numbers', { runtimeArgs: ['-p8765', '127.0.0.1:8765', '18765', '87650', '1.8765'], env: { DATA_DIR: '.preview/8765', PORT: 8765 } });
  const app = onPort(readConfig(root), 23456);
  assert.deepEqual(app.command.slice(1), ['-p23456', '127.0.0.1:23456', '18765', '87650', '1.8765']);
  assert.equal(app.env.PORT, '23456');
  assert.equal(app.env.DATA_DIR, path.join(root, '.preview', '8765'));
});

test('a port number in the name of the repo folder stays', async () => {
  const root = repo('issue-8765', { runtimeArgs: ['${workspaceFolder}/app.mjs', '--port=8765'] });
  const started = start(root);
  assert.deepEqual((await ask((await started.server()).url)).argv, [`--port=${firstPort(root)}`]);
  run(root, 'stop');
  await started.ended();
});

test('a seed that never ends is stopped, and the app runs on', async () => {
  const root = repo('slow-seed', { seed: [process.execPath, '-e', "require('fs').writeFileSync('.preview/seed.pid', String(process.pid)); setInterval(() => {}, 1000)"] });
  const started = start(root, '--timeout', '4');
  const { url } = await started.server();
  assert.match(started.output, /the seed did not finish within 4 seconds; the app runs on/);
  assert.equal(isAlive(Number(fs.readFileSync(path.join(root, '.preview', 'seed.pid'), 'utf8'))), false);
  await ask(url);
  run(root, 'stop');
  await started.ended();
});

test('a launch configuration that cannot give a preview is refused with the reason', () => {
  const cases = [
    [{ env: { DATA_DIR: '../shared' } }, /DATA_DIR must be a folder inside the repo/],
    [{ env: { DATA_DIR: path.join(temp, 'shared') } }, /DATA_DIR must be a folder inside the repo/],
    [{ port: '8765' }, /has no port/],
    [{ runtimeExecutable: undefined }, /no runtimeExecutable/],
    [{ seed: 'python seed.py' }, /must be lists of strings/],
  ];
  cases.forEach(([extra, why], i) => {
    const result = run(repo(`bad-${i}`, extra), 'start');
    assert.equal(result.status, 1);
    assert.match(result.stderr, why);
  });
  const root = repo('bad-json');
  fs.writeFileSync(path.join(root, '.claude', 'launch.json'), '{ // no');
  assert.match(run(root, 'start').stderr, /launch\.json: not valid JSON/);
  fs.rmSync(path.join(root, '.claude', 'launch.json'));
  assert.match(run(root, 'start').stderr, /there is no \.claude\/launch\.json/);
  assert.equal(run(root, 'start', '--timeout', 'x').status, 2);
  assert.equal(run(root).status, 2);
});
