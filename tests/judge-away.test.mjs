// #538: the judge of a PR runs on another linked machine as a child thread, else here, and leaves nothing behind there.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clean, start, taskFor, wait } from '../plugins/bstack/scripts/judge-away.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/judge-away.mjs', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-judge-away-')));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const MODELS = [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }];
const machine = (environmentId, key = 'github.com/o/r', canRunChildTask = true) => ({
  environmentId,
  capabilities: { providers: [{ providerInstanceId: 'acct', driverKind: 'claudeAgent', canRunChildTask, models: MODELS }] },
  projects: [{ id: `p-${environmentId}`, repositoryIdentity: { canonicalKey: key } }],
});
const links = (status = 'reachable') => ({ environmentId: 'home', links: [{ environmentId: 'away', status }] });
const ALLOW = { mayStart: () => ({ decision: 'allow' }), currentName: name => name };
const input = more => ({ pr: 7, repo: 'o/r', links: links(), environments: [machine('home'), machine('away')], ...more });

test('a reachable machine with the repo gets the judge as a child thread that names no model for it', () => {
  const { judge, delegate } = start(input(), ALLOW);
  assert.equal(judge, 'away');
  assert.deepEqual(delegate.target, { environmentId: 'away', projectId: 'p-away', providerInstanceId: 'acct', model: 'claude-haiku-5-5', options: { effort: 'low' } });
  assert.equal(delegate.mode, 'async');
  assert.match(delegate.task, /exactly this prompt: PR 7 in o\/r\n/);
  assert.match(delegate.task, /judge-away\.mjs" clean/);
  assert.doesNotMatch(delegate.title, /^[\w.-]+\/[\w.-]+#\d+/, 'a lane title would make it a build lane');
});

for (const [name, more, why] of [
  ['the machine is off', { links: links('unreachable') }, /no other machine is reachable/],
  ['no machine is linked', { links: { environmentId: 'home', links: [] } }, /no other machine is reachable/],
  ['the machine was not read', { environments: [machine('home'), { environmentId: 'away', error: 'timeout' }] }, /no other machine is reachable/],
  ['the machine lacks the repo', { environments: [machine('home'), machine('away', 'github.com/o/other')] }, /no clone of the repo/],
  ['the account is at its limit', { quota: { acct: { status: 'rejected' } } }, /at its limit/],
  ['the account cannot run a child there', { environments: [machine('away', undefined, false)] }, /no slot/],
]) {
  test(`the judge runs here when ${name}`, () => {
    const out = start(input(more), ALLOW);
    assert.equal(out.judge, 'here');
    assert.match(out.why, why);
  });
}

test('#537: a machine at its cap of builders still takes a judge, which is no builder', () => {
  const threads = [1, 2, 3, 4].map(n => ({ title: `o/r#${n} build`, status: 'running', providerInstanceId: 'acct' }));
  assert.equal(start(input({ environments: [machine('home'), { ...machine('away'), threads }] }), ALLOW).judge, 'away');
});

test('#601: the judge\'s thread gets the lean profile where the other machine has one', () => {
  const away = machine('away');
  const [normal] = away.capabilities.providers;
  away.capabilities.providers.push({ ...normal, providerInstanceId: 'acct-lean' });
  const { target } = start(input({ environments: [machine('home'), away] }), ALLOW).delegate;
  assert.deepEqual([target.providerInstanceId, target.model], ['acct-lean', 'claude-haiku-5-5']);
});

test('a head the guard refuses a judge for gets none, on no machine', () => {
  const out = start(input(), { ...ALLOW, mayStart: () => ({ decision: 'deny', reason: 'already has the judge PASS' }) });
  assert.deepEqual(out, { judge: 'none', why: 'already has the judge PASS' });
});

test('a repo that moved is found under the owner T3 still has', () => {
  const environments = [machine('away', 'github.com/old/r')];
  assert.equal(start(input({ environments }), { ...ALLOW, currentName: name => (name === 'old/r' ? 'O/R' : null) }).judge, 'away');
  assert.equal(start(input({ environments }), { ...ALLOW, currentName: () => 'someone/r' }).judge, 'here');
});

test('input that is not a round is refused', () => {
  for (const bad of [{ pr: 'x; rm' }, { repo: 'o/r/x' }, { links: undefined }, { environments: null }]) assert.throws(() => start(input(bad), ALLOW), /start needs/);
  assert.equal(spawnSync(process.execPath, [SCRIPT, 'start'], { input: '', encoding: 'utf8' }).status, 1);
});

const HEAD = 'a'.repeat(40);
const URL_ = 'https://github.com/o/r/pull/7';
const status = result => JSON.stringify({ sha: HEAD, context: 'bstack/judge', description: `${result} pr=7`, targetUrl: `${URL_}#issuecomment-1`, createdAt: '2026-12-16T12:00:00Z' });

function clockedGh(answers) {
  let at = 0;
  let asked = 0;
  const gh = args => {
    if (args[0] === 'pr') return JSON.stringify({ number: 7, url: URL_, headRefOid: HEAD });
    const answer = answers[Math.min(asked++, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { gh, sleep: async ms => { at += ms; }, now: () => at };
}

test('wait ends on the head\'s verdict, also after GitHub failed once', async () => {
  assert.equal(await wait({ pr: 7, repo: 'o/r' }, clockedGh(['', new Error('502'), status('PASS')])), `PASS for ${HEAD}`);
});

test('wait gives up after its minutes, so a machine that went off holds no PR', async () => {
  await assert.rejects(wait({ pr: 7, repo: 'o/r', minutes: 3 }, clockedGh([''])), /no verdict for PR 7 in o\/r after 3 minutes/);
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function judgedThread(name, { prompt = taskFor(7, 'o/r') } = {}) {
  const base = path.join(root, name);
  const checkout = path.join(base, 'repo');
  const own = path.join(base, 'worktrees', 'thread');
  const agents = path.join(checkout, '.claude', 'worktrees');
  fs.mkdirSync(checkout, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', path.join(base, 'origin.git')]);
  git(checkout, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.claude/\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'one');
  git(checkout, 'remote', 'add', 'origin', path.join(base, 'origin.git'));
  git(checkout, 'push', '-q', 'origin', 'main');
  git(checkout, 'worktree', 'add', '-q', '-b', 't3-branch', own);
  for (const id of ['agent-judge', 'agent-other', 'agent-stranger']) git(checkout, 'worktree', 'add', '-q', '-b', `worktree-${id}`, path.join(agents, id));
  git(path.join(agents, 'agent-judge'), 'checkout', '-q', '--detach');
  git(checkout, 'worktree', 'lock', path.join(agents, 'agent-judge'));
  fs.writeFileSync(path.join(agents, 'agent-judge', 'left.txt'), 'by the judge');
  const project = path.join(base, 'config', 'projects', 'p');
  const subagents = path.join(project, 's1', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(path.join(project, 's1.jsonl'), `${JSON.stringify({ type: 'mode' })}\n${JSON.stringify({ type: 'user', message: { content: prompt } })}\n`);
  for (const [id, agentType] of [['agent-judge', 'bstack:judge'], ['agent-other', 'bstack:worker']]) {
    fs.writeFileSync(path.join(subagents, `${id}.jsonl`), '');
    fs.writeFileSync(path.join(subagents, `${id}.meta.json`), JSON.stringify({ agentType }));
  }
  return { checkout, own, agents, where: { cwd: own, session: 's1', configDir: path.join(base, 'config') } };
}

test('clean removes the judge\'s worktree with its server, and no other agent\'s, and the thread\'s own worktree and branch', async () => {
  const { checkout, own, agents, where } = judgedThread('cleaned');
  const judge = path.join(agents, 'agent-judge');
  const script = path.join(judge, 'server.js');
  fs.writeFileSync(script, 'setInterval(() => {}, 1000)');
  const server = spawn(process.execPath, [script], { cwd: process.platform === 'win32' ? root : judge, stdio: 'ignore' });
  const ended = new Promise(resolve => server.on('exit', resolve));
  await new Promise(resolve => server.on('spawn', resolve));
  git(own, 'branch', '-m', 'renamed-by-t3');
  let out;
  try { out = clean(where); } finally { server.kill(); }
  await ended;
  assert.deepEqual(out.judges.map(j => [path.basename(j.dir), j.stopped, j.left]), [['agent-judge', 1, undefined]]);
  assert.deepEqual(fs.readdirSync(agents).sort(), ['agent-other', 'agent-stranger']);
  assert.doesNotMatch(git(checkout, 'worktree', 'list'), /agent-judge/);
  assert.deepEqual(out.own, { removed: own });
  assert.equal(fs.existsSync(own), false);
  assert.deepEqual(git(checkout, 'branch', '--format=%(refname:short)').split('\n'), ['main', 'worktree-agent-other', 'worktree-agent-stranger']);
  assert.deepEqual(clean({ ...where, cwd: checkout }), { judges: [], own: { kept: checkout, why: 'it is the repo\'s main checkout' } });
});

test('clean removes the thread\'s worktree under an agent that stands in it', async () => {
  const { checkout, own, where } = judgedThread('occupied');
  const agent = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: own, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(resolve => agent.stdout.once('data', resolve));
  try {
    assert.deepEqual(clean(where).own, { removed: own });
    assert.deepEqual(fs.existsSync(own) ? fs.readdirSync(own) : [], []);
    assert.equal(git(checkout, 'branch', '--list', 't3-branch'), '');
    assert.doesNotMatch(git(checkout, 'worktree', 'list'), /thread/);
  } finally {
    const ended = new Promise(resolve => agent.once('exit', resolve));
    agent.kill();
    await ended;
  }
});

test('clean keeps a thread worktree with work in it', () => {
  const dirty = judgedThread('dirty');
  fs.writeFileSync(path.join(dirty.own, 'work.txt'), 'x');
  assert.match(clean(dirty.where).own.why, /uncommitted changes/);
  assert.ok(fs.existsSync(path.join(dirty.own, 'work.txt')));
  const unpushed = judgedThread('unpushed');
  git(unpushed.own, 'commit', '-q', '--allow-empty', '-m', 'work');
  assert.match(clean(unpushed.where).own.why, /no remote branch has/);
});

test('clean refuses in a thread that was not started to judge, such as the builder\'s', () => {
  const { agents, where } = judgedThread('builder', { prompt: 'Build issue 538' });
  assert.throws(() => clean(where), /only for a thread/);
  assert.ok(fs.existsSync(path.join(agents, 'agent-judge')));
  assert.throws(() => clean({ ...where, session: undefined }), /no transcript/);
});
