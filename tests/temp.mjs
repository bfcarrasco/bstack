// Every temp folder a test makes lives in one run folder per test process. Importing this module points TMPDIR, TEMP and
// TMP at that folder, so scripts the tests start write there too; it is removed when the process exits. Import it before
// any module that reads the temp folder on load.
// The names are short because Chrome's socket path in the profile stops at 108 characters.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const runFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-'));
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = runFolder;

process.on('exit', () => {
  try {
    fs.rmSync(runFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    console.error(`tests/temp.mjs: could not remove ${runFolder}: ${err.message}`);
  }
});

export const tempFolder = (prefix = 'tmp-') => fs.mkdtempSync(path.join(runFolder, prefix));
