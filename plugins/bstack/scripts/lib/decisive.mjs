// The few lines of a command's log an agent acts on: failures and errors with the lines right after them, and the summary. No
// list of patterns knows every tool, so a failed command also gives the end of its log.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

const FAILURE = /^\s*(?:error|fatal|panic)\b|\b[eE]rror(?:\[[\w-]+\])?:|\berror [A-Z]+\d+\b|^\s*\d+:\d+\s+error\b|\b\w+(?:Error|Exception)\b|\bERR(?:OR)?!?(?=\W|$)|\bFAIL(?:ED|URE|URES)?\b|^\s*not ok\b|[✖✗✘✕]|^\s*[●×]\s|^E\s{2,}|^npm error\b|\bpanicked at\b|^Traceback\b|command not found|No such file or directory|Segmentation fault/;
// What linters and compilers print per finding without the word error: file.ext:line:column, a rule code first (ruff), or the
// file alone (rustfmt, prettier).
const FINDING = /^\s*(?:[A-Za-z]:)?[^:>]+\.[A-Za-z]\w*:\d+:(?:\d|\s)|^[A-Z]{1,5}\d{2,5}\s|^Diff in |^\[(?:warn|error)\] /;
const WARNING = /^(?:warning\b|(?:[A-Za-z]:)?[^:]+:\d+:(?:\d+:)? (?:\w*warning|note)\b)/i;
const BELONGS_TO_WARNING = /^(?:\s|\d+\s*\|)/;
const FILE_HEADING = /^(?:[A-Za-z]:)?[^:]*[\\/][^:]*\.\w+$/;
const SUMMARY = /^test result:|\b\d+ (?:passed|failed|passing|failing|tests?|errors?|warnings?|problems?)\b|^\W*(?:tests|pass|fail) \d+$|^\s*Finished\b|^Tests?:|^Ran \d+|\bBuild succeeded\b/;
const ONLY_A_COUNT = /^test result:|^\W*(?:[Ff]ound )?\d+ (?:\w+ )?(?:passed|failed|passing|failing|errors?|failures?|warnings?|problems?)\b|^Tests?:|^\W*fail \d+$/;
const PASSED = /^\s*(?:ok\b|[✔✓√])|\.\.\. ok$|^(?:\[.*\]\s*)?PASSED\b|\bPASSED(?:\s*\[\s*\d+%\])?$/;

const FAILURES = { first: 24, last: 16, linesAfter: 3 };
const FINDINGS = { first: 12, last: 8, linesAfter: 1 };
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
    const [first, ...rest] = decoder.write(buffer.subarray(0, read)).split(/\r?\n|\r/);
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

// The first and the last lines added: a long run of one error then hides neither its start nor what came after it.
function edgesOf({ first, last, linesAfter }) {
  const start = [];
  const end = [];
  const edges = { found: 0, dropped: 0, after: 0, lines: () => [...start, ...end] };
  edges.add = line => {
    if (start.length < first) return start.push(line);
    edges.dropped += end.length === last ? 1 : 0;
    return keepLast(end, line, last);
  };
  edges.addMatch = line => { edges.found++; edges.after = linesAfter; edges.add(line); };
  edges.addAfter = line => { if (edges.after > 0) { edges.after--; edges.add(line); } };
  return edges;
}

export function decisiveLines(file, { failed }) {
  const failures = edgesOf(FAILURES);
  const findings = edgesOf(FINDINGS);
  const summary = [];
  const last = [];
  let number = 0;
  let heading = null;
  let inWarning = false;
  for (const raw of linesOf(file)) {
    if (!raw.trim()) { inWarning = false; continue; }
    const line = { number: number++, text: readable(raw) };
    const { text } = line;
    keepLast(last, line, MAX_LAST_LINES);
    inWarning = WARNING.test(text) || (inWarning && BELONGS_TO_WARNING.test(text));
    const counts = ONLY_A_COUNT.test(text);
    const passed = PASSED.test(text);
    const kind = inWarning || counts || passed ? null : FAILURE.test(text) ? failures : failed && FINDING.test(text) ? findings : null;
    if (kind) {
      if (heading) kind.add(heading);
      heading = null;
      kind.addMatch(line);
    } else {
      if (FILE_HEADING.test(text)) heading = line;
      for (const edges of [failures, findings]) if (inWarning || passed) edges.after = 0; else edges.addAfter(line);
    }
    if (!passed && SUMMARY.test(text)) keepLast(summary, line, MAX_SUMMARY_LINES);
  }
  if (!number) return ['(no output)'];
  const found = failures.found + findings.found;
  const matched = [...failures.lines(), ...findings.lines(), ...summary];
  const end = failed || !matched.length ? last.slice(found ? -LAST_LINES_AFTER_FAILURES : 0) : [];
  const lines = [...new Map([...matched, ...end].map(line => [line.number, line])).values()].sort((a, b) => a.number - b.number);
  const note = failures.dropped + findings.dropped ? [`(${found} lines in the log report a failure; the first and the last are shown)`]
    : !found && end.length && number > MAX_LAST_LINES ? [`(no line of the ${number} in the log is known as an error; the last ${MAX_LAST_LINES} are shown)`] : [];
  return [...note, ...lines.map(line => line.text)];
}
