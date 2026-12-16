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

// Unclosed brackets make the reader scan the rest again for each of them. A reading with a budget ({ left: characters }) stops there instead.
const charge = ({ budget }, characters) => { if (budget) spend(budget, characters); };

export function spend(budget, steps) {
  budget.left -= steps;
  if (budget.left < 0) stopReading();
}

function stopReading() {
  throw new RangeError('too much to read');
}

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

function hereString(text, i, reading) {
  if (text[i] !== '@') return null;
  const open = HERE_STRING_OPEN.exec(text.slice(i, i + 4));
  if (!open) return null;
  const bodyStart = i + open[0].length;
  const close = text.indexOf(`\n${open[1]}@`, bodyStart - 1);
  charge(reading, (close < 0 ? text.length : close) - i);
  if (close < 0) return null;
  return { body: text.slice(bodyStart, close).replace(/\r$/, ''), end: close + 3 };
}

const CLOSER = { '(': ')', '{': '}' };
const BRACKETS = new Set(['(', ')', '{', '}']);
// gh's {owner} inside a path or value. Only a gh command keeps it: another program's line is still cut there, which shows the command xargs runs.
const PLACEHOLDER = /(?<=[/=])\{\w*\}/y;
const GLUED_TO_WORD = /[\w$@]$/;
const POWERSHELL_OPERATOR = /(^|\s)-[a-z]+$/i;

function opensGroup(textBefore) {
  return !GLUED_TO_WORD.test(textBefore) || POWERSHELL_OPERATOR.test(textBefore);
}

