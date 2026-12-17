// #594: one command runs a long command, returns in time, and prints the decisive lines or a handle to wait on.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LONGEST_WAIT_S, STILL_RUNNING } from '../plugins/bstack/scripts/bounded-run.mjs';
import { MAX_WAIT_MS } from '../plugins/bstack/scripts/lib/cache.mjs';
import { decisiveLines } from '../plugins/bstack/scripts/lib/decisive.mjs';

const BOUNDED_RUN = fileURLToPath(new URL('../plugins/bstack/scripts/bounded-run.mjs', import.meta.url));
const CARGO_LOCK = fileURLToPath(new URL('../plugins/bstack/scripts/cargo-lock.mjs', import.meta.url));

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-bounded-run-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['CARGO_TARGET_DIR', 'NODE_TEST_CONTEXT'].includes(name.toUpperCase())));
const isolated = { ...outside, TMPDIR: tmp, TEMP: tmp, TMP: tmp };

function bounded(args, { cwd = tmp, env = {} } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [BOUNDED_RUN, ...args], { cwd, env: { ...isolated, ...env } });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('close', code => resolve({ code, out, handle: /^bounded-run ([0-9a-f]{8}):/m.exec(out)?.[1], log: /^full log: (.+)$/m.exec(out)?.[1] }));
  });
}

const node = script => [process.execPath, '-e', script];
const run = (script, ...options) => bounded(['run', ...options, ...node(script)]);
const runFile = ({ log }, name) => path.join(path.dirname(log), name);
const untilGoes = async (gate, what) => {
  for (const until = Date.now() + 20000; !gate();) {
    assert.ok(Date.now() < until, what);
    await new Promise(r => setTimeout(r, 50));
  }
};
const opensWith = file => `const t = setInterval(() => { if (require('fs').existsSync(${JSON.stringify(file)})) { clearInterval(t); console.log('7 passed'); } }, 50);`;

test('the longest wait, with the start of the script and the read of the log, ends inside the cache lifetime', () => {
  assert.ok(LONGEST_WAIT_S * 1000 <= MAX_WAIT_MS - 10000, String(LONGEST_WAIT_S));
});

test('a command that ended gives its exit code, its time, its decisive lines and the path of the full log', async () => {
  const done = await run(`for (let i = 0; i < 500; i++) console.log('compiling ' + i); console.error('Error: the port is taken'); console.log('4 passed, 1 failed'); process.exitCode = 3;`);
  assert.equal(done.code, 3, done.out);
  assert.match(done.out, /^exit code 3 after \d+\.\d s$/m);
  assert.match(done.out, /^Error: the port is taken$/m);
  assert.match(done.out, /^4 passed, 1 failed$/m);
  assert.doesNotMatch(done.out, /compiling 4\d\d$/m);
  assert.match(fs.readFileSync(done.log, 'utf8'), /^compiling 250$/m);
});

test('a command that has not ended gives a handle, goes on after the call, and wait answers in the same two shapes', async () => {
  const gate = path.join(tmp, 'gate-one');
  const first = await run(opensWith(gate), '--for', '1');
  assert.equal(first.code, STILL_RUNNING, first.out);
  assert.match(first.out, /^still running after \d/);
  assert.ok(first.out.trimEnd().endsWith(`wait on it with: node "${BOUNDED_RUN.replace(/\\/g, '/')}" wait ${first.handle}`), first.out);
  const second = await bounded(['wait', '--for', '1', first.handle]);
  assert.equal(second.code, STILL_RUNNING, second.out);
  assert.equal(second.handle, first.handle);
  fs.writeFileSync(gate, '');
  for (const again of ['waiting on it', 'asking again once it is finished']) {
    const ended = await bounded(['wait', first.handle]);
    assert.equal(ended.code, 0, again + ended.out);
    assert.match(ended.out, /^exit code 0 after [\s\S]*^7 passed$/m, again);
  }
});

test('a command that prints nothing', async () => {
  const silent = await run('');
  assert.equal(silent.code, 0, silent.out);
  assert.match(silent.out, /^\(no output\)$/m);
});

