import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE, countSource, decodeSource, syntaxFor } from '../comments.mjs';

const COMMENTS_SCRIPT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'comments.mjs').replace(/\\/g, '/');
const ZERO = /^0+$/;
const REGULAR = /^100(644|755)$/;

export function commentRatchet(base, head, git) {
  try { git(['cat-file', '-e', `${head}:${BASELINE}`]); } catch { return null; }
  let limits;
  try {
    limits = readBaseline(git(['show', `${head}:${BASELINE}`]).replace(/^\uFEFF/, ''));
  } catch (e) {
    return `${BASELINE} is not valid (${String(e.message ?? e).split('\n')[0]}). Regenerate it with node "${COMMENTS_SCRIPT}" baseline.`;
  }
  let raw;
  try {
    raw = git(['diff', '--raw', '-z', '-M', '--no-color', base, head]);
  } catch (e) {
    return `bstack could not read the changes from ${base} to ${head} to check the comment baseline (${String(e.message ?? e).split('\n')[0]}). The check fails closed.`;
  }
  const changed = parseRaw(raw).filter(r => r.status !== 'D' && REGULAR.test(r.dstMode) && syntaxFor(r.path));
  if (!changed.length) return null;
  const counts = countBlobs(changed.map(r => ({ object: r.dstSha, path: r.path })), git);
  const over = changed.map((r, k) => ({ ...r, now: counts[k], base: Math.max(limits[r.path] ?? 0, r.from ? limits[r.from] ?? 0 : 0) }))
    .filter(r => r.now > r.base);
  const known = over.filter(r => !ZERO.test(r.srcSha) && REGULAR.test(r.srcMode));
  const before = countBlobs(known.map(r => ({ object: r.srcSha, path: r.from ?? r.path })), git);
  known.forEach((r, k) => { r.head = before[k]; });
  const refused = over.filter(r => r.now > (r.head ?? 0));
  const left = refused.length ? withoutMoves(refused, parseRaw(raw), git) : [];
  return left.length ? refusal(left) : null;
}

function withoutMoves(refused, all, git) {
  const added = refused.filter(r => r.head === undefined);
  const deleted = all.filter(r => r.status === 'D' && REGULAR.test(r.srcMode) && syntaxFor(r.path));
  if (!added.length || !deleted.length) return refused;
  const removed = countBlobs(deleted.map(r => ({ object: r.srcSha, path: r.path })), git).reduce((a, b) => a + b, 0);
  const grown = added.reduce((sum, r) => sum + r.now - r.base, 0);
  return grown > removed ? refused : refused.filter(r => r.head !== undefined);
}

function readBaseline(text) {
  const data = JSON.parse(text);
  const files = data?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('expected {"files": {"<path>": <comment lines>}}');
  for (const [file, n] of Object.entries(files)) {
    if (!Number.isInteger(n) || n < 0) throw new Error(`${file}: ${JSON.stringify(n)} is not a count`);
  }
  return files;
}

function parseRaw(raw) {
  const parts = raw.split('\0');
  const out = [];
  for (let k = 0; k < parts.length;) {
    const head = parts[k++];
    if (!head.startsWith(':')) continue;
    const [srcMode, dstMode, srcSha, dstSha, status] = head.slice(1).split(' ');
    const kind = status[0];
    const first = parts[k++];
    const second = kind === 'R' || kind === 'C' ? parts[k++] : null;
    out.push({ srcMode, dstMode, srcSha, dstSha, status: kind, path: second ?? first, from: kind === 'R' ? first : null });
  }
  return out;
}

function countBlobs(blobs, git) {
  if (!blobs.length) return [];
  const buf = git(['cat-file', '--batch'], { input: `${blobs.map(b => b.object).join('\n')}\n`, buffer: true });
  const counts = [];
  let at = 0;
  for (const blob of blobs) {
    const eol = buf.indexOf(0x0a, at);
    const [, type, size] = buf.subarray(at, eol).toString('utf8').split(' ');
    if (type === 'missing') { counts.push(0); at = eol + 1; continue; }
    if (type !== 'blob') throw new Error(`git cat-file could not read ${blob.path}`);
    const body = buf.subarray(eol + 1, eol + 1 + Number(size));
    at = eol + 1 + Number(size) + 1;
    counts.push(countSource(blob.path, decodeSource(body))?.comments ?? 0);
  }
  return counts;
}

function refusal(files) {
  const lines = files.map(f => `  ${f.path}: baseline ${f.base}, this commit ${f.now}${f.head > f.base ? ` (${f.head} before it)` : ''}`);
  return [
    `This commit adds comment lines over ${BASELINE}:`,
    ...lines,
    'Remove them instead: rename or extract so the code says it, or encode the constraint as a test, type or runtime check.',
    `A comment about something outside this code (a third-party API, a browser or library bug) may stay, prefixed external: with proof. Then run node "${COMMENTS_SCRIPT}" baseline and commit the new baseline with it.`,
    'After a cleanup, run the same baseline command to lower the baseline.',
  ].join('\n');
}
