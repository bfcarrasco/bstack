import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE, PUBLISHED_DOCS, countSource, decodeSource, publishedDocs, syntaxFor } from '../comments.mjs';

const COMMENTS_SCRIPT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'comments.mjs').replace(/\\/g, '/');
const ZERO = /^0+$/;
const REGULAR = /^100(644|755)$/;

export function commentRatchet(base, head, git, baseBaseline = null, headLabel = 'PR head') {
  let text = baseBaseline;
  try { git(['cat-file', '-e', `${head}:${BASELINE}`]); text = git(['show', `${head}:${BASELINE}`]); } catch {}
  if (text === null) return null;
  let limits;
  try {
    limits = readBaseline(text.replace(/^\uFEFF/, ''));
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
  let policy = '';
  try { git(['cat-file', '-e', `${base}:${PUBLISHED_DOCS}`]); policy = git(['show', `${base}:${PUBLISHED_DOCS}`]); } catch {}
  const published = publishedDocs(policy);
  const counts = countBlobs(changed.map(r => ({ object: r.dstSha, path: r.path })), git, published);
  const over = changed.map((r, k) => ({ ...r, now: counts[k], base: Math.max(limits[r.path] ?? 0, r.from ? limits[r.from] ?? 0 : 0) }))
    .filter(r => r.now > r.base);
  const known = over.filter(r => !ZERO.test(r.srcSha) && REGULAR.test(r.srcMode));
  const before = countBlobs(known.map(r => ({ object: r.srcSha, path: r.from ?? r.path })), git, published);
  known.forEach((r, k) => { r.head = before[k]; });
  const refused = over.filter(r => r.now > (r.head ?? 0));
  return refused.length ? refusal(refused, headLabel) : null;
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

function countBlobs(blobs, git, published) {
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
    counts.push(countSource(blob.path, decodeSource(body), published(blob.path))?.comments ?? 0);
  }
  return counts;
}

function refusal(files, headLabel) {
  const lines = files.map(f => `  ${f.path}: baseline ${f.base}, ${headLabel} ${f.now}${f.head > f.base ? ` (${f.head} before the PR)` : ''}`);
  return [
    `This PR adds comment lines over ${BASELINE}:`,
    ...lines,
    'Remove them instead: rename or extract so the code says it, or encode the constraint as a test, type or runtime check.',
    `A comment about something outside this code (a third-party API, a browser or library bug) may stay, prefixed external: with proof. Then run node "${COMMENTS_SCRIPT}" baseline and commit the new baseline with it.`,
    'After a cleanup, run the same baseline command to lower the baseline.',
  ].join('\n');
}
