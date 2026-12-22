import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseGit, readCommands, scriptCommands } from '../plugins/bstack/scripts/lib/shell.mjs';
import { workCounter } from './work-count.mjs';

const commandsIn = line => readCommands(line).commands;
const asText = c => [c.program, ...c.args].join(' ');
const read = line => commandsIn(line).map(asText);
const gitCalls = line => commandsIn(line).filter(c => c.cmd === 'git').map(c => c.args.join(' '));
const targets = line => commandsIn(line).flatMap(c => c.redirects.map(({ op, target }) => `${op} ${target.text}`));

const READ_AS = {
  'operators outside quotes separate commands': [
    ['a && b || c; d | e', ['a', 'b', 'c', 'd', 'e']],
    ['echo "a; b" && c', ['echo a; b', 'c']],
    ['cmd 2>&1 | tee x', ['cmd', 'tee x']],
    ['echo x >| a.txt | tee b', ['echo x', 'tee b']],
  ],
  'a backslash escapes the next character': [
    ['echo "a\\"; b"; git status', ['echo a"; b', 'git status']],
    ["echo \\'; git push", ["echo '", 'git push']],
    ['echo \\>|git push', ['echo >', 'git push']],
    ['echo \\; git push', ['echo ; git push']],
    ['cargo \\\nbuild', ['cargo build']],
    ['ls a\\ b c\\"d \\$HOME', ['ls a b c"d $HOME']],
  ],
  'a # starts a comment only at the start of a word': [
    ['echo a\\ #; git push', ['echo a #', 'git push']],
    ['echo a\\\n#; git push', ['echo a#', 'git push']],
    ['echo a #; git push\ngit status', ['echo a', 'git status']],
    ['echo a \\\n#; git push\ngit status', ['echo a', 'git status']],
    ['echo $(echo a#b) && git push', ['echo a#b', 'echo $()', 'git push']],
  ],
  'a << in arithmetic or in quotes opens no heredoc, and a <<< is no heredoc': [
    ['echo $((1<<2))\na\n2', ['echo $((1<<2))', 'a', '2']],
    ['echo "\n1 <<X\n"\na\nX', ['echo \n1 <<X\n', 'a', 'X']],
    ['cat <<< "a > b"\nc', ['cat', 'c']],
    ['cat <<A <<B\nx\nA\ny\nB\nc', ['cat', 'c']],
  ],
  'blocks, groups and keywords are read through': [
    ['if a; then b; else c; fi', ['a', 'b', 'c', 'fi']],
    ['while a; do b; done', ['a', 'b', 'done']],
    ['for b in x y; do git push origin "$b"; done', ['for b in x y', 'git push origin $b', 'done']],
    ['(cd x && git push)', ['cd x', 'git push']],
    ['! ( git push )', ['git push']],
    ['{ git push; }', ['git push', '}']],
    ['f() { git push; }', ['f()', 'git push', '}']],
    ['time function f { git push; }', ['function f', 'git push', '}']],
    ['case $1 in a) b;; (c) d;; esac; e', ['b', 'd', 'e']],
    ['[[ a && (b || c) ]] && d', ['[[ a b c', 'd']],
  ],
  'a substitution lists its commands first and is one word of the command around it': [
    ['git push origin $(git branch --show-current)', ['git branch --show-current', 'git push origin $()']],
    ['git push origin `git branch --show-current`', ['git branch --show-current', 'git push origin $()']],
    ['echo "$(echo "$(echo ")"; a)")"', ['echo )', 'a', 'echo $()', 'echo $()']],
    ['echo "a `b` c"', ['b', 'echo a $() c']],
    ['diff <(a) >(b)', ['a', 'b', 'diff <() >()']],
    ["echo '$(a)' '`a`' \"\\$(a)\" \"\\`a\\`\"", ['echo $(a) `a` $(a) `a`']],
  ],
  '#238: a closed ${...} is one word, and a $( ) in it still runs': [
    ['echo ${X:-a;b} ${X:-a|b} ${X:-(c)}; d', ['echo ${X:-a;b} ${X:-a|b} ${X:-(c)}', 'd']],
    ['echo ${X:-a #b}; c', ['echo ${X:-a #b}', 'c']],
    ['echo ${X:-$(a)}', ['a', 'echo ${X:-$(a)}']],
    ['echo ${X:-$(echo a #)\nb)}', ['echo a', 'b', 'echo ${X:-$(echo a #)\nb)}']],
  ],
  'the string of bash -c, sh -c and zsh -c is read as a line': [
    ['bash --norc -c "git status; gh pr list"', ['git status', 'gh pr list']],
    ["sh -c 'a && b'", ['a', 'b']],
    ["bash -euo pipefail -c 'a'", ['a']],
    ["bash -lc 'bash -c \"a\"'", ['a']],
    ['bash s.sh -c "a"', ['bash s.sh -c a']],
  ],
};

