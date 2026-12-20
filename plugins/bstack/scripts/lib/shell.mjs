// Splits a shell command line (bash, sh or PowerShell) into simple commands, well enough to
// recognise git and gh invocations. It evaluates nothing: variables and substitutions stay text.

// Whether a closed ${...} is one word, and whether $'...' takes backslash escapes; a POSIX sh may lack the latter.
// exact also decodes $'...' and the backslashes in backticks, starts a # comment only where bash does, and takes the text of a
// heredoc as text whoever receives it. It is a reading of its own because the guard checks every reading: what the others refuse stays refused.
export const READINGS = Object.freeze({
  plain: Object.freeze({ parameters: false, ansiC: false, exact: false }),
  posix: Object.freeze({ parameters: true, ansiC: false, exact: false }),
  bash: Object.freeze({ parameters: true, ansiC: true, exact: false }),
  exact: Object.freeze({ parameters: true, ansiC: true, exact: true }),
});

// Text with a bracket that never closes, or nested this deep, is searched again from every bracket in it. An outline stops there with a RangeError.
const DEEPEST_NESTING = 30;
const stopOutline = (reading, unreadable) => { if (reading.outline && unreadable) throw new RangeError('a bracket never closes or is nested too deeply'); };

const SHELLS = new Set(['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd']);
const PREFIXES = new Set(['&', 'env', 'command', 'builtin', 'exec', 'time', 'nohup', 'sudo', 'call',
  'if', 'then', 'elif', 'else', 'elseif', 'while', 'until', 'do', '!']);
const flagSet = (valued = '', bare = '', chdir = '') => ({ valued: new Set(valued.split(' ')), bare: new Set(bare.split(' ')), chdir: new Set(chdir.split(' ')) });
const WRAPPER_FLAGS = {
  env: flagSet('-C --chdir -u --unset', '- -i --ignore-environment -0 --null -v --debug', '-C --chdir'),
  sudo: flagSet('-u --user -g --group -p --prompt -C --close-from -D --chdir -R --chroot -r --role -t --type -T --command-timeout -U --other-user',
    '-A --askpass -B --bell -b --background -E --preserve-env -H --set-home -i --login -K --remove-timestamp -k --reset-timestamp -N --no-update -n --non-interactive -P --preserve-groups -S --stdin -s --shell', '-D --chdir'),
  time: flagSet('-f --format -o --output', '-p --portability -a --append -v --verbose -q --quiet'),
  exec: flagSet('-a', '-c -l'),
  command: flagSet('', '-p -v -V'),
  builtin: flagSet(),
  nohup: flagSet(),
};
const LEADING_REDIRECT = /^(\d*[<>]|&>)/;
const BARE_REDIRECT = /^(\d*(<<?<?|>>?|>&|<&|>\|)|&>>?)$/;

function wrapperFlags(wrapper, parsed) {
  const spec = WRAPPER_FLAGS[wrapper];
  let movesDir = false;
  let i = 0;
  while (spec && i < parsed.length && parsed[i].text.startsWith('-')) {
    const w = parsed[i].text;
    if (w === '--') { i++; break; }
    if (w.startsWith('--')) {
      const name = w.split('=')[0];
      const glued = w.includes('=');
      if (!spec.valued.has(name) && !spec.bare.has(name)) return { hidden: w };
      movesDir ||= spec.chdir.has(name);
      i += spec.valued.has(name) && !glued ? 2 : 1;
      continue;
    }
    if (w === '-') {
      if (!spec.bare.has(w)) return { hidden: w };
      i++;
      continue;
    }
    let step = 1;
    for (let k = 1; k < w.length; k++) {
      const flag = `-${w[k]}`;
      if (spec.valued.has(flag)) {
        movesDir ||= spec.chdir.has(flag);
        step = k + 1 < w.length ? 1 : 2;
        break;
      }
      if (!spec.bare.has(flag)) return { hidden: w };
    }
    i += step;
  }
  return { rest: parsed.slice(i), movesDir };
}

