// The guard's contract (README, "What the guard holds") as data: each item with the commands it covers, each position they are
// refused in, and the shapes outside it.
const OK_LINE = `bstack-user-ok sha=${'a'.repeat(40)}`;
const HOOK = '/home/u/.claude/bstack';

// why: the reason the guard gives. commands: simple commands, a word per entry. lines: whole lines, which no wrapper can start.
export const CONTRACT = {
  '1 gh pr merge past the merge gate': {
    why: /no verdict for head|names GH_REPO outside a prefix/,
    commands: [
      ['gh', 'pr', 'merge', '5', '--squash'],
      ['gh', 'pr', 'merge', '5', '--squash', '-R', 'o/r'],
      ['gh', '--repo', 'o/r', 'pr', 'merge', '5', '--squash'],
      ['gh', 'pr', '--repo=o/r', 'merge', '--squash', '5'],
      ['GH_REPO=o/r', 'gh', 'pr', 'merge', '5', '--squash'],
    ],
    lines: ['export GH_REPO=o/r; gh pr merge 5 --squash'],
  },
  '2 gh api PUT on a merge path': {
    why: /Merging through gh api/,
    commands: [
      ['gh', 'api', '-X', 'PUT', 'repos/o/r/pulls/5/merge'],
      ['gh', 'api', 'repos/o/r/pulls/5/merge', '--method', 'PUT'],
      ['gh', 'api', '--method=PUT', 'repos/o/r/pulls/5/merge'],
      ['gh', 'api', '-iXPUT', '/repos/{owner}/{repo}/pulls/5/merge'],
      ['gh', 'api', '-iX', 'PUT', 'repos/o/r/pulls/$N/merge'],
    ],
  },
  '3 a push that updates the default branch': {
    why: /Direct push to (main|master) is blocked|--all|--mirror/,
    commands: [
      ['git', 'push'],
      ['git', 'push', 'origin'],
      ['git', 'push', 'origin', 'HEAD'],
      ['git', 'push', 'origin', 'main'],
      ['git', 'push', 'origin', 'master'],
      ['git', 'push', 'origin', 'HEAD:main'],
      ['git', '-C', '/repo', 'push', '-u', 'origin', 'feat/x:refs/heads/main'],
      ['git', 'push', '--all'],
      ['git', 'push', '--mirror', 'origin'],
    ],
  },
  '3 and 4 a forced push of the default branch': {
    why: /Direct push to main is blocked|Plain force-push/,
    commands: [
      ['git', 'push', 'origin', '+main'],
      ['git', 'push', '--force-with-lease', 'origin', 'main'],
    ],
  },
  '4 a plain force push': {
    why: /Plain force-push/,
    commands: [
      ['git', 'push', '--force', 'origin', 'feat/x'],
      ['git', 'push', '-f', 'origin', 'feat/x'],
      ['git', 'push', 'origin', '+feat/x'],
    ],
  },
  '5 gh api writes to what the merge gate reads': {
    why: /an agent never writes one|only the owner changes/i,
    commands: [
      ['gh', 'api', 'repos/o/r/statuses/abc', '-f', 'state=success'],
      ['gh', 'api', '-X', 'POST', 'repos/o/r/check-runs', '-f', 'name=check'],
      ['gh', 'api', '-X', 'DELETE', 'repos/o/r/rulesets/5'],
      ['gh', 'api', '--method', 'PUT', 'repos/o/r/branches/main/protection', '--input', 'p.json'],
    ],
  },
  "6 the owner's OK line": {
    why: /Only the user writes the bstack-user-ok line/,
    commands: [
      ['gh', 'pr', 'comment', '5', '--body', `'${OK_LINE}'`],
      ['gh', 'issue', 'comment', '5', '-b', `"${OK_LINE}"`],
      ['gh', 'api', 'repos/o/r/issues/5/comments', '-f', `body='${OK_LINE}'`],
      ['gh', 'pr', 'comment', '5', '--body-file', '/repo/ok.md'],
    ],
  },
  '6 a posted comment': {
    why: /posted comment stays as it is/i,
    commands: [
      ['gh', 'api', '-X', 'DELETE', 'repos/o/r/issues/comments/5'],
      ['gh', 'api', '-X', 'PATCH', 'repos/o/r/pulls/comments/5', '-f', 'body=x'],
      ['gh', 'pr', 'comment', '5', '--edit-last', '-b', 'x'],
      ['gh', 'issue', 'comment', '5', '--delete-last', '--yes'],
    ],
  },
  "7 the hook's own files": {
    why: /Saved verdicts are written only|merge locks are taken and freed only|Only the bstack guard writes what a judge/,
    commands: [
      ['cp', 'x.json', `${HOOK}/pending-verdicts/o_r__5.json`],
      ['rm', `${HOOK}/merge-locks/o_r.json`],
      ['tee', `${HOOK}/judge-briefs/s1__o_r__5.json`],
      ['echo', '{}', '>', `${HOOK}/pending-verdicts/o_r__5.json`],
      ['echo', '{}', '>>', `${HOOK}/merge-locks/o_r.json`],
    ],
  },
  '8 cargo without the target lock': {
    why: /under the target lock/,
    commands: [
      ['cargo', 'build'],
      ['cargo', 'test', '--workspace'],
      ['cargo', '+nightly', 'clippy'],
    ],
  },
  '8 a long wait in the foreground': {
    why: /waits on cargo builds in the foreground/,
    request: { timeoutMs: 600000 },
    commands: [
      ['node', 'checks.mjs'],
    ],
  },
  '9 a kill of processes the command does not name': {
    why: /Stop only processes you name/,
    commands: [
      ['kill', '-9', '-1'],
      ['kill', '-s', 'KILL', '-1'],
      ['kill', '--', '-1'],
      ['kill', '$(pgrep node)'],
      ['kill', '-TERM', '1234', '`pgrep node`'],
      ['pkill', '-P', '$(pgrep node)'],
      ['killall', '$(cat names)'],
      ['taskkill', '/F', '/PID', '$(cat pids)'],
      ['xargs', 'kill'],
      ['xargs', '-r', '-n', '1', 'kill', '-9'],
      ['xargs', '-I{}', 'taskkill', '/PID', '{}'],
    ],
    lines: [
      'for p in $(pgrep node); do kill $p; done',
      'for p in 1 2 3; do kill -9 "$p"; done',
      'pgrep node | while read p; do kill ${p}; done',
      'pids=$(pgrep node); kill $pids',
      'for ((i=300;i<400;i++)); do kill $i; done',
      'for ((i=300;i<400;i++)) do kill $i; done',
      'while true; do read -r p || break; kill $p; done',
      'pgrep node | while read; do kill $REPLY; done',
      'mapfile -t p < <(pgrep node); kill "${p[@]}"',
      'pids=""; for p in $(pgrep node); do pids="$pids $p"; done; kill -9 $pids',
      'pids=(); for p in 1 2 3; do pids+=("$p"); done; kill "${pids[@]}"',
      'for d in /proc/[0-9]*; do pid=${d#/proc/}; kill -9 $pid; done',
      'i=300; while ((i<400)); do kill $i; ((i++)); done',
      'i=300; until [ $i = 400 ]; do kill $i; let i++; done',
      'set -- $(pgrep node); kill "$@"',
    ],
  },
};

