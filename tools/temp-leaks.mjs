#!/usr/bin/env node
// Usage: node tools/temp-leaks.mjs <command> [args...]
// Runs the command with TMPDIR, TEMP and TMP pointed at an empty folder, names every entry it leaves there, and fails if
// it left any. Exits with the command's own code when that is not 0.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node tools/temp-leaks.mjs <command> [args...]');
  process.exit(2);
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-temp-leaks-'));
const run = spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } });
const left = fs.readdirSync(temp);
fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

if (run.error) console.error(`temp-leaks: could not run ${command}: ${run.error.message}`);
if (left.length) console.error(`temp-leaks: the run left ${left.length} entries in the temp folder:\n${left.map(name => `  ${name}`).join('\n')}`);
process.exit(run.status || (run.error || run.signal || left.length ? 1 : 0));
