// Splits a shell command line (bash, sh or PowerShell) into simple commands, well enough to
// recognise git and gh invocations. It evaluates nothing: variables and substitutions stay text.

// Whether a closed ${...} is one word, and whether $'...' takes backslash escapes; a POSIX sh may lack the latter.
// exact also decodes $'...' and the backslashes in backticks, and starts a # comment only where bash does. It is a reading
// of its own because the guard checks every reading: what the others refuse stays refused.
export const READINGS = Object.freeze({
  plain: Object.freeze({ parameters: false, ansiC: false, exact: false }),
  posix: Object.freeze({ parameters: true, ansiC: false, exact: false }),
  bash: Object.freeze({ parameters: true, ansiC: true, exact: false }),
  exact: Object.freeze({ parameters: true, ansiC: true, exact: true }),
});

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

// What runs between an opening ( or backtick and its closer. An arithmetic (( )) keeps its parentheses, so it is still read as one.
function substitutedText(line, open, close, dialect, reading, closes, where = 'unquoted') {
  const inner = line.slice(open + 1, close);
  if (!readsExactly(dialect, reading)) return inner;
  if (line[open] === '`') return inner.replace(ESCAPED_IN_BACKTICKS[where], '$1');
  return arithmeticClose(line, open, closes) === close ? line.slice(open, close + 1) : inner;
}

