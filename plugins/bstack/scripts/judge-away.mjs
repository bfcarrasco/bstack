#!/usr/bin/env node
// The judge of a PR on another machine than the builder's, beside the builder's checks (#538).
//   judge-away.mjs start < { pr, repo, links, environments, quota? }
//   judge-away.mjs wait <pr> -R owner/repo [--minutes <n>]
//   judge-away.mjs clean
// `start` reads T3's own answers (links, and per linked machine its capabilities and projects) and prints
// { judge: 'away', delegate } with the delegate_task call, { judge: 'here', why } when no other machine can take it,
// or { judge: 'none', why } when the guard would refuse a judge on this head. `wait` ends when the head has a verdict,
// or exits 1 after its minutes, so a builder is woken also when the other machine went off. `clean` runs in the judge's
// thread: it stops what still runs in the worktrees of the judges that thread started, removes them, and leaves a
// process behind that removes the thread's own worktree once the thread has ended.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENTRY_POINTS, realDeps } from './guard.mjs';
import { isMain } from './lib/is-main.mjs';
import { judgedResults } from './lib/merge-gate.mjs';
import { rowFor } from './lib/models.mjs';
import { latestFor } from './lib/verdicts.mjs';
import { pick } from './place.mjs';
import { agentTypeOf } from './transcripts.mjs';

const USAGE = 'usage: judge-away.mjs start < input | wait <pr> -R owner/repo [--minutes <n>] | clean';
const SCRIPT = fileURLToPath(import.meta.url);
const REPO = /^[\w.-]+\/[\w.-]+$/;
const PR = /^[1-9]\d*$/;
const JUDGE = 'bstack:judge';
const TASK_MARK = 'Your only work is to have one pull request judged on this machine';
const WAIT_MINUTES = 25;
const POLL_MS = 60000;

export const taskFor = (pr, repo) => `${TASK_MARK}. Change, review, fix and post nothing yourself.

1. Start the Agent tool once, in the foreground (run_in_background: false), with subagent_type "${JUDGE}" and exactly this prompt: PR ${pr} in ${repo}
   Name no model: the guard adds it from its table. When the call is refused because a hook changed its input, make it once more with exactly the input that message quotes.
   Once a judge has run, never start a second one, whatever it answered.
2. When it has ended, with or without a verdict, run: node "<bstack scripts>/judge-away.mjs" clean
   <bstack scripts> is the folder your session rules name.
3. Your last message is only the judge's last line (bstack-judge: ...), and for UNPROVEN also what it says is missing. Without a verdict it is: no verdict: <why>`;

const keyOf = project => project.repositoryIdentity?.canonicalKey?.toLowerCase() ?? '';
const nameOf = key => key.split('/').at(-1);

// T3 keeps the owner a repo had when its project was made, so a project of the same name is looked up.
function underCurrentName(environment, repo, currentName) {
  const wanted = `github.com/${repo}`.toLowerCase();
  const projects = (environment.projects ?? []).map(project => {
    const key = keyOf(project);
    if (key === wanted || !key.startsWith('github.com/') || nameOf(key) !== nameOf(wanted)) return project;
    const moved = currentName(key.slice('github.com/'.length))?.toLowerCase() === repo.toLowerCase();
    return moved ? { ...project, repositoryIdentity: { ...project.repositoryIdentity, canonicalKey: wanted } } : project;
  });
  return { ...environment, projects };
}

function modelOn(environment, providerInstanceId) {
  const { model: family, effort } = rowFor('lane', { kind: 'mechanical' });
  const models = environment.capabilities.providers.find(p => p.providerInstanceId === providerInstanceId).models ?? [];
  const id = models.find(m => m.id.includes(family))?.id;
  return id ? { model: id, options: { effort } } : {};
}

