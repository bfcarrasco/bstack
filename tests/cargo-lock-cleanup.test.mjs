import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmReporting } from '../w297-diag/report.mjs';

const CARGO_LOCK_TESTS = fileURLToPath(new URL('./cargo-lock.test.mjs', import.meta.url));

test('the cargo-lock tests leave nothing behind in the temp dir (#236)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-cargo-lock-cleanup-'));
  try {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-skip-pattern=real cargo', CARGO_LOCK_TESTS], {
      env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
      encoding: 'utf8',
    });
    for (const l of (run.stdout + run.stderr).split('\n').filter(l => l.includes('W297'))) console.log('INNER ' + l);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    rmReporting(tmp, 'outer finally');
  }
});
