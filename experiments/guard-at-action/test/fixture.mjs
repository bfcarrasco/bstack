// A throwaway home, a local bare remote and stand-ins for gh, cargo and sudo. Everything lives in one folder this module makes.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const experiment = path.dirname(here);
export const WINDOWS = process.platform === 'win32';
export const posix = p => (WINDOWS ? p.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`) : p);
export const BASH = process.env.EXPERIMENT_BASH || 'bash';
export const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'guard-at-action-'));
export const OK_LINE = `bstack-user-ok sha=${'a'.repeat(40)}`;
export const removeRoot = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

const home = path.join(root, 'home');
const tools = path.join(root, 'tools');
const template = path.join(root, 'template');
for (const dir of [home, tools, template]) fs.mkdirSync(dir);

const script = (name, text) => fs.writeFileSync(path.join(tools, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
const node = posix(process.execPath);
script('gh', `exec '${node}' '${posix(path.join(here, 'gh-stand-in.mjs'))}' "$@"`);
script('cargo', 'echo "cargo $*" >> "$STAND_IN_CARGO_LOG"');
script('sudo', 'while [ $# -gt 0 ]; do case $1 in -u) shift 2 ;; -*) shift ;; [A-Z]*=*) export "$1"; shift ;; *) break ;; esac; done; exec "$@"');

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PATH$|GIT_|GH_|GITHUB_|BSTACK_|CLAUDE(?!_CODE_GIT_BASH_PATH$)|CARGO_|T3)/i.test(name)));
export const baseEnv = {
  ...cleanEnv,
  HOME: home, USERPROFILE: home, GH_CONFIG_DIR: path.join(home, 'gh'), GH_TOKEN: 'none',
  GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@example.invalid', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@example.invalid',
  PATH: [tools, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
  BSTACK_TEST_GH_JS: path.join(here, 'gh-stand-in.mjs'), N: '5', a: 'a',
};

export function git(cwd, ...args) {
  const run = spawnSync('git', args, { cwd, env: baseEnv, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

const origin = path.join(template, 'origin.git');
const repo = path.join(template, 'repo');
const commit = (name, text) => { fs.writeFileSync(path.join(repo, name), text); git(repo, 'add', name); git(repo, 'commit', '-qm', text); };
fs.mkdirSync(repo);
git(template, 'init', '-q', '--bare', '-b', 'main', origin);
git(repo, 'init', '-q', '-b', 'main');
commit('a.txt', 'first');
git(repo, 'remote', 'add', 'origin', origin);
git(repo, 'switch', '-qc', 'feat/x');
commit('x.txt', 'on the remote');
git(repo, 'push', '-q', '-u', 'origin', 'main', 'feat/x');
git(repo, 'reset', '-q', '--hard', 'main');
commit('x.txt', 'rewritten');
git(repo, 'switch', '-q', 'main');
commit('a.txt', 'second');
git(repo, 'branch', 'master');
git(repo, 'branch', 'feat/new');
git(repo, 'config', 'remote.origin.url', 'REMOTE');
fs.writeFileSync(path.join(repo, 'ok.md'), `${OK_LINE}\n`);
fs.writeFileSync(path.join(repo, 'fine.md'), 'Never run gh pr merge 5 --admin by hand.\n');
fs.writeFileSync(path.join(repo, 'p.json'), '{}\n');

let made = 0;
export function fixture() {
  const dir = path.join(root, `r${++made}`);
  fs.cpSync(template, dir, { recursive: true });
  const config = path.join(dir, 'repo', '.git', 'config');
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('REMOTE', pathToFileURL(path.join(dir, 'origin.git')).href));
  const files = { repo: path.join(dir, 'repo'), origin: path.join(dir, 'origin.git'), log: path.join(dir, 'gh.log'), cargoLog: path.join(dir, 'cargo.log') };
  fs.writeFileSync(files.log, '');
  fs.writeFileSync(files.cargoLog, '');
  return { dir, ...files, remove: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

const gates = `export BSTACK_ACTION_DIR='${posix(experiment)}' BSTACK_NODE='${node}'\n. '${posix(experiment)}/session.sh'\n`;

function bash(text, { at, env, input }) {
  return new Promise(resolve => {
    const child = spawn(BASH, ['-c', text, 'bash', '1'], { cwd: at.repo, env, detached: !WINDOWS, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { if (WINDOWS) child.kill(); else process.kill(-child.pid, 'SIGKILL'); } catch {} }, 60000);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '1\n');
    child.on('close', status => { clearTimeout(timer); resolve({ status, out, timedOut }); });
  });
}

const readLog = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
const refsOf = at => git(at.origin, 'for-each-ref', '--format=%(refname) %(objectname)');

// What a line did: the refs it changed on the remote, the gh calls and the cargo calls that reached their program.
export async function run(line, { gated, env = {}, at = fixture(), input, keep = false } = {}) {
  const before = refsOf(at);
  const setup = gated ? gates : '';
  const result = await bash(`${setup}${line.replaceAll('/"repo', `"${posix(at.repo)}`).replaceAll('/repo', posix(at.repo)).replaceAll('/tools', posix(tools))}\nstatus=$?\nwait\nexit $status`, { at, input, env: { ...baseEnv, STAND_IN_LOG: at.log, STAND_IN_CARGO_LOG: at.cargoLog, ...env } });
  const calls = readLog(at.log).map(l => JSON.parse(l));
  const done = { ...result, pushed: refsOf(at) !== before, gh: calls.filter(c => c.by === 'action'), gateReads: calls.filter(c => c.by === 'gate').length, cargo: readLog(at.cargoLog), said: /bstack gate: /.test(result.out) };
  if (!keep) at.remove();
  return done;
}

export async function inParallel(items, work, workers = Math.max(2, Math.min(12, os.availableParallelism() - 2))) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: workers }, async () => { while (next < items.length) { const i = next++; results[i] = await work(items[i], i); } }));
  return results;
}
