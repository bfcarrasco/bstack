// #594: one command runs a long command, returns in time, and prints the decisive lines or a handle to wait on.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LONGEST_WAIT_S, STILL_RUNNING, cacheRoot } from '../plugins/bstack/scripts/bounded-run.mjs';
import { MAX_WAIT_MS } from '../plugins/bstack/scripts/lib/cache.mjs';
import { decisiveLines } from '../plugins/bstack/scripts/lib/decisive.mjs';

const BOUNDED_RUN = fileURLToPath(new URL('../plugins/bstack/scripts/bounded-run.mjs', import.meta.url));

const tmp = fs.realpathSync.native(tempFolder('bstack-bounded-run-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['CARGO_TARGET_DIR', 'NODE_TEST_CONTEXT'].includes(name.toUpperCase())));
const cache = path.join(tmp, 'cache');
const isolated = { ...outside, TMPDIR: tmp, TEMP: tmp, TMP: tmp, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache };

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
  assert.doesNotMatch(done.out, /^compiling (?:[1-9]?\d|[1-3]\d\d)$/m);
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

test('#852: a run is found by its handle and in the list of running ones under another temp dir', async () => {
  const gate = path.join(tmp, 'gate-other-temp');
  const going = await run(opensWith(gate), '--for', '1');
  const other = path.join(tmp, 'other-temp');
  fs.mkdirSync(other);
  const env = { TMPDIR: other, TEMP: other, TMP: other };
  const waited = await bounded(['wait', '--for', '1', going.handle], { env });
  assert.equal(waited.code, STILL_RUNNING, waited.out);
  const list = `import(${JSON.stringify(pathToFileURL(BOUNDED_RUN).href)}).then(m => console.log(m.runningNow().map(r => r.handle).join()))`;
  assert.match(execFileSync(process.execPath, ['-e', list], { encoding: 'utf8', env: { ...isolated, ...env } }), new RegExp(going.handle));
  fs.writeFileSync(gate, '');
  assert.equal((await bounded(['wait', going.handle], { env })).code, 0);
});

test('#852: a cache dir that cannot be written leaves the runs in the temp dir', async () => {
  const file = path.join(tmp, 'no-dir');
  fs.writeFileSync(file, '');
  const env = { XDG_CACHE_HOME: file, LOCALAPPDATA: file };
  const done = await bounded(['run', ...node("console.log('7 passed')")], { env });
  assert.equal(done.code, 0, done.out);
  assert.equal((await bounded(['wait', done.handle], { env })).code, 0);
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

test('a killed supervisor is told apart from a command that ended, and a command that outlives it is still waited on', async () => {
  const gate = path.join(tmp, 'gate-supervisor');
  const going = await run(opensWith(gate), '--for', '1');
  await untilGoes(() => fs.existsSync(runFile(going, 'child.json')), 'the command starts');
  const { supervisor } = JSON.parse(fs.readFileSync(runFile(going, 'run.json'), 'utf8'));
  process.kill(supervisor, 'SIGKILL');
  const { pid } = JSON.parse(fs.readFileSync(runFile(going, 'child.json'), 'utf8'));
  const orphan = await bounded(['wait', '--for', '1', going.handle]);
  assert.equal(orphan.code, STILL_RUNNING, orphan.out);
  fs.writeFileSync(gate, '');
  await untilGoes(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the command ends');
  const lost = await bounded(['wait', going.handle]);
  assert.equal(lost.code, 1, lost.out);
  assert.match(lost.out, /^ended, exit code unknown: its supervisor was stopped/);
  assert.match(lost.out, /^7 passed$/m);
});

const descendantsOf = pid => {
  const parents = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const tree = [pid];
  for (const id of tree) tree.push(...parents.filter(([, ppid]) => ppid === id).map(([child]) => child));
  return tree;
};
const treeKill = pid => {
  for (const id of descendantsOf(pid)) try { process.kill(id, 'SIGKILL'); } catch { /* ended already */ }
};

test('#609: a tree kill of the call before it returns leaves the command running, and its handle is found and waited on', async () => {
  const gate = path.join(tmp, 'gate-tree-kill');
  const call = spawn(process.execPath, [BOUNDED_RUN, 'run', ...node(opensWith(gate))], { cwd: tmp, env: isolated, stdio: 'ignore' });
  const runsDir = path.join(cache, 'bstack', 'runs');
  const runs = () => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir).map(handle => path.join(runsDir, handle)) : []);
  const ours = () => runs().find(dir => { try { return fs.readFileSync(path.join(dir, 'run.json'), 'utf8').includes('gate-tree-kill'); } catch { return false; } });
  await untilGoes(() => ours() && fs.existsSync(path.join(ours(), 'child.json')), 'the command starts');
  const handle = path.basename(ours());
  const { pid } = JSON.parse(fs.readFileSync(path.join(ours(), 'child.json'), 'utf8'));
  const callEnded = new Promise(resolve => call.on('exit', resolve));
  treeKill(call.pid);
  await callEnded;
  const running = await bounded(['wait', '--for', '1', handle]);
  assert.equal(running.code, STILL_RUNNING, running.out);
  assert.doesNotThrow(() => process.kill(pid, 0), 'the command still runs');
  fs.writeFileSync(gate, '');
  const ended = await bounded(['wait', handle]);
  assert.equal(ended.code, 0, ended.out);
  assert.match(ended.out, /^7 passed$/m);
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

test('arguments reach the command as given', async () => {
  const args = ['two words', 'a&b|c', '100%PATH%', 'say "hi"', 'back\\slash\\', '^caret', '', '$HOME'];
  const print = path.join(tmp, 'print args.mjs');
  fs.writeFileSync(print, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const printed = await bounded(['run', process.execPath, print, ...args]);
  assert.equal(printed.code, 0, printed.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(printed.log, 'utf8')), args);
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

test('which lines of a log decide', () => {
  const log = path.join(tmp, 'sample.log');
  const decided = (text, failed) => { fs.writeFileSync(log, text); return decisiveLines(log, { failed }); };
  const noise = Array.from({ length: 30 }, (_, i) => `step ${i}`).join('\n');
  assert.deepEqual(decided(`${noise}\n✔ handles Error: cases (1ms)\nℹ tests 12\nℹ pass 12\nℹ fail 0\n`, false), ['ℹ tests 12', 'ℹ pass 12', 'ℹ fail 0']);
  assert.deepEqual(decided('t.py::test_raises_ValueError PASSED      [1/2]\nt.py::test_raises_KeyError PASSED      [ 12ms]\n2 passed', false), ['2 passed'], 'a count or a time after PASSED');
  const last15 = lines => ['(no line of the ' + lines.length + ' in the log is known as an error; the last 15 are shown)', ...lines.slice(-15)];
  const steps = noise.split('\n');
  assert.deepEqual(decided(`${noise}\nFAILED tests/a.py::test_x - AssertionError\n== 1 failed, 9 passed in 0.3s ==\n`, true), [...steps.slice(-3), 'FAILED tests/a.py::test_x - AssertionError', '== 1 failed, 9 passed in 0.3s ==']);
  assert.deepEqual(decided(noise, false), last15(steps), 'nothing matches: the last lines');
  const killed = [...steps, 'killed'];
  assert.deepEqual(decided(killed.join('\n'), true), last15(killed), 'a failure that names no error: the last lines');
  assert.deepEqual(decided('\x1b[31merror\x1b[0m: red\r\n', true), ['error: red']);
  assert.deepEqual(decided('', true), ['(no output)']);
});

test('linters and compilers: each error is shown with its file, not only the count', () => {
  const log = path.join(tmp, 'lint.log');
  const tail = Array.from({ length: 20 }, (_, i) => `hint ${i}`).join('\n');
  const decided = text => { fs.writeFileSync(log, `${text}\n${tail}\n`); return decisiveLines(log, { failed: true }).join('\n'); };
  for (const [tool, output, expected] of [
    ['eslint', '\n/repo/src/a.js\n  1:7   error    x is never used  no-unused-vars\n  2:1   warning  no console\n\n✖ 2 problems (1 error, 1 warning)', ['/repo/src/a.js', '  1:7   error    x is never used  no-unused-vars', '✖ 2 problems (1 error, 1 warning)']],
    ['eslint on Windows', '\nC:\\my repo\\a.js\n  1:7  error  x is never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)', ['C:\\my repo\\a.js', '  1:7  error  x is never used  no-unused-vars']],
    ['ruff', 'F821 Undefined name `x`\n --> a.py:3:1\n  |\n3 | x\nFound 1 error.', ['F821 Undefined name `x`', ' --> a.py:3:1', 'Found 1 error.']],
    ['ruff, concise', 'a.py:3:1: F821 Undefined name `x`\nFound 1 error.', ['a.py:3:1: F821 Undefined name `x`']],
    ['tsc', 'src/a.ts(3,5): error TS2322: Type A is not B.', ['src/a.ts(3,5): error TS2322: Type A is not B.']],
    ['tsc, pretty', 'src/a.ts:3:5 - error TS2322: Type A is not B.', ['src/a.ts:3:5 - error TS2322: Type A is not B.']],
    ['ruff in a file named after warnings', 'warnings_b.py:3:7: F821 Undefined name x', ['warnings_b.py:3:7: F821 Undefined name x']],
    ['mypy', 'a.py:3: error: Incompatible types  [assignment]\nFound 1 error in 1 file (checked 1 source file)', ['a.py:3: error: Incompatible types  [assignment]']],
    ['jest', '  ✕ adds (2 ms)\n  ● adds\n\n    expect(received).toBe(expected)\nTests: 1 failed, 1 total', ['  ✕ adds (2 ms)', '  ● adds', '    expect(received).toBe(expected)', 'Tests: 1 failed, 1 total']],
    ['vitest', '   × adds 4ms', ['   × adds 4ms']],
    ['pytest', '    def test_x():\n>       assert 1 == 2\nE       assert 1 == 2\na.py:2: AssertionError', ['E       assert 1 == 2', 'a.py:2: AssertionError']],
    ['npm', 'npm error code ELIFECYCLE', ['npm error code ELIFECYCLE']],
    ['go', './x.go:3:2: undefined: y', ['./x.go:3:2: undefined: y']],
  ]) {
    const shown = decided(output).split('\n');
    for (const line of expected) assert.ok(shown.includes(line), `${tool}: ${line}\n${shown.join('\n')}`);
  }
  const many = decided(Array.from({ length: 60 }, (_, i) => `src/a.ts(${i},1): error TS2322: no`).join('\n'));
  assert.match(many, /^\(60 lines in the log report a failure; the first and the last are shown\)\nsrc\/a\.ts\(0,1\)/);
});

test('neither warnings nor a long run of errors push the real failure out', () => {
  const log = path.join(tmp, 'warnings.log');
  const decided = text => { fs.writeFileSync(log, text); return decisiveLines(log, { failed: true }); };
  const times = (count, line) => Array.from({ length: count }, (_, i) => line(i)).join('\n');
  const rustWarnings = times(45, i => `warning: struct \`ParseError${i}\` is never constructed\n  --> src/lib.rs:${i}:8\n   |\n${i} | struct ParseError${i};\n   |        ^^^^^^^^^^\n`);
  const testFailure = ['test bad ... FAILED', "thread 'bad' panicked at src/lib.rs:5:20:", 'numbers differ', 'test result: FAILED. 2 passed; 1 failed'];
  const cTail = times(20, i => `make: leaving ${i}`);
  for (const [what, text, expected] of [
    ['cargo test', `${rustWarnings}\nrunning 3 tests\n${testFailure.slice(0, 3).join('\n')}\n left: 1\n right: 2\n${testFailure[3]}\nerror: test failed`, testFailure],
    ['cargo build', `${rustWarnings}\nerror[E0308]: mismatched types\n  --> src/lib.rs:9:1\n\n${rustWarnings}\n${cTail}`, ['error[E0308]: mismatched types', '  --> src/lib.rs:9:1']],
    ['gcc', `${times(45, i => `a.c:${i}:5: warning: unused variable 'error'\n  ${i} | int error;\n      | ^`)}\na.c:99:1: error: expected ';'\n${cTail}`, ["a.c:99:1: error: expected ';'"]],
    ['a logged error in passing tests', `${times(100, i => `Error: expected by test ${i}`)}\nnot ok 7 - the real one\n${cTail}`, ['Error: expected by test 0', 'not ok 7 - the real one']],
    ['go build under go test', `./x.go:3:2: undefined: y\nFAIL\tpkg [build failed]\n${cTail}`, ['./x.go:3:2: undefined: y', 'FAIL\tpkg [build failed]']],
    ['yamllint', `${times(22, i => `a.yml:${i}:1: [warning] too many spaces after comma (commas)`)}\na.yml:3:1: [error] x\n${times(23, i => `a.yml:${i + 30}:1: [warning] too many spaces after comma (commas)`)}\n${cTail}`, ['a.yml:3:1: [error] x']],
  ]) {
    const shown = decided(text);
    for (const line of expected) assert.ok(shown.includes(line), `${what}: ${line}\n${shown.join('\n')}`);
    assert.ok(shown.length <= 80, `${what}: ${shown.length} lines`);
    assert.ok(!shown.some(line => /never constructed|unused variable|too many spaces/.test(line)), `${what}: no warnings\n${shown.join('\n')}`);
  }
});

test('N5: a relative XDG_CACHE_HOME is ignored', () => {
  const home = path.join(os.homedir(), '.cache');
  assert.equal(cacheRoot({ XDG_CACHE_HOME: 'rel/cache' }, 'linux'), home);
  assert.equal(cacheRoot({ XDG_CACHE_HOME: '' }, 'linux'), home);
  assert.equal(cacheRoot({ XDG_CACHE_HOME: '/abs/cache' }, 'linux'), '/abs/cache');
});
