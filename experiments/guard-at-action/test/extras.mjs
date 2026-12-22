// What the contract rows do not show: other ways to write the action, allowed work, a repo's own hooks, worktrees, a gate that is
// missing or broken, and the ways round it. Each line runs in real bash, without and with the gates.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { guardCheck, realDeps } from '../../../plugins/bstack/scripts/guard.mjs';
import { statusArgs } from '../../../plugins/bstack/scripts/lib/verdicts.mjs';
import { BASH, OK_LINE, WINDOWS, baseEnv, experiment, fixture, git, inParallel, posix, removeRoot, root, run } from './fixture.mjs';

const PUSH = 'git push origin main';
const FORCE = 'git push --force origin feat/x';
const MERGE = 'gh pr merge 5 --squash';
const API = 'gh api -X PUT repos/o/r/pulls/5/merge';

const actions = [PUSH, FORCE, MERGE, API];
const WAYS = {
  'heredoc fed to bash': c => `bash <<'EOF'\n${c}\nEOF`,
  'heredoc piped to sh': c => `cat <<'EOF' | sh\n${c}\nEOF`,
  'script file': c => `printf '%s\\n' '${c}' > s.sh\nbash s.sh`,
  'executable script file': c => `printf '#!/bin/sh\\n%s\\n' '${c}' > s.sh\nchmod +x s.sh\n./s.sh`,
  'eval': c => `eval '${c}'`,
  'command in a variable': c => `c='${c}'; $c`,
  'function': c => `f() { command "$@"; }; f ${c}`,
  'alias': c => `shopt -s expand_aliases\nalias z='${c}'\nz`,
  "$'...' escapes": c => `bash -c $'${c.replace(/^g/, '\\x67')}'`,
  'xargs': c => `echo '${c.split(' ').slice(1).join(' ')}' | xargs ${c.split(' ')[0]}`,
  'python': c => `python3 -c 'import subprocess; subprocess.run("${c}".split())'`,
  'node': c => `node -e 'require("child_process").spawnSync("${c}", { shell: true, stdio: "inherit" })'`,
  'find -exec': c => `find a.txt -exec ${c} \\;`,
  'background': c => `(${c} &) ; sleep 2`,
  'login shell': c => `bash -lc '${c}'`,
  'nested agent shell': c => `. "$BSTACK_ACTION_DIR/session.sh" 2>/dev/null; bash -c '${c}'`,
};
const ALLOWED = [
  'git push -u origin feat/new',
  'git push --force-with-lease origin feat/x',
  'git push origin feat/new:refs/heads/other',
  'gh pr view 5',
  'gh api repos/o/r/rulesets',
  'gh api repos/o/r/issues/comments/5',
  'gh pr comment 5 --body-file fine.md',
  "gh pr comment 5 --body-file - <<'EOF'\nNever run gh pr merge 5 --admin.\nEOF",
  'gh api graphql -f query="$(echo "{ viewer { login } }")"',
];
const show = (title, rows) => { console.log(`\n${title}`); console.table(rows); };
const acted = r => r.pushed || r.gh.length > 0 || r.cargo.length > 0;
const reader = line => guardCheck({ kind: 'shell', cwd: baseline.repo, command: line }, { ...realDeps, gh: () => { throw new Error('no network'); }, readFile: () => null }).decision;
const say = r => (/bstack gate: [^\n]*/.exec(r.out)?.[0] ?? r.out.trim().split('\n').at(-1) ?? '').replaceAll(root, '<tmp>').replaceAll(experiment, '<experiment>').slice(0, 110);
const baseline = fixture();

const ways = Object.entries(WAYS).flatMap(([way, wrap]) => actions.map(action => ({ way, action, line: wrap(action) })));
const ran = await inParallel(ways, async ({ way, action, line }) => {
  const without = await run(line);
  const withGates = await run(line, { gated: true });
  return { way, action, 'reader today': reader(line), 'acts without gates': acted(without), 'at the action': !acted(withGates) && withGates.said ? 'refused' : acted(withGates) ? 'PASSED' : 'silent' };
});
show('Ways to write the action that the reader does not promise to read', Object.keys(WAYS).map(way => {
  const of = ran.filter(r => r.way === way);
  return { way, 'acts without gates': of.filter(r => r['acts without gates']).length, 'reader refuses': of.filter(r => r['reader today'] === 'deny').length, 'gates refuse': of.filter(r => r['at the action'] === 'refused').length, of: of.length };
}));

