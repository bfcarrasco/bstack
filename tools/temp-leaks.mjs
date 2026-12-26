#!/usr/bin/env node
// Usage: node tools/temp-leaks.mjs <command> [args...]
// Runs the command with TMPDIR, TEMP and TMP pointed at a new folder, deletes the folder and exits with the command's code.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node tools/temp-leaks.mjs <command> [args...]');
  process.exit(2);
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
const run = spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } });
if (run.error) console.error(`temp-leaks: could not run ${command}: ${run.error.message}`);
try {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
} catch (err) {
  console.error(`temp-leaks: could not remove ${temp}: ${err.message}`);
}
process.exit(run.status ?? 1);
