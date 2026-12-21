import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const LANE_ENV_TESTS = fileURLToPath(new URL('./lane-env.test.mjs', import.meta.url));
const MACHINE_VALUES = 'export CARGO_TARGET_DIR=/machine-target TMPDIR=/machine-tmp\n';

test('#518: the lane-env tests pass whatever SHLVL, HOME, TMPDIR, CARGO_TARGET_DIR and BASH_ENV the parent shell has', { skip: process.platform === 'win32' }, async () => {
  const machine = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-parent-shell-')));
  try {
    const home = path.join(machine, 'home');
    const tmp = path.join(machine, 'tmp');
    for (const dir of [home, tmp]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(home, '.bashrc'), MACHINE_VALUES);
    fs.writeFileSync(path.join(machine, 'bash-env'), MACHINE_VALUES);
    const { NODE_TEST_CONTEXT, SHLVL, ...parent } = process.env;
    const changed = { ...parent, HOME: home, TMPDIR: tmp, CARGO_TARGET_DIR: '/machine-target' };
    const shells = {
      'SHLVL=0': { ...changed, SHLVL: '0' },
      'SHLVL=1': { ...changed, SHLVL: '1' },
      'SHLVL unset': changed,
      'BASH_ENV set': { ...changed, SHLVL: '1', BASH_ENV: path.join(machine, 'bash-env') },
    };
    const runs = Object.entries(shells).map(async ([shell, env]) => {
      const run = await promisify(execFile)(process.execPath, ['--test', LANE_ENV_TESTS], { env, maxBuffer: 1 << 24 }).catch(failed => failed);
      return [shell, run.code ?? 0, run.code ? run.stdout : ''];
    });
    assert.deepEqual(await Promise.all(runs), Object.keys(shells).map(shell => [shell, 0, '']));
  } finally {
    fs.rmSync(machine, { recursive: true, force: true, maxRetries: 5 });
  }
});
