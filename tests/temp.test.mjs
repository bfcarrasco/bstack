import { runFolder, tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const helper = pathToFileURL(fileURLToPath(new URL('./temp.mjs', import.meta.url))).href;
const wrapper = fileURLToPath(new URL('../tools/temp-leaks.mjs', import.meta.url));
const { NODE_TEST_CONTEXT, ...outsideTheRunner } = process.env;
const withTemp = temp => ({ ...outsideTheRunner, TMPDIR: temp, TEMP: temp, TMP: temp });
const node = (temp, source) => spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', env: withTemp(temp) });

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

test('the wrapper deletes what a command left in the temp folder and exits with the code of the command', () => {
  const temp = tempFolder('wrapped-');
  const wrapped = source => spawnSync(process.execPath, [wrapper, process.execPath, '-e', source], { encoding: 'utf8', env: withTemp(temp) });
  const leaves = "require('fs').writeFileSync(require('path').join(require('os').tmpdir(), 'left-behind'), 'x');";
  for (const [source, status] of [[leaves, 0], [`${leaves} process.exit(3)`, 3], ['process.kill(process.pid)', 1]]) {
    const run = wrapped(source);
    assert.equal(run.status, status, run.stderr);
    assert.deepEqual(fs.readdirSync(temp), []);
  }
});
