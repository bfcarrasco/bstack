// The few lines of a command's log an agent acts on: failures and errors with the lines right after them, and the summary.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

const FAILURE = /^\s*(?:error|fatal|panic)\b|\b[eE]rror(?:\[\w+\])?:|\b\w+(?:Error|Exception)\b|\bERR(?:OR)?!?(?=\W|$)|\bFAIL(?:ED|URE|URES)?\b|^\s*not ok\b|[✖✗✘]|\bpanicked at\b|^Traceback\b|\b[1-9]\d* (?:failed|failing|failures?|errors?)\b|^\W*fail [1-9]|command not found|No such file or directory|Segmentation fault/;
const SUMMARY = /^test result:|\b\d+ (?:passed|failed|passing|failing|tests?|errors?|warnings?|problems?)\b|^\W*(?:tests|pass|fail) \d+$|^\s*Finished\b|^Tests?:|^Ran \d+|^ok: |\bBuild succeeded\b/;
const PASSED = /^\s*(?:ok\b|[✔✓√])|\.\.\. ok$|\bPASSED\b/;

const LINES_AFTER_FAILURE = 3;
const MAX_FAILURE_LINES = 40;
const MAX_SUMMARY_LINES = 8;
const MAX_LAST_LINES = 15;
const MAX_LINE_CHARS = 300;
const CHUNK_BYTES = 1 << 20;
const EDGE_BYTES = 32 << 20;

const clipped = line => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} [line cut]` : line);
const readable = raw => clipped(stripVTControlCharacters(raw).trimEnd());

function* linesBetween(fd, from, to) {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const decoder = new StringDecoder('utf8');
  let open = '';
  for (let at = from; at < to;) {
    const read = fs.readSync(fd, buffer, 0, Math.min(CHUNK_BYTES, to - at), at);
    if (!read) break;
    at += read;
    const [first, ...rest] = decoder.write(buffer.subarray(0, read)).split(/[\r\n]+/);
    open += open.length > CHUNK_BYTES ? '' : first;
    for (const next of rest) {
      yield open;
      open = next;
    }
  }
  yield open;
}

// A log larger than two edges is read at its start and its end only, so that reading never outlasts the wait.
function* linesOf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    if (size <= 2 * EDGE_BYTES) return yield* linesBetween(fd, 0, size);
    yield* linesBetween(fd, 0, EDGE_BYTES);
    yield* linesBetween(fd, size - EDGE_BYTES, size);
  } finally {
    fs.closeSync(fd);
  }
}

const keepLast = (list, item, max) => { list.push(item); if (list.length > max) list.shift(); };

export function lastLines(file, max) {
  const last = [];
  for (const raw of linesOf(file)) if (raw.trim()) keepLast(last, raw, max);
  return last.map(readable);
}

export function decisiveLines(file, { failed }) {
  const failures = [];
  const summary = [];
  const last = [];
  let number = 0;
  let context = 0;
  let found = 0;
  for (const raw of linesOf(file)) {
    if (!raw.trim()) continue;
    const line = { number: number++, text: readable(raw) };
    keepLast(last, line, MAX_LAST_LINES);
    const passed = PASSED.test(line.text);
    const isFailure = !passed && FAILURE.test(line.text);
    if (isFailure) { found++; context = LINES_AFTER_FAILURE + 1; }
    if (passed) context = 0;
    if (context-- > 0 && failures.length < MAX_FAILURE_LINES) failures.push(line);
    if (!passed && SUMMARY.test(line.text)) keepLast(summary, line, MAX_SUMMARY_LINES);
  }
  if (!number) return ['(no output)'];
  const matched = [...failures, ...summary];
  const shown = found || (matched.length && !failed) ? matched : [...matched, ...last];
  const lines = [...new Map(shown.map(line => [line.number, line])).values()].sort((a, b) => a.number - b.number);
  const note = failures.length === MAX_FAILURE_LINES ? [`(${found} lines in the log report a failure; the first are shown)`] : [];
  return [...note, ...lines.map(line => line.text)];
}
