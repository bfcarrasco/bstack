// The few lines of a command's log an agent acts on: failures and errors with the lines right after them, and the summary. No
// list of patterns knows every tool, so a failed command also gives the end of its log.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

const FAILURE = /^\s*(?:error|fatal|panic)\b|\b[eE]rror(?:\[[\w-]+\])?:|\berror [A-Z]+\d+\b|\b\w+(?:Error|Exception)\b|\bERR(?:OR)?!?(?=\W|$)|\bFAIL(?:ED|URE|URES)?\b|^\s*not ok\b|[✖✗✘]|\bpanicked at\b|^Traceback\b|command not found|No such file or directory|Segmentation fault/;
// What linters and compilers print per finding: file.ext:line:column, line:column error (eslint), or a rule code first (ruff).
const FINDING = /^\s*(?:[A-Za-z]:)?[^:]+\.[A-Za-z]\w*:\d+:(?:\d|\s)|^\s*\d+:\d+\s+error\b|^[A-Z]{1,5}\d{2,5}\s/;
const FILE_HEADING = /^(?:[A-Za-z]:)?[^:]*[\\/][^:]*\.\w+$/;
const SUMMARY = /^test result:|\b\d+ (?:passed|failed|passing|failing|tests?|errors?|warnings?|problems?)\b|^\W*(?:tests|pass|fail) \d+$|^\s*Finished\b|^Tests?:|^Ran \d+|\bBuild succeeded\b/;
const ONLY_A_COUNT = /^test result:|^\W*(?:[Ff]ound )?\d+ (?:\w+ )?(?:passed|failed|passing|failing|errors?|failures?|warnings?|problems?)\b|^Tests?:|^\W*fail \d+$/;
const PASSED = /^\s*(?:ok\b|[✔✓√])|\.\.\. ok$|\bPASSED\b/;

const LINES_AFTER_FAILURE = 3;
const MAX_FAILURE_LINES = 40;
const MAX_SUMMARY_LINES = 8;
const MAX_LAST_LINES = 15;
const LAST_LINES_AFTER_FAILURES = 5;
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
  let heading = null;
  for (const raw of linesOf(file)) {
    if (!raw.trim()) continue;
    const line = { number: number++, text: readable(raw) };
    keepLast(last, line, MAX_LAST_LINES);
    const passed = PASSED.test(line.text);
    const isFailure = !passed && !ONLY_A_COUNT.test(line.text) && (FAILURE.test(line.text) || (failed && FINDING.test(line.text)));
    if (isFailure) {
      found++;
      context = LINES_AFTER_FAILURE + 1;
      if (heading && failures.length < MAX_FAILURE_LINES) failures.push(heading);
      heading = null;
    } else if (FILE_HEADING.test(line.text)) heading = line;
    if (passed) context = 0;
    if (context-- > 0 && failures.length < MAX_FAILURE_LINES) failures.push(line);
    if (!passed && SUMMARY.test(line.text)) keepLast(summary, line, MAX_SUMMARY_LINES);
  }
  if (!number) return ['(no output)'];
  const matched = [...failures, ...summary];
  const end = failed || !matched.length ? last.slice(found ? -LAST_LINES_AFTER_FAILURES : 0) : [];
  const shown = [...matched, ...end];
  const lines = [...new Map(shown.map(line => [line.number, line])).values()].sort((a, b) => a.number - b.number);
  const note = failures.length === MAX_FAILURE_LINES ? [`(${found} lines in the log report a failure; the first are shown)`]
    : !found && end.length && number > MAX_LAST_LINES ? [`(no line of the ${number} in the log is known as an error; the last ${MAX_LAST_LINES} are shown)`] : [];
  return [...note, ...lines.map(line => line.text)];
}
