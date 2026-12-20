// Every temp folder a test makes lives in one run folder per test process, `bstack-<pid>` in the system temp folder.
// Importing this module points TMPDIR, TEMP and TMP at that folder, so scripts the tests start write there too. The folder
// is removed when the process exits, passed or failed; a process that was killed leaves it, and the next process that
// imports this module takes it over once its pid is gone, if the folder holds the marker file this module writes; a folder
// that only has the name is never touched. Import it before any module that reads the temp folder on load.
// The names are short because Windows paths stop at 260 characters and Chrome's socket path in the profile at 108.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RUN_PREFIX = 'bstack-';
const RUN_NAME = /^bstack-(\d+)$/;
export const RUN_MARKER = '.bstack-test-run';
const madeHere = dir => fs.existsSync(path.join(dir, RUN_MARKER));

export function removeTree(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function fail(what, dir, err) {
  console.error(`tests/temp.mjs: could not ${what} ${dir}: ${err.message}`);
  process.exitCode = 1;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function takeOverStale(parent, into) {
  for (const name of fs.readdirSync(parent)) {
    const pid = Number(RUN_NAME.exec(name)?.[1]);
    const stale = path.join(parent, name);
    if (!(pid > 0) || alive(pid) || !madeHere(stale)) continue;
    try {
      fs.renameSync(stale, path.join(into, `stale-${name}`));
    } catch (err) {
      if (err.code !== 'ENOENT') fail('take over', stale, err);
    }
  }
}

const systemTemp = os.tmpdir();
export const runFolder = path.join(systemTemp, `${RUN_PREFIX}${process.pid}`);
if (fs.existsSync(runFolder)) {
  if (!madeHere(runFolder)) throw new Error(`tests/temp.mjs: ${runFolder} exists without ${RUN_MARKER}; it is not a test run's and is left alone`);
  removeTree(runFolder);
}
fs.mkdirSync(runFolder);
fs.writeFileSync(path.join(runFolder, RUN_MARKER), '');
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = runFolder;
takeOverStale(systemTemp, runFolder);

process.on('exit', () => {
  try {
    removeTree(runFolder);
  } catch (err) {
    fail('remove', runFolder, err);
  }
});

export const tempFolder = (prefix = 'tmp-') => fs.mkdtempSync(path.join(runFolder, prefix));