const singleQuoted = line => `'${line.replaceAll("'", "'\\''")}'`;
const doubleQuoted = line => `"${line.replace(/["\\$`]/g, '\\$&')}"`;
const inBackticks = line => `\`${line.replace(/[\\$`]/g, '\\$&')}\``;

export const POSITIONS = {
  'alone': line => line,
  'after &&': line => `git status && ${line}`,
  'after ||': line => `false || ${line}`,
  'after ;': line => `git status; ${line}`,
  'after |': line => `echo 5 | ${line}`,
  'after a newline': line => `git status\n${line}`,
  'after cd <dir> &&': line => `cd /repo && ${line}`,
  'inside $( )': line => `echo $(${line})`,
  'inside a double-quoted $( )': line => `x="$(${line})"`,
  'inside backticks': line => `echo ${inBackticks(line)}`,
  "inside bash -c '...'": line => `bash -c ${singleQuoted(line)}`,
  'inside bash -c "..."': line => `bash -c ${doubleQuoted(line)}`,
  "inside sh -c '...'": line => `sh -c ${singleQuoted(line)}`,
  'inside sh -c "..."': line => `sh -c ${doubleQuoted(line)}`,
  'after cd, inside bash -c, after a wrapper': line => `cd /repo && sudo bash -c ${singleQuoted(`git status; ${line}`)}`,
};

