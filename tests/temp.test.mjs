import { removeTree, RUN_MARKER, RUN_PREFIX, runFolder, tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const helper = pathToFileURL(fileURLToPath(new URL('./temp.mjs', import.meta.url))).href;
const leakCheck = fileURLToPath(new URL('../tools/temp-leaks.mjs', import.meta.url));
const { NODE_TEST_CONTEXT, ...outsideTheRunner } = process.env;
const withTemp = temp => ({ ...outsideTheRunner, TMPDIR: temp, TEMP: temp, TMP: temp });
const node = (temp, source) => spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', env: withTemp(temp) });

function started(temp, source) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { env: withTemp(temp) });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.stdout.once('data', data => resolve({ child, printed: data.toString().trim() }));
  });
}
const exited = child => new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve));
const HOLD_RUN_FOLDER = `import { runFolder, tempFolder } from ${JSON.stringify(helper)}; tempFolder(); console.log(runFolder); setInterval(() => {}, 1000);`;

test('importing the helper points the temp folder variables at its run folder', () => {
  assert.equal(os.tmpdir(), runFolder);
  assert.equal(path.dirname(tempFolder('x-')), runFolder);
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) assert.equal(process.env[name], runFolder);
});

test('a test file whose assertion throws after it made a temp folder leaves nothing', () => {
  const temp = tempFolder('throws-');
  const file = path.join(tempFolder('file-'), 'throws.test.mjs');
  fs.writeFileSync(file, `import { tempFolder } from ${JSON.stringify(helper)};
import { test } from 'node:test';
import fs from 'node:fs';
test('throws', () => { fs.writeFileSync(tempFolder() + '/made.txt', 'x'); throw new Error('deliberate'); });
`);
  const run = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', env: withTemp(temp) });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /deliberate/);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('a scripted child that writes to the temp folder writes into the run folder', () => {
  const temp = tempFolder('child-');
  const run = node(temp, `import ${JSON.stringify(helper)}; import { execFileSync } from 'node:child_process';
execFileSync(process.execPath, ['-e', "require('fs').writeFileSync(require('os').tmpdir() + '/from-child', 'x')"]);`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('a run that was killed leaves its folder, and the next run removes it', async () => {
  const temp = tempFolder('killed-');
  const { child, printed } = await started(temp, HOLD_RUN_FOLDER);
  child.kill('SIGKILL');
  await exited(child);
  assert.deepEqual(fs.readdirSync(temp), [path.basename(printed)]);
  const pid = path.basename(printed).split('-')[1];
  const unmarked = `${RUN_PREFIX}${spawnSync(process.execPath, ['-e', '0']).pid}`;
  const others = [unmarked, 'bstack-runs-bc', `bstack-${pid}-longer-name`, `bstack-${pid}-abc`, `bstack-verdict-${pid}-1.md`];
  for (const name of others) fs.mkdirSync(path.join(temp, name));
  const next = node(temp, `import ${JSON.stringify(helper)};`);
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(fs.readdirSync(temp).sort(), others.sort());
});

test('a run that is still going keeps its folder while another run starts and ends', async () => {
  const temp = tempFolder('concurrent-');
  const { child, printed } = await started(temp, HOLD_RUN_FOLDER);
  try {
    const other = node(temp, `import { tempFolder } from ${JSON.stringify(helper)}; tempFolder();`);
    assert.equal(other.status, 0, other.stderr);
    assert.deepEqual(fs.readdirSync(temp), [path.basename(printed)]);
    assert.equal(fs.readdirSync(printed).filter(name => name !== RUN_MARKER).length, 1);
  } finally {
    child.kill();
    await exited(child);
  }
});

test('removing a folder removes read-only files and follows no link out of it', () => {
  const outside = tempFolder('outside-');
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
  const dir = tempFolder('tree-');
  fs.mkdirSync(path.join(dir, 'objects'));
  const readOnly = path.join(dir, 'objects', 'ab12');
  fs.writeFileSync(readOnly, 'x');
  fs.chmodSync(readOnly, 0o444);
  fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
  removeTree(dir);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
});

test('a cleanup that fails names the folder and fails the process', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const temp = tempFolder('locked-');
  const run = node(temp, `import { tempFolder } from ${JSON.stringify(helper)}; import fs from 'node:fs';
const dir = tempFolder('locked-'); fs.writeFileSync(dir + '/file', 'x'); fs.chmodSync(dir, 0o500);`);
  const [left] = fs.readdirSync(temp);
  for (const dir of fs.readdirSync(path.join(temp, left))) fs.chmodSync(path.join(temp, left, dir), 0o700);
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes(`could not remove ${path.join(temp, left)}:`), run.stderr);
});

test('a killed run folder that cannot be taken over is named and fails the process', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const temp = tempFolder('stuck-');
  const stale = path.join(temp, `${RUN_PREFIX}${spawnSync(process.execPath, ['-e', '0']).pid}`);
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, RUN_MARKER), '');
  fs.chmodSync(stale, 0o500);
  const run = node(temp, `import ${JSON.stringify(helper)};`);
  fs.chmodSync(stale, 0o700);
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes(`could not take over ${stale}:`), run.stderr);
});

test('a folder with the run folder name of the current pid but no marker stops the run instead of being removed', () => {
  const temp = tempFolder('foreign-');
  const run = node(temp, `import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
const own = join(process.env.TMPDIR, 'bstack-' + process.pid); mkdirSync(own); writeFileSync(join(own, 'keep.txt'), 'x');
try { await import(${JSON.stringify(helper)}); } catch (err) { console.log(err.message); }`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /exists without \.bstack-test-run; it is not a test run's and is left alone/);
  const [own] = fs.readdirSync(temp);
  assert.deepEqual(fs.readdirSync(path.join(temp, own)), ['keep.txt']);
});

test('the leak check names what a command left in the temp folder and fails', () => {
  const leaks = spawnSync(process.execPath, [leakCheck, process.execPath, '-e', "require('fs').writeFileSync(require('path').join(require('os').tmpdir(), 'left-behind'), 'x')"], { encoding: 'utf8' });
  assert.equal(leaks.status, 1);
  assert.match(leaks.stderr, /left 1 entries in the temp folder:\n {2}left-behind/);
  const clean = spawnSync(process.execPath, [leakCheck, process.execPath, '-e', '0'], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
  const failing = spawnSync(process.execPath, [leakCheck, process.execPath, '-e', 'process.exit(3)'], { encoding: 'utf8' });
  assert.equal(failing.status, 3);
});