const HERE_STRING_OPEN = /^@(['"])\r?\n/;

function hereString(text, i) {
  if (text[i] !== '@') return null;
  const open = HERE_STRING_OPEN.exec(text.slice(i, i + 4));
  if (!open) return null;
  const bodyStart = i + open[0].length;
  const close = text.indexOf(`\n${open[1]}@`, bodyStart - 1);
  if (close < 0) return null;
  return { body: text.slice(bodyStart, close).replace(/\r$/, ''), end: close + 3 };
}

const LONGEST_HEAD = 200;
const CLOSER = { '(': ')', '{': '}' };
const BRACKETS = new Set(['(', ')', '{', '}']);
// gh's {owner} inside a path or value. Only a gh command keeps it: another program's line is still cut there, which shows the command xargs runs.
const PLACEHOLDER = /(?<=[/=])\{\w*\}/y;
const GLUED_TO_WORD = /[\w$@]/;
const LETTER = /[a-z]/i;
const POWERSHELL_OPERATOR = /(^|\s)-[a-z]+$/i;

function opensGroup(textBefore) {
  const last = textBefore.slice(-1);
  return !GLUED_TO_WORD.test(last) || (LETTER.test(last) && POWERSHELL_OPERATOR.test(textBefore));
}

const LONGEST_PREFIX = Math.max(...[...PREFIXES].map(p => p.length));
// One character more than a prefix has, and one for the $ that a $'...' takes back.
const isNoPrefix = (start, next) => start.length > LONGEST_PREFIX + 1 || next === '(' || next === '`';

function isArgument(textBefore, dialect, reading) {
  const first = (reading.outline ? words(textBefore.trimStart().slice(0, LONGEST_HEAD), dialect, READINGS.exact) : words(textBefore, dialect, reading, isNoPrefix))[0]?.text;
  return first !== undefined && !PREFIXES.has(first.toLowerCase());
}

const DOUBLE_QUOTE_ESCAPE = { posix: '\\', powershell: '`' };
const escapesInDoubleQuotes = (ch, dialect) => ch === DOUBLE_QUOTE_ESCAPE[dialect];
const ANSI_C_QUOTE = "$'";
const escapesInQuote = (ch, quote, dialect) => (quote === '"' ? escapesInDoubleQuotes(ch, dialect) : quote === ANSI_C_QUOTE && ch === '\\');
const closesQuote = (ch, quote) => ch === quote.at(-1);
const escapesUnquoted = (ch, dialect) => ch === '\\' && dialect === 'posix';
const startsPosixComment = (ch, dialect, atWordStart) => ch === '#' && dialect === 'posix' && atWordStart;
const startsComment = (ch, dialect, atWordStart, reading) => startsPosixComment(ch, dialect, atWordStart) || (reading.powershellComments && ch === '#' && dialect === 'powershell' && atWordStart);
function knownDialect(dialect) {
  if (!Object.hasOwn(ESCAPE, dialect)) throw new Error(`unknown shell dialect: ${dialect}`);
}

const readsExactly = (dialect, reading) => reading.exact && dialect === 'posix';

// Where the brackets of one line close, by the scan that finds it; -1 when one never does. A scan writes down every bracket it passes
// and stops at one known never to close, so a run of unclosed brackets is not searched again from each of them.
const emptyCloses = () => ({ paren: new Map(), simple: new Map(), withCase: new Map(), withoutCase: new Map(), arithmetic: new Map(), brace: new Map() });
const closeAll = (opens, known, close) => { for (const open of opens) known.set(open, close); return close; };

// Runs a scan, a generator that yields another scan when it needs its result first: brackets nest deeper than calls can.
function finished(scan) {
  const waiting = [scan];
  let result;
  while (waiting.length) {
    const { done, value } = waiting.at(-1).next(result);
    if (done) waiting.pop(); else waiting.push(value);
    result = done ? value : undefined;
  }
  return result;
}

const substitutionOpen = (line, i, dialect) => (line.startsWith('$(', i) ? i + 1 : line[i] === '`' && dialect === 'posix' ? i : -1);

function* substitutionScan(line, open, dialect, closes, reading) {
  return line[open] === '`' ? closingBacktick(line, open, reading) : yield* parenScan(line, open, dialect, closes, reading);
}

function quotedSubstitution(line, i, dialect, closes, reading) {
  const open = substitutionOpen(line, i, dialect);
  const close = open < 0 ? -1 : finished(substitutionScan(line, open, dialect, closes, reading));
  return close > 0 ? { open, close } : null;
}

const ESCAPED_IN_BACKTICKS = { unquoted: /\\([`\\$])/g, quoted: /\\([`\\$"])/g };

// What runs between an opening ( or backtick and its closer. An arithmetic (( )) keeps its parentheses, so it is still read as one.
function substitutedText(line, open, close, dialect, reading, closes, where = 'unquoted') {
  const inner = line.slice(open + 1, close);
  if (!readsExactly(dialect, reading)) return inner;
  if (line[open] === '`') return inner.replace(ESCAPED_IN_BACKTICKS[where], '$1');
  return arithmeticClose(line, open, closes, reading) === close ? line.slice(open, close + 1) : inner;
}

// What runs inside a ( ) or backticks. An outline takes an arithmetic (( )) as a value, in which only substitutions run.
function innerSegments(line, open, close, dialect, reading, closes, where) {
  if (!reading.outline) return segmentsOf(substitutedText(line, open, close, dialect, reading, closes, where), dialect, reading);
  stopOutline(reading, reading.outline.depth >= DEEPEST_NESTING);
  const inside = { ...reading, outline: { depth: reading.outline.depth + 1 } };
  if (arithmeticClose(line, open, closes, reading) === close) return segmentsInData(line, open, close, dialect, inside, closes, false);
  return segmentsOf(substitutedText(line, open, close, dialect, reading, closes, where), dialect, inside);
}

// The commands of the substitutions between two brackets whose other text is data.
function segmentsInData(line, open, end, dialect, reading, closes, hasComments) {
  const segments = [];
  let quote = null;
  let wordStart = true;
  for (let i = open + 1; i < end; i++) {
    const ch = line[i];
    const atWordStart = wordStart;
    wordStart = !quote && /\s/.test(ch);
    const sub = quote && quote !== '"' ? null : quotedSubstitution(line, i, dialect, closes, reading)
      ?? (!quote && hasComments && /[<>]/.test(ch) && line[i + 1] === '(' ? { open: i + 1, close: closingParen(line, i + 1, dialect, closes, reading) } : null);
    if (sub?.close > 0) {
      segments.push(...innerSegments(line, sub.open, sub.close, dialect, reading, closes, quote ? 'quoted' : 'unquoted'));
      i = sub.close;
    } else if (quote) {
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect)) i++;
    } else if (escapesUnquoted(ch, dialect)) i++;
    else if (hasComments && startsPosixComment(ch, dialect, atWordStart)) { const eol = line.indexOf('\n', i); i = (eol < 0 ? end : eol) - 1; }
    else if (ch === '"' || ch === "'") quote = quoteAt(line, i, dialect, reading);
  }
  return segments;
}

const PRINTS_NOTHING = new Set(['', 'exit', 'return', 'umask', 'cd', 'mkdir', 'set', 'test', '[', '[[', ':', 'true', 'false', 'trap', 'fi']);
const PRINTS_ITS_WORDS = new Set(['echo', 'printf', 'which', 'type']);
const PRINTS_ELSEWHERE = /(?:^|\s)1?>(?:&2|\s*\/dev\/(?:null|stderr))(?:\s|$)/;
const FUNCTION_START = /^[\w-]+\(\)$/;

// Whether all a substitution prints is the name mktemp made, so that what holds it is a temp dir.
function printsTempName(inner, reading) {
  const own = inner.filter(s => !s.nested);
  if (!own.some(s => s.text.includes('mktemp'))) return false;
  const programs = own.filter(s => !PRINTS_ELSEWHERE.test(s.text) && !FUNCTION_START.test(s.text))
    .flatMap(s => commandsIn(s.text, MAX_NESTING, 'posix', '', { n: 0 }, false, reading))
    .map(({ cmd, args }) => (!PRINTS_ITS_WORDS.has(cmd) && args.some(a => programName(a) === 'mktemp') ? 'mktemp' : cmd));
  return programs.includes('mktemp') && programs.every(cmd => cmd === 'mktemp' || PRINTS_NOTHING.has(cmd));
}

// An outline lists what a substitution runs as commands of their own, so the command around it keeps only the brackets, with the
// word mktemp in them when that is all it prints. A value keeps its text.
function outlined(line, open, close, inner, closes, reading) {
  if (arithmeticClose(line, open, closes, reading) === close) return line.slice(open, close + 1);
  const kept = printsTempName(inner, reading) ? 'mktemp' : '';
  return line[open] === '`' ? `$(${kept})` : `(${kept})`;
}

const ARRAY_HEAD = /(?:^|\s)[A-Za-z_]\w*\+?=$/;
const FUNCTION_HEAD = /(?:^|\s)(?:[^\s()$<>=]+\s*\(\s*\)|function\s+[^\s()]+)\s*$/;

function closingParen(line, open, dialect = 'posix', closes = emptyCloses(), reading = READINGS.bash) {
  return finished(parenScan(line, open, dialect, closes, reading));
}

function* parenScan(line, open, dialect, closes, reading) {
  if (!closes.paren.has(open)) closes.paren.set(open, yield* (readsExactly(dialect, reading) ? exactParenScan : simpleParenScan)(line, open, dialect, closes, reading));
  stopOutline(reading, closes.paren.get(open) < 0);
  return closes.paren.get(open);
}

const WORD_BREAK = /[\s;|&()<>]/;

function* simpleParenScan(line, open, dialect, closes, reading) {
  const known = closes.simple;
  if (known.has(open)) return known.get(open);
  const opens = [];
  let quote = null;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      const inner = quote === '"' ? substitutionOpen(line, i, dialect) : -1;
      const close = inner < 0 ? -1 : yield substitutionScan(line, inner, dialect, closes, reading);
      if (close > 0) i = close;
      else if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect)) i++;
      continue;
    }
    const here = hereString(line, i);
    if (here) { i = here.end - 1; continue; }
    if (escapesUnquoted(ch, dialect)) i++;
    else if (reading.parameters && startsPosixComment(ch, dialect, WORD_BREAK.test(line[i - 1]))) { const eol = line.indexOf('\n', i); if (eol < 0) break; i = eol; }
    else if (ch === '"' || ch === "'") quote = quoteAt(line, i, dialect, reading);
    else if (ch === '`' && (line[i + 1] === '`' || BRACKETS.has(line[i + 1]))) i++;
    else if (ch === '(') { if (known.get(i) < 0) break; opens.push(i); }
    else if (ch === ')') { known.set(opens.pop(), i); if (!opens.length) return i; }
  }
  return closeAll(opens, known, -1);
}