function isArgument(textBefore, dialect, reading) {
  const first = words(textBefore, dialect, reading)[0]?.text;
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

function quotedSubstitution(line, i, dialect, closes, reading) {
  const dollar = line.startsWith('$(', i);
  if (!dollar && (line[i] !== '`' || dialect !== 'posix')) return null;
  const open = dollar ? i + 1 : i;
  const close = dollar ? closingParen(line, open, dialect, closes, reading) : closingBacktick(line, open);
  return close > 0 ? { open, close } : null;
}

const ESCAPED_IN_BACKTICKS = { unquoted: /\\([`\\$])/g, quoted: /\\([`\\$"])/g };

// In an outline a substitution is listed as commands of its own, so the command around it keeps only its brackets. Only a lone mktemp keeps its name: what holds its output is a temp dir.
function outlined(line, open, close, inner) {
  const kept = inner.length === 1 && /^mktemp(?:\s|$)/.test(inner[0].text) ? 'mktemp' : '';
  return line[open] === '`' ? `$(${kept})` : `(${kept})`;
}

const OPENING = new Set(['(', '[', '{']);
const CLOSING = new Set([')', ']', '}']);

function closingBracket(line, open, dialect, reading, closes) {
  let depth = 0;
  for (let i = open; i < line.length; i = unitEnd(line, i, dialect, reading, closes)) {
    if (OPENING.has(line[i])) depth++;
    else if (CLOSING.has(line[i]) && --depth === 0) { charge(reading, i - open); return i; }
  }
  charge(reading, line.length - open);
  return -1;
}

// The commands that run inside text that is itself data: the items of a bash array, a pattern or a regex.
function segmentsInData(text, dialect, reading) {
  const closes = new Map();
  const segments = [];
  let wordStart = true;
  for (let i = 0, end; i < text.length; i = end) {
    const comment = startsPosixComment(text[i], dialect, wordStart) ? text.indexOf('\n', i) : 0;
    if (comment < 0) break;
    end = comment || unitEnd(text, i, dialect, reading, closes);
    const unit = text.slice(i, end);
    wordStart = /\s$/.test(unit);
    if (!comment && /\(|`/.test(unit) && unit.length > 1) segments.push(...segmentsOf(unit, dialect, reading).slice(0, -1));
  }
  return segments;
}

const gluedToArgument = (cur, atWordStart, dialect) => !atWordStart && dialect === 'posix' && !PREFIXES.has(/\S*$/.exec(cur.slice(-LONGEST_PREFIX))[0]);
const LONGEST_PREFIX = 10;

const isData = (line, open, dialect) => dialect === 'posix' && line[open] === '(' && !SUBSTITUTION_BEFORE_PAREN.has(line[open - 1]);

// What runs between an opening ( or backtick and its closer. An arithmetic (( )) keeps its parentheses, so it is still read as one.
function substitutedText(line, open, close, dialect, reading, closes, where = 'unquoted') {
  const inner = line.slice(open + 1, close);
  if (!readsExactly(dialect, reading)) return inner;
  if (line[open] === '`') return inner.replace(ESCAPED_IN_BACKTICKS[where], '$1');
  return arithmeticClose(line, open, closes, reading) === close ? line.slice(open, close + 1) : inner;
}

function closingParen(line, open, dialect = 'posix', closes = new Map(), reading = READINGS.bash) {
  if (!closes.has(open)) {
    const close = (readsExactly(dialect, reading) ? exactClosingParen : scanToClosingParen)(line, open, dialect, closes, reading);
    charge(reading, (close < 0 ? line.length : close) - open);
    closes.set(open, close);
  }
  return closes.get(open);
}

const WORD_BREAK = /[\s;|&()<>]/;

function scanToClosingParen(line, open, dialect, closes, reading) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      const sub = quote === '"' ? quotedSubstitution(line, i, dialect, closes, reading) : null;
      if (sub) i = sub.close;
      else if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect)) i++;
      continue;
    }
    const here = hereString(line, i, reading);
    if (here) { i = here.end - 1; continue; }
    if (escapesUnquoted(ch, dialect)) i++;
    else if (reading.parameters && startsPosixComment(ch, dialect, WORD_BREAK.test(line[i - 1]))) { const eol = line.indexOf('\n', i); if (eol < 0) return -1; i = eol; }
    else if (ch === '"' || ch === "'") quote = quoteAt(line, i, dialect, reading);
    else if (ch === '`' && (line[i + 1] === '`' || BRACKETS.has(line[i + 1]))) i++;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

// Only an esac proves that a word case is the command: in a message it is prose, and then the scan ignores it.
// A heredoc whose text runs to the end of the line takes the ) with it, and bash then runs nothing: the substitution ends there too.
function exactClosingParen(line, open, dialect, closes, reading) {
  const close = scanExactlyToClosingParen(line, open, dialect, closes, reading, true);
  if (close > 0) return close;
  charge(reading, line.length - open);
  return scanExactlyToClosingParen(line, open, dialect, closes, reading, false);
}

function scanExactlyToClosingParen(line, open, dialect, closes, reading, readsCase) {
  const opens = [];
  let heredocs = [];
  let quote = null;
  let wordStart = true;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      const sub = quote === '"' ? quotedSubstitution(line, i, dialect, closes, reading) : null;
      if (sub) i = sub.close;
      else if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect)) i++;
      continue;
    }
    const atWordStart = wordStart;
    wordStart = false;
    if (ch === '\\') { wordStart = line[++i] === '\n' && atWordStart; continue; }
    if (startsPosixComment(ch, dialect, atWordStart)) { const eol = line.indexOf('\n', i); if (eol < 0) return -1; i = eol - 1; continue; }
    if (ch === '"' || ch === "'") { quote = quoteAt(line, i, dialect, reading); continue; }
    const heredoc = heredocAt(line, i);
    if (heredoc) { heredocs.push(heredoc); i = heredoc.end - 1; continue; }
    if (ch === '\n' && heredocs.length) {
      i = heredocTextEnd(line, i, heredocs);
      if (i >= line.length) return line.length;
      heredocs = [];
      wordStart = true;
      continue;
    }
    const whole = ch === '`' ? closingBacktick(line, i)
      : ch === '{' && opensParameter(line, i, dialect, reading) ? closingBrace(line, i, reading, closes)
        : ch === '(' ? arithmeticClose(line, i, closes, reading) : -1;
    if (whole > 0) { if (i === open) return whole; i = whole; continue; }
    if (readsCase && atWordStart && opens.length) opens.at(-1).cases += caseChange(line, i, opens.at(-1).cases);
    if (ch === '(') opens.push({ at: i, cases: 0 });
    if (ch !== ')' || opens.at(-1).cases) { wordStart = WORD_BREAK.test(ch); continue; }
    const opened = opens.pop();
    if (!opens.length) return i;
    wordStart = !wordContinuesAfter(line, opened.at, i);
  }
  return -1;
}