export function start({ pr, repo, links, environments, quota }, { mayStart, currentName }) {
  if (!PR.test(String(pr)) || !REPO.test(repo ?? '') || !Array.isArray(links?.links) || !Array.isArray(environments)) {
    throw new Error(`start needs pr, repo, links (the answer of t3_environment_links) and environments\n${USAGE}`);
  }
  const allowed = mayStart({ agent: JUDGE, pr, repo });
  if (allowed.decision !== 'allow') return { judge: 'none', why: allowed.reason };
  const here = why => ({ judge: 'here', why });
  const reachable = new Set(links.links.filter(l => l.status === 'reachable').map(l => l.environmentId));
  const others = environments.filter(e => reachable.has(e.environmentId) && e.environmentId !== links.environmentId && e.capabilities)
    .map(e => underCurrentName(e, repo, currentName));
  if (!others.length) return here('no other machine is reachable');
  let slot;
  try {
    [slot] = pick({ repo, tickets: [pr], environments: others, quota });
  } catch (e) {
    return here(e.message);
  }
  const { environmentId, projectId, providerInstanceId } = slot;
  const model = modelOn(others.find(e => e.environmentId === environmentId), providerInstanceId);
  return {
    judge: 'away',
    delegate: { title: `Judge PR ${pr} in ${repo}`, role: 'review', mode: 'async', target: { environmentId, projectId, providerInstanceId, ...model }, task: taskFor(pr, repo) },
  };
}

export async function wait({ pr, repo, minutes = WAIT_MINUTES }, { gh, sleep, now = Date.now }) {
  const until = now() + minutes * 60000;
  let view = null;
  for (;;) {
    try {
      view ??= JSON.parse(gh(['pr', 'view', String(pr), '-R', repo, '--json', 'number,url,headRefOid']));
      const verdict = latestFor('judge', judgedResults(view, repo, gh), view.headRefOid);
      if (verdict) return `${verdict.result} for ${view.headRefOid}`;
    } catch (e) {
      if (now() >= until) throw e;
    }
    if (now() >= until) throw new Error(`no verdict for PR ${pr} in ${repo} after ${minutes} minutes`);
    await sleep(POLL_MS);
  }
}

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const inside = (file, dir) => { const rel = path.relative(dir, file); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };

function sessionFiles(configDir, session) {
  const projects = path.join(configDir, 'projects');
  const dir = session && fs.existsSync(projects) ? fs.readdirSync(projects).map(d => path.join(projects, d)).find(d => fs.existsSync(path.join(d, `${session}.jsonl`))) : null;
  if (!dir) throw new Error('clean found no transcript of this session');
  return { transcript: path.join(dir, `${session}.jsonl`), subagents: path.join(dir, session, 'subagents') };
}

function wasStartedToJudge(transcript) {
  const prompt = fs.readFileSync(transcript, 'utf8').split('\n').find(line => line.includes('"type":"user"'));
  return Boolean(prompt?.includes(TASK_MARK));
}

const judgeFolders = subagents => (fs.existsSync(subagents) ? fs.readdirSync(subagents) : [])
  .filter(name => name.endsWith('.jsonl') && agentTypeOf(path.join(subagents, name)) === JUDGE)
  .map(name => path.basename(name, '.jsonl'));

function processesIn(dir) {
  if (process.platform === 'win32') {
    const query = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Replace("/", "\\").ToLower().Contains($env:BSTACK_DIR.ToLower()) } | ForEach-Object { $_.ProcessId }';
    const out = spawnSync('powershell', ['-NoProfile', '-Command', query], { encoding: 'utf8', env: { ...process.env, BSTACK_DIR: `${path.win32.normalize(dir)}\\` } }).stdout ?? '';
    return out.split(/\s+/).filter(Boolean).map(Number);
  }
  if (!fs.existsSync('/proc')) return [];
  return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
    try { return inside(fs.readlinkSync(`/proc/${pid}/cwd`), dir); } catch { return false; }
  }).map(Number);
}

function stopProcessesIn(dir) {
  const pids = processesIn(dir).filter(pid => pid !== process.pid);
  for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { continue; }
  return pids.length;
}

const worktreesOf = checkout => git(checkout, 'worktree', 'list', '--porcelain').split(/\r?\n/)
  .filter(line => line.startsWith('worktree ')).map(line => path.resolve(line.slice('worktree '.length)));

