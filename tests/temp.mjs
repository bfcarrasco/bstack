// Every temp folder a test makes lives in one run folder per test process, `bstack-tests-<pid>-*` in the system temp folder.
// Importing this module points TMPDIR, TEMP and TMP at that folder, so scripts the tests start write there too. The folder
// is removed when the process exits, passed or failed; a process that was killed leaves it, and the next process that
// imports this module takes it over once its pid is gone. Import it before any module that reads the temp folder on load.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RUN_PREFIX = 'bstack-tests-';

export function removeTree(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function fail(what, dir, err) {
  console.error(`tests/temp.mjs: could not ${what} ${dir}: ${err.message}`);
  process.exitCode = 1;
}

const runPid = name => Number(name.slice(RUN_PREFIX.length).split('-')[0]);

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
    const pid = runPid(name);
    if (!name.startsWith(RUN_PREFIX) || !(pid > 0) || alive(pid)) continue;
    const stale = path.join(parent, name);
    try {
      fs.renameSync(stale, path.join(into, `stale-${name}`));
    } catch (err) {
      if (err.code !== 'ENOENT') fail('take over', stale, err);
    }
  }
}

const systemTemp = os.tmpdir();
export const runFolder = fs.mkdtempSync(path.join(systemTemp, `${RUN_PREFIX}${process.pid}-`));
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