test('a command that prints megabytes, also without a line break, gives a short answer', async () => {
  const lines = await run(`const line = 'x'.repeat(99) + '\\n'; for (let i = 0; i < 80; i++) process.stdout.write(line.repeat(10000)); for (let i = 0; i < 5000; i++) console.log('error: number ' + i); console.log('5000 failed');`);
  assert.equal(lines.code, 0, lines.out);
  assert.ok(lines.out.length < 8000, String(lines.out.length));
  assert.match(lines.out, /^error: number 0$/m);
  assert.match(lines.out, /^5000 failed$/m);
  assert.ok(fs.statSync(lines.log).size > 80e6);
  const one = await run(`for (let i = 0; i < 20; i++) process.stdout.write('y'.repeat(1 << 20)); console.log(); console.log('done');`);
  assert.ok(one.out.length < 2000, String(one.out.length));
  assert.match(one.out, /y \[line cut\]\r?\ndone/);
});

test('a command that is killed ends with a failing exit code', async () => {
  const going = await run(`console.log('listening'); setInterval(() => {}, 1000);`, '--for', '1');
  assert.equal(going.code, STILL_RUNNING, going.out);
  await untilGoes(() => fs.readFileSync(going.log, 'utf8').includes('listening'), 'the command prints');
  process.kill(JSON.parse(fs.readFileSync(runFile(going, 'child.json'), 'utf8')).pid, 'SIGKILL');
  const killed = await bounded(['wait', going.handle]);
  assert.equal(killed.code, 1, killed.out);
  assert.match(killed.out, /^(killed by SIGKILL|exit code 1) after /);
  assert.match(killed.out, /^listening$/m);
});