// Only an esac proves that a word case is the command: in a message it is prose, and then the scan ignores it.
// A heredoc whose text runs to the end of the line takes the ) with it, and bash then runs nothing: the substitution ends there too.
function* exactParenScan(line, open, dialect, closes, reading) {
  const close = closes.withCase.get(open) ?? (yield* exactParenScanOf(line, open, dialect, closes, reading, true));
  return close > 0 ? close : closes.withoutCase.get(open) ?? (yield* exactParenScanOf(line, open, dialect, closes, reading, false));
}

// An open ( after a << on its line shares that heredoc with this scan only, so once its text begins, what closes the ( here says nothing about a scan of its own.
function* exactParenScanOf(line, open, dialect, closes, reading, readsCase) {
  const known = readsCase ? closes.withCase : closes.withoutCase;
  const opens = [];
  const closeRest = close => closeAll(opens.filter(o => o.own).map(o => o.at), known, close);
  let heredocs = [];
  let quote = null;
  let wordStart = true;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      const inner = quote === '"' ? substitutionOpen(line, i, dialect) : -1;
      const close = inner < 0 ? -1 : yield substitutionScan(line, inner, dialect, closes, reading);
      if (close > 0) i = close;
      else if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect)) i++;
      continue;
    }
    const atWordStart = wordStart;
    wordStart = false;
    if (ch === '\\') { wordStart = line[++i] === '\n' && atWordStart; continue; }
    if (startsPosixComment(ch, dialect, atWordStart)) { const eol = line.indexOf('\n', i); if (eol < 0) break; i = eol - 1; continue; }
    if (ch === '"' || ch === "'") { quote = quoteAt(line, i, dialect, reading); continue; }
    const heredoc = heredocAt(line, i);
    if (heredoc) { heredocs.push(heredoc); i = heredoc.end - 1; continue; }
    if (ch === '\n' && heredocs.length) {
      for (let k = opens.length - 1; opens[k]?.own && opens[k].afterHeredoc; k--) opens[k].own = false;
      i = heredocTextEnd(line, i, heredocs);
      if (i >= line.length) return closeRest(line.length);
      heredocs = [];
      wordStart = true;
      continue;
    }
    stopOutline(reading, opens.length > DEEPEST_NESTING);
    const whole = ch === '`' ? closingBacktick(line, i, reading)
      : ch === '{' && opensParameter(line, i, dialect, reading) ? yield braceScan(line, i, reading, closes)
        : ch === '(' ? arithmeticClose(line, i, closes, reading) : -1;
    if (whole > 0) { if (i === open) return whole; i = whole; continue; }
    if (readsCase && atWordStart && opens.length) opens.at(-1).cases += caseChange(line, i, opens.at(-1).cases);
    if (ch === '(') {
      if (!heredocs.length && known.get(i) < 0) break;
      opens.push({ at: i, cases: 0, afterHeredoc: heredocs.length > 0, own: true });
    }
    if (ch !== ')' || opens.at(-1).cases) { wordStart = WORD_BREAK.test(ch); continue; }
    const opened = opens.pop();
    if (opened.own) known.set(opened.at, i);
    if (!opens.length) return i;
    wordStart = !wordContinuesAfter(line, opened.at, i);
  }
  return closeRest(-1);
}

// The ) that ends an arithmetic ((...)), where # is no comment; -1 when the inner ( closes earlier, as in ((a); b).
function arithmeticClose(line, open, closes, reading) {
  if (!line.startsWith('((', open)) return -1;
  const inner = closes.arithmetic.get(open + 1) ?? innerArithmeticClose(line, open, closes.arithmetic, reading);
  return inner > 0 && line[inner + 1] === ')' ? inner + 1 : -1;
}

function innerArithmeticClose(line, open, known, reading) {
  const opens = [];
  let quote = null;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, 'posix')) i++;
    } else if (ch === '\\') i++;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') { if (known.get(i) < 0) break; opens.push(i); stopOutline(reading, opens.length > DEEPEST_NESTING); }
    else if (ch === ')') { known.set(opens.pop(), i); if (opens.length === 1) return i; }
  }
  stopOutline(reading, true);
  return closeAll(opens, known, -1);
}

