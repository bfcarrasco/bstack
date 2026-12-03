import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CARGO_LOCK_TESTS = fileURLToPath(new URL('./cargo-lock.test.mjs', import.meta.url));

function cargoLockTestsIn(tmp, ...filter) {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return [process.execPath, ['--test', '--test-reporter=tap', '--test-skip-pattern=real cargo', ...filter, CARGO_LOCK_TESTS], {
    env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
    encoding: 'utf8',
  }];
}

test('the cargo-lock tests leave nothing behind in the temp dir (#236)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-cargo-lock-cleanup-'));
  try {
    const run = spawnSync(...cargoLockTestsIn(tmp));
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

// On the GitHub Windows runner its agent (provjobd.exe) opens the executable of processes that ran, without delete
// sharing and for seconds under load, so the fake cargo.exe cannot be removed meanwhile (#297). This holder opens it
// the same way as soon as it appears and keeps it 6 s, past the end of the one test run here and into its cleanup.
const HOLD_FILE_FROM_STDIN = `
'ready'
$f = [IO.File]::Open([Console]::In.ReadLine(), 'Open', 'Read', 'Read')
'held'
Start-Sleep -Seconds 6
$f.Close()
`;

test('the cargo-lock tests leave nothing behind while another process holds the fake cargo open (#297)', { skip: process.platform !== 'win32' && 'the hold is a Windows share mode' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-cargo-lock-cleanup-'));
  const holder = spawn('powershell', ['-NoProfile', '-Command', HOLD_FILE_FROM_STDIN]);
  let held = '';
  holder.stdout.on('data', d => { held += d; });
  holder.stderr.on('data', d => { held += d; });
  const watcher = fs.watch(tmp, { recursive: true }, (_, name) => {
    if (!holder.stdin.writableEnded && path.basename(String(name)) === 'cargo.exe') holder.stdin.end(`${path.join(tmp, name)}\n`);
  });
  try {
    await new Promise(resolve => holder.stdout.once('data', resolve));
    const inner = spawn(...cargoLockTestsIn(tmp, '--test-name-pattern=^#238: cargo --target-dir'));
    let out = '';
    inner.stdout.on('data', d => { out += d; });
    inner.stderr.on('data', d => { out += d; });
    const status = await new Promise(resolve => inner.on('close', resolve));
    assert.match(held, /held/);
    assert.equal(status, 0, out);
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    watcher.close();
    holder.kill();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});