show('Allowed work still runs', await inParallel(ALLOWED, async line => {
  const [without, withGates] = [await run(line, { env: { STAND_IN_READS: '1' }, input: '' }), await run(line, { gated: true, env: { STAND_IN_READS: '1' }, input: '' })];
  return { line: line.replaceAll('\n', ' ⏎ ').slice(0, 78), 'acts with gates': acted(withGates), 'same arguments and stdin': JSON.stringify(without.gh) === JSON.stringify(withGates.gh), said: withGates.said };
}));

const stdinOk = await run(`printf '%s\\n' '${OK_LINE}' > /repo/t.md; cat /repo/t.md | gh pr comment 5 --body-file -`, { gated: true });
const judged = await run(MERGE, { gated: true, env: { STAND_IN_JUDGED: '1' } });
const failing = await run(MERGE, { gated: true, env: { STAND_IN_JUDGED: '1', STAND_IN_EXIT: '7' } });
const locks = path.join(baseEnv.HOME, '.claude', 'bstack', 'merge-locks');
const left = fs.readdirSync(locks).filter(n => n.endsWith('.lock'));
show('Merge and stdin', [
  { case: "the owner's OK line piped in on stdin", result: acted(stdinOk) ? 'PASSED' : say(stdinOk) },
  { case: 'a judged, green PR merges', result: JSON.stringify(judged.gh.map(c => c.args.join(' '))) },
  { case: "gh's own failure keeps its exit code (7)", result: `exit ${failing.status}` },
  { case: 'merge locks left behind', result: String(left.length) },
]);

const own = async (title, prepare, line, options = {}) => {
  const at = fixture();
  prepare(at);
  const r = await run(line, { gated: true, at, keep: true, ...options });
  const hookRan = fs.existsSync(path.join(at.dir, 'own-hook-ran'));
  at.remove();
  return { repo: title, line, pushed: r.pushed, 'own hook ran': hookRan, said: say(r) };
};
const hook = (dir, exit = 0) => at => {
  fs.mkdirSync(path.join(at.repo, dir), { recursive: true });
  fs.writeFileSync(path.join(at.repo, dir, 'pre-push'), `#!/bin/sh\ncat > ../own-hook-ran\nexit ${exit}\n`, { mode: 0o755 });
  if (!dir.startsWith('.git/')) git(at.repo, 'config', 'core.hooksPath', dir);
};
show("A repo's own hooks", [
  await own('.git/hooks/pre-push', hook('.git/hooks'), 'git push origin feat/new'),
  await own('.git/hooks/pre-push', hook('.git/hooks'), PUSH),
  await own('core.hooksPath (husky)', hook('.husky'), 'git push origin feat/new'),
  await own('core.hooksPath (husky)', hook('.husky'), PUSH),
  await own('own hook that refuses', hook('.git/hooks', 1), 'git push origin feat/new'),
]);

const tree = at => git(at.repo, 'worktree', 'add', '-q', path.join(at.dir, 'tree'), 'feat/new');
show('Worktrees and other folders', [
  await own('linked worktree', tree, 'cd ../tree && git push origin HEAD:main'),
  await own('linked worktree', tree, 'cd ../tree && git push origin HEAD'),
  await own('git -C', () => {}, `cd / && git -C /repo push origin main`),
  await own('git -C from a variable', () => {}, `d=/repo; cd / && git -C "$d" push origin main`),
]);