const HEREDOC_WORD_ESCAPE = { '"': /["\\$`]/, unquoted: /[^]/ };

// The heredoc whose << starts here, with its end word as bash compares it: without quotes and backslashes. Any quote or
// backslash in the end word makes its text literal, so bash expands nothing in it.
function heredocAt(line, i) {
  if (!line.startsWith('<<', i) || line[i + 2] === '<' || line[i - 1] === '<') return null;
  const tabs = line[i + 2] === '-';
  let at = i + (tabs ? 3 : 2);
  while (line[at] === ' ' || line[at] === '\t') at++;
  const start = at;
  let word = '';
  let quote = null;
  let literal = false;
  for (; at < line.length && (quote || !WORD_BREAK.test(line[at])); at++) {
    const ch = line[at];
    if (ch === quote) quote = null;
    else if (ch === '\\' && quote !== "'" && HEREDOC_WORD_ESCAPE[quote ?? 'unquoted'].test(line[at + 1] ?? '')) { word += line[++at]; literal = true; }
    else if (!quote && (ch === '"' || ch === "'")) { quote = ch; literal = true; }
    else if (quote || ch !== '$' || !/['"]/.test(line[at + 1] ?? '')) word += ch;
  }
  return quote || at === start ? null : { tabs, word: word.replace(/\r$/, ''), literal, end: at };
}

// The newline that ends the texts of these heredocs, which start after this one. A missing end word makes the rest text, as in bash.
function heredocTextEnd(line, newline, heredocs) {
  let at = newline;
  for (const { tabs, word } of heredocs) {
    let text;
    do {
      if (at >= line.length) return line.length;
      const from = at + 1;
      at = line.indexOf('\n', from);
      if (at < 0) at = line.length;
      text = line.slice(from, at).replace(/\r$/, '');
    } while ((tabs ? text.replace(/^\t+/, '') : text) !== word);
  }
  return at;
}

const CASE_OR_ESAC = /(case|esac)(?![^\s;|&()<>])/y;
const COMMAND_POSITION = /(^|[;&|`\n]|(?<!=)\(|(^|[\s;&|(`])(do|then|else|elif|if|while|until|time|!|\{))\s*$/;

// How a word that starts here changes the number of open case commands, whose patterns end in a ) that closes nothing.
function caseChange(line, i, openCases, commandSoFar = null) {
  CASE_OR_ESAC.lastIndex = i;
  const word = CASE_OR_ESAC.exec(line)?.[1];
  if (word === 'esac') return openCases ? -1 : 0;
  return word === 'case' && (commandSoFar?.trim() === '' || COMMAND_POSITION.test(line.slice(Math.max(0, i - 20), i))) ? 1 : 0;
}

const PAREN_IN_WORD = /[$<>=@?*+]/;
const REGEX_OPERAND = /^=~\s+\S*$/;

// Whether what follows a ( ) still belongs to the same word, as after $( ), a=( ), @( ) or a regex; after a subshell, f() or a case pattern it does not.
function wordContinuesAfter(line, open, close) {
  const before = line[open - 1] ?? ' ';
  if (PAREN_IN_WORD.test(before)) return true;
  if (WORD_BREAK.test(before)) return REGEX_OPERAND.test(line.slice(Math.max(0, line.lastIndexOf('=~', open)), open));
  return line.slice(open + 1, close).trim() !== '';
}

function closingBacktick(line, open, reading = READINGS.bash) {
  for (let i = open + 1; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '`') return i;
  }
  stopOutline(reading, true);
  return -1;
}

function runBefore(line, end, ch) {
  let n = 0;
  while (line[end - 1 - n] === ch) n++;
  return n;
}

function continuesLine(line, newline) {
  return line[newline] === '\n' && runBefore(line, newline, '\\') % 2 === 1;
}

function followsLiveDollar(line, end) {
  let at = end;
  let dollars = 0;
  for (;;) {
    if (line[at - 1] === '$') { dollars++; at--; }
    else if (continuesLine(line, at - 1)) at -= 2;
    else return (dollars - runBefore(line, at, '\\') % 2) % 2 === 1;
  }
}

function quoteAt(line, i, dialect, reading) {
  const ansiC = line[i] === "'" && dialect === 'posix' && reading.ansiC && followsLiveDollar(line, i);
  return ansiC ? ANSI_C_QUOTE : line[i];
}

// Bash pairs $$ as the PID and lets an odd run of \ escape the first $; PowerShell's $$ is a variable too and ` escapes.
function opensParameter(line, brace, dialect = 'posix', reading = READINGS.bash) {
  if (!reading.parameters) return line[brace - 1] === '$' && line[brace - 2] !== '\\';
  const dollars = runBefore(line, brace, '$');
  if (dialect === 'powershell') return dollars === 1 && line[brace - 2] !== '`';
  return (dollars - runBefore(line, brace - dollars, '\\') % 2) % 2 === 1;
}

function closingBrace(line, open, reading = READINGS.bash, closes = emptyCloses()) {
  return finished(braceScan(line, open, reading, closes));
}

function* braceScan(line, open, reading, closes) {
  if (!closes.brace.has(open)) closes.brace.set(open, yield* braceScanOf(line, open, reading, closes));
  return closes.brace.get(open);
}

// PowerShell opens a ${ after a \, which escapes it here: such a scan counts each } without a ${ as one more to find.
function* braceScanOf(line, open, reading, closes) {
  const known = closes.brace;
  const opens = [];
  let unopened = 0;
  let quote = null;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, 'posix')) i++;
    } else if (ch === '\\') i++;
    else if (ch === '"' || ch === "'") quote = quoteAt(line, i, 'posix', reading);
    else if (ch === '{' && opensParameter(line, i, 'posix', reading)) { if (known.get(i) < 0 && !unopened) break; opens.push(i); stopOutline(reading, opens.length > DEEPEST_NESTING); }
    else if (reading.exact && ch === '(' && (/[<>]/.test(line[i - 1]) || followsLiveDollar(line, i))) i = Math.max(i, yield parenScan(line, i, 'posix', closes, reading));
    else if (ch === '}' && !opens.length) unopened++;
    else if (ch === '}') { known.set(opens.pop(), i); if (opens.length === unopened) return i; }
  }
  stopOutline(reading, true);
  return closeAll(opens, known, -1);
}

const UNSEEN_PIPE_SOURCE = Object.freeze({ cmd: '', args: [], text: '' });
// Bash reads a closed ${...} as one word, so these do not end a command there; an unclosed one is a syntax error.
const LITERAL_IN_PARAMETER = new Set([';', '|', '&', '(', '\n', '\r', '#']);
const CALLS_AFTER = /(=|^\s*(return|throw))\s*$/i;
const SUBSTITUTION_BEFORE_PAREN = new Set(['$', '<', '>']);

// What the open groups around a place are, so that the groups are not all asked again at every character.
const WITHIN_NOTHING = Object.freeze({ literal: false, arithmetic: false, parameter: false, paren: false });

// PowerShell's ${...} is a variable name: nothing nests or runs in it, and it ends at the first } a backtick does not escape.
function closingPowerShellBrace(line, open) {
  for (let i = open + 1; i < line.length; i++) {
    if (line[i] === '`') i++;
    else if (line[i] === '}') return i;
  }
  return -1;
}

export function splitSegments(line, dialect = 'posix', reading = READINGS.bash) {
  return segmentsOf(line, dialect, reading).map(s => s.text);
}

