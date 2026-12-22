import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CARGO_LOCK_TESTS = fileURLToPath(new URL('./cargo-lock.test.mjs', import.meta.url));

function cargoLockTestsIn(tmp) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return [process.execPath, ['--test', '--test-reporter=tap', '--test-skip-pattern=real cargo', CARGO_LOCK_TESTS], {
    env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
    encoding: 'utf8',
  }];
}

test('the cargo-lock tests leave nothing behind in the temp dir (#236)', () => {
  const tmp = tempFolder('bstack-cargo-lock-cleanup-');
  try {
    const run = spawnSync(...cargoLockTestsIn(tmp));
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});