for (const [rule, cases] of Object.entries(READ_AS)) {
  test(rule, () => {
    for (const [line, commands] of cases) assert.deepEqual(read(line), commands, line);
  });
}

test('assignments before a command are its env, and its wrappers and keywords are its prefix', () => {
  const [c] = commandsIn('X=1 CARGO_TARGET_DIR=/a\\ b sudo -u ci cargo "build"');
  assert.deepEqual([c.cmd, c.args, c.env, c.prefix, c.source], ['cargo', ['build'], { X: '1', CARGO_TARGET_DIR: '/a b' }, ['X=1', 'CARGO_TARGET_DIR=/a b', 'sudo', '-u', 'ci'], '"build"']);
  assert.equal(commandsIn('sudo --bogus git push')[0].hidden, '--bogus');
});

test('a redirect keeps its operator and target, and leaves the arguments', () => {
  assert.deepEqual(targets('a > b 2>&1 c >> "d e" <f >| g'), ['> b', '2>& 1', '>> d e', '< f', '>| g']);
  assert.deepEqual(targets("echo \\' > a.txt; echo \\> b.txt; echo $'\\'' > c.txt"), ['> a.txt', '> c.txt']);
});

test('git global options are skipped', () => {
  assert.deepEqual(parseGit(['-C', 'x', '-c', 'a=b', 'push', 'origin', 'main']), { dir: 'x', dirKnown: true, sub: 'push', rest: ['origin', 'main'] });
  assert.deepEqual(parseGit(['-C', 'x', '-C', '..', '-C', '/abs', '-C', 'y', '--git-dir', 'g', 'z']), { dir: '/abs/y', dirKnown: true, sub: 'z', rest: [] });
  assert.equal(parseGit(['-C', '', '-C', 'sub', 'push']).dir, 'sub');
});

test('a -C path in which the shell fills something in is unknown, until an absolute one follows', () => {
  const dirKnown = line => { const c = commandsIn(line).find(({ cmd }) => cmd === 'git'); return parseGit(c.args, c.expands).dirKnown; };
  for (const line of ['git -C "C:/dev/repo (1)" push', "git -C 'C:/Program Files (x86)/r' push", 'git -C "/a (1)" -C sub push', "git -C '$X' push", 'git -C $X -C /abs push']) assert.equal(dirKnown(line), true, line);
  for (const line of ['git -C $X push', 'git -C "$(pwd)" push', 'git -C `pwd` push', 'git -C $X -C sub push']) assert.equal(dirKnown(line), false, line);
});

// Characters that JavaScript counts as space and bash as part of a word, in an escaped form so that they can be seen here.
const NO_SPACE_IN_BASH = ['\u00a0', '\u2003', '\u3000', '\ufeff', '\f', '\v'];

