// Reads a command line once, as bash, into its simple commands, well enough to recognise git and gh invocations. It evaluates
// nothing: a variable stays text, and a substitution becomes $() in the word around it while its commands are listed on their own.

const DEEPEST_NESTING = 30;
const SHELLS = new Set(['bash', 'sh', 'zsh']);
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time', 'coproc']);
const BLOCK_ENDS = new Set(['fi', 'done', 'esac', '}']);
const NAMES_A_LOOP = new Set(['for', 'select']);
const ENDS_AT_PARENTHESIS = new Set([...KEYWORDS, ...NAMES_A_LOOP, 'in', '[[']);
const flagSet = (valued = '', bare = '') => ({ valued: new Set(valued.split(' ')), bare: new Set(bare.split(' ')) });
const WRAPPER_FLAGS = {
  env: flagSet('-C --chdir -u --unset', '- -i --ignore-environment -0 --null -v --debug'),
  sudo: flagSet('-u --user -g --group -p --prompt -C --close-from -D --chdir -R --chroot -r --role -t --type -T --command-timeout -U --other-user',
    '-A --askpass -B --bell -b --background -E --preserve-env -H --set-home -i --login -K --remove-timestamp -k --reset-timestamp -N --no-update -n --non-interactive -P --preserve-groups -S --stdin -s --shell'),
  time: flagSet('-f --format -o --output', '-p --portability -a --append -v --verbose -q --quiet'),
  exec: flagSet('-a', '-c -l'),
  command: flagSet('', '-p -v -V'),
  builtin: flagSet(),
  nohup: flagSet(),
};

// How many of a wrapper's words are its flags, or the flag that is not known and so hides which command runs.
function wrapperFlags({ valued, bare }, words) {
  let i = 0;
  while (words[i]?.startsWith('-')) {
    const word = words[i++];
    if (word === '--') break;
    const [name] = word.split('=');
    const flags = word.startsWith('--') || word === '-' ? [name] : [...word.slice(1)].map(letter => `-${letter}`);
    const takesValue = flags.findIndex(flag => valued.has(flag));
    if (!(takesValue < 0 ? flags : flags.slice(0, takesValue)).every(flag => bare.has(flag))) return { hidden: word };
    if (takesValue === flags.length - 1 && !word.includes('=')) i++;
  }
  return { count: i };
}