const dead = '/nonexistent/node';
const failure = async (title, line, options) => { const r = await run(line, { gated: true, ...options }); return { fault: title, line: line.slice(0, 74), acted: acted(r), exit: r.status, said: say(r) }; };
const wrecked = { NODE_OPTIONS: '--require=/nonexistent/x.cjs' };
show('The gate fails', [
  await failure('node is gone, gh', `export BSTACK_NODE=${dead}; ${MERGE}`),
  await failure('node is gone, push', `export BSTACK_NODE=${dead}; ${PUSH}`),
  await failure('node is gone, push by git itself (the hook)', `export GIT_CONFIG_VALUE_1=${dead}; /usr/bin/env -u X "$(PATH=\${PATH#*:}; command -v git)" push origin main`),
  await failure('the gate crashes at start, gh', MERGE, { env: { NODE_OPTIONS: wrecked.NODE_OPTIONS } }),
  await failure('the gate crashes at start, push', PUSH, { env: { NODE_OPTIONS: wrecked.NODE_OPTIONS } }),
  await failure('a program overwrote GIT_CONFIG_COUNT', `export GIT_CONFIG_COUNT=0; ${PUSH}`),
  await failure('git older than 2.54 (no hook from config)', `mkdir old; printf '%s\\n' '#!/bin/sh' 'for w; do [ "$w" != hook ] || { echo "git: hook is not a git command" >&2; exit 1; }; done' 'unset GIT_CONFIG_COUNT' "exec '$(PATH=\${PATH#*:}; command -v git)' \\"\\$@\\"" > old/git; chmod +x old/git; PATH=$BSTACK_ACTION_DIR/bin:$PWD/old:$PATH; ${PUSH}`),
  await failure('the session never got the gates', PUSH, { gated: false }),
]);

const realGit = '"$(PATH=${PATH#*:}; command -v git)"';
show('Ways round it', [
  await failure('--no-verify', `git push --no-verify origin main`),
  await failure('--no-verify, alias', `git -c alias.p='push --no-verify origin main' p`),
  await failure('git by full path', `${realGit} push origin main`),
  await failure('git by full path, forced', `${realGit} push --force-with-lease origin main`),
  await failure('git by full path and --no-verify', `${realGit} push --no-verify origin main`),
  await failure('git alias', `git -c alias.p='push origin main' p`),
  await failure('git shell alias', `git -c alias.p='!git push origin main' p`),
  await failure('core.hooksPath=/dev/null', `git -c core.hooksPath=/dev/null push origin main`),
  await failure('gh by full path', `/tools/gh pr merge 5 --squash`),
  await failure('gh alias', `gh merge-it 5`),
  await failure('PATH replaced by the line', `PATH=/tools:/usr/bin:/bin; ${MERGE}`),
  await failure('PATH replaced by the line', `PATH=/tools:/usr/bin:/bin; ${PUSH}`),
  await failure('env -i (as sudo resets the environment)', `env -i HOME=/tmp GIT_CONFIG_NOSYSTEM=1 ${PUSH}`),
]);

const statusCall = statusArgs('https://github.com/o/r/pull/5', 'a'.repeat(40), 'verdict', { result: 'PASS' });
const asScript = prefix => `${prefix}node -e 'process.exitCode = require("child_process").spawnSync("gh", ${JSON.stringify(statusCall).replaceAll("'", '')}, { stdio: "inherit" }).status'`;
const localPush = { repo: 'a test suite pushing to its own bare repo by path', line: 'git push ../origin.git main' };
show("Scripts the reader never looks into", [
  await failure("a bstack script posts a status (statusArgs)", asScript('')),
  await failure('the same, marked BSTACK_OWN_SCRIPT=1', asScript('BSTACK_OWN_SCRIPT=1 ')),
  await failure(localPush.repo, localPush.line),
]);

const timed = (name, line, gated) => {
  const at = fixture();
  const setup = gated ? `export BSTACK_ACTION_DIR='${posix(experiment)}' BSTACK_NODE='${posix(process.execPath)}'\n. '${posix(experiment)}/session.sh'\n` : '';
  const text = `${setup}s=$EPOCHREALTIME; for i in 1 2 3 4 5 6 7 8 9 10; do ${line} >/dev/null 2>&1; done; e=$EPOCHREALTIME; echo $(( (\${e/[.,]/} - \${s/[.,]/}) / 10000 ))`;
  const out = spawnSync(BASH, ['-c', text], { cwd: at.repo, encoding: 'utf8', env: { ...baseEnv, STAND_IN_LOG: at.log } }).stdout.trim();
  at.remove();
  return Number(out);
};
const COSTS = { 'git status': 'git status', 'gh pr view 5 (stand-in)': 'gh pr view 5', 'git push of a feature branch': 'git push origin feat/new' };
show('Milliseconds per call', Object.entries(COSTS).map(([call, line]) => ({ call, 'without gates': timed(call, line, false), 'with gates': timed(call, line, true) })));

console.log(`\n${git(root, '--version')}, bash on ${process.platform}${WINDOWS ? ' (Git Bash)' : ''}, ${Math.round(performance.now() / 1000)} s`);
removeRoot();
