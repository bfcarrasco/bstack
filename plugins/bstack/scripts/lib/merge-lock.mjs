// One merge at a time per repo on this machine (#349). The guard takes the lock before it checks a merge
// and keeps it while gh merges; a refused line gives it back, and merge-ended.mjs does when the call is
// over. A lock neither frees ends when its PR is no longer open or after LOCK_TTL_MS.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MERGE_LOCK_NAME = /bstack[\\/]+merge-locks/i;
export const MERGE_LOCK_DIR = path.join(os.homedir(), '.claude', 'bstack', 'merge-locks');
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

// Changes to a lock that exists run one at a time, under its takeover lock. next gets the record as it is
// then and returns the one to keep, or null to remove the lock. A lock that is gone by then stays untouched:
// another merge can take it at any moment.
function change(file, next) {
  const takeover = `${file}.takeover`;
  const mine = { token: crypto.randomUUID() };
  while (!claim(takeover, mine)) {
    const left = whenFree(() => fs.statSync(takeover, { throwIfNoEntry: false }));
    if (left && Date.now() - left.mtimeMs > TAKEOVER_TTL_MS) whenFree(() => fs.rmSync(takeover, { force: true }));
    pause(10);
  }
  try {
    const lock = readJson(file);
    const record = lock && next(lock);
    if (record === lock) return;
    if (!record) return whenFree(() => fs.rmSync(file, { force: true }));
    const written = `${file}.${process.pid}.${mine.token}`;
    fs.writeFileSync(written, JSON.stringify(record));
    whenFree(() => fs.renameSync(written, file));
  } finally {
    if (readJson(takeover)?.token === mine.token) whenFree(() => fs.rmSync(takeover, { force: true }));
  }
}

// Calls that merge the same PR share its lock: the newest one's record is the lock and holds the others.
const sharers = lock => [lock, ...(lock.others ?? [])];
const sharedBy = ([newest, ...others]) => (newest ? { ...newest, others: others.map(({ others: _, ...record }) => record) } : null);

// take gives { held } or { busy: holder } when another PR holds it. ended(holder): whether the holder's PR
// is no longer open; a throw keeps the lock held. release and releaseCall take one call off the lock, which
// is free when no call is left. releaseCall also finds the locks through repos/, which keeps one entry per
// repo forever: a folder listing can miss a lock whose record is being replaced at that moment (#495).
export function mergeLock(dir = MERGE_LOCK_DIR, clock = () => Date.now()) {
  const repos = path.join(dir, 'repos');
  const fileOf = repo => path.join(dir, `${slug(repo)}.lock`);
  const expired = record => clock() - (record.at ?? 0) > LOCK_TTL_MS;
  const leave = (file, over) => change(file, lock => sharedBy(sharers(lock).filter(record => !over(record))));
  return {
    take(repo, { pr, head, call }, ended) {
      fs.mkdirSync(path.join(repos, slug(repo)), { recursive: true });
      const file = fileOf(repo);
      for (let attempt = 0; attempt < 2; attempt++) {
        const record = { repo, pr, head, call, at: clock(), token: crypto.randomUUID() };
        if (claim(file, record)) return { held: record };
        const holder = readJson(file);
        if (!holder) continue;
        if (holder.pr === pr) {
          let joined = false;
          change(file, lock => {
            joined = lock.pr === pr;
            return joined ? sharedBy([record, ...sharers(lock).filter(other => !expired(other))]) : lock;
          });
          if (joined) return { held: record };
          continue;
        }
        let over = expired(holder);
        if (!over) { try { over = ended(holder); } catch { over = false; } }
        if (!over) return { busy: holder };
        change(file, lock => (lock.token === holder.token ? null : lock));
      }
      return { busy: readJson(file) ?? { repo, pr: 'another merge', at: clock() } };
    },
    release: (repo, held) => leave(fileOf(repo), record => record.token === held.token),
    releaseCall(call) {
      if (!call) return;
      const listed = folder => (fs.existsSync(folder) ? fs.readdirSync(folder) : []);
      for (const file of new Set([...listed(repos).map(fileOf), ...listed(dir).filter(n => n.endsWith('.lock')).map(n => path.join(dir, n))])) {
        const lock = readJson(file);
        if (lock && sharers(lock).some(record => record.call === call)) leave(file, record => record.call === call);
      }
    },
  };
}