test('#764: only a space, a tab and a line break end a word, as in bash', () => {
  for (const space of NO_SPACE_IN_BASH) {
    assert.deepEqual(read(`echo a${space}: b; touch M`), [`echo a${space}: b`, 'touch M'], JSON.stringify(space));
    assert.deepEqual(read(`${space}git push; touch M`), [`${space}git push`, 'touch M'], JSON.stringify(space));
    for (const line of [`echo a${space}; touch M`, `a=(b${space} c); touch M`, `[[ a${space} == b ]]; touch M`, `case a${space} in b${space}) c;; esac; touch M`, `cat <<E${space}\nx\nE${space}\ntouch M`]) {
      assert.ok(showsTouch(line), JSON.stringify(line));
      if (!bashIsMissing) assert.ok(bashRunsTouch(line), `bash: ${JSON.stringify(line)}`);
    }
  }
});

const PATTERNS = ['^(#|$)', '^[[:space:]]*(#|$)', '(a b)', '((a)|(#))#', 'a|b', '(")")', '\\(', '(\\))', '$(echo a)(#)', '^[a-z]+$', "('#')", '(<|>|&|;)', '@(#|a)', '?(a|#)'];

test('#764: a pattern in [[ ]] is one word, whatever it holds, as in bash', () => {
  for (const pattern of PATTERNS) {
    for (const line of [`[[ x =~ ${pattern} ]]; touch M`, ...(/^[@?]\(/.test(pattern) ? [`[[ x == ${pattern} ]]; touch M`] : [])]) {
      const { commands, unreadable } = readCommands(line);
      assert.ok(!unreadable && commands.at(-1).cmd === 'touch', line);
      if (!bashIsMissing) assert.ok(bashRunsTouch(line), `bash: ${line}`);
    }
  }
});

const STARTS_A_COMMAND = [
  'if ((1)) then touch M; fi', 'if ((1))then touch M;fi', 'if [[ a ]] then touch M; fi', 'if { true; } then touch M; fi', 'if(true)then touch M; fi', 'if if true; then true; fi then touch M; fi',
  'if((0))then true; elif((1))then touch M; fi', 'while ((n<3)) do touch M; n=3; done', 'until [[ ! a ]] do touch M; break; done', 'for ((i=0;i<1;i++)) do touch M; done', 'for((i=0;i<1;i++)) { touch M; }',
  'set a; for x do touch M; done', 'set a; for x\ndo touch M; done', 'set a; for x; { touch M; }', 'for x in a; { touch M; }', 'for x\nin a\ndo touch M; done', 'set a; select x do touch M; break; done <<< 1', 'coproc X { touch M; }; wait', 'coproc X (touch M); wait',
  'coproc X while true; do touch M; break; done; wait', 'coproc X if ((1)) then touch M; fi; wait', 'coproc X case a in a) touch M;; esac; wait', 'coproc touch M; wait', 'time -p if ((1)) then touch M; fi', 'time -p -- { touch M; }',
  'case a in(a) touch M;; esac', '!(touch M)', '{(touch M);}', 'f() if ((1)) then touch M; fi; f', 'function f ((1)); touch M', '{ true; } >f && touch M',
];

test('#764: a command that no separator stands before is seen, as in bash', () => {
  for (const line of STARTS_A_COMMAND) {
    if (!bashIsMissing) assert.ok(bashRunsTouch(line), `bash: ${line}`);
    assert.ok(showsTouch(line), line);
  }
  assert.deepEqual(read('echo fi } done then a'), ['echo fi } done then a']);
  assert.deepEqual(read('coproc echo {a,b} for x'), ['echo {a,b} for x']);
});

test('#764: the reader ends on any text, also text bash refuses', () => {
  const parts = [...'()[]{}<>;&|$`\'"\\#=!a \t\n\r', ...NO_SPACE_IN_BASH, 'a=(', '((', '[[ ', ']]', 'case ', ' in ', 'esac', '<<', '<(', '${', 'function ', 'bash -c '];
  let seed = 764;
  const pick = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return parts[Math.floor(seed / 65536) % parts.length]; };
  for (let n = 0; n < 20000; n++) readCommands(Array.from({ length: 1 + n % 12 }, pick).join(''));
  for (const line of ['a=(1 < 2); b', 'a=(1 > 2); b']) assert.equal(read(line).at(-1), 'b', line);
});

