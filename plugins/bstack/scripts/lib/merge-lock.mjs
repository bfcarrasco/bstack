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
const TAKEOVER_TTL_MS = 10 * 1000;

const slug = s => String(s).toLowerCase().replace(/[^\w.-]+/g, '_');

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// A hard link appears atomically with the record already in it, so no reader sees an empty lock.
function claim(file, record) {
  const mine = `${file}.${process.pid}.${record.token}`;
  fs.writeFileSync(mine, JSON.stringify(record));
  try {
    fs.linkSync(mine, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

// Only the holder of the takeover lock removes an ended lock, and only the one it read as ended; so a
// lock another merge took in between is never removed.
function removeEnded(file, seen, now) {
  const takeover = `${file}.takeover`;
  const mine = { token: crypto.randomUUID(), at: now };
  if (!claim(takeover, mine)) {
    if (now - (readJson(takeover)?.at ?? 0) > TAKEOVER_TTL_MS) fs.rmSync(takeover, { force: true });
    return;
  }
  try {
    if (readJson(file)?.token === seen.token) fs.rmSync(file, { force: true });
  } finally {
    if (readJson(takeover)?.token === mine.token) fs.rmSync(takeover, { force: true });
  }
}

// take: { held } when this merge holds the lock now, else { busy } with the record of the merge that
// holds it. ended(holder): whether the holder's PR is no longer open; a throw keeps the lock held.
export function mergeLock(dir = MERGE_LOCK_DIR, clock = () => Date.now()) {
  const fileOf = repo => path.join(dir, `${slug(repo)}.lock`);
  const release = (repo, held) => {
    const file = fileOf(repo);
    if (readJson(file)?.token === held.token) fs.rmSync(file, { force: true });
  };
  return {
    take(repo, { pr, head, call }, ended) {
      fs.mkdirSync(dir, { recursive: true });
      const file = fileOf(repo);
      for (let attempt = 0; attempt < 2; attempt++) {
        const record = { repo, pr, head, call, at: clock(), token: crypto.randomUUID() };
        if (claim(file, record)) return { held: record };
        const holder = readJson(file);
        if (!holder) continue;
        let over = holder.pr === pr || clock() - (holder.at ?? 0) > LOCK_TTL_MS;
        if (!over) { try { over = ended(holder); } catch { over = false; } }
        if (!over) return { busy: holder };
        removeEnded(file, holder, clock());
      }
      return { busy: readJson(file) ?? { repo, pr: 'another merge', at: clock() } };
    },
    release,
    releaseCall(call) {
      if (!call || !fs.existsSync(dir)) return;
      const locks = fs.readdirSync(dir).filter(name => name.endsWith('.lock')).map(name => readJson(path.join(dir, name)));
      for (const held of locks) if (held?.call === call) release(held.repo, held);
    },
  };
}