// Cut a line into segments at ; && || | & newlines and ( ) { } groups, outside quotes and a closed ${...}; a substitution's commands come first.
// The exact reading adds to heredocTexts where the text of each heredoc outside a substitution starts and ends.
function segmentsOf(line, dialect, reading, heredocTexts = []) {
  const segments = [];
  let cur = '';
  let pipedFrom;
  let quote = null;
  let wordStart = true;
  let inGh = false;
  const groups = [];
  const closes = emptyCloses();
  const lastBrace = line.lastIndexOf('}');
  const exact = readsExactly(dialect, reading);
  let heredocs = [];
  const outerCases = [];
  const addNested = inner => {
    if (reading.outline) for (const s of inner) s.nested = true;
    segments.push(...inner);
  };
  const within = () => groups.at(-1)?.within ?? WITHIN_NOTHING;
  const openCases = () => (groups.length ? groups.at(-1).cases : outerCases);
  const emit = () => {
    const text = openCases().at(-1)?.awaitsPattern ? '' : cur.trim();
    cur = '';
    wordStart = true;
    inGh = false;
    if (!text) return undefined;
    const segment = { text, pipedFrom };
    pipedFrom = undefined;
    segments.push(segment);
    return segment;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      const sub = quote === '"' ? quotedSubstitution(line, i, dialect, closes, reading) : null;
      if (sub) {
        const inner = innerSegments(line, sub.open, sub.close, dialect, reading, closes, 'quoted');
        cur += reading.outline ? line.slice(i, sub.open) + outlined(line, sub.open, sub.close, inner, closes, reading) : line.slice(i, sub.close + 1);
        addNested(inner);
        i = sub.close;
        continue;
      }
      cur += ch;
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect) && i + 1 < line.length) cur += line[++i];
      continue;
    }
    if (reading.parameters && within().literal && LITERAL_IN_PARAMETER.has(ch) && !(ch === '(' && SUBSTITUTION_BEFORE_PAREN.has(line[i - 1]))) {
      cur += ch;
      wordStart = false;
      continue;
    }
    const here = reading.outline ? null : hereString(line, i);
    const atWordStart = wordStart;
    wordStart = false;
    const heredoc = exact && !within().arithmetic && !within().parameter ? heredocAt(line, i) : null;
    if (heredoc) { heredocs.push(heredoc); cur += line.slice(i, heredoc.end); i = heredoc.end - 1; continue; }
    if (ch === '\n' && heredocs.length) {
      emit();
      const end = heredocTextEnd(line, i, heredocs);
      heredocTexts.push({ from: i + 1, to: end, literal: heredocs.every(h => h.literal) });
      i = end;
      heredocs = [];
      continue;
    }
    if (here) { cur += line.slice(i, here.end); i = here.end - 1; continue; }
    if (escapesUnquoted(ch, dialect) && i + 1 < line.length) { cur += ch + line[++i]; wordStart = line[i] === '\n' && atWordStart; continue; }
    if (startsComment(ch, dialect, atWordStart, reading) && !within().arithmetic) { const eol = line.indexOf('\n', i); i = (eol < 0 ? line.length : eol) - 1; continue; }
    if (ch === '"' || ch === "'") { quote = quoteAt(line, i, dialect, reading); cur += ch; continue; }
    if (!exact && ch === '`' && (line[i + 1] === '`' || BRACKETS.has(line[i + 1]))) { cur += ch + line[++i]; continue; }
    if (reading.outline) {
      const cases = openCases();
      const change = atWordStart ? caseChange(line, i, cases.length, cur) : 0;
      if (change > 0) cases.push({ awaitsPattern: true });
      if (change < 0) cases.pop();
      const branch = cases.at(-1);
      if (branch && ch === ';' && /[;&]/.test(line[i + 1])) { emit(); branch.awaitsPattern = true; i++; continue; }
      if (branch?.awaitsPattern) {
        if (ch === '|' || (ch === '(' && /(?:^|\sin)\s*$/.test(cur.slice(-LONGEST_HEAD)))) { cur += ' '; continue; }
        if (ch === ')') { cur = ''; branch.awaitsPattern = false; wordStart = true; continue; }
      }
      if (ch === ')' && !within().paren && !within().parameter) { emit(); continue; }
      if (ch === '(' && ARRAY_HEAD.test(cur.slice(-LONGEST_HEAD)) && closingParen(line, i, dialect, closes, reading) > 0) {
        const end = closes.paren.get(i);
        addNested(segmentsInData(line, i, end, dialect, reading, closes, true));
        cur += '()';
        i = end;
        continue;
      }
    }
    const opensBody = reading.outline && ch === '(' && FUNCTION_HEAD.test(cur.slice(-LONGEST_HEAD));
    const close = ch === '(' && !opensBody && (!opensGroup(reading.outline ? cur.slice(-LONGEST_HEAD) : cur) || isArgument(cur, dialect, reading)) ? closingParen(line, i, dialect, closes, reading)
      : ch === '`' && dialect === 'posix' ? closingBacktick(line, i, reading) : -1;
    if (close > 0) {
      const inner = innerSegments(line, i, close, dialect, reading, closes);
      cur += reading.outline ? outlined(line, i, close, inner, closes, reading) : line.slice(i, close + 1);
      addNested(inner);
      wordStart = exact && ch === '(' && !wordContinuesAfter(line, i, close);
      i = close;
      continue;
    }
    const variableName = reading.parameters && ch === '{' && i < lastBrace && dialect === 'powershell' && opensParameter(line, i, dialect) ? closingPowerShellBrace(line, i) : -1;
    if (variableName > 0) { cur += line.slice(i, variableName + 1); i = variableName; continue; }
    if (exact && ch === '{' && !opensParameter(line, i, dialect, reading) && !(atWordStart && /\s/.test(line[i + 1] ?? ' '))) { cur += ch; continue; }
    if (ch === '{' && groups.at(-1)?.parameter && !opensParameter(line, i, dialect, reading)) { cur += ch; continue; }
    PLACEHOLDER.lastIndex = i;
    const placeholder = PLACEHOLDER.exec(line)?.[0];
    if (placeholder) inGh ||= runsGh(cur, dialect, reading);
    if (placeholder && inGh) { cur += placeholder; i += placeholder.length - 1; continue; }
    if (ch in CLOSER) {
      const splits = opensGroup(cur);
      const parameter = ch === '{' && opensParameter(line, i, dialect, reading);
      const literal = reading.parameters && parameter && closingBrace(line, i, reading, closes) > 0;
      const arithmetic = exact && ch === '(' && arithmeticClose(line, i, closes, reading) > 0;
      const outer = within();
      groups.push({ cases: [], closer: CLOSER[ch], splits, parameter, open: i, within: {
        literal: outer.literal || literal, arithmetic: outer.arithmetic || arithmetic, parameter: outer.parameter || parameter, paren: outer.paren || ch === '(',
      } });
      stopOutline(reading, groups.length > DEEPEST_NESTING);
      if (!splits) { cur += ch; continue; }
      const intoGroup = !cur.trim() && pipedFrom;
      emit();
      pipedFrom = intoGroup ? UNSEEN_PIPE_SOURCE : undefined;
      continue;
    }
    if (ch === groups.at(-1)?.closer) {
      const { splits, open } = groups.pop();
      if (splits) emit(); else cur += ch;
      if (exact) wordStart = ch === ')' && !wordContinuesAfter(line, open, i);
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') { emit(); continue; }
    if (ch === '|' && reading.outline && line[i - 1] === '>' && line[i - 2] !== '\\') { cur += ch; continue; } // >|
    if (ch === '|') {
      const pipe = line[i + 1] !== '|';
      if (!pipe) i++;
      const source = emit();
      pipedFrom = pipe ? source ?? UNSEEN_PIPE_SOURCE : undefined;
      continue;
    }
    if (ch === '&') {
      const prev = line[i - 1];
      if (prev === '>' || line[i + 1] === '>') { cur += ch; continue; } // 2>&1, &>
      if (line[i + 1] === '&') { i++; emit(); continue; }
      const callOperator = cur.trim() === ''; // PowerShell
      const calls = dialect === 'powershell' && CALLS_AFTER.test(cur);
      const detached = callOperator ? !reading.outline && /[)}][ \t]*$/.test(line.slice(0, i)) && segments.at(-1) : emit();
      if (detached && !calls && prev !== '<' && dialect !== 'cmd') detached.detached = true;
      if (callOperator) { cur = reading.outline ? '' : `${cur} `; wordStart = true; }
      continue;
    }
    cur += ch;
    wordStart = /\s/.test(ch) || (exact && ch === ')');
  }
  emit();
  return segments;
}