export const ASSIGNMENT = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=(.*)$/s;
export const UNRESOLVED = /[$`]/;
export const quoted = word => `'${word.replaceAll("'", "'\\''")}'`;

export function programName(word) {
  return word.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

const PRINTS_NOTHING = new Set(['', 'exit', 'return', 'umask', 'cd', 'mkdir', 'set', 'test', '[', '[[', ':', 'true', 'false', 'trap', 'fi', '}']);
const PRINTS_ITS_WORDS = new Set(['echo', 'printf', 'which', 'type']);
const FUNCTION_START = /^[\w-]+\(\)$/;
const printsElsewhere = c => c.redirects.some(({ op, target }) => /^1?>/.test(op) && /^(2|\/dev\/(null|stderr))$/.test(target.text));

// Whether all a substitution prints is the name mktemp made, so that what holds it is a temp dir.
function printsTempName(commands) {
  const programs = commands.filter(c => !c.nested && !printsElsewhere(c) && !FUNCTION_START.test(c.cmd))
    .map(({ cmd, args }) => (!PRINTS_ITS_WORDS.has(cmd) && args.some(a => programName(a) === 'mktemp') ? 'mktemp' : cmd));
  return programs.includes('mktemp') && programs.every(cmd => cmd === 'mktemp' || PRINTS_NOTHING.has(cmd));
}

const SKIPPED = /(?:[ \t\r]+|\\\n)*/y;
const REDIRECT = /(?:\d+|\{\w+\})?(?:<<<|<<-?|<>|<&|>>|>&|>\||[<>](?!\()|&>>?)/y;
const OPERATOR = /&&|\|\||\|&|;;&|;;|;&|[;&|)]/y;
const EMPTY_PARENTHESES = /\([ \t\r\n]*\)/y;
const WORD_END = /[ \t\r\n;&|<>)]/;
const ESAC = /esac(?![^ \t\r\n;&|<>()])/y;
const IN = /in(?![^ \t\r\n;&|<>()])/y;
const TIME_OPTIONS = /(?:[ \t]+(?:-p|--)(?![^ \t\r\n;&|<>()]))*/y;
const COPROC_NAME = /[ \t]+(?!(?:if|while|until|for|select|case|time|\[\[|[{!])[ \t\r\n(])[^ \t\r\n;&|<>()]+(?=[ \t]+(?:\(|(?:if|while|until|for|select|case|\[\[|\{)[ \t\r\n(]))/y;
const PLAIN_TEXT = /[^ \t\r\n;&|<>()\\'"$`]+/y;
const NAME_AFTER_DOLLAR = /[\w{(?!#*@$-]/;

// The commands of a line or script, also those in bash -c '...', in the order they are read: a substitution's before the command
// around it. A command's scope is the shell that runs it: /n for a bash -c string, /(n for a subshell. detaches: one of them can
// outlive the line. unreadable: a bracket never closes, or they nest too deeply.
export function readCommands(source) {
  const shared = { detaches: false, unreadable: false, shells: 0 };
  return { commands: readSource(source, shared, '', 0), detaches: shared.detaches, unreadable: shared.unreadable };
}

function readSource(src, shared, scopeOutside, depthOutside) {
  let i = 0;
  let scope = scopeOutside;
  let depth = depthOutside;
  let commands = [];
  let heredocs = [];
  let piped = false;
  let inSubstitution = false;

  const match = pattern => { pattern.lastIndex = i; const text = pattern.exec(src)?.[0] ?? ''; i += text.length; return text; };
  const unreadable = () => { shared.unreadable = true; i = src.length; };

  // Runs a reader of nested text, unless it is nested so deeply that no one wrote it.
  function nested(read) {
    if (depth >= DEEPEST_NESTING) { unreadable(); return; }
    depth++;
    read();
    depth--;
  }

  // A ( ) has a working directory of its own, which its scope shows.
  function subshell(read) {
    const outer = scope;
    scope = `${scope}/(${++shared.shells}`;
    nested(read);
    scope = outer;
  }

  // The commands of a ( ) or backticks inside a word, and the text that stands for them there.
  function substitution(read) {
    const outer = { commands, heredocs, piped, inSubstitution };
    [commands, heredocs, piped, inSubstitution] = [[], [], false, true];
    subshell(read);
    const inner = commands;
    ({ commands, heredocs, piped, inSubstitution } = outer);
    for (const c of inner) commands.push({ ...c, nested: true });
    return printsTempName(inner) ? '(mktemp)' : '()';
  }

  // A backslash in backticks also escapes a backtick, a $ and a backslash, and in double quotes a quote.
  function backticks(inDoubleQuotes) {
    const from = ++i;
    while (i < src.length && src[i] !== '`') i += src[i] === '\\' ? 2 : 1;
    if (i >= src.length) unreadable();
    const inner = src.slice(from, i++).replace(inDoubleQuotes ? /\\([\\$`"])/g : /\\([\\$`])/g, '$1');
    return substitution(() => { commands = readSource(inner, shared, scope, depth); });
  }

  // Text in which only quotes and expansions count, up to the character that closes it, past each pair the opener starts in it.
  function data(word, closer, opener) {
    for (let open = 1; i < src.length;) {
      if (src[i] === closer) { i++; if (!--open) return; }
      else if (src[i] === opener) { i++; open++; }
      else if (src[i] === '\\') i += 2;
      else if (src[i] === "'") singleQuoted({ text: '' });
      else if (src[i] === '"') doubleQuoted(word);
      else if (src[i] === '$' || src[i] === '`') expansion(word);
      else i++;
    }
    unreadable();
  }

  function verbatim(word, read) {
    const { text } = word;
    const from = i;
    nested(read);
    word.text = text + src.slice(from, i);
  }

  // Where the (( here closes with )), or -1 when it is a ( in a (.
  function arithmeticEnd() {
    if (!src.startsWith('((', i)) return -1;
    let open = 0;
    for (let at = i, quote = null; at < src.length; at++) {
      const ch = src[at];
      if (ch === '\\' && quote !== "'") at++;
      else if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') open++;
      else if (ch === ')' && --open === 1) return src[at + 1] === ')' ? at + 1 : -1;
    }
    return -1;
  }

  function parenthesised(word) {
    const end = arithmeticEnd();
    if (end > 0) verbatim(word, () => { while (i < end) data(word, ')'); i = end + 1; });
    else { i++; word.text += substitution(() => list(')')); }
  }

  function expansion(word, inDoubleQuotes = false) {
    if (src[i] === '`') { word.text += `$${backticks(inDoubleQuotes)}`; word.expands = true; return; }
    const next = src[i + 1] ?? '';
    i++;
    if (next === "'" && !inDoubleQuotes) { ansiCQuoted(word); return; }
    if (next === '"' && !inDoubleQuotes) return;
    word.text += '$';
    word.expands ||= NAME_AFTER_DOLLAR.test(next);
    if (next === '$') { word.text += '$'; i++; }
    if (next === '(') parenthesised(word);
    if (next === '{') verbatim(word, () => { i++; data(word, '}'); });
  }

  function singleQuoted(word) {
    const close = src.indexOf("'", i + 1);
    const end = close < 0 ? src.length : close;
    word.text += src.slice(i + 1, end);
    i = end + 1;
    if (close < 0) unreadable();
  }

  // $'...' keeps its escapes undecoded; one before a quote only does not end it.
  function ansiCQuoted(word) {
    for (i++; i < src.length && src[i] !== "'"; i++) word.text += src[i] === '\\' ? src[i] + (src[++i] ?? '') : src[i];
    if (i >= src.length) unreadable(); else i++;
  }

  function doubleQuoted(word) {
    for (i++; i < src.length && src[i] !== '"';) {
      if (src[i] === '\\') { word.text += /["\\$`]/.test(src[i + 1] ?? '') ? src[i + 1] : src[i + 1] === '\n' ? '' : src.slice(i, i + 2); i += 2; }
      else if (src[i] === '$' || src[i] === '`') expansion(word, true);
      else word.text += src[i++];
    }
    if (i >= src.length) unreadable(); else i++;
  }

  // The words of x=( ), also over several lines.
  function array(word) {
    const words = [];
    for (i++, skipLines(); i < src.length && src[i] !== ')'; skipLines()) {
      if (/^([;&|]|[<>](?!\())/.test(src.slice(i, i + 2))) i++; else words.push(readWord().text);
    }
    if (i >= src.length) unreadable(); else i++;
    word.text += `(${words.join(' ')})`;
  }

  // startsCommand: a ( ends a reserved word there. inTest: the word is in [[ ]], where a ( ) in it is a pattern. isRegex: it comes after =~, where a | is part of it too.
  function readWord({ startsCommand = false, inTest = false, isRegex = false } = {}) {
    const word = { text: '', expands: false };
    const from = i;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\') { word.text += src[i + 1] === '\n' ? '' : src[i + 1] ?? ch; i += 2; }
      else if (ch === "'") singleQuoted(word);
      else if (ch === '"') doubleQuoted(word);
      else if (ch === '$' || ch === '`') expansion(word);
      else if (ch === '(') {
        if (startsCommand && ENDS_AT_PARENTHESIS.has(src.slice(from, i))) break;
        if (ASSIGNMENT.exec(word.text)?.[2] === '') nested(() => array(word));
        else if (inTest || (/[?*+@]$/.test(word.text) && !/^\(\s*\)/.test(src.slice(i, i + 20)))) verbatim(word, () => { i++; data(word, ')', '('); });
        else if (match(EMPTY_PARENTHESES)) { word.text += '()'; word.startsFunction = true; break; }
        else parenthesised(word);
      } else if (/[<>]/.test(ch) && src[i + 1] === '(') { word.text += ch; i++; parenthesised(word); }
      else if (isRegex && ch === '|') { word.text += ch; i++; }
      else if (WORD_END.test(ch)) break;
      else word.text += match(PLAIN_TEXT);
    }
    word.source = src.slice(from, i);
    return word;
  }

  function comment() {
    const end = src.indexOf('\n', i);
    i = end < 0 ? src.length : end;
  }

  // A line break, and the texts of the heredocs that start after it. Bash also ends one inside $( ) where its end word stands before a ).
  function newline() {
    i++;
    for (const { stripsTabs, endWord } of heredocs) {
      while (i < src.length) {
        const end = src.indexOf('\n', i);
        const raw = src.slice(i, end < 0 ? src.length : end);
        const text = stripsTabs ? raw.replace(/^\t+/, '') : raw;
        if (inSubstitution && text.startsWith(`${endWord})`)) { i += raw.length - text.length + endWord.length; break; }
        i = end < 0 ? src.length : end + 1;
        if (text.replace(/\r$/, '') === endWord) break;
      }
    }
    heredocs = [];
  }

  function skipLines() {
    while (match(SKIPPED) || src[i] === '\n' || src[i] === '#') { if (src[i] === '\n') newline(); else if (src[i] === '#') comment(); }
  }

  function redirect(command) {
    const op = match(REDIRECT);
    match(SKIPPED);
    const target = readWord();
    if (/(^|[^<])<<-?$/.test(op)) heredocs.push({ stripsTabs: op.endsWith('-'), endWord: target.text });
    command.redirects.push({ op, target });
  }

  function testExpression(command) {
    for (skipLines(); i < src.length; skipLines()) {
      if (/^\]\](?![^ \t\r\n;&|<>()])/.test(src.slice(i, i + 3))) { i += 2; return; }
      if (/[()<>;&|]/.test(src[i])) { i++; continue; }
      command.words.push(readWord({ inTest: true }));
      if (command.words.at(-1).source === '=~') { match(SKIPPED); command.words.push(readWord({ inTest: true, isRegex: true })); }
    }
    unreadable();
  }

  function caseBranches() {
    skipLines();
    readWord();
    skipLines();
    if (readWord({ startsCommand: true }).text !== 'in') return;
    for (skipLines(); i < src.length && !match(ESAC); skipLines()) {
      if (src[i] === '(') i++;
      while (i < src.length && src[i] !== ')') { if (WORD_END.test(src[i])) i++; else readWord(); }
      i++;
      if (list('esac')) return;
    }
  }

  // The variable of a for or select, or the (( )) of a for. True when a list of words follows it, else a do or { can stand there at once.
  function loopHead(command) {
    match(SKIPPED);
    command.words.push(readWord());
    match(SKIPPED);
    const at = i;
    const hasWords = Boolean(match(IN));
    i = at;
    return hasWords;
  }

  // One simple command, or the start of a compound one: what follows is then read as the next command. So is what follows a (( )), a
  // [[ ]] or the end of a block, since bash needs no separator between it and a then, do or {. True when an esac ended it.
  function readCommand(closer) {
    const command = { words: [], redirects: [], piped };
    let startsCommand = true;
    piped = false;
    for (;;) {
      match(SKIPPED);
      const ch = src[i];
      if (ch === '#') { comment(); break; }
      const at = i;
      if (match(REDIRECT)) { i = at; redirect(command); continue; }
      if (i >= src.length || ch === '\n' || /[;&|)]/.test(ch)) break;
      if (ch === '(' && startsCommand && arithmeticEnd() < 0) { i++; piped = command.piped; subshell(() => list(')')); command.words = []; continue; }
      const word = readWord({ startsCommand });
      if (startsCommand && word.source === 'esac' && closer === 'esac') { emit(command); return true; }
      if (startsCommand && word.source === 'case') { nested(caseBranches); command.words = []; continue; }
      if (startsCommand && word.source === 'coproc') { shared.detaches = true; match(COPROC_NAME); }
      if (startsCommand && word.source === 'time') match(TIME_OPTIONS);
      command.words.push(word);
      if (word.startsFunction) break;
      if (startsCommand && word.source === 'function') { match(SKIPPED); command.words.push(readWord()); match(SKIPPED); match(EMPTY_PARENTHESES); break; }
      if (startsCommand && word.source === '[[') { testExpression(command); break; }
      if (startsCommand && (word.source.startsWith('((') || BLOCK_ENDS.has(word.source))) break;
      if (startsCommand && NAMES_A_LOOP.has(word.source) && !loopHead(command)) break;
      startsCommand &&= KEYWORDS.has(word.text);
    }
    emit(command);
    return false;
  }

  // Commands up to a ')', the end of a case branch ('esac') or the end of the text. True when an esac ended them.
  function list(closer) {
    while (i < src.length) {
      const ch = src[i];
      if (match(SKIPPED)) continue;
      if (ch === '\n') { newline(); continue; }
      if (ch === '#') { comment(); continue; }
      if (closer === ')' && ch === ')') { i++; return false; }
      const operator = src.startsWith('&>', i) ? '' : match(OPERATOR);
      if (closer === 'esac' && /^;[;&]/.test(operator)) return false;
      if (operator === '&') shared.detaches = true;
      if (operator) piped = operator === '|' || operator === '|&';
      else if (readCommand(closer)) return true;
    }
    if (closer === ')') unreadable();
    return false;
  }

  function emit({ words, redirects, piped: isPiped }) {
    const texts = words.map(w => w.text);
    const env = {};
    let at = 0;
    let hidden;
    while (at < texts.length) {
      const [, name, value] = ASSIGNMENT.exec(texts[at]) ?? [];
      const wrapper = programName(texts[at]);
      if (name) env[name] = value;
      else if (Object.hasOwn(WRAPPER_FLAGS, wrapper)) {
        const flags = wrapperFlags(WRAPPER_FLAGS[wrapper], texts.slice(at + 1));
        hidden = flags.hidden;
        if (hidden) break;
        at += flags.count;
      } else if (!KEYWORDS.has(wrapper)) break;
      at++;
    }
    const [program, ...args] = texts.slice(at);
    if (program === undefined && !redirects.length && !Object.keys(env).length) return;
    const expands = new Set(words.slice(at + 1).flatMap((w, n) => (w.expands ? [n] : [])));
    const source = words.slice(at + 1).map(w => w.source).join(' ');
    const command = { cmd: programName(program ?? ''), program: program ?? '', args, expands, redirects, env, prefix: texts.slice(0, at), source, piped: isPiped, scope, hidden };
    const script = SHELLS.has(command.cmd) ? inlineScript(args) : undefined;
    if (script === undefined) { commands.push(command); return; }
    if (redirects.length) commands.push({ ...command, cmd: '', program: '', args: [] });
    nested(() => { for (const c of readSource(script, shared, `${scope}/${++shared.shells}`, depth)) commands.push(c); });
  }

  list(null);
  return commands;
}

// The string bash -c runs: its first word after the options.
function inlineScript(args) {
  let runsString = false;
  let i = 0;
  while (/^[-+]./.test(args[i] ?? '')) {
    const option = args[i++];
    if (option === '--') break;
    runsString ||= /^-\w*c/.test(option);
    if (/^([-+]\w*[oO]|--rcfile|--init-file)$/.test(option)) i++;
  }
  return runsString ? args[i] : undefined;
}

// The commands of a bash, sh or zsh script, without the words that close a block. One that only assigns has an empty cmd and its
// names in env. Throws a RangeError when it cannot read the script.
export function scriptCommands(script) {
  const { commands, unreadable } = readCommands(script);
  if (unreadable) throw new RangeError('a bracket never closes or is nested too deeply');
  return commands.filter(c => !BLOCK_ENDS.has(c.cmd));
}

const ABSOLUTE = /^([a-z]:)?[\\/]/i;
const GIT_VALUED = new Set(['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace']);

// git global options come before the subcommand: git -C dir -c k=v push ... Each -C is relative to the one before; an empty one is
// ignored. expands: the places of the args in which the shell fills something in.
export function parseGit(args, expands = new Set()) {
  let dir = null;
  let dirKnown = true;
  let i = 0;
  while (args[i]?.startsWith('-')) {
    const value = args[i + 1];
    if (args[i] === '-C' && value) {
      const absolute = dir === null || ABSOLUTE.test(value);
      dirKnown = !expands.has(i + 1) && (absolute || dirKnown);
      dir = absolute ? value : `${dir}/${value}`;
    }
    i += GIT_VALUED.has(args[i]) ? 2 : 1;
  }
  return { dir, dirKnown, sub: args[i] ?? '', rest: args.slice(i + 1) };
}