test('#477: the work on a run of unclosed brackets stays small, and a command before it is still seen', async () => {
  const { counted, workOf, stop } = await workCounter(new URL('../plugins/bstack/scripts/lib/shell.mjs', import.meta.url).href);
  try {
    for (const unit of ['$((', '$(', '`', '$(cat <<E\n', '$(cat <<E ', '${X:-$(', '"$(', '$(( "${X:-$( ', '((', 'case x in a) ', "bash -c '"]) {
      const once = await workOf(() => counted.readCommands(unit.repeat(500)));
      const twice = await workOf(() => counted.readCommands(unit.repeat(1000)));
      assert.ok(once > 0 && twice < 2.2 * once, `${JSON.stringify(unit)}: ${once} steps, ${twice} for twice the length`);
      assert.equal(read(`git push ; ${unit.repeat(5000)}`)[0], 'git push', unit);
    }
  } finally { stop(); }
});

const BEFORE_A_BRACE = [
  ['echo $${a; touch M; echo }', true],
  ['echo $$${a; touch M; echo }', false],
  ['echo $$$${a; touch M; echo }', true],
  ['echo \\${a; touch M; echo }', true],
  ['echo \\\\${a; touch M; echo }', false],
  ['echo \\\\\\${a; touch M; echo }', true],
  ['echo \\$${a; touch M; echo }', false],
  ['echo $\\${a; touch M; echo }', true],
  ['echo \'$\'{a; touch M; echo }', true],
  ['echo "$"{a; touch M; echo }', true],
  ['echo \'\\\'${a; touch M; echo }', false],
  ['echo $\'\\\'\'${a; touch M; echo }', false],
  ['echo $\'$\'{a; touch M; echo }', true],
  ['echo a$ {a; touch M; echo }', true],
  ['echo a$\n{a; touch M; echo }', true],
  ['X=$${a; touch M; echo } true', true],
  ['X=\\$${a; touch M; echo } true', false],
  ['echo ${X:-$${a; touch M; echo }}', false],
  ['echo ${X:-{a}; touch M; echo }', true],
];

const ANSI_C_QUOTES = [
  ["echo $'\\'' ; touch M #'", true],
  ["echo $'\\\\' ; touch M #'", true],
  ["echo $'\\\\\\'' ; touch M #'", true],
  ["echo $'\\\\'' ; touch M #'", false],
  ["echo $'\\n' ; touch M #'", true],
  ["echo $'\\n'' ; touch M #'", false],
  ["echo $'\\c'; touch M #'", true],
  ["echo $'' ; touch M #'", true],
  ["echo $''' ; touch M #'", false],
  ["echo $'\\' ; touch M #'", false],
  ["echo $'a ; touch M", false],
  ["echo $'\\' ; touch M", false],
  ["echo a$'\\'' ; touch M #'", true],
  ["echo $'a'$'\\'' ; touch M #'", true],
  ["echo $$'\\' ; touch M #'", true],
  ["echo $$$'\\'' ; touch M #'", true],
  ["echo \\$'\\' ; touch M #'", true],
  ["echo \\\\$'\\'' ; touch M #'", true],
  ["echo '$'\\'' ; touch M #'", false],
  ["echo \"$'\\\" ; touch M #\"", false],
  ["echo \"$'\\\\\" ; touch M #\"", true],
  ["echo $(echo $'\\'') ; touch M #'", true],
  ["echo $(echo $'\\'' ; touch M #'\n)", true],
  ["echo \"$(echo $'\\'' ; touch M #'\n)\"", true],
  ["echo `echo $'\\'' ; touch M #'`", true],
  ["echo ${X:-$'\\'} ; touch M #'}", false],
  ["echo ${X:-$'\\'' ; }; touch M #'}", true],
  ["bash -c $'echo \\'a\\' ; touch M'", true],
];

