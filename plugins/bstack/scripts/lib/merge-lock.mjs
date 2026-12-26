// One merge at a time per repo on this machine (#349). Land takes the lock before the merge gate checks a merge and frees it when
// the merge has ended or is refused. One left by a killed run ends when its PR is no longer open or after LOCK_TTL_MS.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MERGE_LOCK_DIR = path.join(os.homedir(), '.claude', 'bstack', 'merge-locks');
export const LOCK_TTL_MS = 3 * 60 * 1000;
const TAKEOVER_TTL_MS = 5 * 1000;

const slug = s => String(s).toLowerCase().replace(/[^\w.-]+/g, '_');

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Windows refuses to read, link or replace a file for a moment while another process has it open.
const IN_USE = new Set(['EPERM', 'EBUSY', 'EACCES']);
export function whenFree(op) {
  for (let tries = 1; ; tries++) {
    try { return op(); } catch (e) { if (!IN_USE.has(e.code) || tries === 100) throw e; }
    pause(10);
  }
}

// null for a missing or unreadable record; a file that cannot be read throws, so it never counts as no lock.
function readJson(file) {
  let text;
  try { text = whenFree(() => fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return JSON.parse(text); } catch { return null; }
}

// A hard link appears atomically with the record already in it, so no reader sees an empty lock.
function claim(file, record) {
  const mine = `${file}.${process.pid}.${record.token}`;
  fs.writeFileSync(mine, JSON.stringify(record));
  try {
    whenFree(() => fs.linkSync(mine, file));
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

// Removes the lock with this token. Removals run one at a time, under a takeover lock, so that none takes away a lock another merge
// has just claimed.
function remove(file, token) {
  const takeover = `${file}.takeover`;
  const mine = { token: crypto.randomUUID() };
  while (!claim(takeover, mine)) {
    const left = whenFree(() => fs.statSync(takeover, { throwIfNoEntry: false }));
    if (left && Date.now() - left.mtimeMs > TAKEOVER_TTL_MS) whenFree(() => fs.rmSync(takeover, { force: true }));
    pause(10);
  }
  try {
    if (readJson(file)?.token === token) whenFree(() => fs.rmSync(file, { force: true }));
  } finally {
    if (readJson(takeover)?.token === mine.token) whenFree(() => fs.rmSync(takeover, { force: true }));
  }
}

// take gives { held } or { busy: holder } when another merge holds it. ended(holder): whether the holder's PR is no longer open; a
// throw keeps the lock held.
export function mergeLock(dir = MERGE_LOCK_DIR, clock = () => Date.now()) {
  const fileOf = repo => path.join(dir, `${slug(repo)}.lock`);
  return {
    take(repo, { pr, head }, ended) {
      fs.mkdirSync(dir, { recursive: true });
      const file = fileOf(repo);
      for (let attempt = 0; attempt < 2; attempt++) {
        const record = { repo, pr, head, at: clock(), token: crypto.randomUUID() };
        if (claim(file, record)) return { held: record };
        const holder = readJson(file);
        if (!holder) continue;
        let over = clock() - (holder.at ?? 0) > LOCK_TTL_MS;
        if (!over) { try { over = ended(holder); } catch { over = false; } }
        if (!over) return { busy: holder };
        remove(file, holder.token);
      }
      return { busy: readJson(file) ?? { repo, pr: 'another merge', at: clock() } };
    },
    release: (repo, held) => remove(fileOf(repo), held.token),
  };
}
