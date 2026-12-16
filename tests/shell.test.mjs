import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { READINGS, splitSegments, tokenize, commandsIn, detaches, parseGit, redirectTargets, scriptCommands, withoutHeredocBodies, words } from '../plugins/bstack/scripts/lib/shell.mjs';
import { cpuTimeOf, workCounter } from './work-count.mjs';

test('segments split on operators outside quotes', () => {
  assert.deepEqual(splitSegments('a && b || c; d | e'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(splitSegments('echo "a; b" && c'), ['echo "a; b"', 'c']);
  assert.deepEqual(splitSegments('cmd 2>&1 | tee x'), ['cmd 2>&1', 'tee x']);
  assert.deepEqual(splitSegments('& git status'), ['git status']);
});

test('a backslash escapes a quote only in POSIX shells; PowerShell escapes with a backtick', () => {
  assert.deepEqual(splitSegments('Write-Output "C:\\"; git status', 'powershell'), ['Write-Output "C:\\"', 'git status']);
  assert.deepEqual(splitSegments('Write-Output "a`"; b"; git status', 'powershell'), ['Write-Output "a`"; b"', 'git status']);
  assert.deepEqual(splitSegments('echo "a\\"; b"; git status'), ['echo "a\\"; b"', 'git status']);
  assert.deepEqual(commandsIn('Write-Output "C:\\" x', 0, 'powershell')[0].args, ['C:\\', 'x']);
});

test('a | after > always splits, even when the > is escaped', () => {
  assert.deepEqual(splitSegments('echo x >| a.txt | tee b'), ['echo x >', 'a.txt', 'tee b']);
  assert.deepEqual(splitSegments('echo \\>|git push'), ['echo \\>', 'git push']);
  assert.deepEqual(redirectTargets('echo x >| a.txt', 'posix'), [{ text: 'a.txt', unquoted: 'a.txt', expression: false, expands: false }]);
});

test('an unquoted backslash in a POSIX shell escapes the next character, so an escaped space stays in the word', () => {
  assert.deepEqual(tokenize('ls a\\ b c\\"d \\$HOME'), ['ls', 'a b', 'c"d', '$HOME']);
  assert.deepEqual(commandsIn('X=1 CARGO_TARGET_DIR=/a\\ b cargo build').map(c => [c.cmd, c.args, c.env]), [['cargo', ['build'], { X: '1', CARGO_TARGET_DIR: '/a b' }]]);
  assert.deepEqual(tokenize('Write-Output C:\\a\\ b', 'powershell'), ['Write-Output', 'C:\\a\\', 'b']);
});

test('the splitter reads an unquoted POSIX backslash as an escape: no quote opens, a continued line stays one command', () => {
  assert.deepEqual(splitSegments("echo \\'; git push"), ["echo \\'", 'git push']);
  assert.deepEqual(splitSegments('cargo \\\nbuild'), ['cargo \\\nbuild']);
  assert.deepEqual(splitSegments('echo \\; git push'), ['echo \\; git push']);
  assert.deepEqual(redirectTargets("echo \\' > a.txt", 'posix').map(w => w.text), ['a.txt']);
  assert.deepEqual(redirectTargets('echo \\> a.txt', 'posix'), []);
  assert.deepEqual(redirectTargets('echo {} > C:\\a\\b.json', 'powershell').map(w => w.text), ['C:\\a\\b.json']);
});

test('a POSIX # after an escaped space or a continued line stays in the word; after a real space it is a comment', () => {
  assert.deepEqual(splitSegments('echo a\\ #; git push'), ['echo a\\ #', 'git push']);
  assert.deepEqual(splitSegments('echo a\\\n#; git push'), ['echo a\\\n#', 'git push']);
  assert.deepEqual(splitSegments('echo a #; git push\ngit status'), ['echo a', 'git status']);
  assert.deepEqual(splitSegments('echo a \\\n#; git push\ngit status'), ['echo a \\', 'git status']);
});

test('heredoc bodies are blanked, everything else is kept', () => {
  assert.equal(withoutHeredocBodies("cat <<'EOF' > a\nx => y\nEOF\nnode a"), "cat <<'EOF' > a\n\n\nnode a");
  assert.equal(withoutHeredocBodies('cat <<-E\n\ta > b\n\tE\necho'), 'cat <<-E\n\n\necho');
  assert.equal(withoutHeredocBodies('cat <<< "a > b"\necho x > y'), 'cat <<< "a > b"\necho x > y');
  assert.equal(withoutHeredocBodies('echo "<<EOF"\na > b'), 'echo "<<EOF"\na > b');
});

test('a << in arithmetic, in a multi-line quote or without its terminator line opens no heredoc', () => {
  for (const line of [
    'echo $((1<<2))\nrm -rf x\n2',
    '(( x <<= 2 ))\nrm -rf x\n2',
    'echo "\n1 <<X\n"\necho pwned > a\nX',
    "echo '\n<<X\n'\necho pwned > a\nX",
    'cat <<NOPE\necho pwned > a',
    'cat <<A <<B\nx\nA\necho pwned > a',
  ]) {
    assert.equal(withoutHeredocBodies(line), line, line);
  }
  assert.equal(withoutHeredocBodies('echo $((1<<2)); cat <<E\na > b\nE\necho'), 'echo $((1<<2)); cat <<E\n\n\necho');
  assert.equal(withoutHeredocBodies('echo "\n" && cat <<E\na > b\nE\necho'), 'echo "\n" && cat <<E\n\n\necho');
});

test('tokens drop quotes', () => {
  assert.deepEqual(tokenize(`git commit -m "fix: a b" -m 'c'`), ['git', 'commit', '-m', 'fix: a b', '-m', 'c']);
  assert.deepEqual(tokenize('a ""'), ['a', '']);
});

test('a PowerShell here-string is one word and never splits', () => {
  const line = "git commit -m @'\nfix: don't break x; or y\n'@; git status";
  assert.deepEqual(splitSegments(line), ["git commit -m @'\nfix: don't break x; or y\n'@", 'git status']);
  assert.deepEqual(tokenize(splitSegments(line)[0]), ['git', 'commit', '-m', "fix: don't break x; or y"]);
  assert.deepEqual(tokenize('a @"\r\nsay "hi" @x\r\n  "@ still\r\n"@ b'), ['a', 'say "hi" @x\r\n  "@ still', 'b']);
  assert.deepEqual(tokenize("a @'\n'@"), ['a', '']);
  assert.deepEqual(commandsIn("git commit -m @'\nfix: x\n\nbody\n'@\ngit push").map(c => c.cmd), ['git', 'git']);
  assert.deepEqual(tokenize("a @'b'"), ['a', '@b']);
});

test('nested shells are unwrapped', () => {
  const cmds = commandsIn('pwsh -NoProfile -Command "git status; gh pr list"');
  assert.deepEqual(cmds.map(c => c.cmd), ['git', 'gh']);
});

const gitCalls = line => commandsIn(line).filter(c => c.cmd === 'git').map(c => c.args.join(' '));

test('commands inside PowerShell if, elseif and else blocks are reached', () => {
  assert.deepEqual(gitCalls('if ($?) { git push origin main }'), ['push origin main']);
  assert.deepEqual(gitCalls('git add -A; if ($?) { git commit -m "x" }'), ['add -A', 'commit -m x']);
  assert.deepEqual(gitCalls('if ($x) { git status } elseif ($y) { git fetch } else { git push origin main }'), ['status', 'fetch', 'push origin main']);
  assert.deepEqual(gitCalls('if (git push origin main) { echo ok }'), ['push origin main']);
  assert.deepEqual(gitCalls('Get-ChildItem | ForEach-Object { git -C $_ push origin main }'), ['-C $_ push origin main']);
});

test('a group glued to an operator is still a group', () => {
  assert.deepEqual(gitCalls('if (!(git push origin main)) { echo x }'), ['push origin main']);
  assert.deepEqual(gitCalls('if (-not (git push origin main)) { echo x }'), ['push origin main']);
  assert.deepEqual(gitCalls('if (-not(git push origin main)) { echo x }'), ['push origin main']);
  assert.deepEqual(gitCalls('$ok = (git push origin main)'), ['push origin main']);
  assert.deepEqual(gitCalls('$ok=(git push origin main)'), ['push origin main']);
  assert.deepEqual(gitCalls('! ( git push origin main )'), ['push origin main']);
});

test('a PowerShell backtick-escaped bracket neither opens nor closes a group', () => {
  assert.deepEqual(splitSegments('{ echo `{ } git push origin main }'), ['echo `{', 'git push origin main }']);
  assert.deepEqual(splitSegments('( echo `) ) ; git status'), ['echo `)', 'git status']);
});

test('a stray closer after an escaped brace stays text: PowerShell refuses to parse that line and runs none of it', () => {
  assert.deepEqual(splitSegments('echo `{ } git push origin main'), ['echo `{ } git push origin main']);
});

test('commands inside bash if, while, for, subshells and groups are reached', () => {
  assert.deepEqual(gitCalls('if true; then git commit --no-verify -m x; fi'), ['commit --no-verify -m x']);
  assert.deepEqual(gitCalls('if git diff --quiet; then echo same; elif true; then git push origin main; else git status; fi'), ['diff --quiet', 'push origin main', 'status']);
  assert.deepEqual(gitCalls('while true; do git push origin main; done'), ['push origin main']);
  assert.deepEqual(gitCalls('for b in a c; do git push origin "$b"; done'), ['push origin $b']);
  assert.deepEqual(gitCalls('( git push origin main )'), ['push origin main']);
  assert.deepEqual(gitCalls('(cd x && git push origin main)'), ['push origin main']);
  assert.deepEqual(gitCalls('{ git push origin main; }'), ['push origin main']);
});

test('#106: in a gh command a {name} placeholder after / or = is part of its word, a block is still a group', () => {
  for (const dialect of ['posix', 'powershell']) {
    for (const line of ['gh api repos/{owner}/{repo}/x -X DELETE', 'gh api -F ref={branch} x', 'gh api x/{}']) assert.deepEqual(splitSegments(line, dialect), [line], dialect);
    assert.deepEqual(splitSegments('{ gh api repos/{owner}/x }', dialect), ['gh api repos/{owner}/x'], dialect);
    assert.deepEqual(splitSegments('if ($x) {foo} git push', dialect).at(-1), 'git push', dialect);
    assert.deepEqual(splitSegments('x/{ git push }', dialect).at(-1), 'git push', dialect);
    assert.deepEqual(splitSegments('xargs --replace={} git push', dialect).at(-1), 'git push', dialect);
  }
});

test('quotes, substitutions and ref syntax keep their braces and parentheses', () => {
  assert.deepEqual(splitSegments('git commit -m "fix (scope) {x}"'), ['git commit -m "fix (scope) {x}"']);
  assert.deepEqual(gitCalls(`git commit -m 'feat(guard): {a} (b)'`), ['commit -m feat(guard): {a} (b)']);
  assert.deepEqual(gitCalls('git rev-parse @{u}'), ['rev-parse @{u}']);
  assert.deepEqual(gitCalls('git push origin HEAD@{0}:refs/heads/x'), ['push origin HEAD@{0}:refs/heads/x']);
  assert.deepEqual(gitCalls('git push origin $(git branch --show-current)'), ['branch --show-current', 'push origin $(git branch --show-current)']);
  assert.deepEqual(gitCalls('( git log ${REF} $(date) )'), ['log ${REF} $(date)']);
  assert.deepEqual(gitCalls('git log ) }'), ['log ) }']);
});

test('a $( ), backtick or argument ( ) substitution adds its commands and stays one word of the outer command', () => {
  assert.deepEqual(gitCalls('echo $(git push origin main)'), ['push origin main']);
  assert.deepEqual(gitCalls('echo `git push origin main`'), ['push origin main']);
  assert.deepEqual(gitCalls('git push origin `git branch --show-current`'), ['branch --show-current', 'push origin `git branch --show-current`']);
  assert.deepEqual(commandsIn('X=`git rev-parse --show-toplevel`/t cargo build').map(c => [c.cmd, c.args, c.env]), [['git', ['rev-parse', '--show-toplevel'], {}], ['cargo', ['build'], { X: '`git rev-parse --show-toplevel`/t' }]]);
  assert.deepEqual(gitCalls('echo $(cd x; git push origin $(git branch --show-current))'), ['branch --show-current', 'push origin $(git branch --show-current)']);
  assert.deepEqual(gitCalls('git -C (Get-Location) push origin main'), ['-C (Get-Location) push origin main']);
  assert.deepEqual(gitCalls('git push origin (git branch --show-current)'), ['branch --show-current', 'push origin (git branch --show-current)']);
  assert.deepEqual(commandsIn('git -C (Join-Path a b) push').find(c => c.cmd === 'git').args, ['-C', '(Join-Path a b)', 'push']);
  assert.deepEqual(commandsIn('echo `git push origin main`', 0, 'powershell').map(c => c.cmd), ['echo']);
  assert.deepEqual(gitCalls('f() { git push origin main; }'), ['push origin main']);
});

test('a $( ) or bash backtick substitution inside double quotes adds its commands, nested to any depth', () => {
  const psCalls = line => commandsIn(line, 0, 'powershell').filter(c => c.cmd === 'git').map(c => c.args.join(' '));
  assert.deepEqual(gitCalls('echo "$(git push origin main)"'), ['push origin main']);
  assert.deepEqual(gitCalls('echo "a `git push origin main` b"'), ['push origin main']);
  assert.deepEqual(gitCalls('git commit -m "$(git log -1)"'), ['log -1', 'commit -m $(git log -1)']);
  assert.deepEqual(gitCalls('echo "$(echo ")"; git push origin main)"'), ['push origin main']);
  assert.deepEqual(gitCalls('echo "$(echo "$(echo ")"; git push origin main)")"'), ['push origin main']);
  assert.deepEqual(gitCalls('echo "$(echo "`git push origin main`")"'), ['push origin main']);
  assert.deepEqual(psCalls('Write-Output "$(git push origin main)"'), ['push origin main']);
  assert.deepEqual(psCalls('Write-Output "$(Write-Output "$(git push origin main)")"'), ['push origin main']);
});

test('a backslash escapes nothing in a PowerShell double-quoted string, so a following $( ) is still run', () => {
  const psCalls = line => commandsIn(line, 0, 'powershell').filter(c => c.cmd === 'git').map(c => c.args.join(' '));
  assert.deepEqual(psCalls('Write-Output "C:\\$(git push origin main)"'), ['push origin main']);
  assert.deepEqual(psCalls('Write-Output "$env:TEMP\\$(git push origin main)"'), ['push origin main']);
  assert.deepEqual(psCalls('Write-Output "\\$(git push origin main)"'), ['push origin main']);
  assert.deepEqual(gitCalls('echo "\\$(git push origin main)"'), []);
});

test('a long run of unclosed quoted $( parses in linear time', () => {
  const line = 'echo ' + '"$('.repeat(40) + 'x';
  const started = performance.now();
  splitSegments(line);
  splitSegments(line, 'powershell');
  assert.ok(performance.now() - started < 500, `took ${Math.round(performance.now() - started)} ms`);
});

test('single quotes, an escaped $( and a PowerShell backtick keep a quoted substitution literal', () => {
  const psCalls = line => commandsIn(line, 0, 'powershell').filter(c => c.cmd === 'git');
  assert.deepEqual(gitCalls("echo '$(git push origin main)'"), []);
  assert.deepEqual(gitCalls("echo '`git push origin main`'"), []);
  assert.deepEqual(gitCalls('echo "\\$(git push origin main)"'), []);
  assert.deepEqual(gitCalls('echo "\\`git push origin main\\`"'), []);
  assert.deepEqual(psCalls("Write-Output '$(git push origin main)'"), []);
  assert.deepEqual(psCalls('Write-Output "`git push origin main`"'), []);
  assert.deepEqual(psCalls('Write-Output "`$(git push origin main)"'), []);
});

test('git global options are skipped', () => {
  assert.deepEqual(parseGit(['-C', 'x', '-c', 'a=b', 'push', 'origin', 'main']), { dir: 'x', gitDir: null, workTree: null, dirKnown: true, dirExpression: false, aliases: false, config: ['a'], sub: 'push', rest: ['origin', 'main'] });
  assert.deepEqual(parseGit(['-C', 'x', '-C', '..', '-C', '/abs', '-C', 'y', '-c', 'alias.z=reset', 'z']), { dir: '/abs/y', gitDir: null, workTree: null, dirKnown: true, dirExpression: false, aliases: true, config: ['alias.z'], sub: 'z', rest: [] });
  assert.deepEqual(parseGit(['--git-dir=g', '--work-tree', 'w', 'commit']), { dir: null, gitDir: 'g', workTree: 'w', dirKnown: true, dirExpression: false, aliases: false, config: [], sub: 'commit', rest: [] });
  assert.equal(parseGit(['-C', '', '-C', 'sub', 'push']).dir, 'sub');
  assert.equal(parseGit(['-C', '$X', '-C', 'sub', 'push']).dirKnown, false);
  assert.equal(parseGit(['-C', '$X', '-C', '/abs', 'push']).dirKnown, true);
});

test('only an unquoted ( makes a -C path an expression', () => {
  const dirOf = line => { const c = commandsIn(line).find(cmd => cmd.cmd === 'git'); return parseGit(c.args, c.expressions); };
  for (const line of ['git -C "C:/dev/repo (1)" push', "git -C 'C:/Program Files (x86)/r' push", 'git -C "/a (1)" -C sub push']) {
    assert.equal(dirOf(line).dirKnown, true, line);
  }
  for (const line of ['git -C @(Get-Location) push', 'git -C C:/x(1) push', 'git -C x(1) -C sub push', 'git -C "$(pwd)" push']) {
    assert.equal(dirOf(line).dirKnown, false, line);
  }
  assert.equal(dirOf('git -C x(1) -C /abs push').dirKnown, true);
});

test('#238: ; | & ( and # inside a closed ${...} are literal, as bash reads them; a $( in it still runs', () => {
  assert.deepEqual(splitSegments('echo ${X:-a;b}; git status'), ['echo ${X:-a;b}', 'git status']);
  assert.deepEqual(splitSegments('echo ${X:-a|b} ${X:-(c)} ${X:-a&&b} && git status'), ['echo ${X:-a|b} ${X:-(c)} ${X:-a&&b}', 'git status']);
  assert.deepEqual(splitSegments('echo ${X:-a #b}; git push --force'), ['echo ${X:-a #b}', 'git push --force']);
  assert.deepEqual(splitSegments('echo ${X:-a\nb}; git status'), ['echo ${X:-a\nb}', 'git status']);
  assert.deepEqual(gitCalls('echo ${X:-$(git push --force)}'), ['push --force']);
  assert.deepEqual(gitCalls('echo ${X:-a; git push --force }'), []);
  assert.deepEqual(splitSegments('echo ${a;b}; git status', 'powershell'), ['echo ${a;b}', 'git status']);
  assert.deepEqual(splitSegments('echo ${X; git status'), ['echo ${X', 'git status'], 'an unclosed ${ splits as before');
});

test('#238: bash runs <( and >( inside a closed ${...}, as it runs $( there', () => {
  for (const line of ['echo ${X:-<(git push --force)}', 'echo ${X:->(git push --force)}', 'echo ${X:-a<(git push --force)}']) {
    assert.deepEqual(gitCalls(line), ['push --force'], line);
  }
});

test('#238: a # comment inside $(...) hides its ), so the next line is still a command of the substitution', () => {
  for (const line of ['echo ${X:-$(echo a #)\ngit push --force origin main)}', 'echo $(echo a #)\ngit push --force origin main)', 'echo ${X:-$(echo a;#)\ngit push --force origin main)}']) {
    assert.deepEqual(gitCalls(line), ['push --force origin main'], line);
  }
  assert.deepEqual(gitCalls('echo $(echo a#b) && git push --force'), ['push --force'], 'a # inside a word is no comment');
});

test('#238: a PowerShell ${...} does not nest and ends at the first } a backtick does not escape', () => {
  assert.deepEqual(splitSegments('echo ${a${b}; git push --force origin main; echo }', 'powershell'), ['echo ${a${b}', 'git push --force origin main', 'echo }']);
  assert.deepEqual(splitSegments('echo ${a`}; b}; git status', 'powershell'), ['echo ${a`}; b}', 'git status']);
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

test('#238: what comes before ${ decides whether bash reads a parameter; the splitter never hides a command bash runs', () => {
  const bash = spawnSync('bash', ['-c', 'true']).status === 0;
  for (const [line, runs] of BEFORE_A_BRACE) {
    if (bash) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brace-'));
      spawnSync('bash', [], { cwd: dir, input: line });
      const ran = fs.existsSync(path.join(dir, 'M'));
      fs.rmSync(dir, { recursive: true, force: true });
      assert.equal(ran, runs, `bash: ${line}`);
    }
    if (runs) assert.ok(commandsIn(line).some(c => c.cmd === 'touch'), `splitter: ${line}`);
  }
});

test('#238: in PowerShell only a lone, unescaped $ before { opens a braced variable', () => {
  for (const line of ['echo $${a; touch M; echo }', 'echo $$${a; touch M; echo }', 'echo `${a; touch M; echo }', "echo '$'{a; touch M; echo }", 'echo "$"{a; touch M; echo }']) {
    assert.ok(commandsIn(line, 0, 'powershell').some(c => c.cmd === 'touch'), line);
  }
  assert.ok(!commandsIn('echo ${a; touch M; echo }', 0, 'powershell').some(c => c.cmd === 'touch'));
});

test('#238: with literal parameters off, the split is the plain one the guard also checks', () => {
  assert.deepEqual(splitSegments('echo ${X:-a;b}; git status', 'posix', READINGS.plain), ['echo ${X:-a', 'b}', 'git status']);
  assert.deepEqual(splitSegments('echo ${a;b}; git status', 'powershell', READINGS.plain), ['echo ${a', 'b}', 'git status']);
});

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
  ["echo $\\\n'\\'' ; touch M #'", true],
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

test("#313: a backslash in $'...' escapes the next character, as in bash; the splitter never hides a command bash runs", () => {
  const bash = spawnSync('bash', ['-c', 'true']).status === 0;
  for (const [line, runs] of ANSI_C_QUOTES) {
    if (bash) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ansi-c-'));
      spawnSync('bash', [], { cwd: dir, input: line });
      const ran = fs.existsSync(path.join(dir, 'M'));
      fs.rmSync(dir, { recursive: true, force: true });
      assert.equal(ran, runs, `bash: ${line}`);
    }
    assert.equal(commandsIn(line).some(c => c.cmd === 'touch'), runs, `splitter: ${line}`);
  }
});

test("#313: words, redirects and heredocs end a $'...' where bash does", () => {
  assert.deepEqual(splitSegments("echo $'\\'' ; git push --force origin main #'"), ["echo $'\\''", 'git push --force origin main']);
  assert.deepEqual(tokenize("git commit -m $'it\\'s \\\\ a\\n' --no-verify"), ['git', 'commit', '-m', "$it's \\ a\\n", '--no-verify']);
  assert.deepEqual(redirectTargets("echo $'\\'' > a.txt", 'posix').map(w => w.text), ['a.txt']);
  assert.equal(withoutHeredocBodies("echo $'\\' <<E'\ntouch M\nE"), "echo $'\\' <<E'\ntouch M\nE");
});

test("#313: PowerShell and the plain split read $'...' as a single-quoted string", () => {
  assert.deepEqual(splitSegments("echo $'\\' ; git push #'", 'powershell'), ["echo $'\\'", "git push #'"]);
  assert.deepEqual(splitSegments("echo $'\\' ; git push #'", 'posix', READINGS.plain), ["echo $'\\'", 'git push']);
  assert.deepEqual(redirectTargets("echo $'\\' > a.txt", 'posix', READINGS.plain).map(w => w.text), ['a.txt']);
});

test('#445: a long run of unclosed arithmetic parses in seconds at most', () => {
  const took = cpuTimeOf(() => readLikeTheGuard({ READINGS, commandsIn, detaches }, '$(('.repeat(1000), 'posix'));
  assert.ok(took < 2500, `took ${Math.round(took)} ms`);
});

function readLikeTheGuard(shell, line, dialect) {
  for (const reading of Object.values(shell.READINGS)) shell.commandsIn(line, 0, dialect, '', { n: 0 }, false, reading);
  shell.detaches(line, dialect);
}

test('#477: the work on a run of unclosed substitutions grows in step with its length', async () => {
  const { counted, workOf, stop } = await workCounter(new URL('../plugins/bstack/scripts/lib/shell.mjs', import.meta.url).href);
  try {
    for (const unit of ['$((', '$(cat <<E\n', '$(cat <<E ', '${X:-$(', '"$(', '$(( "${X:-$( ']) {
      for (const dialect of ['posix', 'powershell']) {
        const once = await workOf(() => readLikeTheGuard(counted, unit.repeat(150), dialect));
        const twice = await workOf(() => readLikeTheGuard(counted, unit.repeat(300), dialect));
        assert.ok(once > 0 && twice < 2.2 * once, `${JSON.stringify(unit)} in ${dialect}: ${once} steps, ${twice} for twice the length`);
      }
    }
  } finally { stop(); }
});

test('#477: a command before thousands of nested unclosed substitutions is still seen', () => {
  for (const reading of Object.values(READINGS)) {
    const [first] = commandsIn(`git push ; ${'${X:-$('.repeat(5000)}`, 0, 'posix', '', { n: 0 }, false, reading);
    assert.deepEqual([first.cmd, ...first.args], ['git', 'push']);
  }
});

const READ_AS_BEFORE = [
  ['posix', 'exact', '$(<<E $(\n$(\nE\n;)', [['$(<<e $('], [')']]],
  ['posix', 'exact', ')$(<<E $(;\n)\nE\n\n', [[')$(<<e $(;\n)']]],
  ['posix', 'exact', '$((\\$<<E ${$(\n', [['$<<e', '${$('], ['$(($<<e ${$(']]],
  ['posix', 'exact', "builtin$''()a", [['a']]],
  ['posix', 'exact', '(( #))', [['#']]],
  ['posix', 'posix', '${$((}', [['${$((}']]],
  ['posix', 'plain', 'builtin (){(', []],
  ['powershell', 'posix', '\\${`};${ `}', [['${`}'], ['${', '`}']]],
  ['powershell', 'exact', '$$$((` ${$(\\$\\)', [['$$$('], ['`', '${$(\\$\\)']]],
];

test('#477: a bracket that the scan of another one passed closes where a scan of its own finds it', () => {
  for (const [dialect, reading, line, commands] of READ_AS_BEFORE) {
    assert.deepEqual(commandsIn(line, 0, dialect, '', { n: 0 }, false, READINGS[reading]).map(c => [c.cmd, ...c.args]), commands, `${dialect}, ${reading}: ${line}`);
  }
  assert.deepEqual(scriptCommands('(({\nE\n$$)a\\$$').map(c => [c.cmd, ...c.args]), [['e'], ['$$)a$$']]);
});

const bashIsMissing = spawnSync('bash', ['-c', 'true']).status !== 0;

function bashRunsTouch(line) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-runs-'));
  try {
    spawnSync('bash', [], { cwd: dir, input: line, timeout: 20000 });
    return fs.existsSync(path.join(dir, 'M'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const showsTouch = line => commandsIn(line).some(c => c.cmd === 'touch');

const ANSI_C_WORDS = [
  "a\\'b\\\\c\\\"d\\?", '\\a\\b\\e\\E\\f\\n\\r\\t\\v', '\\101\\60z\\1012\\501', '\\x41\\x4g\\x414\\xg', '\\x{41}b\\x{141}\\x{4g}',
  '\\u41\\u00e9\\u20acx\\ug', '\\U41\\U0001F600', '\\xc3\\xa9\\303\\251', '\\ca\\c?\\c\\\\z', 'a\\0b', 'a\\x{}b', 'a\\c@b', '\\q\\8\\\nz\\c',
];

test("#445: a $'...' word has the text bash gives it", { skip: bashIsMissing && 'bash is missing' }, () => {
  for (const body of ANSI_C_WORDS) {
    const { stdout } = spawnSync('bash', [], { input: `LC_ALL=C.UTF-8\nprintf %s a$'${body}'b`, encoding: 'utf8' });
    assert.equal(words(`a$'${body}'b`, 'posix', READINGS.exact)[0].text, stdout, body);
  }
});

const RUN_BY_BASH = {
  "a command written in $'...'": [
    "bash -c $'touch M'",
    "bash -c $'\\164ouch M'",
    "bash -c $'\\x74ouch\\x20M'",
    "bash -c $'\\x{74}ouch M'",
    "bash -c $'\\u0074ouch M'",
    "bash -c $'\\U00000074ouch M'",
    "bash -c $'echo a\\ntouch M'",
    "bash -c $'touch\\tM'",
    "bash -c $'echo \\'a\\' ; touch M'",
    "bash -c $'echo \\\\\\'a ; touch M'",
    "bash -c $'echo \\\"a\\\" ; touch M'",
    "bash -c $'touch M\\0 ; echo \"'",
    "bash -c $'tou'$'ch M'",
    "bash -c $\\\n'touch M'",
    "bash -c $'bash -c $\\'touch M\\''",
    "$'touch' M",
    "$'\\x74'ouch M",
    "tou$'\\143'h M",
    "bash $'-c' 'touch M'",
  ],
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
    "a=(${X:-<(echo })#})# ; cat <<E\nit's\nE\ntouch M",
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

  test(`#445: the splitter shows each command bash runs in ${form}`, () => {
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

test('#445: the exact reading takes the text of a heredoc as text', () => {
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

test('#445: in the exact reading no text of a heredoc changes the commands, their arguments or their redirects', () => {
  const read = (form, text) => commandsIn(form(text)).map(c => JSON.stringify([c.program, c.args, redirectTargets(c.text, c.dialect, c.reading).map(w => w.text)]).replaceAll(JSON.stringify(text).slice(1, -1), ''));
  for (const form of HEREDOC_FORMS) {
    for (const text of ODD_TEXTS) assert.deepEqual(read(form, text), read(form, ''), form(text));
  }
});

const MERGE = 'gh pr merge 5 --squash';
const PS = 'powershell';
const FOREGROUND = [
  [`${MERGE} && echo "a & b"`], [`${MERGE} |& tee log`], [`${MERGE} &> log`], [`${MERGE} >&2`], [`if ${MERGE}; then echo ok; fi`],
  [`for i in 1 2; do ${MERGE} && break; done`], [`${MERGE} --body "$(cat <<-'E'\n\tx & (y\n\tE\n)" && git push`],
  [`${MERGE} --body "$(cat <<'EOF'\nit's a & b) "c\nEOF\n)"`], [`${MERGE} --body "$(cat <<EOF\r\nQ & A\r\nEOF\r\n)"`],
  [`cat > b.md <<EOF\nit's a & b\nEOF\n${MERGE} --body-file b.md`], [`# don't & do\n${MERGE}`], [`X="a&b" ${MERGE}`],
  [`curl "https://x/?a=1&b=2"; ${MERGE}`], [`${MERGE} --subject a\\&b`], [`${MERGE} --subject $'it\\'s a & b'`], [`bash -c "${MERGE} --subject 'a & b'"`],
  [`$b = @'\nQ & A # x\n'@\n${MERGE} --body $b`, PS], [`$b = @"\nQ & A\n"@; & ${MERGE} --body $b`, PS],
  [`& "C:/Program Files/GitHub CLI/gh.exe" pr merge 5`, PS], [`# don't & do\n${MERGE}`, PS],
  [`if ($?) { ${MERGE} }; if ($LASTEXITCODE) { & echo no }`, PS], [`Get-Job; ${MERGE}`, PS], [`${MERGE} 2>&1 | Select-Object -Last 1`, PS],
  [`try { ${MERGE} } catch { }\n\n& echo a`, PS], [`$out = & ${MERGE} 2>&1`, PS], [`$out = (& ${MERGE})`, PS], [`1..3 | % { & ${MERGE} }`, PS],
  [`${MERGE} --subject "Start-Job & co"`, PS], [`try { & ${MERGE} } finally { & echo a }`, PS],
];
const DETACHED = [
  [`${MERGE}&`], [`${MERGE} & disown`], [`nohup ${MERGE} >/dev/null 2>&1 &`], [`(${MERGE})&`], [`for i in 1; do ${MERGE}; done &`], [`sh -c "${MERGE} &"`],
  [`echo $(${MERGE} &)`], [`bash <<EOF\n${MERGE} &\nEOF`], [`${MERGE} --body "$(cat <<E\na\nE\n)" &`], [`if true; then ${MERGE} & fi`], [`{ ${MERGE}; } >log 2>&1 &`],
  [`${MERGE} &\n`], [`${MERGE} & # later`], [`echo "$(${MERGE} &)"`], [`while true; do ${MERGE}; done & sleep 1`],
  [`${MERGE} &`, PS], [`$x = start-job -ScriptBlock { ${MERGE} }`, PS], [`Microsoft.PowerShell.Core\\Start-Job { ${MERGE} }`, PS],
  [`1..2 | ForEach-Object -Parallel { ${MERGE} } -AsJob`, PS], [`Start-Job -ScriptBlock {\n  ${MERGE}\n} | Out-Null`, PS], [`$s = { ${MERGE} }; $j = Start-Job $s`, PS],
];
test('#351: a line detaches a command only with a real background & or a job, never through text', () => {
  for (const [line, dialect] of FOREGROUND) assert.equal(detaches(line, dialect), false, line);
  for (const [line, dialect] of DETACHED) assert.equal(detaches(line, dialect), true, line);
});

test('#471: a script is read as its commands, without redirects, case patterns, block ends or comments', () => {
  const read = script => scriptCommands(script).map(({ cmd, args }) => [cmd, ...args].join(' ').trim()).filter(Boolean);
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
  ]) assert.deepEqual(read(script), commands, script);
  assert.deepEqual(scriptCommands('x=$(a) y=1 b').map(c => c.env), [{}, { x: '$()', y: '1' }]);
  assert.deepEqual(scriptCommands('x+=1\nx[2]=$(mktemp -d)').map(c => [c.cmd, c.env.x]), [['', '1'], ['mktemp', undefined], ['', '$(mktemp)']]);
  for (const open of ['a $(b', 'a "$(b"', 'a `b', 'a ${b', 'x=(a', '$('.repeat(40) + ')'.repeat(40)]) assert.throws(() => scriptCommands(open), RangeError, open);
});