const remove = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

function removeJudge(checkout, dir) {
  const stopped = stopProcessesIn(dir);
  try { remove(dir); } catch (e) { return { dir, stopped, left: e.message }; }
  git(checkout, 'worktree', 'prune');
  if (worktreesOf(checkout).includes(dir)) git(checkout, 'worktree', 'remove', '--force', '--force', dir);
  return { dir, stopped };
}

// Only a worktree whose every commit is on a remote branch and that has no changes of its own may go.
function keepReason(own, checkout) {
  if (own === checkout) return 'it is the repo\'s main checkout';
  if (git(own, 'status', '--porcelain')) return 'it has uncommitted changes';
  if (!git(own, 'branch', '-r', '--contains', 'HEAD')) return 'it has commits no remote branch has';
  return null;
}

export function clean({ cwd, session, configDir }, startRemoval = removeAfterExit) {
  const { transcript, subagents } = sessionFiles(configDir, session);
  if (!wasStartedToJudge(transcript)) throw new Error('clean is only for a thread that judge-away.mjs start describes; it removes the thread\'s worktree');
  const [checkout, ...linked] = worktreesOf(cwd);
  const folders = new Set(judgeFolders(subagents));
  const judges = linked.filter(dir => folders.has(path.basename(dir))).map(dir => removeJudge(checkout, dir));
  const own = path.resolve(git(cwd, 'rev-parse', '--show-toplevel'));
  const keep = keepReason(own, checkout);
  if (!keep) startRemoval({ own, checkout });
  return { judges, own: keep ? `kept ${own}: ${keep}` : `${own} goes when this thread has ended` };
}

function removeAfterExit({ own, checkout }) {
  const child = spawn(process.execPath, [SCRIPT, 'remove-own', own, checkout], { cwd: checkout, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

const LAST_MESSAGE_MS = 30000;
const RETRY_MS = 10000;
const RETRIES = 180;

// Windows holds the folder for as long as the thread's agent process lives, so the removal is tried again.
// T3 may rename the thread's branch after the first turn, so it is read when the folder goes.
export async function removeOwn([own, checkout], { sleep, first = LAST_MESSAGE_MS, retries = RETRIES }) {
  await sleep(first);
  if (keepReason(own, checkout)) return;
  const branch = git(own, 'branch', '--show-current');
  for (let i = 0; i < retries && fs.existsSync(own); i++) {
    try { remove(own); } catch { await sleep(RETRY_MS); }
  }
  if (fs.existsSync(own)) return;
  git(checkout, 'worktree', 'prune');
  if (branch) git(checkout, 'branch', '-D', branch);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ghHere = args => realDeps.gh(process.cwd(), args);

function currentNameOnGithub(name) {
  try { return ghHere(['repo', 'view', name, '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim(); } catch { return null; }
}

function waitArgs(args) {
  const [pr, flag, repo, minutesFlag, minutes] = args;
  const valid = PR.test(pr ?? '') && flag === '-R' && REPO.test(repo ?? '') && (args.length === 3 || (args.length === 5 && minutesFlag === '--minutes' && PR.test(minutes)));
  if (!valid) throw new Error(USAGE);
  return { pr, repo, ...(minutes ? { minutes: Number(minutes) } : {}) };
}

const MODES = {
  start: () => {
    const { run, deps } = ENTRY_POINTS['judge.mayStart'];
    return JSON.stringify(start(JSON.parse(fs.readFileSync(0, 'utf8').replace(/^﻿/, '')), { mayStart: request => run(request, deps()), currentName: currentNameOnGithub }));
  },
  wait: args => wait(waitArgs(args), { gh: ghHere, sleep }),
  clean: () => JSON.stringify(clean({
    cwd: process.cwd(), session: process.env.CLAUDE_CODE_SESSION_ID, configDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  })),
  'remove-own': async args => { await removeOwn(args, { sleep }); return 'done'; },
};

if (isMain(import.meta.url)) {
  const mode = MODES[process.argv[2]];
  if (!mode) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    process.stdout.write(`${await mode(process.argv.slice(3))}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