// Windows ends the command with its supervisor: libuv puts a child in a job that closes with its parent.
test('a killed supervisor is told apart from a command that ended, and a command that outlives it is still waited on', async () => {
  const gate = path.join(tmp, 'gate-supervisor');
  const going = await run(opensWith(gate), '--for', '1');
  await untilGoes(() => fs.existsSync(runFile(going, 'child.json')), 'the command starts');
  const { supervisor } = JSON.parse(fs.readFileSync(runFile(going, 'run.json'), 'utf8'));
  process.kill(supervisor, 'SIGKILL');
  const { pid } = JSON.parse(fs.readFileSync(runFile(going, 'child.json'), 'utf8'));
  if (process.platform !== 'win32') {
    const orphan = await bounded(['wait', '--for', '1', going.handle]);
    assert.equal(orphan.code, STILL_RUNNING, orphan.out);
  }
  fs.writeFileSync(gate, '');
  await untilGoes(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the command ends');
  const lost = await bounded(['wait', going.handle]);
  assert.equal(lost.code, 1, lost.out);
  assert.match(lost.out, /^ended, exit code unknown: its supervisor was stopped/);
  if (process.platform !== 'win32') assert.match(lost.out, /^7 passed$/m);
});

test('an unknown handle, a path as handle and a bad call are refused with exit code 2', async () => {
  for (const [args, message] of [
    [['wait', 'deadbeef'], /no run with handle deadbeef/], [['wait', '../../etc'], /no run with handle/], [['wait'], /usage/],
    [[], /usage/], [['run'], /usage/], [['run', '--for', '9999', 'node'], /usage/], [['run', '--for', 'x', 'node'], /usage/],
  ]) {
    const refused = await bounded(args);
    assert.equal(refused.code, 2, args.join(' '));
    assert.match(refused.out, message, args.join(' '));
  }
});

test('two runs at once in one worktree keep their own handle, log and exit code', async () => {
  const [a, b] = await Promise.all(['first', 'second'].map((name, i) => run(`console.log('${name} passed'); setTimeout(() => process.exit(${i + 4}), 500)`)));
  assert.notEqual(a.handle, b.handle);
  assert.deepEqual([a.code, b.code], [4, 5]);
  assert.match(fs.readFileSync(a.log, 'utf8'), /^first passed\s*$/);
  assert.match(fs.readFileSync(b.log, 'utf8'), /^second passed\s*$/);
});

test('a program that does not exist is told as such', async () => {
  const missing = await bounded(['run', 'bstack-no-such-program']);
  assert.equal(missing.code, 127, missing.out);
  assert.match(missing.out, /^could not start: .*ENOENT/);
});

test('arguments reach the command as given, also through a .cmd on Windows', async () => {
  const args = ['two words', 'a&b|c', '100%PATH%', 'say "hi"', 'back\\slash\\', '^caret', '', '$HOME'];
  const print = path.join(tmp, 'print args.mjs');
  fs.writeFileSync(print, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const shim = path.join(tmp, 'shim dir', 'tool.cmd');
  fs.mkdirSync(path.dirname(shim));
  fs.writeFileSync(shim, `@"${process.execPath}" "${print}" %*\r\n`);
  for (const command of [[process.execPath, print], ...(process.platform === 'win32' ? [[shim], ['tool']] : [])]) {
    const pathName = Object.keys(isolated).find(name => name.toUpperCase() === 'PATH');
    const printed = await bounded(['run', ...command, ...args], { env: { [pathName]: `${path.dirname(shim)}${path.delimiter}${isolated[pathName]}` } });
    assert.equal(printed.code, 0, printed.out);
    assert.deepEqual(JSON.parse(fs.readFileSync(printed.log, 'utf8')), args, command.join(' '));
  }
});

test('the guard holds for the command inside: cargo without the lock, a push to main and gh are refused and not started', async () => {
  const shared = { env: { CARGO_TARGET_DIR: path.join(tmp, 'target') } };
  for (const [command, message] of [
    [['cargo', 'test'], /Run it under the target lock/],
    [['bash', '-c', 'cd x && cargo build'], /Run it under the target lock/],
    [['git', 'push', 'origin', 'main'], /Direct push to main is blocked/],
    [['gh', 'pr', 'merge', '5', '--squash'], /gh runs in a call of its own/],
    [['bash', '-c', "echo it's; gh pr merge 5".replace("'", '')], /gh runs in a call of its own/],
    [['env', 'A=1', 'gh', 'api', 'x'], /gh runs in a call of its own/],
  ]) {
    const refused = await bounded(['run', ...command], shared);
    assert.equal(refused.code, 2, `${command.join(' ')}: ${refused.out}`);
    assert.match(refused.out, message);
    assert.equal(refused.handle, undefined);
  }
});

const noCargo = spawnSync('cargo', ['--version']).status !== 0 && 'no cargo on this machine';
test('a real cargo test through the lock: a handle first, then the failed test, its panic and the result line', { skip: noCargo }, async () => {
  const crate = fs.mkdtempSync(path.join(tmp, 'crate-'));
  fs.mkdirSync(path.join(crate, 'src'));
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "bounded"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), '#[test] fn good() {}\n#[test] fn bad() { assert_eq!(1, 2, "numbers differ"); }\n#[test] fn slow() { std::thread::sleep(std::time::Duration::from_secs(3)); }\n');
  const where = { cwd: crate, env: { CARGO_TARGET_DIR: path.join(tmp, 'target') } };
  const first = await bounded(['run', '--for', '1', process.execPath, CARGO_LOCK, 'cargo', 'test'], where);
  assert.equal(first.code, STILL_RUNNING, first.out);
  const done = await bounded(['wait', first.handle], where);
  assert.equal(done.code, 101, done.out);
  for (const line of [/^test bad \.\.\. FAILED$/m, /panicked at/, /numbers differ/, /^test result: FAILED\. 2 passed; 1 failed/m]) assert.match(done.out, line);
  assert.doesNotMatch(done.out, /test good/);
});

test('which lines of a log decide', () => {
  const log = path.join(tmp, 'sample.log');
  const decided = (text, failed) => { fs.writeFileSync(log, text); return decisiveLines(log, { failed }); };
  const noise = Array.from({ length: 30 }, (_, i) => `step ${i}`).join('\n');
  assert.deepEqual(decided(`${noise}\n✔ handles Error: cases (1ms)\nℹ tests 12\nℹ pass 12\nℹ fail 0\n`, false), ['ℹ tests 12', 'ℹ pass 12', 'ℹ fail 0']);
  assert.deepEqual(decided(`${noise}\nFAILED tests/a.py::test_x - AssertionError\n== 1 failed, 9 passed in 0.3s ==\n`, true), ['FAILED tests/a.py::test_x - AssertionError', '== 1 failed, 9 passed in 0.3s ==']);
  assert.deepEqual(decided(noise, false), noise.split('\n').slice(-15), 'nothing matches: the last lines');
  assert.deepEqual(decided(`9 passed\n${noise}\nkilled`, true), ['9 passed', ...noise.split('\n').slice(-14), 'killed'], 'a failure that names no error: the last lines too');
  assert.deepEqual(decided('\x1b[31merror\x1b[0m: red\r\n', true), ['error: red']);
  assert.deepEqual(decided('', true), ['(no output)']);
});