const EXPANDS_AFTER_DOLLAR = /^[\w{(?!#*@$-]/;
const EXPANDS_AFTER_BARE_DOLLAR = { posix: /^[\w{(?!#*@$'-]/, powershell: EXPANDS_AFTER_DOLLAR };

function expandsAt(segment, i, dialect, quoted) {
  const escaped = segment[i - 1] === ESCAPE[dialect];
  if (segment[i] === '`') return dialect === 'posix' && !escaped;
  const after = quoted ? EXPANDS_AFTER_DOLLAR : EXPANDS_AFTER_BARE_DOLLAR[dialect] ?? EXPANDS_AFTER_DOLLAR;
  return segment[i] === '$' && !escaped && after.test(segment[i + 1] ?? '');
}

const ANSI_C_ESCAPE = /\\(?:(?<octal>[0-7]{1,3})|x(?:(?<hex>[\da-fA-F]{1,2})|\{(?<braced>[\da-fA-F]*)\}?)|(?:u(?<u4>[\da-fA-F]{1,4})|U(?<u8>[\da-fA-F]{1,8}))|c(?<control>\\\\|[^])|(?<named>[abeEfnrtv\\'"?]))/g;
const ANSI_C_NAMED = { a: 7, b: 8, e: 27, E: 27, f: 12, n: 10, r: 13, t: 9, v: 11 };
const LAST_CODE_POINT = 0x10ffff;

function ansiCBytes({ octal, hex, braced, u4, u8, control, named }) {
  if (octal) return Buffer.of(parseInt(octal, 8) & 0xff);
  const hexDigits = hex ?? braced;
  if (hexDigits !== undefined) return Buffer.of(parseInt(hexDigits.slice(-2) || '0', 16));
  if (u4 ?? u8) return Buffer.from(String.fromCodePoint(Math.min(parseInt(u4 ?? u8, 16), LAST_CODE_POINT)));
  if (control) return Buffer.of(control === '?' ? 0x7f : control.charCodeAt(0) & 0x1f);
  return Buffer.of(ANSI_C_NAMED[named] ?? named.charCodeAt(0));
}

// The text between $' and ' as bash decodes it: escapes are bytes of UTF-8, an unknown one stays, and a NUL ends the text.
function decodedAnsiC(body) {
  const bytes = [];
  let at = 0;
  for (const m of body.matchAll(ANSI_C_ESCAPE)) {
    bytes.push(Buffer.from(body.slice(at, m.index)), ansiCBytes(m.groups));
    at = m.index + m[0].length;
  }
  return Buffer.concat([...bytes, Buffer.from(body.slice(at))]).toString('utf8').split('\0')[0];
}

function closingAnsiCQuote(text, open) {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === "'") return i;
  }
  return text.length;
}

const QUOTED_CHAR = '\0';
const ASSIGNMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Split one segment into words, removing quotes and POSIX backslash escapes. Only an unquoted ( is an expression;
// PowerShell reads a(b) as two arguments. With endsAt only the first word is read, and no further than where endsAt(start, next) is true.
export function words(segment, dialect, reading = READINGS.bash, endsAt = null) {
  knownDialect(dialect);
  const out = [];
  const closes = emptyCloses();
  let cur = '';
  let unquoted = '';
  let quote = null;
  let started = false;
  let expression = false;
  let expands = false;
  let depth = 0;
  let onlyAssignments = true;
  const end = () => { onlyAssignments &&= ASSIGNMENT_NAME.test(unquoted); out.push({ text: cur, unquoted, expression, expands }); cur = ''; unquoted = ''; started = false; expression = false; expands = false; depth = 0; };
  const addQuoted = text => { cur += text; unquoted += QUOTED_CHAR.repeat(text.length); };
  const inPrefixAssignment = () => ASSIGNMENT_NAME.test(unquoted) && onlyAssignments;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (endsAt && out.length) break;
    if (endsAt?.(cur, ch)) { cur += ch; started = true; break; }
    if (quote) {
      if (closesQuote(ch, quote)) { quote = null; continue; }
      if (quote === ANSI_C_QUOTE && ch === '\\' && i + 1 < segment.length) { addQuoted(/['"\\]/.test(segment[++i]) ? segment[i] : ch + segment[i]); continue; }
      if (quote === '"' && escapesInDoubleQuotes(ch, dialect) && /["\\$`]/.test(segment[i + 1] ?? '')) { addQuoted(segment[++i]); continue; }
      if (quote === '"' && expandsAt(segment, i, dialect, true)) expands = true;
      const sub = quote === '"' && readsExactly(dialect, reading) ? quotedSubstitution(segment, i, dialect, closes, reading) : null;
      if (sub) { addQuoted(segment.slice(i, sub.close + 1)); i = sub.close; continue; }
      addQuoted(ch);
      continue;
    }
    const here = reading.outline ? null : hereString(segment, i);
    if (here) { expands ||= segment[i + 1] === '"' && /\$[\w{(]/.test(here.body); addQuoted(here.body); started = true; i = here.end - 1; continue; }
    if (ch === '\\' && dialect === 'posix' && i + 1 < segment.length) {
      if (segment[++i] !== '\n') { addQuoted(segment[i]); started = true; }
      continue;
    }
    if (expandsAt(segment, i, dialect, false)) expands = true;
    if (ch === '"' || ch === "'") {
      quote = quoteAt(segment, i, dialect, reading);
      started = true;
      if (quote !== ANSI_C_QUOTE || !reading.exact) continue;
      const close = closingAnsiCQuote(segment, i);
      cur = cur.slice(0, -1);
      unquoted = unquoted.slice(0, -1);
      addQuoted(decodedAnsiC(segment.slice(i + 1, close)));
      quote = null;
      i = close;
      continue;
    }
    const backtick = ch === '`' && dialect === 'posix' ? closingBacktick(segment, i, reading) : -1;
    const brace = ch === '$' && segment[i + 1] === '{' && opensParameter(segment, i + 1, 'posix', reading) && dialect === 'posix' && inPrefixAssignment() ? closingBrace(segment, i + 1, reading, closes) : -1;
    const value = reading.outline && segment.startsWith('((', i);
    const substitution = ch === '(' && readsExactly(dialect, reading) && (value || SUBSTITUTION_BEFORE_PAREN.has(segment[i - 1])) ? closingParen(segment, i, dialect, closes, reading) : -1;
    if (substitution > 0) expression = true;
    const verbatimEnd = Math.max(backtick, brace, substitution);
    if (verbatimEnd > 0 && value) { addQuoted(segment.slice(i, verbatimEnd + 1)); started = true; i = verbatimEnd; continue; }
    if (verbatimEnd > 0) { cur += segment.slice(i, verbatimEnd + 1); unquoted += segment.slice(i, verbatimEnd + 1); started = true; i = verbatimEnd; continue; }
    if (/\s/.test(ch) && depth === 0) { if (started) end(); continue; }
    if (ch === '(') { expression = true; depth++; }
    if (ch === ')' && depth > 0) depth--;
    cur += ch;
    unquoted += ch;
    started = true;
  }
  if (started) end();
  return out;
}

export function tokenize(segment, dialect = 'posix') {
  return words(segment, dialect).map(w => w.text);
}

const DESCRIPTOR = /^(\d+|-)$/;

export function redirectTargets(segment, dialect, reading = READINGS.bash) {
  knownDialect(dialect);
  const targets = [];
  const closes = emptyCloses();
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const sub = readsExactly(dialect, reading) && quote !== "'" && quote !== ANSI_C_QUOTE ? quotedSubstitution(segment, i, dialect, closes, reading) : null;
    if (sub) { i = sub.close; continue; }
    if (quote) {
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect)) i++;
      continue;
    }
    const here = hereString(segment, i);
    if (here) { i = here.end - 1; continue; }
    if (escapesUnquoted(ch, dialect)) { i++; continue; }
    if (ch === '"' || ch === "'") { quote = quoteAt(segment, i, dialect, reading); continue; }
    if (ch !== '>') continue;
    if (segment[i + 1] === '>') i++;
    const duplicates = segment[i + 1] === '&';
    if (duplicates) i++;
    if (segment[i + 1] === '|') i++;
    const [word] = words(segment.slice(i + 1), dialect, reading);
    if (word?.text && !(duplicates && DESCRIPTOR.test(word.text))) targets.push(word);
  }
  return targets;
}

export const ESCAPE = { posix: '\\', powershell: '`', cmd: '^' };
const HEREDOC_OPEN = /<<[-~]?[ \t]*(\\|(['"]))?([\w.-]+)\2/y;

function heredocWords(text, state) {
  const words = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (state.quote) {
      if (state.quote === '"' && text.startsWith('$(', i) && text[i + 2] !== '(') { state.substitutions.push(0); state.quote = null; i++; }
      else if (closesQuote(ch, state.quote)) state.quote = null;
      else if (escapesInQuote(ch, state.quote, 'posix')) i++;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === '"' || ch === "'") { state.quote = quoteAt(text, i, 'posix', READINGS.bash); continue; }
    if (state.parens) {
      if (ch === '(') state.parens++;
      else if (ch === ')') state.parens--;
      continue;
    }
    if (ch === '(' && text[i + 1] === '(') { state.parens = 2; i++; continue; }
    if (state.substitutions.length && ch === '(') state.substitutions.push(state.substitutions.pop() + 1);
    if (state.substitutions.length && ch === ')') {
      const open = state.substitutions.pop();
      if (open) state.substitutions.push(open - 1); else state.quote = '"';
    }
    if (ch !== '<' || text[i + 1] !== '<') continue;
    if (text[i + 2] === '<') { i += 2; continue; }
    HEREDOC_OPEN.lastIndex = i;
    const m = HEREDOC_OPEN.exec(text);
    if (m) { words.push({ word: m[3], literal: Boolean(m[1]) }); i = HEREDOC_OPEN.lastIndex - 1; }
  }
  return words;
}

function substitutionsIn(body) {
  const found = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') { i++; continue; }
    const dollar = body.startsWith('$(', i);
    if (!dollar && body[i] !== '`') continue;
    const close = dollar ? closingParen(body, i + 1) : closingBacktick(body, i);
    if (close < 0) return [...found, body.slice(i)];
    found.push(body.slice(i + (dollar ? 2 : 1), close));
    i = close;
  }
  return found;
}

// Finds the first line after a given one that ends a heredoc with this word, or -1.
function terminatorFinder(lines) {
  const at = new Map();
  lines.forEach((text, k) => { const word = text.trim(); if (at.has(word)) at.get(word).push(k); else at.set(word, [k]); });
  return (word, after) => {
    const found = at.get(word) ?? [];
    let first = 0;
    for (let end = found.length; first < end;) {
      const middle = (first + end) >> 1;
      if (found[middle] > after) end = middle; else first = middle + 1;
    }
    return found[first] ?? -1;
  };
}

export function withoutHeredocBodies(line) {
  const lines = line.split('\n');
  const out = [...lines];
  const terminatorLine = terminatorFinder(lines);
  const state = { quote: null, parens: 0, substitutions: [] };
  for (let n = 0; n < lines.length; n++) {
    const heredocs = heredocWords(lines[n], state);
    if (!heredocs.length) continue;
    let end = n;
    const bodies = heredocs.map(({ word, literal }) => {
      const from = end + 1;
      end = end < 0 ? -1 : terminatorLine(word, end);
      return { from, close: end, literal };
    });
    if (end < 0) continue;
    if (!tokenize(lines[n]).some(w => SHELLS.has(programName(w)))) {
      for (const { from, close, literal } of bodies) {
        out.fill('', from, close + 1);
        if (!literal) out[from] = substitutionsIn(lines.slice(from, close).join('\n')).join('\n');
      }
    }
    n = end;
  }
  return out.join('\n');
}

function programName(word) {
  return word.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

const DIALECT_OF_SHELL = { pwsh: 'powershell', powershell: 'powershell', cmd: 'cmd' };
export const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
export const UNRESOLVED = /[$%`]/;

const MAX_NESTING = 3;

const REDIRECT = /(?:^(?:\d+|\{\w+\})|&)?(?:<<<|<<-?|<>|<&|>>|>&|>\||[<>])(?!\()/;
const APPENDED_OR_INDEXED = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/;

// The words a command of an outline runs with: no redirects, and x+=1 and x[0]=1 as the assignments they are.
function outlineWords(parsed) {
  const out = [];
  let targetNext = false;
  for (const word of parsed) {
    const { text, unquoted } = word;
    if (targetNext && !REDIRECT.test(unquoted)) { targetNext = false; continue; }
    const at = REDIRECT.exec(unquoted);
    if (!at) { out.push({ ...word, text: APPENDED_OR_INDEXED.test(unquoted) ? text.replace(APPENDED_OR_INDEXED, '$1=') : text }); continue; }
    if (at.index && !targetNext) out.push({ ...word, text: text.slice(0, at.index), unquoted: unquoted.slice(0, at.index) });
    targetNext = /(?:<<<|<<-?|<>|<&|>>|>&|>\||[<>])$/.test(unquoted);
  }
  return out;
}

// Every simple command in a line, including commands nested in bash -c, pwsh -Command and cmd /c.
export function commandsIn(line, depth = 0, dialect = 'posix', scope = '', shellCount = { n: 0 }, underDirWrapper = false, reading = READINGS.exact) {
  const out = [];
  const commandOf = new Map();
  for (const part of segmentsOf(line, dialect, reading)) {
    const segment = part.text;
    shellCount.detaches ||= Boolean(part.detached);
    let parsed = words(segment, dialect, reading);
    if (reading.outline) parsed = outlineWords(parsed);
    const env = {};
    let movesDir = underDirWrapper;
    let redirected = false;
    let hidden = null;
    let at = 0;
    while (at < parsed.length) {
      const first = parsed[at].text;
      const set = ASSIGNMENT.exec(first);
      if (set) { env[set[1]] = set[2]; at++; continue; }
      if (LEADING_REDIRECT.test(first)) { redirected = true; at += BARE_REDIRECT.test(first) ? 2 : 1; continue; }
      const wrapper = programName(first);
      if (!PREFIXES.has(wrapper)) break;
      if (!WRAPPER_FLAGS[wrapper]) { at++; continue; }
      const flags = wrapperFlags(wrapper, parsed.slice(at + 1));
      if (flags.hidden) { hidden = flags.hidden; break; }
      movesDir ||= flags.movesDir;
      at = parsed.length - flags.rest.length;
    }
    parsed = parsed.slice(at);
    if (!parsed.length) {
      if (Object.keys(env).length || redirected) out.push({ cmd: '', args: [], expressions: new Set(), expands: new Set(), text: segment, dialect, reading, env, scope });
      continue;
    }
    const cmd = programName(parsed[0].text);
    const args = parsed.slice(1).map(w => w.text);
    const expressions = new Set(parsed.slice(1).flatMap((w, i) => (w.expression ? [i] : [])));
    const expands = new Set(parsed.slice(1).flatMap((w, i) => (w.expands ? [i] : [])));
    if (hidden) { out.push({ cmd, args, expressions, expands, text: segment, dialect, reading, env, scope, hidden }); continue; }
    const command = { cmd, program: parsed[0].text, args, expressions, expands, text: segment, dialect, reading, env, scope, movesDir, pipedFrom: part.pipedFrom && (commandOf.get(part.pipedFrom) ?? UNSEEN_PIPE_SOURCE) };
    const unreadableFrom = at => args.some((a, i) => i >= at && (expressions.has(i) || UNRESOLVED.test(a)));
    if (depth < MAX_NESTING && SHELLS.has(cmd)) {
      const at = args.findIndex(a => /^(-c|-command|\/c|-encodedcommand)$/i.test(a));
      if (at >= 0) {
        if (unreadableFrom(at + 1)) out.push(command);
        out.push(...commandsIn(args.slice(at + 1).join(' '), depth + 1, DIALECT_OF_SHELL[cmd] ?? 'posix', `${scope}/${++shellCount.n}`, shellCount, movesDir, reading));
        continue;
      }
    }
    if (depth < MAX_NESTING && /^(invoke-expression|iex)$/.test(cmd) && args.length) {
      if (unreadableFrom(0)) out.push(command);
      out.push(...commandsIn(args.join(' '), depth + 1, dialect, scope, shellCount, movesDir, reading));
      continue;
    }
    commandOf.set(part, command);
    out.push(command);
  }
  return out;
}

// Programs that never run what they read as commands. The interpreters run only the script they are given, which may be the text.
const KEEPS_INPUT_AS_DATA = new Set(['', 'cat', 'tee', 'grep', 'rg', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'jq', 'diff', 'base64',
  'ls', 'cd', 'mkdir', 'cp', 'mv', 'rm', 'touch', 'chmod', 'echo', 'printf', 'test', '[', 'true', 'false', 'sleep', 'export', 'for', 'done', 'fi',
  'git', 'gh', 'node', 'python3', 'python']);
const NAMED_BY_PATH_OR_VARIABLE = /[\\/$%`]/;
const ELEVATES = /(?:^|[\s;&|(`])(?:sudo|doas)(?=\s|$)/m;
const mayRunText = (commands, data) => ELEVATES.test(data) || commands.some(c => !KEEPS_INPUT_AS_DATA.has(c.cmd) || NAMED_BY_PATH_OR_VARIABLE.test(c.program ?? ''));

// Of a heredoc's text bash runs only the substitutions, and none when its end word is quoted.
function withHeredocTextsAsData(line) {
  const texts = [];
  segmentsOf(line, 'posix', READINGS.exact, texts);
  return texts.reduceRight((out, { from, to, literal }) => out.slice(0, from) + (literal ? '' : substitutionsIn(line.slice(from, to)).join('\n')) + out.slice(to), line);
}

// The commands the guard checks, one list per reading. The older readings do not know heredocs, so of each heredoc outside a
// substitution they read only what bash runs, and the whole text too unless every command of the line keeps what it reads as data.
export function guardedCommands(line, dialect) {
  const data = dialect === 'posix' ? withHeredocTextsAsData(line) : line;
  return Object.values(READINGS).map(reading => {
    const read = text => commandsIn(text, 0, dialect, '', { n: 0 }, false, reading);
    if (reading.exact || data === line) return read(line);
    const commands = read(data);
    return mayRunText(commands, data) ? [...commands, ...read(line)] : commands;
  });
}

const OUTLINE = Object.freeze({ ...READINGS.exact, outline: { depth: 0 } });
const BLOCK_ENDS = new Set(['fi', 'done', 'esac']);

// The commands of a bash, sh or zsh script with only the words they run with: without redirects, case patterns, words that close a
// block, and the text of their substitutions, whose commands are listed too. One that only assigns has an empty cmd and its names in env.
export function scriptCommands(script) {
  return commandsIn(script, 0, 'posix', '', { n: 0 }, false, OUTLINE).filter(c => !BLOCK_ENDS.has(c.cmd));
}

const JOB = /(?<![\w-])(start-(thread)?job|sajb|coproc|-asjob)(?![\w-])/i;
const startsJob = c => c.cmd !== 'gh' && JOB.test(words(c.text, c.dialect, c.reading).map(w => w.unquoted).join(' '));
const POWERSHELL_BLOCK_COMMENT = /<#[\s\S]*?#>/g;

// Whether a command of the line can outlive it: a single & after it, or a PowerShell or bash job. Quoted
// text, heredoc bodies and comments do not count.
export function detaches(line, dialect = 'posix') {
  const code = dialect === 'powershell' ? line.replace(POWERSHELL_BLOCK_COMMENT, ' ') : withoutHeredocBodies(line);
  const shells = { n: 0 };
  return commandsIn(code, 0, dialect, '', shells, false, { ...READINGS.bash, powershellComments: true }).some(startsJob) || Boolean(shells.detaches);
}

const runsGh = (segment, dialect, reading) => commandsIn(segment, MAX_NESTING, dialect, '', { n: 0 }, false, reading).at(-1)?.cmd === 'gh';

const ABSOLUTE = /^([a-z]:)?[\\/]/i;
const ALIAS_KEY = /^alias\./i;
const GIT_PATH_OPTS = { '--git-dir': 'gitDir', '--work-tree': 'workTree' };
const NO_EXPRESSIONS = new Set();

// git global options come before the subcommand: git -C dir --git-dir=x -c k=v push ... Each -C is relative to the one before; an empty one is ignored.
export function parseGit(args, expressions = NO_EXPRESSIONS) {
  const found = { dir: null, gitDir: null, workTree: null };
  const config = [];
  let aliases = false;
  let dirExpression = false;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    const value = args[i + 1];
    if (a === '-C') {
      if (value) {
        const absolute = found.dir === null || ABSOLUTE.test(value);
        dirExpression = expressions.has(i + 1) || (!absolute && dirExpression);
        found.dir = absolute ? value : `${found.dir}/${value}`;
      }
      i += 2;
      continue;
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const key = GIT_PATH_OPTS[eq > 0 ? a.slice(0, eq) : a];
    if (key && eq > 0) { found[key] = a.slice(eq + 1); i += 1; continue; }
    if (key) { found[key] = value ?? null; i += 2; continue; }
    if (a === '-c' || a === '--config-env') { aliases ||= ALIAS_KEY.test(value ?? ''); config.push(configKey(value)); i += 2; continue; }
    if (a.startsWith('--config-env=')) { aliases ||= ALIAS_KEY.test(a.slice(13)); config.push(configKey(a.slice(13))); }
    if (a === '--namespace') { i += 2; continue; }
    i += 1;
  }
  return { ...found, dirKnown: found.dir === null || (!dirExpression && !UNRESOLVED.test(found.dir)), dirExpression, aliases, config, sub: args[i] ?? '', rest: args.slice(i + 1) };
}

function configKey(setting = '') {
  return setting.split('=')[0].toLowerCase();
}