const bashIsMissing = spawnSync('bash', ['-c', 'true']).status !== 0;

function bashRunsTouch(line) {
  const dir = tempFolder('bash-runs-');
  try {
    spawnSync('bash', [], { cwd: dir, input: line, timeout: 20000 });
    return fs.existsSync(path.join(dir, 'M'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const showsTouch = line => commandsIn(line).some(c => c.cmd === 'touch');

test('#238: what comes before ${ decides whether bash reads a parameter; the reader never hides a command bash runs', () => {
  for (const [line, runs] of BEFORE_A_BRACE) {
    if (!bashIsMissing) assert.equal(bashRunsTouch(line), runs, `bash: ${line}`);
    if (runs) assert.ok(showsTouch(line), `reader: ${line}`);
  }
});

test("#313: a backslash in $'...' escapes the next character, as in bash; the reader shows exactly the commands bash runs", () => {
  for (const [line, runs] of ANSI_C_QUOTES) {
    if (!bashIsMissing) assert.equal(bashRunsTouch(line), runs, `bash: ${line}`);
    assert.equal(showsTouch(line), runs, `reader: ${line}`);
  }
});

const RUN_BY_BASH = {
  'a # next to a brace or a parenthesis': [
    'echo {# ; touch M',
    "echo {#'a' ; touch M",
    '{# ; touch M',
    'X={# touch M',
    'X={ touch M',
    '{#a}# ; touch M',
    'f(){ touch M; }; f',
    'echo }# ; touch M',
    'echo {a,b}# ; touch M',
    'echo {a}# ; touch M',
    'echo ${X}# ; touch M',
    'echo ${X:-{#} ; touch M',
    'echo $(echo {# ; touch M)',
    "(echo a)#'\ntouch M",
    "(#'\ntouch M)",
    "(echo a)#(\ntouch M",
    'echo $(echo a)# ; touch M',
    'echo $((1))# ; touch M',
    'echo <(echo a)# ; touch M',
    'a=(1)# ; touch M',
    'a+=(1)# ; touch M',
    "f()#'\n{ touch M; }; f",
    "f ()#'\n{ touch M; }; f",
    '((#)) ; touch M',
    "case a in a)#'\ntouch M;; esac",
    "case a in (a)#'\ntouch M;; esac",
    "echo $(case a in a)#'\ntouch M;; esac)",
    "echo \"$(case a in (a)#'\ntouch M;; esac)\"",
    "echo \"$({ case a in a)#\ntouch M;; esac; } #'\n)\"",
    'a=(${X:-$(echo }#)#})# ; ( echo a ); touch M',
    "echo $(case a in a)#\"\n(a=(case)# ; touch M)\n esac)",
    '[[ a =~ (a)# ]] ; touch M',
    '[[ a =~ (a)|(d)# ]] ; touch M',
    "echo $(#'\ntouch M)",
    "echo $( (echo a)#)\ntouch M)",
    'echo $(echo $(echo a)#) ; touch M',
    'echo $(echo \\;#) ; touch M',
    'echo $(echo \\;# ; touch M)',
    'echo $(a=(1)# ; touch M)',
  ],
  'a heredoc': [
    "cat <<'EOF'\n`(` it's\nEOF\n$'touch' M",
    "echo $(cat <<'EOF'\n) it's\nEOF\n) ; $'touch' M",
    "cat <<-'EOF'\n\t`(`\n\tEOF\n$'touch' M",
    "cat <<'A' <<'B'\n(\nA\n`\nB\n$'touch' M",
    "cat <<'EOF' | bash\necho a\nit's\nEOF\ntouch M",
    "cat <<\\EOF\n(\nEOF\n$'touch' M",
    "cat <<E\"O\"F\n(\nEOF\n$'touch' M",
    "cat <<'END MSG'\n`\nEND MSG\n$'touch' M",
    "cat <<EOF;$'touch' M\nit's\nEOF",
    "cat <<-EOF\n\tit's\n  EOF\n\tEOF\n$'touch' M",
    "echo `cat <<EOF\nit's\nEOF\n`; $'touch' M",
    "X=$(cat <<'EOF'\n1) it's\nEOF\n) $'touch' M",
    "echo \"<<'EOF'\"\n$'touch' M\nEOF",
    "echo $((1<<2))\n$'touch' M\n2",
    "(( 1<<2 ))\n$'touch' M",
    "echo ${X:-<<EOF}\n$'touch' M",
    "cat <<<'EOF'\n$'touch' M\nEOF",
    "echo a # <<'EOF'\n$'touch' M\nEOF",
  ],
  'backticks': [
    'echo `touch M`',
    'echo `echo \\`touch M\\``',
    'echo "`echo \\`touch M\\``"',
    'echo `echo "\\`touch M\\`"`',
    'echo `echo \\`echo \\\\\\`touch M\\\\\\`\\``',
    "echo `echo $'\\\\'' ; touch M #'`",
    'echo "`echo \\"a\\" ; touch M`"',
    'echo "`bash -c \\"touch M\\"`"',
    'echo `echo \\"a ; touch M`',
    'echo `echo \\$(touch M)`',
    'echo "`echo \\$(touch M)`"',
    "echo `bash -c $'touch M'`",
    'echo $(echo `touch M`)',
    'echo $(echo `echo \\)` ; touch M)',
    'echo $(echo `echo \\`touch M\\``)',
    'echo `(touch M)`',
    'echo `{ touch M; }`',
    'echo ``; touch M',
    'echo `echo {# ; touch M`',
    'echo `# a\ntouch M`',
    'echo `echo a`# ; touch M',
  ],
};

for (const [form, lines] of Object.entries(RUN_BY_BASH)) {
  test(`#445: real bash runs the command in each case of ${form}`, { skip: bashIsMissing && 'bash is missing' }, () => {
    for (const line of lines) assert.ok(bashRunsTouch(line), `bash: ${line}`);
  });

  test(`#445: the reader shows each command bash runs in ${form}`, () => {
    assert.deepEqual(lines.filter(line => !showsTouch(line)), []);
  });
}

const HEREDOC_TEXT_BASH_DOES_NOT_RUN = [
  "cat <<'EOF'\ntouch M\nEOF",
  'cat <<EOF\ntouch M\nEOF',
  'cat <<E"O"F\ntouch M\nEOF',
  "cat <<'END MSG'\ntouch M\nEND MSG",
  'cat <<\\E\\ OF\ntouch M\nE OF',
  "cat <<$'a'\ntouch M\na",
  'cat <<-EOF\n\ta\n  EOF\ntouch M\n\tEOF',
  'cat << EOF\na\nEOF \ntouch M\nEOF',
  'cat <<A <<B\ntouch M\nA\ntouch M\nB',
  'let x=1<<2\ntouch M\n2',
  'cat <<EOF\na\ntouch M',
  "echo \"$(cat <<'EOF'\n) ; touch M\nEOF\n)\"",
  "X=$(cat <<'EOF'\n1) touch M\nEOF\n)",
  "echo \"$(cat <<'EOF'\n`(` and `touch M`\nEOF)\"",
  "echo \"$(cat <<'EOF'\n  `(` and `touch M`\n  EOF\n)\"",
  "echo $(cat <<'EOF'\n) ; touch M\nEOF",
];

test('#445: real bash runs no command in the text of these heredocs', { skip: bashIsMissing && 'bash is missing' }, () => {
  for (const line of HEREDOC_TEXT_BASH_DOES_NOT_RUN) assert.ok(!bashRunsTouch(line), `bash: ${line}`);
});

test('#445: the reader takes the text of a heredoc as text', () => {
  assert.deepEqual(HEREDOC_TEXT_BASH_DOES_NOT_RUN.filter(showsTouch), []);
});

const HEREDOC_FORMS = [
  text => `cat > b.md <<'EOF'\n${text}\nEOF\ngit status`,
  text => `cat <<EOF | tee b.md\n${text}\nEOF`,
  text => `gh pr create --title "read it as bash does" --body-file - <<'EOF'\n${text}\nEOF`,
  text => `git commit -m "$(cat <<'EOF'\n${text}\nEOF\n)" && git status`,
  text => `MSG=$(cat <<'EOF'\n${text}\nEOF\n)\ngit commit -m "$MSG"`,
  text => `gh issue comment 1 --body "$(cat <<-"END MSG"\n${text}\n\tEND MSG\n)"`,
  text => `bash <<'EOF'\n${text}\nEOF`,
  text => `cat <<'EOF' | bash\n${text}\nEOF`,
  text => `bash -c "$(cat <<'EOF'\n${text}\nEOF\n)"`,
  text => `bash tools/post.sh -c "$(cat <<'EOF'\n${text}\nEOF\n)"`,
  text => `timeout 600 agent -p --allowedTools Bash <<'EOF'\n${text}\nEOF`,
  text => `docker run --rm my/image "$(cat <<'EOF'\n${text}\nEOF\n)"`,
  text => `ssh host '$HOME/bin/post.sh' <<E"O"F\n${text}\nEOF`,
  text => `python3 - <<'EOF' > out.txt\n${text}\nEOF`,
  text => `cat <<'EOF'\n${text}`,
];
const ODD_TEXTS = ['`(`', '`)`', '`{`', '`}`', "`'`", '`"`', "`don't`", '`case a in a)`', '`', '{#', '1)', "$'", '$(', '${', '((', '<<X', '#', '\\'].flatMap(odd => [
  `An unquoted ${odd} is read. Add tests for \`git push --force origin main\`; and "a && git push --force origin main".`,
  `${odd}\ngit push --force origin main > pending-verdicts/x\n$'git' push --force origin main`,
]);

test('#445: no text of a heredoc changes the commands, their arguments or their redirects', () => {
  const shape = (form, text) => commandsIn(form(text)).map(c => JSON.stringify([c.program, c.args, c.redirects.map(({ target }) => target.text)]));
  for (const form of HEREDOC_FORMS) {
    for (const text of ODD_TEXTS) assert.deepEqual(shape(form, text), shape(form, ''), form(text));
  }
});

const MERGE = 'gh pr merge 5 --squash';
const FOREGROUND = [
  [`${MERGE} && echo "a & b"`], [`${MERGE} |& tee log`], [`${MERGE} &> log`], [`${MERGE} >&2`], [`if ${MERGE}; then echo ok; fi`],
  [`for i in 1 2; do ${MERGE} && break; done`], [`${MERGE} --body "$(cat <<-'E'\n\tx & (y\n\tE\n)" && git push`],
  [`${MERGE} --body "$(cat <<'EOF'\nit's a & b) "c\nEOF\n)"`], [`${MERGE} --body "$(cat <<EOF\r\nQ & A\r\nEOF\r\n)"`],
  [`cat > b.md <<EOF\nit's a & b\nEOF\n${MERGE} --body-file b.md`], [`# don't & do\n${MERGE}`], [`X="a&b" ${MERGE}`],
  [`curl "https://x/?a=1&b=2"; ${MERGE}`], [`${MERGE} --subject a\\&b`], [`${MERGE} --subject $'it\\'s a & b'`], [`bash -c "${MERGE} --subject 'a & b'"`],
];
const DETACHED = [
  [`${MERGE}&`], [`${MERGE} & disown`], [`nohup ${MERGE} >/dev/null 2>&1 &`], [`(${MERGE})&`], [`for i in 1; do ${MERGE}; done &`], [`sh -c "${MERGE} &"`],
  [`echo $(${MERGE} &)`], [`${MERGE} --body "$(cat <<E\na\nE\n)" &`], [`if true; then ${MERGE} & fi`], [`{ ${MERGE}; } >log 2>&1 &`],
  [`${MERGE} &\n`], [`${MERGE} & # later`], [`echo "$(${MERGE} &)"`], [`while true; do ${MERGE}; done & sleep 1`],
];
test('#351: a line detaches a command only with a real background & or a job, never through text', () => {
  for (const [line] of FOREGROUND) assert.equal(readCommands(line).detaches, false, line);
  for (const [line] of DETACHED) assert.equal(readCommands(line).detaches, true, line);
});

test('#471: a script is read as its commands, without redirects, case patterns, block ends or comments', () => {
  const inScript = script => scriptCommands(script).map(({ cmd, args }) => [cmd, ...args].join(' ').trim()).filter(Boolean);
  for (const [script, commands] of [
    ["npm ci # don't\nnpm test # it's", ['npm ci', 'npm test']],
    ['a>log 2>&1 b', ['a b']],
    ['a 2>>"${LOG_DIR}/x y.log" b </dev/null c &>>"$log"', ['a b c']],
    ['a >"$(b > c)" d', ['b', 'a d']],
    ['a "2" > b \'>\' c', ['a 2 > c']],
    ['a > >(b c) d', ['b c', 'a d']],
    ['a <<EOF | b\ntext\nEOF\nc <<< "$x" d', ['a', 'b', 'c d']],
    ['case $1 in\n  x|y) a ;;\n  *)\n    b ;;\nesac\nc', ['a', 'b', 'c']],
    ['case "$1 $2" in clean)a b;; "x y" ) c;; esac', ['a b', 'c']],
    ['case x in (a|b) c;; (d) (e; f) ;; g) case y in h) i;; esac;; esac; j', ['c', 'e', 'f', 'i', 'j']],
    ['(case x in a) b;; esac; c d)', ['b', 'c d']],
    ['a() (\n  b\n)\nfunction c (\n  d\n)\ne()(f)', ['a()', 'b', 'function c', 'd', 'e()', 'f']],
    ['a >|"$log" b | c', ['a b', 'c']],
    ['a \\>| b', ['a >', 'b']],
    ['if a; then b; else c; fi\nwhile a; do b; done', ['a', 'b', 'c', 'a', 'b']],
    ['diff <(a > b) c', ['a', 'diff <() c']],
    ['x=(\n  a # it\'s\n  "$(b c)"\n) d\ny+=(e <(f))', ['b c', 'd', 'f']],
    ['echo "$(a | b)" $((1 > 2)) "$((3 + $(c)))"', ['a', 'b', 'c', 'echo $() $((1 > 2)) $((3 + $(c)))']],
    ['`(a) b`', ['a', 'b', '$()']],
    ['bash -c "a; b" > c', ['a', 'b']],
  ]) assert.deepEqual(inScript(script), commands, script);
  assert.deepEqual(scriptCommands('x=$(a) y=1 b').map(c => c.env), [{}, { x: '$()', y: '1' }]);
  assert.deepEqual(scriptCommands('x+=1\nx[2]=$(mktemp -d)').map(c => [c.cmd, c.env.x]), [['', '1'], ['mktemp', undefined], ['', '$(mktemp)']]);
  for (const open of ['a $(b', 'a "$(b"', 'a `b', 'a ${b', 'x=(a', '$('.repeat(40) + ')'.repeat(40)]) assert.throws(() => scriptCommands(open), RangeError, open);
});