// The ) that ends an arithmetic ((...)), where # is no comment; -1 when the inner ( closes earlier, as in ((a); b).
function arithmeticClose(line, open, closes, reading) {
  if (line[open + 1] !== '(') return -1;
  const key = `arithmetic ${open}`;
  if (!closes.has(key)) {
    const close = scanToArithmeticClose(line, open);
    charge(reading, (close < 0 ? line.length : close) - open);
    closes.set(key, close);
  }
  return closes.get(key);
}

function scanToArithmeticClose(line, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, 'posix')) i++;
    } else if (ch === '\\') i++;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 1) return line[i + 1] === ')' ? i + 1 : -1;
  }
  return -1;
}

const HEREDOC_WORD_ESCAPE = { '"': /["\\$`]/, unquoted: /[^]/ };

// The heredoc whose << starts here, with its end word as bash compares it: without quotes and backslashes.
function heredocAt(line, i) {
  if (!line.startsWith('<<', i) || line[i + 2] === '<' || line[i - 1] === '<') return null;
  const tabs = line[i + 2] === '-';
  let at = i + (tabs ? 3 : 2);
  while (line[at] === ' ' || line[at] === '\t') at++;
  const start = at;
  let word = '';
  let quote = null;
  for (; at < line.length && (quote || !WORD_BREAK.test(line[at])); at++) {
    const ch = line[at];
    if (ch === quote) quote = null;
    else if (ch === '\\' && quote !== "'" && HEREDOC_WORD_ESCAPE[quote ?? 'unquoted'].test(line[at + 1] ?? '')) word += line[++at];
    else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    else if (quote || ch !== '$' || !/['"]/.test(line[at + 1] ?? '')) word += ch;
  }
  return quote || at === start ? null : { tabs, word: word.replace(/\r$/, ''), end: at };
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
function caseChange(line, i, openCases) {
  CASE_OR_ESAC.lastIndex = i;
  const word = CASE_OR_ESAC.exec(line)?.[1];
  if (word === 'esac') return openCases ? -1 : 0;
  return word === 'case' && COMMAND_POSITION.test(line.slice(Math.max(0, i - 20), i)) ? 1 : 0;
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

function closingBacktick(line, open) {
  for (let i = open + 1; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '`') return i;
  }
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

function closingBrace(line, open, reading = READINGS.bash, closes = new Map()) {
  const close = scanToClosingBrace(line, open, reading, closes);
  charge(reading, (close < 0 ? line.length : close) - open);
  return close;
}

function scanToClosingBrace(line, open, reading, closes) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, 'posix')) i++;
    } else if (ch === '\\') i++;
    else if (ch === '"' || ch === "'") quote = quoteAt(line, i, 'posix', reading);
    else if (ch === '{' && opensParameter(line, i, 'posix', reading)) depth++;
    else if (reading.exact && ch === '(' && (/[<>]/.test(line[i - 1]) || followsLiveDollar(line, i))) i = Math.max(i, closingParen(line, i, 'posix', closes, reading));
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

const UNSEEN_PIPE_SOURCE = Object.freeze({ cmd: '', args: [], text: '' });
// Bash reads a closed ${...} as one word, so these do not end a command there; an unclosed one is a syntax error.
const LITERAL_IN_PARAMETER = new Set([';', '|', '&', '(', '\n', '\r', '#']);
const CALLS_AFTER = /(=|^\s*(return|throw))\s*$/i;
const SUBSTITUTION_BEFORE_PAREN = new Set(['$', '<', '>']);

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
function segmentsOf(line, dialect, reading) {
  charge(reading, line.length);
  const segments = [];
  let cur = '';
  let pipedFrom;
  let quote = null;
  let wordStart = true;
  let inGh = false;
  const groups = [];
  const closes = new Map();
  const exact = readsExactly(dialect, reading);
  let heredocs = [];
  let redirectAt = null;
  const emit = () => {
    const text = cur.trim();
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
    charge(reading, groups.length);
    if (quote) {
      const sub = quote === '"' ? quotedSubstitution(line, i, dialect, closes, reading) : null;
      if (sub) {
        const inner = segmentsOf(substitutedText(line, sub.open, sub.close, dialect, reading, closes, 'quoted'), dialect, reading);
        segments.push(...inner);
        cur += reading.outline ? line.slice(i, sub.open) + outlined(line, sub.open, sub.close, inner) : line.slice(i, sub.close + 1);
        i = sub.close;
        continue;
      }
      cur += ch;
      if (closesQuote(ch, quote)) quote = null;
      else if (escapesInQuote(ch, quote, dialect) && i + 1 < line.length) cur += line[++i];
      continue;
    }
    if (reading.parameters && groups.some(g => g.literal) && LITERAL_IN_PARAMETER.has(ch) && !(ch === '(' && SUBSTITUTION_BEFORE_PAREN.has(line[i - 1]))) {
      cur += ch;
      wordStart = false;
      continue;
    }
    const here = hereString(line, i, reading);
    const atWordStart = wordStart;
    wordStart = false;
    const heredoc = exact && !groups.some(g => g.arithmetic || g.parameter) ? heredocAt(line, i) : null;
    if (heredoc) { heredocs.push(heredoc); cur += line.slice(i, heredoc.end); i = heredoc.end - 1; continue; }
    if (ch === '\n' && heredocs.length) {
      emit();
      i = heredocTextEnd(line, i, heredocs);
      heredocs = [];
      continue;
    }
    if (here) { cur += line.slice(i, here.end); i = here.end - 1; continue; }
    if (escapesUnquoted(ch, dialect) && i + 1 < line.length) { cur += ch + line[++i]; wordStart = line[i] === '\n' && atWordStart; continue; }
    if (startsComment(ch, dialect, atWordStart, reading) && !groups.some(g => g.arithmetic)) { const eol = line.indexOf('\n', i); i = (eol < 0 ? line.length : eol) - 1; continue; }
    if (ch === '"' || ch === "'") { quote = quoteAt(line, i, dialect, reading); cur += ch; continue; }
    if (!exact && ch === '`' && (line[i + 1] === '`' || BRACKETS.has(line[i + 1]))) { cur += ch + line[++i]; continue; }
    const close = ch === '(' && (!opensGroup(cur) || (reading.outline && gluedToArgument(cur, atWordStart, dialect)) || isArgument(cur, dialect, reading)) ? closingParen(line, i, dialect, closes, reading)
      : ch === '`' && dialect === 'posix' ? closingBacktick(line, i) : -1;
    if (close > 0) {
      const data = reading.outline && (isData(line, i, dialect) || arithmeticClose(line, i, closes, reading) === close);
      const inner = data ? segmentsInData(line.slice(i + 1, close), dialect, reading) : segmentsOf(substitutedText(line, i, close, dialect, reading, closes), dialect, reading);
      segments.push(...inner);
      cur += data && line[i - 1] === '=' ? '()' : reading.outline && !data ? outlined(line, i, close, inner) : line.slice(i, close + 1);
      wordStart = exact && ch === '(' && !wordContinuesAfter(line, i, close);
      i = close;
      continue;
    }
    const list = reading.outline && dialect === 'powershell' && ch === '{' && line[i - 1] === '@' ? closingBracket(line, i, dialect, reading, closes) : -1;
    if (list > 0) {
      segments.push(...segmentsOf(line.slice(i + 1, list), dialect, reading));
      cur += '{}';
      i = list;
      continue;
    }
    const variableName = reading.parameters && ch === '{' && dialect === 'powershell' && opensParameter(line, i, dialect) ? closingPowerShellBrace(line, i) : -1;
    if (variableName > 0) { cur += line.slice(i, variableName + 1); i = variableName; continue; }
    if (exact && ch === '{' && !opensParameter(line, i, dialect, reading) && !(atWordStart && /\s/.test(line[i + 1] ?? ' '))) { cur += ch; continue; }
    if (ch === '{' && groups.at(-1)?.parameter && !opensParameter(line, i, dialect, reading)) { cur += ch; continue; }
    if (ch in CLOSER) charge(reading, cur.length);
    PLACEHOLDER.lastIndex = i;
    const placeholder = PLACEHOLDER.exec(line)?.[0];
    if (placeholder) inGh ||= runsGh(cur, dialect, reading);
    if (placeholder && inGh) { cur += placeholder; i += placeholder.length - 1; continue; }
    if (ch in CLOSER) {
      const splits = opensGroup(cur);
      const parameter = ch === '{' && opensParameter(line, i, dialect, reading);
      groups.push({ closer: CLOSER[ch], splits, parameter, literal: reading.parameters && parameter && closingBrace(line, i, reading, closes) > 0, open: i, arithmetic: exact && ch === '(' && arithmeticClose(line, i, closes, reading) > 0 });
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
    if (ch === '|' && exact && redirectAt === i - 1) { cur += ch; continue; } // >|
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
      if (callOperator) charge(reading, i);
      const calls = dialect === 'powershell' && CALLS_AFTER.test(cur);
      const detached = callOperator ? /[)}][ \t]*$/.test(line.slice(0, i)) && segments.at(-1) : emit();
      if (detached && !calls && prev !== '<' && dialect !== 'cmd') detached.detached = true;
      if (callOperator) { cur += ' '; wordStart = true; }
      if (reading.outline && dialect === 'powershell' && (callOperator || calls)) cur = '& ';
      continue;
    }
    if (ch === '>') redirectAt = i;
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
// PowerShell reads a(b) as two arguments.
export function words(segment, dialect, reading = READINGS.bash) {
  knownDialect(dialect);
  charge(reading, segment.length);
  const out = [];
  const closes = new Map();
  let cur = '';
  let unquoted = '';
  let quote = null;
  let started = false;
  let expression = false;
  let expands = false;
  let depth = 0;
  const end = () => { out.push({ text: cur, unquoted, expression, expands }); cur = ''; unquoted = ''; started = false; expression = false; expands = false; depth = 0; };
  const addQuoted = text => { cur += text; unquoted += QUOTED_CHAR.repeat(text.length); };
  const inPrefixAssignment = () => charge(reading, unquoted.length) || ASSIGNMENT_NAME.test(unquoted) && out.every(w => ASSIGNMENT_NAME.test(w.unquoted));
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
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
    const here = hereString(segment, i, reading);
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
      charge(reading, cur.length);
      cur = cur.slice(0, -1);
      unquoted = unquoted.slice(0, -1);
      addQuoted(decodedAnsiC(segment.slice(i + 1, close)));
      quote = null;
      i = close;
      continue;
    }
    const backtick = ch === '`' && dialect === 'posix' ? closingBacktick(segment, i) : -1;
    const brace = ch === '$' && segment[i + 1] === '{' && opensParameter(segment, i + 1, 'posix', reading) && dialect === 'posix' && inPrefixAssignment() ? closingBrace(segment, i + 1, reading) : -1;
    const substitution = ch === '(' && readsExactly(dialect, reading) && SUBSTITUTION_BEFORE_PAREN.has(segment[i - 1]) ? closingParen(segment, i, dialect, closes, reading) : -1;
    if (substitution > 0) expression = true;
    const verbatimEnd = Math.max(backtick, brace, substitution);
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
  const closes = new Map();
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
    const here = hereString(segment, i, reading);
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
    if (close < 0) return [body.slice(i)];
    found.push(body.slice(i + (dollar ? 2 : 1), close));
    i = close;
  }
  return found;
}

function terminatorLine(lines, word, after) {
  return lines.findIndex((text, k) => k > after && text.replace(/\r$/, '').trim() === word);
}

export function withoutHeredocBodies(line) {
  const lines = line.split('\n');
  const out = [...lines];
  const state = { quote: null, parens: 0, substitutions: [] };
  for (let n = 0; n < lines.length; n++) {
    const heredocs = heredocWords(lines[n], state);
    if (!heredocs.length) continue;
    let end = n;
    const bodies = heredocs.map(({ word, literal }) => {
      const from = end + 1;
      end = end < 0 ? -1 : terminatorLine(lines, word, end);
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

// The words from the program on, with what stands before it: assignments, redirects and wrappers such as sudo.
function withoutPrefixes(segmentWords, underDirWrapper = false) {
  let parsed = segmentWords;
  const env = {};
  let movesDir = underDirWrapper;
  let redirected = false;
  while (parsed.length) {
    const first = parsed[0].text;
    const set = ASSIGNMENT.exec(first);
    if (set) { env[set[1]] = set[2]; parsed = parsed.slice(1); continue; }
    if (LEADING_REDIRECT.test(first)) { redirected = true; parsed = parsed.slice(BARE_REDIRECT.test(first) ? 2 : 1); continue; }
    const wrapper = programName(first);
    if (!PREFIXES.has(wrapper)) break;
    const flags = wrapperFlags(wrapper, parsed.slice(1));
    if (flags.hidden) return { parsed, env, movesDir, redirected, hidden: flags.hidden };
    movesDir ||= flags.movesDir;
    parsed = flags.rest;
  }
  return { parsed, env, movesDir, redirected, hidden: null };
}

// Every simple command in a line, including commands nested in bash -c, pwsh -Command and cmd /c.
export function commandsIn(line, depth = 0, dialect = 'posix', scope = '', shellCount = { n: 0 }, underDirWrapper = false, reading = READINGS.exact) {
  const out = [];
  const commandOf = new Map();
  for (const part of segmentsOf(line, dialect, reading)) {
    const segment = part.text;
    shellCount.detaches ||= Boolean(part.detached);
    const { parsed, env, movesDir, redirected, hidden } = withoutPrefixes(words(segment, dialect, reading), underDirWrapper);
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

const REDIRECT = /<<<|<<-?|<>|<&|>>|>&|>\||[<>]/y;
const DESCRIPTOR_BEFORE_REDIRECT = /(?:(?<=^|\s)(?:\d+|\{\w+\})|&)$/;
const LONGEST_DESCRIPTOR = 40;

function quotedEnd(text, open, dialect, reading, closes) {
  const quote = quoteAt(text, open, dialect, reading);
  for (let i = open + 1; i < text.length; i++) {
    const sub = quote === '"' ? quotedSubstitution(text, i, dialect, closes, reading) : null;
    if (sub) i = sub.close;
    else if (closesQuote(text[i], quote)) return i + 1;
    else if (escapesInQuote(text[i], quote, dialect)) i++;
  }
  return text.length;
}

function unitEnd(text, i, dialect, reading, closes) {
  const ch = text[i];
  if (ch === ESCAPE[dialect]) return i + 2;
  if (ch === '"' || ch === "'") return quotedEnd(text, i, dialect, reading, closes);
  const close = quotedSubstitution(text, i, dialect, closes, reading)?.close
    ?? (/[<>]/.test(ch) && text[i + 1] === '(' ? closingParen(text, i + 1, dialect, closes, reading)
      : ch === '$' && text[i + 1] === '{' ? closingBrace(text, i + 1, reading, closes) : -1);
  return close > 0 ? close + 1 : i + 1;
}

function withoutRedirects(segment, dialect, reading) {
  const closes = new Map();
  let kept = '';
  let target = null;
  for (let i = 0, end; i < segment.length; i = end) {
    end = unitEnd(segment, i, dialect, reading, closes);
    const unit = segment.slice(i, end);
    REDIRECT.lastIndex = i;
    const operator = unit.length === 1 && REDIRECT.exec(segment)?.[0];
    if (operator) {
      charge(reading, kept.length);
      const descriptor = target ? '' : DESCRIPTOR_BEFORE_REDIRECT.exec(kept.slice(-LONGEST_DESCRIPTOR))?.[0] ?? '';
      kept = `${kept.slice(0, kept.length - descriptor.length)} `;
      target = 'awaited';
      end = i + operator.length;
    } else if (!target) kept += unit;
    else if (!/^\s$/.test(unit)) target = 'started';
    else if (target === 'started') { target = null; kept += unit; }
  }
  return kept;
}

const BLOCK_ENDS = new Set(['fi', 'done', 'esac']);
const CASE_WORD = String.raw`(?:[^\s()'"\\]|\\.|'[^']*'|"[^"]*"|\$\([^\s()]*\))+`;
const CASE_OPENING = new RegExp(String.raw`^case\s+${CASE_WORD}\s+in(?:\s+|$)`);
const CASE_PATTERN = new RegExp(String.raw`^\(?${CASE_WORD}\s*\)`);
const LINE_CONTINUED = { powershell: /`\r?\n/g, cmd: /\^\r?\n/g };
const BLOCK_COMMENT = /<#(?:(?!<#|#>)[^])*#>/g;
const POWERSHELL_ASSIGNMENT = /^(?:\$[\w:.]+(?:\[[^\]]*\])?|[\w-]+|'[^']*'|"[^"]*")\s*[-+*/%]?=\s*/;
const POWERSHELL_VALUE = /^(?:[$"'@[\]()}]|\.(?![\s\\/])|\d[\d.]*(?:[\s,]|$))/;
const APPENDED_OR_INDEXED = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/;
const LONGEST_SCRIPT = 100000;

function oneLinePerCommand(script, dialect) {
  const text = dialect === 'powershell' ? script.replace(BLOCK_COMMENT, ' ').replace(/,\s+/g, ',') : script;
  return LINE_CONTINUED[dialect] ? text.replace(LINE_CONTINUED[dialect], ' ') : text;
}

function commandIn(segment, dialect) {
  if (dialect !== 'powershell') return segment.replace(CASE_OPENING, '').replace(CASE_PATTERN, '').trim().replace(APPENDED_OR_INDEXED, '$1=');
  const command = segment.replace(POWERSHELL_ASSIGNMENT, '');
  return POWERSHELL_VALUE.test(command) ? '' : command;
}

// The commands of a script with only the words they run with: no redirects, case openings and patterns, words that close a block, or
// what a substitution in them runs, which is listed by itself. What PowerShell only computes or stores is no command.
// env holds the assignments; a segment that only assigns has an empty cmd. It throws a RangeError when the script costs more than the budget.
export function scriptCommands(script, dialect = 'posix', budget = null) {
  const reading = { ...READINGS.exact, powershellComments: true, outline: true, budget };
  if (budget && script.length > LONGEST_SCRIPT) stopReading();
  return commandsIn(oneLinePerCommand(script, dialect), 0, dialect, '', { n: 0 }, false, reading).flatMap(({ text }) => {
    const bare = commandIn(withoutRedirects(text, dialect, reading).trim(), dialect);
    const { parsed, env } = withoutPrefixes(words(bare, dialect, reading));
    const program = parsed[0]?.text ?? '';
    const cmd = programName(program);
    return BLOCK_ENDS.has(cmd) || !(program || Object.keys(env).length) ? [] : [{ cmd, program, args: parsed.slice(1).map(w => w.text), env }];
  });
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