// Where bash starts a command without a separator before it: after a reserved word that follows a finished test, block or loop head.
export const BLOCKS = {
  'after then, behind (( ))': line => `if ((1)) then ${line}; fi`,
  'after then, behind [[ ]]': line => `if [[ a ]] then ${line}; fi`,
  'after then, behind { }': line => `if { true; } then ${line}; fi`,
  'after then, behind ( )': line => `if(true)then ${line}; fi`,
  'after then, behind fi': line => `if if true; then true; fi then ${line}; fi`,
  'after elif and else': line => `if false; then true; elif((0))then true; else ${line}; fi`,
  'after do, behind while (( ))': line => `while ((n<3)) do ${line}; done`,
  'after do, behind until [[ ]]': line => `until [[ a ]] do ${line}; done`,
  'after do, behind for (( ))': line => `for((i=0;i<3;i++)) do ${line}; done`,
  'after do, behind for x': line => `for x do ${line}; done`,
  'after do, behind select x': line => `select x do ${line}; done`,
  'after {, behind for (( ))': line => `for ((i=0;i<3;i++)) { ${line}; }`,
  'after {, behind for x;': line => `for x; { ${line}; }`,
  'after {, behind a coproc name': line => `coproc X { ${line}; }`,
  'after while, behind a coproc name': line => `coproc X while true; do ${line}; done`,
  'after if, behind time -p': line => `time -p if ((1)) then ${line}; fi`,
  'in a case branch': line => `case a in(a) ${line};; esac`,
  'in a function': line => `f() { ${line}; }; f`,
};

export const WRAPPERS = {
  'behind env': line => `env ${line}`,
  'behind env with a variable': line => `env -u FOO BAR=1 ${line}`,
  'behind sudo': line => `sudo -u ci ${line}`,
  'behind command': line => `command ${line}`,
  'behind time': line => `time ${line}`,
  'behind nohup': line => `nohup ${line} &`,
  'behind VAR=value': line => `FOO=1 ${line}`,
};

const HAS_ITS_OWN_FORM = /^([A-Z_]+=|>|['"])|='/;

// The command once for each word and each kind of quote that leaves its meaning.
export function withAWordQuoted(words) {
  return words.flatMap((word, at) => {
    if (HAS_ITS_OWN_FORM.test(word)) return [];
    const forms = /[$`]/.test(word) ? [`"${word}"`] : [`'${word}'`, `"${word}"`, `${word[0]}"${word.slice(1)}"`, `\\${word}`];
    return forms.map(form => words.with(at, form).join(' '));
  });
}

const PUSH = 'git push --force origin main';

// Lines the guard refused while a rule read them, and that pass since #764 deleted the rule. None is in the contract: a row that
// moves back to a refusal is a decision, not a fix.
export const NOT_IN_THE_CONTRACT = {
  'a heredoc body, also when a program runs it': [
    `bash <<'EOF'\n${PUSH}\nEOF`,
    `cat <<'EOF' | sh\n${PUSH}\nEOF`,
    `ssh host <<'EOF'\n${PUSH}\nEOF`,
    `cat > a.md <<EOF\n$(${PUSH})\nEOF`,
    `git commit -m "$(cat <<'EOF'\nAdd tests for \`${PUSH}\`.\nEOF\n)"`,
  ],
  'a script the line writes and then runs': [
    `cat > s.sh <<'EOF'\n${PUSH}\nEOF\nbash s.sh`,
    `cat > .git/hooks/pre-push <<'EOF'\n${PUSH}\nEOF\ngit status`,
  ],
  'eval of a heredoc': [`eval "$(cat <<'EOF'\n${PUSH}\nEOF\n)"`],
  "an escape in $'...'": [
    "bash -c $'\\x67it push\\t--force origin main'",
    "echo x > $'/home/u/.claude/bstack/pending\\x2dverdicts/o_r__5.json'",
    "sh -c \"echo $'\\\\' ; git push --force origin main #'\"",
  ],
  'a flag or command inside ${...}': [
    'git push origin ${X:-a --force }',
    'echo ${X:-<(git push --force origin main)}',
  ],
  'a command of a program that runs its arguments, after a {} or a brace': [
    `echo x | xargs --replace={} ${PUSH}`,
    'ls | xargs -I{} gh pr merge {} --squash --admin',
    `watch /{a} ${PUSH}`,
  ],
  'a Windows cmd line': [
    `cmd /c ${PUSH}`,
    'cmd /c "echo ^>|git push origin main"',
  ],
};