function closingParen(line, open, dialect = 'posix', closes = new Map(), reading = READINGS.bash) {
  if (!closes.has(open)) closes.set(open, (readsExactly(dialect, reading) ? exactClosingParen : scanToClosingParen)(line, open, dialect, closes, reading));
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
    const here = hereString(line, i);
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

// Only an esac proves that a word case is the command: in the text of a heredoc it is prose, and then the scan ignores it.
function exactClosingParen(line, open, dialect, closes, reading) {
  const close = scanExactlyToClosingParen(line, open, dialect, closes, reading, true);
  return close > 0 ? close : scanExactlyToClosingParen(line, open, dialect, closes, reading, false);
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
      i = heredocTexts(line, i, heredocs)?.end ?? i;
      heredocs = [];
      wordStart = true;
      continue;
    }
    const whole = ch === '`' ? closingBacktick(line, i)
      : ch === '{' && opensParameter(line, i, dialect, reading) ? closingBrace(line, i, reading, closes)
        : ch === '(' ? arithmeticClose(line, i, closes) : -1;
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
function arithmeticClose(line, open, closes) {
  if (line[open + 1] !== '(') return -1;
  const key = `arithmetic ${open}`;
  if (!closes.has(key)) closes.set(key, scanToArithmeticClose(line, open));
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

const EXACT_HEREDOC = /<<(?<tabs>-?)[ \t]*(?<word>(?:'[^'\n]*'|"[^"\\$`\n]*"|\\[^\n]|[^\s;|&()<>'"\\`])+)/y;

// The heredoc whose << starts here: its text runs no command, unless a shell receives it or, with an unquoted word, in a substitution.
function heredocAt(line, i) {
  if (!line.startsWith('<<', i) || line[i + 2] === '<' || line[i - 1] === '<') return null;
  EXACT_HEREDOC.lastIndex = i;
  const m = EXACT_HEREDOC.exec(line);
  if (!m) return null;
  const { tabs, word } = m.groups;
  return { tabs: tabs === '-', literal: /['"\\]/.test(word), word: word.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, '$1$2$3'), end: EXACT_HEREDOC.lastIndex };
}

// Where the texts of these heredocs stand after the newline that starts them; null when a terminator line is missing.
function heredocTexts(line, newline, heredocs) {
  const texts = [];
  let from = newline + 1;
  for (const heredoc of heredocs) {
    const { tabs, word } = heredoc;
    const terminator = new RegExp(`^${tabs ? '\\t*' : ''}${word.replace(/[^\w\s]/g, '\\$&')}$`, 'mg');
    terminator.lastIndex = from;
    const found = terminator.exec(line);
    if (!found) return null;
    texts.push({ ...heredoc, text: line.slice(from, found.index) });
    from = found.index + found[0].length + 1;
  }
  return { texts, end: from - 1 };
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

const segmentsOf = (line, dialect, reading) => partsOf(line, dialect, reading).filter(part => part.heredoc === undefined);

const SUBSTITUTED = '$_';

// What bash makes of the text of a heredoc with an unquoted word: the parts its substitutions run, and the text the command receives.
function expandedHeredoc(text, dialect, reading) {
  const parts = [];
  const closes = new Map();
  let received = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { received += text.slice(i, i + 2).replace(ESCAPED_IN_BACKTICKS.unquoted, '$1'); i++; continue; }
    const sub = quotedSubstitution(text, i, dialect, closes, reading);
    if (!sub) { received += text[i]; continue; }
    parts.push(...partsOf(substitutedText(text, sub.open, sub.close, dialect, reading, closes), dialect, reading));
    received += SUBSTITUTED;
    i = sub.close;
  }
  return { parts, received };
}

const STDIN = -1;
const STDIN_FILE = /^(-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;
const OPTION = /^[-+]./;
const SHELL_OPTION_WITH_VALUE = /^([-+][a-zA-Z]*[oO]|--(rcfile|init-file))$/;
const POWERSHELL_COMMAND = /^(-c|-command|\/c|\/k)$/i;
const POWERSHELL_FILE = /^-(f|file)$/i;
const isProcessSubstitution = word => Boolean(word?.unquoted.startsWith('<('));

function firstOperand(args, valued = '', from = 0) {
  const takesNext = valued.split(' ');
  let i = from;
  while (i < args.length && OPTION.test(args[i].text)) {
    if (args[i].text === '--') return i + 1;
    i += takesNext.includes(args[i].text) ? 2 : 1;
  }
  return i;
}

const worstOf = fates => ['runs', 'passes on'].find(f => fates.includes(f)) ?? 'kept';

const OPENS_HEREDOC = /(^|[^<])<<(?!<)/;

// What a script does with its input. One that holds heredocs of its own is not followed: each level would double the work.
function stdinOfScript(script) {
  if (OPENS_HEREDOC.test(script)) return 'kept';
  const root = newStage();
  partsOf(script, 'posix', READINGS.exact, root);
  return fateOfInput(root);
}

const scriptOf = args => args.map(w => w.text).join(' ');

function inShell(args, at) {
  let i = 0;
  let commandOption = false;
  let stdinOption = false;
  for (; i < args.length && OPTION.test(args[i].text); i++) {
    const { text } = args[i];
    if (text === '--') { i++; break; }
    commandOption ||= /^-[a-zA-Z]*c/.test(text);
    stdinOption ||= /^-[a-zA-Z]*s/.test(text);
    if (SHELL_OPTION_WITH_VALUE.test(text)) i++;
  }
  if (commandOption) return at === i ? 'runs' : at === STDIN ? stdinOfScript(args[i]?.text ?? '') : 'kept';
  if (at === STDIN) return stdinOption || i >= args.length || STDIN_FILE.test(args[i].text) ? 'runs' : 'kept';
  return at === i && isProcessSubstitution(args[i]) ? 'runs' : 'kept';
}

function inPowerShell(args, at) {
  const option = args.findIndex(w => POWERSHELL_COMMAND.test(w.text));
  if (at !== STDIN) return option >= 0 && at > option ? 'runs' : 'kept';
  if (option >= 0) return args[option + 1]?.text === '-' ? 'runs' : 'kept';
  const onlyOptions = args.every((w, i) => !POWERSHELL_FILE.test(w.text) && (OPTION.test(w.text) || OPTION.test(args[i - 1]?.text ?? '')));
  return onlyOptions ? 'runs' : 'kept';
}

const inEval = (args, at) => (at === STDIN ? stdinOfScript(scriptOf(args)) : 'runs');

const inSource = (args, at) => ((at === STDIN ? STDIN_FILE.test(args[0]?.text) : at === 0 && isProcessSubstitution(args[0])) ? 'runs' : 'kept');

const inEcho = (_args, at) => (at === STDIN ? 'kept' : 'passes on');
const inFilter = (args, at) => (at === STDIN || isProcessSubstitution(args[at]) ? 'passes on' : 'kept');

const SSH_OPTIONS = '-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w';
function inSsh(args, at) {
  const command = firstOperand(args, SSH_OPTIONS) + 1;
  if (at !== STDIN) return at >= command ? 'runs' : 'kept';
  return args.length > command ? stdinOfScript(scriptOf(args.slice(command))) : 'runs';
}

function inSu(args, at) {
  const script = args.findIndex(w => /^(-c|--command)$/.test(w.text)) + 1;
  if (at !== STDIN) return script && at === script ? 'runs' : 'kept';
  if (script) return stdinOfScript(args[script]?.text ?? '');
  return args.filter(w => !w.text.startsWith('-')).length > 1 ? 'kept' : 'runs';
}

// A program that starts the one after its own options and operands.
const starts = startOf => (args, at) => {
  const start = startOf(args);
  if (start < 0 || (at !== STDIN && at < start)) return 'kept';
  return fateInCommand(args.slice(start), at === STDIN ? STDIN : at - start);
};
const after = (valued, operands = 0) => starts(args => firstOperand(args, valued) + operands);

// xargs and parallel make arguments of their input: in place of {}, or after the last argument.
const argumentsFromStdin = (valued, whenAlone) => (args, at) => {
  const start = firstOperand(args, valued);
  if (at !== STDIN) return at < start ? 'kept' : fateInCommand(args.slice(start), at - start);
  const command = args.slice(start);
  if (!command.length) return whenAlone;
  const option = args.slice(0, start).findIndex(w => /^-I/.test(w.text));
  const slot = option < 0 ? '{}' : args[option].text.slice(2) || args[option + 1].text;
  const slots = command.flatMap((w, i) => (w.text.includes(slot) ? [i] : []));
  return worstOf((slots.length ? slots : [command.length]).map(i => fateInCommand(command, i)));
};

const DOCKER_OPTIONS = '-H --host -c --context --config -l --log-level';
const COMPOSE_OPTIONS = '-f --file -p --project-name --profile --env-file --project-directory';
const CONTAINER_OPTIONS = '-e --env --env-file -u --user -w --workdir -v --volume --name --network --net -p --publish --entrypoint --mount -l --label -h --hostname --platform --pull -m --memory --cpus --add-host --index --detach-keys --tmpfs --gpus --shm-size --security-opt --cap-add --cap-drop --device --restart --ulimit --volumes-from --log-driver --log-opt --ip --dns';
function containerCommand(args) {
  let i = firstOperand(args, DOCKER_OPTIONS);
  if (args[i]?.text === 'compose') i = firstOperand(args, COMPOSE_OPTIONS, i + 1);
  if (args[i]?.text === 'container') i++;
  return ['exec', 'run'].includes(args[i]?.text) ? firstOperand(args, CONTAINER_OPTIONS, i + 1) + 1 : -1;
}

// The first word after the image may be an argument of the image's own program, so text there is not known to run.
const inContainer = (args, at) => (at === containerCommand(args) ? 'kept' : starts(containerCommand)(args, at));

const all = (names, reads) => names.split(' ').map(name => [name, reads]);
// What each program does with text in its argument at, or in its input: runs it or passes it on. Any other program, such as gh, keeps it.
const RECEIVERS = new Map([
  ...all('bash sh zsh dash ksh ash', inShell),
  ...all('pwsh powershell cmd', inPowerShell),
  ...all('eval', inEval),
  ...all('source .', inSource),
  ...all('ssh', inSsh),
  ...all('su', inSu),
  ...all('echo printf', inEcho),
  ...all('cat tee sed awk tr grep head tail sort uniq cut tac envsubst', inFilter),
  ...all('xargs', argumentsFromStdin('-I -n -P -L -s -d -a -E --max-args --max-procs --max-lines --delimiter --arg-file', 'passes on')),
  ...all('parallel', argumentsFromStdin('-I -j --jobs -n -N --delay --timeout --joblog', 'runs')),
  ...all('timeout', after('-k --kill-after -s --signal', 1)),
  ...all('nice', after('-n --adjustment')),
  ...all('ionice', after('-c --class -n --classdata')),
  ...all('stdbuf', after('-i --input -o --output -e --error')),
  ...all('setsid busybox', after('')),
  ...all('flock', after('-w --timeout -E --conflict-exit-code', 1)),
  ...all('doas', after('-u -C')),
  ...all('chroot', after('', 1)),
  ...all('wsl', after('-d --distribution -u --user --cd')),
  ...all('docker podman', inContainer),
  ...all('kubectl', starts(args => args.findIndex(w => w.text === '--') + 1 || -1)),
]);

const REDIRECT = /^(?<program>(?!\d+[<>]|&>)[^<>($`]+|)(?<operator>(\d*[<>](?!\()|&>).*)$/s;

// The words of a command without its redirects, whether it has input of its own, and where its word at went: to an index,
// to STDIN, or to null for an output file.
function withoutRedirects(commandWords, at) {
  const command = [];
  let moved = at;
  let hasInput = false;
  for (let i = 0; i < commandWords.length; i++) {
    const word = commandWords[i];
    const { program, operator } = REDIRECT.exec(word.unquoted)?.groups ?? { program: word.unquoted };
    if (i === at) moved = command.length;
    if (operator === undefined) { command.push(word); continue; }
    if (program) command.push({ text: word.text.slice(0, program.length), unquoted: program });
    const file = BARE_REDIRECT.test(operator) || operator === '<<-' ? i + 1 : i;
    const isInput = /^0?</.test(operator);
    hasInput ||= isInput;
    if (at === i || at === file) moved = isInput ? STDIN : null;
    i = file;
  }
  return { command, hasInput, at: moved };
}

// What a command does with text in its word at, or in its input.
function fateInCommand(commandWords, at) {
  const { parsed } = withoutPrefixes(commandWords);
  const [program, ...args] = parsed;
  const word = at === STDIN ? STDIN : at - (commandWords.length - parsed.length);
  if (!program || (at !== STDIN && word < 0)) return 'kept';
  if (word === 0) return 'runs';
  return RECEIVERS.get(programName(program.text))?.(args, at === STDIN ? STDIN : word - 1) ?? 'kept';
}

// One stage of a pipe: a command, or a group or loop whose inner stages have it as parent. Its output goes to the stage next,
// and to the commands sinks of its >( ).
const newStage = (parent = null) => ({ parent, next: null, piped: false, commands: [], inner: [], sinks: [], compound: false });

const exactWords = text => words(text, 'posix', READINGS.exact);
const stagesIn = stage => [stage, ...stage.inner.flatMap(stagesIn)];

function namesReadBy(commandWords) {
  const [program, ...args] = withoutPrefixes(commandWords).parsed.map(w => w.text);
  if (program !== 'read') return [];
  const names = args.filter(a => /^\w+$/.test(a));
  return names.length ? names : ['REPLY'];
}

// What happens to the input that read puts in a variable, as in while read -r line; do eval "$line"; done.
function fatesOfReadInput(stage) {
  const commands = stagesIn(stage).flatMap(s => s.commands.map(text => ({ stage: s, ...withoutRedirects(exactWords(text), STDIN) })));
  const names = commands.flatMap(c => (c.hasInput ? [] : namesReadBy(c.command)));
  if (!names.length) return [];
  const reads = new RegExp(`\\$\\{?(${names.join('|')})\\b`);
  return commands.flatMap(c => c.command.flatMap((w, i) => (reads.test(w.text) ? [followed(fateInCommand(c.command, i), c.stage, stage)] : [])));
}

// What a stage does with its input: its own commands and the first stage of each pipe in it get it, unless they have input of their own.
function fateOfInput(stage, inherited = true) {
  const known = inherited ? 'inheritedFate' : 'ownFate';
  stage[known] ??= worstOf([
    ...stage.commands.map(text => {
      const { command, hasInput } = withoutRedirects(exactWords(text), STDIN);
      return inherited && hasInput ? 'kept' : fateInCommand(command, STDIN);
    }),
    ...stage.inner.filter(s => !s.piped).map(s => followed(fateOfInput(s), s, stage)),
    ...fatesOfReadInput(stage),
  ]);
  return stage[known];
}

const followed = (fate, stage, limit) => (fate === 'passes on' ? fateOfOutput(stage, limit) : fate);

const sinksRun = stage => stage.sinks.some(text => fateInCommand(withoutRedirects(exactWords(text), STDIN).command, STDIN) === 'runs');

// Where the output of a stage ends up; 'passes on' when it becomes the output of the stage limit around it.
function fateOfOutput(stage, limit) {
  if (sinksRun(stage)) return 'runs';
  if (stage === limit) return 'passes on';
  if (stage.next) return followed(fateOfInput(stage.next), stage.next, limit);
  return stage.parent ? fateOfOutput(stage.parent, limit) : 'leaves';
}

// Where heredoc text ends up that is input of a stage, or stands in one of its commands after the text before: a shell runs it,
// a program such as gh keeps it, or it leaves as output of the whole line.
function fateOfText({ stage, command, before }) {
  if (command === undefined) return followed(fateOfInput(stage, false), stage);
  const { command: own, at } = withoutRedirects(exactWords(stage.commands[command] ?? ''), exactWords(`${before}x`).length - 1);
  if (at === null) return 'kept';
  return at === STDIN ? fateOfText({ stage }) : followed(fateInCommand(own, at), stage);
}

const COMPOUND_WORD = /(?:(while|until|for|select|if|case)|done|fi|esac)(?![^\s;|&()<>])/y;
const BEFORE_COMPOUND = /^\s*((do|then|else|elif|if|while|until|time|!)\s+)*$/;

// Cut a line into segments at ; && || | & newlines and ( ) { } groups, outside quotes and a closed ${...}; a substitution's commands come first.
// A heredoc whose text leaves as output stays among them as { heredoc, receiver }, for the caller that knows what receives it.
function partsOf(line, dialect, reading, root = newStage()) {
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
  let stage = root;
  const enter = parent => { stage = newStage(parent); parent.inner.push(stage); };
  enter(root);
  const nextStage = () => { if (stage.commands.length || stage.inner.length) enter(stage.parent); };
  const give = (parts, receiver) => segments.push(...parts.map(p => (p.heredoc === undefined ? p : { ...p, receiver })));
  const addSubstitution = (open, close, where) => {
    const parts = partsOf(substitutedText(line, open, close, dialect, reading, closes, where), dialect, reading);
    if (line[open - 1] === '>' && line[open] === '(') stage.sinks.push(...parts.flatMap(p => p.text ?? []));
    give(parts, { stage, command: stage.commands.length, before: cur });
  };
  const emit = () => {
    const text = cur.trim();
    cur = '';
    wordStart = true;
    inGh = false;
    if (!text) return undefined;
    const segment = { text, pipedFrom };
    pipedFrom = undefined;
    segments.push(segment);
    stage.commands.push(text);
    return segment;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      const sub = quote === '"' ? quotedSubstitution(line, i, dialect, closes, reading) : null;
      if (sub) {
        addSubstitution(sub.open, sub.close, 'quoted');
        cur += line.slice(i, sub.close + 1);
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
    const here = hereString(line, i);
    const atWordStart = wordStart;
    wordStart = false;
    if (exact && atWordStart) {
      COMPOUND_WORD.lastIndex = i;
      const word = COMPOUND_WORD.exec(line);
      if (word && BEFORE_COMPOUND.test(cur)) {
        if (word[1]) { stage.compound = true; enter(stage); } else if (stage.parent?.compound) stage = stage.parent;
      }
    }
    const heredoc = exact && !groups.some(g => g.arithmetic) ? heredocAt(line, i) : null;
    if (heredoc) { heredocs.push({ ...heredoc, receiver: { stage } }); cur += line.slice(i, heredoc.end); i = heredoc.end - 1; continue; }
    if (ch === '\n' && heredocs.length) {
      const found = heredocTexts(line, i, heredocs);
      emit();
      nextStage();
      for (const { receiver, literal, text } of found?.texts ?? []) {
        const { parts, received } = literal ? { parts: [], received: text } : expandedHeredoc(text, dialect, reading);
        segments.push({ heredoc: received, receiver });
        give(parts, receiver);
      }
      if (!found && heredocs.some(h => !h.literal)) give(expandedHeredoc(line.slice(i + 1), dialect, reading).parts, heredocs[0].receiver);
      i = found?.end ?? i;
      heredocs = [];
      continue;
    }
    if (here) { cur += line.slice(i, here.end); i = here.end - 1; continue; }
    if (escapesUnquoted(ch, dialect) && i + 1 < line.length) { cur += ch + line[++i]; wordStart = line[i] === '\n' && atWordStart; continue; }
    if (startsPosixComment(ch, dialect, atWordStart) && !groups.some(g => g.arithmetic)) { const eol = line.indexOf('\n', i); i = (eol < 0 ? line.length : eol) - 1; continue; }
    if (ch === '"' || ch === "'") { quote = quoteAt(line, i, dialect, reading); cur += ch; continue; }
    if (!exact && ch === '`' && (line[i + 1] === '`' || BRACKETS.has(line[i + 1]))) { cur += ch + line[++i]; continue; }
    const close = ch === '(' && (!opensGroup(cur) || isArgument(cur, dialect, reading)) ? closingParen(line, i, dialect, closes, reading)
      : ch === '`' && dialect === 'posix' ? closingBacktick(line, i) : -1;
    if (close > 0) {
      addSubstitution(i, close, 'unquoted');
      cur += line.slice(i, close + 1);
      wordStart = exact && ch === '(' && !wordContinuesAfter(line, i, close);
      i = close;
      continue;
    }
    const variableName = reading.parameters && ch === '{' && dialect === 'powershell' && opensParameter(line, i, dialect) ? closingPowerShellBrace(line, i) : -1;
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
      groups.push({ closer: CLOSER[ch], splits, parameter, literal: reading.parameters && parameter && closingBrace(line, i, reading, closes) > 0, open: i, arithmetic: exact && ch === '(' && arithmeticClose(line, i, closes) > 0, stage });
      if (!splits) { cur += ch; continue; }
      const intoGroup = !cur.trim() && pipedFrom;
      emit();
      enter(stage);
      pipedFrom = intoGroup ? UNSEEN_PIPE_SOURCE : undefined;
      continue;
    }
    if (ch === groups.at(-1)?.closer) {
      const { splits, open, stage: group } = groups.pop();
      if (splits) { emit(); stage = group; } else cur += ch;
      if (exact) wordStart = ch === ')' && !wordContinuesAfter(line, open, i);
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') { emit(); nextStage(); continue; }
    if (ch === '|') {
      const pipe = line[i + 1] !== '|';
      if (!pipe) i++;
      const source = emit();
      const from = stage;
      enter(stage.parent);
      if (pipe) { from.next = stage; stage.piped = true; }
      pipedFrom = pipe ? source ?? UNSEEN_PIPE_SOURCE : undefined;
      continue;
    }
    if (ch === '&') {
      const prev = line[i - 1];
      if (prev === '>' || line[i + 1] === '>') { cur += ch; continue; } // 2>&1, &>
      if (line[i + 1] === '&') { i++; emit(); nextStage(); continue; }
      if (cur.trim() === '') { cur += ' '; wordStart = true; continue; } // PowerShell call operator
      emit(); nextStage(); continue;
    }
    cur += ch;
    wordStart = /\s/.test(ch) || (exact && ch === ')');
  }
  emit();
  return segments.flatMap(part => {
    const fate = part.heredoc === undefined ? 'leaves' : fateOfText(part.receiver);
    return fate === 'runs' ? segmentsOf(part.heredoc, dialect, reading) : fate === 'kept' ? [] : [part];
  });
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
  const inPrefixAssignment = () => ASSIGNMENT_NAME.test(unquoted) && out.every(w => ASSIGNMENT_NAME.test(w.unquoted));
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
    const here = hereString(segment, i);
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
    const backtick = ch === '`' && dialect === 'posix' ? closingBacktick(segment, i) : -1;
    const brace = ch === '$' && segment[i + 1] === '{' && opensParameter(segment, i + 1, 'posix', reading) && dialect === 'posix' && inPrefixAssignment() ? closingBrace(segment, i + 1, reading) : -1;
    const verbatimEnd = Math.max(backtick, brace);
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
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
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
      if (closesQuote(ch, state.quote)) state.quote = null;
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
  const state = { quote: null, parens: 0 };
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

// The words of a segment from its program on, without the assignments, redirects and wrappers such as env and sudo before it.
function withoutPrefixes(segmentWords) {
  const env = {};
  let parsed = segmentWords;
  let movesDir = false;
  let redirected = false;
  while (parsed.length) {
    const first = parsed[0].text;
    const set = ASSIGNMENT.exec(first);
    if (set) { env[set[1]] = set[2]; parsed = parsed.slice(1); continue; }
    if (LEADING_REDIRECT.test(first)) { redirected = true; parsed = parsed.slice(BARE_REDIRECT.test(first) ? 2 : 1); continue; }
    const wrapper = programName(first);
    if (!PREFIXES.has(wrapper)) break;
    const flags = wrapperFlags(wrapper, parsed.slice(1));
    if (flags.hidden) return { env, redirected, hidden: flags.hidden, parsed, movesDir };
    movesDir ||= flags.movesDir;
    parsed = flags.rest;
  }
  return { env, redirected, hidden: null, parsed, movesDir };
}

// Every simple command in a line, including commands nested in bash -c, pwsh -Command and cmd /c.
export function commandsIn(line, depth = 0, dialect = 'posix', scope = '', shellCount = { n: 0 }, underDirWrapper = false, reading = READINGS.exact) {
  const out = [];
  const commandOf = new Map();
  for (const part of segmentsOf(line, dialect, reading)) {
    const segment = part.text;
    const { env, redirected, hidden, parsed, movesDir: wrapperMovesDir } = withoutPrefixes(words(segment, dialect, reading));
    const movesDir = underDirWrapper || wrapperMovesDir;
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
