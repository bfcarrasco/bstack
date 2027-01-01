// #595: one command takes a committed branch to a pushed PR with its checks running, and prints the one next step. GitHub is
// held in memory; every test asks land what it would print.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newHandle, runningNow, start, stateOf } from '../plugins/bstack/scripts/bounded-run.mjs';
import { land, withClosesKept } from '../plugins/bstack/scripts/land.mjs';
import { addsOnlyBase, cleanUp } from '../plugins/bstack/scripts/lib/land-cleanup.mjs';
import { leftoverFolders } from '../plugins/bstack/scripts/lib/leftover-folders.mjs';
import { lastPacketIn } from '../plugins/bstack/scripts/judge-packet.mjs';
import { LOCK_TTL_MS, mergeLock } from '../plugins/bstack/scripts/lib/merge-lock.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { FINDING, WITHDRAWN, isBaseRead, reportWith } from './github-statuses.mjs';
import { memoryRepo, realRepo } from './land-git.mjs';

const LAND = fileURLToPath(new URL('../plugins/bstack/scripts/land.mjs', import.meta.url));
const tmp = fs.realpathSync.native(tempFolder('bstack-land-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

for (const name of ['XDG_CACHE_HOME', 'LOCALAPPDATA']) process.env[name] = path.join(tmp, 'cache');

const REPO = 'o/r';
const CHECKS = 'bstack/checks';
const RECORD = 'Orders can be added from the list.\n\nWhy: adding one took three pages.\nAudience: user';
const BODY = '## Change\n\nOrders can be added from the list.\n\nWhy: adding one took three pages.\nAudience: user\n\n## Request\n\nAdd it.\n\nCloses #5\n\n## Verification\n\n```\n1 passed\n```\n';
const OPEN = ['--body', 'body.md', '--title', 'feat(app): add it'];
const LOCKFILE = { 'package-lock.json': '{}\n' };
let made = 0;

function world({ files = {}, base = {}, body = BODY, real = false } = {}) {
  const dir = path.join(tmp, String(made++));
  const repo = real ? realRepo(dir) : memoryRepo();
  repo.commit('base', { 'a.js': 'const a = 1;\n', '.github/bstack-checks.txt': 'npm test\n', ...base });
  repo.push('main');
  repo.branch('feat/it');
  let head = repo.commit('change', Object.keys(files).length ? files : { 'b.js': 'export const b = 2;\n' });

  const hub = { prs: [], statuses: {}, rollup: [], comments: [], mergeable: 'MERGEABLE', down: null, calls: [], pushes: 0, tickets: { 5: 'OPEN' }, closes: [5], merges: 0, parents: {}, fetchFails: [], holds: [], reports: {} };
  const shaped = pr => ({ ...pr, headRefName: 'feat/it', headRefOid: pr.merged ?? repo.remote('feat/it'), closingIssuesReferences: Object.keys(hub.tickets).map(n => ({ number: Number(n), url: `https://github.com/${hub.ticketHome ?? REPO}/issues/${n}` })), mergeable: hub.mergeable, comments: hub.comments, isCrossRepository: false, statusCheckRollup: [...hub.rollup, ...(hub.statuses[repo.remote('feat/it')] ?? []).slice(0, 1).map(s => ({ __typename: 'StatusContext', context: s.context, state: s.state.toUpperCase() }))] });
  // What GitHub does when PR `n` merges at `sha`.
  const merged = (n, sha) => { hub.merges++; Object.assign(hub.prs[n - 1], { state: 'MERGED', merged: sha, mergeCommit: { oid: repo.squash(sha) } }); for (const ticket of hub.closes) hub.tickets[ticket] = 'CLOSED'; };
  const baseTip = () => repo.remote('main');
  const open = fields => hub.prs.push({ number: hub.prs.length + 1, url: `https://github.com/${REPO}/pull/${hub.prs.length + 1}`, state: 'OPEN', baseRefName: 'main', ...fields });
  const judged = [];
  let clock = Date.parse('2026-12-17T12:00:00Z');
  const gh = (args, { input } = {}) => {
    const call = args.join(' ');
    hub.calls.push(call);
    if (hub.down?.test(call)) throw new Error('error connecting to api.github.com');
    if (call.startsWith('repo view')) return JSON.stringify({ nameWithOwner: REPO, defaultBranchRef: { name: 'main' } });
    if (call.startsWith('pr list')) return JSON.stringify(hub.prs.filter(pr => !call.includes('--state open') || pr.state === 'OPEN').map(shaped));
    if (call.startsWith('pr diff')) return repo.git(['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', `${baseTip()}...${repo.remote('feat/it')}`]);
    if (call.startsWith('pr merge')) {
      if (hub.refuses) throw Object.assign(new Error(hub.refuses), {});
      assert.equal(args[args.indexOf('--match-head-commit') + 1], repo.remote('feat/it'));
      hub.squashBody = args[args.indexOf('--body') + 1];
      hub.squashSubject = args[args.indexOf('--subject') + 1];
      merged(Number(args[2]), repo.remote('feat/it'));
      if (hub.silent) { hub.down = /./; throw new Error('error connecting to api.github.com'); }
      return '';
    }
    if (call.startsWith('issue view') && call.endsWith('--json parent')) return JSON.stringify({ parent: hub.parents[args[2].split('/').at(-1)] ?? null });
    if (call.startsWith('issue view')) return JSON.stringify({ state: hub.tickets[args[2].split('/').at(-1)] });
    if (call.startsWith('pr view')) return JSON.stringify(shaped(hub.prs.find(pr => pr.number === Number(args[2]))));
    if (call.startsWith('api user')) return 'me\n';
    const report = /^api repos\/o\/r\/issues\/comments\/(\d+) /.exec(call)?.[1];
    if (report) return JSON.stringify({ author: 'me', body: hub.reports[report] });
    if (call.startsWith('api graphql')) return judged.map(j => JSON.stringify(j)).join('\n');
    if (call.startsWith('api -X POST') && call.includes('/labels')) return '["fast-lane"]';
    if (call.startsWith('api -X POST')) { const { title, body: text, base: baseRefName } = JSON.parse(input); open({ title, body: text, baseRefName }); return JSON.stringify({ number: hub.prs.length }); }
    if (call.startsWith('api -X PATCH')) { Object.assign(hub.prs.at(-1), JSON.parse(input)); return '{}'; }
    if (args[1]?.startsWith(`repos/${REPO}/statuses/`)) {
      const field = name => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
      if (field('context') === CHECKS) post(args[1].split('/').at(-1), field('state'), field('description'));
      return '{}';
    }
    const history = args[1] === '--paginate' && /\/commits\/([0-9a-f]{40})\/statuses/.exec(args[2])?.[1];
    if (history) return judged.filter(j => j.sha === history).map(j => JSON.stringify(j)).join('\n');
    if (/\/commits\/[0-9a-f]{40}\/statuses/.test(args[1])) return JSON.stringify(hub.statuses[args[1].split('/')[4]] ?? []);
    const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
    if (endpoint === `repos/${REPO}`) return args.includes('.default_branch') ? 'main\n' : REPO;
    const policy = /\/contents\/(.+)\?ref=main$/.exec(endpoint)?.[1];
    if (policy) { try { return repo.git(['show', `${baseTip()}:${policy}`]); } catch { throw new Error('gh: Not Found (HTTP 404)'); } }
    const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(endpoint)?.[1];
    if (compared) return repo.git(['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', `${baseTip()}...${compared}`]);
    const lacks = isBaseRead(args) && /\/compare\/([0-9a-f]{40})\.\.\.main$/.exec(endpoint)?.[1];
    if (lacks) return JSON.stringify({ ahead: Number(repo.git(['rev-list', '--count', `${lacks}..${baseTip()}`])), paths: repo.git(['diff', '--name-only', '--no-renames', '-z', `${lacks}...${baseTip()}`]).split('\0').filter(Boolean) });
    if (/\/pulls\/\d+\/commits/.test(endpoint)) return repo.git(['rev-list', '--parents', `${baseTip()}..${repo.remote('feat/it')}`]);
    if (call.startsWith('run view')) return 'check\tTests\t2026-12-17T12:00:00Z not ok 3 - adds\ncheck\tTests\t2026-12-17T12:00:01Z # fail 1\n';
    throw new Error(`unexpected gh ${call}`);
  };
  const post = (sha, state, description) => (hub.statuses[sha] ??= []).unshift({ context: CHECKS, state, description, created_at: new Date(clock).toISOString() });
  const runs = { started: [], states: {}, start: (command, handle) => { runs.started.push({ command, handle }); runs.states[handle] = { running: true, code: null, log: path.join(dir, handle, 'output.log') }; }, stateOf: handle => runs.states[handle] ?? null, running: () => runs.started.filter(({ handle }) => runs.states[handle]?.running).map(({ command, handle }) => ({ command, handle, cwd: '/memory' })) };
  const lock = mergeLock(path.join(dir, 'locks'), () => clock);
  const trees = { previews: [] };
  const deps = {
    gate: { gh: (_cwd, args) => gh(args), git: () => { throw new Error('no git'); }, mergeLock: lock, readFile: () => null, postComment: (_cwd, _url, text) => { if (hub.refusesComments) throw new Error('error connecting to api.github.com'); hub.comments.push({ author: { login: 'me' }, createdAt: new Date(clock).toISOString(), body: text }); }, postStatus: () => {} },
    folder: { exists: () => repo.hasTree(), hasFiles: () => true }, leftovers: leftoverFolders(path.join(dir, 'leftovers')),
    stopPreview: at => { trees.previews.push(at); return hub.previewStays ?? null; },
    git: (args, options) => {
      if (args[0] === 'push') hub.pushes++;
      const fails = args[0] === 'fetch' && hub.fetchFails.shift();
      if (fails) throw Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${fails}\n`), { status: 128, stderr: `${fails}\n` });
      return repo.git(args, options);
    },
    hold: ms => hub.holds.push(ms),
    gh, runs, machine: 'here', env: {}, now: () => clock, pause: async ms => { clock += ms; await hub.onPause?.(); },
    readFile: file => (file === 'body.md' ? body : null), judgeModel: () => 'sonnet',
  };
  return {
    repo, hub, runs, deps, post, lock, trees, merged, head: () => head, tick: ms => (clock += ms),
    commit: (...args) => (head = repo.commit(...args)),
    baseMoves: files => { repo.checkout('main'); repo.commit('base moves', files); repo.push('main'); repo.checkout('feat/it'); },
    see: () => (head = repo.remote('feat/it')),
    mergeBase: () => (head = repo.merge('main')),
    judge: (result, sha = head, by = '', comment = '') => judged.push({ sha, context: 'bstack/judge', description: `${result} pr=1${by}`, targetUrl: `https://github.com/${REPO}/pull/1${comment && `#issuecomment-${comment}`}`, createdAt: new Date(clock).toISOString() }),
    end: (state, description, log = '') => {
      const { handle } = runs.started.at(-1);
      const run = runs.states[handle];
      fs.mkdirSync(path.dirname(run.log), { recursive: true });
      fs.writeFileSync(run.log, `${log}${description ? `bstack/checks: ${description}\n` : ''}`);
      Object.assign(run, { running: false, code: state === 'success' ? 0 : 1 });
      if (description) post(head, state, description);
    },
    land: (...argv) => land(argv, deps),
  };
}

const opened = async (options, ...argv) => { const w = world(options); const first = await w.land(...OPEN, ...argv); return { w, first }; };

test('a committed branch is pushed, gets its PR and its checks, and the judge call comes while they run', async () => {
  const { w, first: { answer, code } } = await opened({ real: true });
  assert.equal(code, 0);
  assert.equal(w.repo.remote('feat/it'), w.head());
  assert.deepEqual(w.hub.prs.map(({ title, body, baseRefName }) => ({ title, body, baseRefName })), [{ title: 'feat(app): add it', body: BODY, baseRefName: 'main' }]);
  assert.equal(w.runs.started.length, 1);
  assert.match(w.runs.started[0].command.join(' ').replaceAll('\\', '/'), /\/checks\.mjs --pr 1 -R o\/r$/);
  assert.equal(answer.next, 'judge');
  assert.equal(answer.state, 'checks-running');
  assert.deepEqual(answer.judge, { agent: 'bstack:judge', prompt: 'PR 1 in o/r', model: 'sonnet' });
  assert.match(answer.wait.why, /t3_background_wait/);
  assert.match(answer.wait.command, new RegExp(`land\\.mjs" wait 1 ${w.head()}$`));
  assert.deepEqual([answer.pr, answer.head, answer.tier], [1, w.head(), 1]);
});

test('run twice, it opens no second PR, pushes the head once and starts the checks once, and still gives the judge call', async () => {
  const { w, first } = await opened();
  for (const argv of [OPEN, []]) assert.deepEqual((await w.land(...argv)).answer, first.answer);
  assert.deepEqual([w.hub.prs.length, w.hub.pushes, w.runs.started.length], [1, 1, 1]);
  assert.equal(w.hub.calls.filter(c => c.startsWith('api -X')).length, 1);
});

for (const [step, at] of [['the push and the PR', /^api -X POST/], ['the PR and the checks', /^api repos\/o\/r\/statuses\//], ['the read of the PR and its checks', /^pr view/]]) {
  test(`stopped between ${step}, GitHub away: it says so, exits 1, and the same command goes on from there`, async () => {
    const w = world();
    w.hub.down = at;
    const { answer, code } = await w.land(...OPEN);
    assert.equal(code, 1);
    assert.equal(answer.state, 'github-unreachable');
    assert.match(answer.error, /error connecting/);
    assert.match(answer.command, /land\.mjs" --body body\.md --title "feat\(app\): add it"$/);
    assert.equal(w.runs.started.length, 0);
    w.hub.down = null;
    assert.equal((await w.land(...OPEN)).answer.next, 'judge');
    assert.deepEqual([w.hub.prs.length, w.hub.pushes, w.runs.started.length], [1, 1, 1]);
  });
}

test('GitHub not answering at all changes nothing', async () => {
  const w = world();
  w.hub.down = /./;
  const { answer, code } = await w.land(...OPEN);
  assert.deepEqual([code, answer.state, w.hub.pushes, w.hub.prs.length, w.runs.started.length], [1, 'github-unreachable', 0, 0, 0]);
});

const MISSING_REF = "fatal: couldn't find remote ref refs/heads/main";
const NO_NETWORK = "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com";

const LOST_LOCK = "error: cannot lock ref 'refs/remotes/origin/main': is at 59e918a but expected 10b05cf";

for (const fails of [MISSING_REF, NO_NETWORK, LOST_LOCK]) {
  test(`a fetch that fails once with "${fails.slice(7, 40)}…" is run again after a short wait, and land goes on`, async () => {
    const w = world();
    w.hub.fetchFails = [fails];
    const { answer, code } = await w.land(...OPEN);
    assert.deepEqual([code, answer.next, w.hub.fetchFails.length, w.hub.holds.length], [0, 'judge', 0, 1]);
  });
}

test('a fetch that fails twice stops land with the git error, and pushes nothing', async () => {
  const w = world();
  w.hub.fetchFails = [MISSING_REF, MISSING_REF];
  const { answer, code } = await w.land(...OPEN);
  assert.deepEqual([code, answer.state, answer.next, w.hub.holds.length, w.hub.pushes], [1, 'failed', 'fix', 1, 0]);
  assert.match(answer.error, /couldn't find remote ref refs\/heads\/main/);
});

test('#848: the fetch after the merge that loses the ref lock to another lane is run again, and land answers merged', async () => {
  const w = await ready();
  const { git } = w.deps;
  let lost = false;
  w.deps.git = (args, options) => {
    if (args[0] === 'fetch' && w.hub.merges && !lost) { lost = true; w.hub.fetchFails = [LOST_LOCK]; }
    return git(args, options);
  };
  assert.deepEqual([...brief(await w.land()), w.hub.merges, w.hub.fetchFails.length, w.hub.holds.length], ['done', 'merged', 1, 0, 1]);
});

test('a fetch that fails otherwise is not run again', async () => {
  const w = world();
  w.hub.fetchFails = ["fatal: 'origin' does not appear to be a git repository"];
  const { answer, code } = await w.land(...OPEN);
  assert.deepEqual([code, answer.state, w.hub.holds.length], [1, 'failed', 0]);
});

test('checks whose run was killed, or never started, start again, and a run on another machine is waited for', async () => {
  const { w } = await opened();
  for (const state of [{ running: false, code: null, log: 'x' }, null]) {
    w.runs.states[w.runs.started.at(-1).handle] = state;
    assert.equal((await w.land()).answer.next, 'judge');
  }
  assert.equal(w.runs.started.length, 3);
  w.post(w.head(), 'pending', 'running on away as 0123abcd');
  assert.equal((await w.land()).answer.state, 'checks-running');
  assert.equal(w.runs.started.length, 3);
});

test('#831: a comment baseline without a checks file starts no checks run, and a green, judged PR that adds comment lines merges', async () => {
  const { w } = await opened({ base: { '.github/bstack-checks.txt': null, '.github/workflows/ci.yml': 'on: pull_request\n', [`.github/comment-${'baseline'}.json`]: '{"files":{"a.js":0}}\n' }, files: { 'a.js': '// one\nconst a = 1;\n' } });
  w.hub.rollup = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
  w.judge('PASS tier=1');
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, w.hub.merges, w.runs.started.length], ['done', 'merged', 1, 0]);
});

test('a green status from elsewhere is no check of a repo with no checks file and no workflow: the judged PR does not merge', async () => {
  const preview = state => [{ __typename: 'StatusContext', context: 'deploy/preview', state }];
  const { w } = await opened({ base: { '.github/bstack-checks.txt': null } });
  w.hub.rollup = preview('SUCCESS');
  w.judge('PASS tier=1');
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, w.hub.merges], ['fix', 'no-checks', 0]);
  assert.match(answer.why, /nothing can gate this PR/);
  w.hub.rollup = preview('FAILURE');
  assert.equal((await w.land()).answer.state, 'checks-failed');
});

test('a PR someone closed is a question for the owner, and nothing is pushed', async () => {
  const { w } = await opened();
  w.hub.prs[0].state = 'CLOSED';
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  const { answer } = await w.land(...OPEN);
  assert.deepEqual([answer.next, answer.state, answer.pr], ['owner', 'pr-closed', 1]);
  assert.match(answer.question, /closed without a merge/);
  assert.deepEqual([w.hub.pushes, w.hub.prs.length], [1, 1]);
});

test('a PR someone merged is done, and commits after the merge belong on a fresh branch', async () => {
  const { w } = await opened();
  Object.assign(w.hub.prs[0], { state: 'MERGED', merged: w.head() });
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  const { answer } = await w.land(...OPEN);
  assert.deepEqual([answer.next, answer.state, w.hub.pushes], ['fix', 'merged-before', 1]);
  w.end('failure', null);
  w.repo.reset(w.hub.prs[0].merged);
  w.hub.tickets[5] = 'CLOSED';
  assert.deepEqual(['done', 'merged'], (({ next, state }) => [next, state])((await w.land()).answer));
});

test('a head that moved on the remote is merged by the builder, never pushed over', async () => {
  const { w } = await opened();
  const mine = w.head();
  w.commit('from elsewhere', { 'c.js': 'export const c = 3;\n' });
  w.repo.push('feat/it');
  w.repo.reset(mine);
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answer.command], ['fix', 'head-moved', 'git pull --no-rebase origin feat/it']);
  assert.equal(w.hub.pushes, 1);
});

test('#905: a new commit is on the PR while the checks of the commit before it still run, and its own checks wait for them', async () => {
  const { w } = await opened();
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  const { answer: early } = await w.land('--title', 'feat: more');
  assert.deepEqual([early.next, early.state, w.hub.pushes, w.runs.started.length], ['wait', 'other-checks-running', 2, 1]);
  assert.deepEqual([w.repo.remote('feat/it'), early.head, w.hub.prs[0].title], [w.head(), w.head(), 'feat: more']);
  assert.match(early.command, new RegExp(`bounded-run\\.mjs" wait ${w.runs.started[0].handle}$`));
  assert.match(early.why, /t3_background_wait/);
  w.end('failure', null);
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.head, w.hub.prs.length, w.hub.pushes, w.runs.started.length], ['judge', w.head(), 1, 2, 2]);
});

test('failed checks give the failed command and its decisive lines', async () => {
  const { w } = await opened();
  w.end('failure', '1 of 1 failed: npm test', 'ok 1 - a\nError: b is wrong\nFAILED (exit 1): npm test\n');
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answer.failed[0].command], ['fix', 'checks-failed', 'npm test']);
  assert.ok(answer.failed[0].lines.includes('Error: b is wrong'));
  assert.equal(w.runs.started.length, 1);
});

test('checks that ended without a status on the head are a fix with the reason, not a new run', async () => {
  const { w } = await opened();
  w.end('failure', null, 'could not post bstack/checks: HTTP 403\n');
  const { answer } = await w.land();
  assert.equal(answer.state, 'checks-not-posted');
  assert.match(answer.lines.join('\n'), /HTTP 403/);
  assert.match(answer.command, /checks\.mjs" --pr 1 -R o\/r$/);
  assert.equal(w.runs.started.length, 1);
});

for (const [what, code, log, failed] of [
  ['passed', 'success', 'bstack/checks: 2 commands passed\nnot posted: a check changed the tree\n'],
  ['failed', 'failure', 'not ok 3 - adds\nFAILED (exit 1): npm test\nbstack/checks: 1 of 2 failed: npm test\nnot posted: a check changed the tree\n', 'npm test'],
]) {
  test(`#876: checks that ${what} and posted nothing give the result and the reason, not the names of passing tests`, async () => {
    const { w } = await opened();
    const passing = Array.from({ length: 263 }, (_, i) => `# Subtest: ${i}: a FAIL is a round of fixes\nok ${i} - ${i}: a FAIL is a round of fixes\n`).join('');
    w.end(code, null, `${passing}${log}`);
    const { answer } = await w.land();
    assert.equal(answer.state, 'checks-not-posted');
    assert.deepEqual(answer.lines, log.trim().split('\n').slice(-2));
    assert.equal(answer.failed?.[0].command, failed);
    if (failed) assert.ok(answer.failed[0].lines.includes('not ok 3 - adds'));
  });
}

test('#875: land starts the checks and merges beside the worktree of an agent, which the repo does not ignore, on real git', async () => {
  const w = world({ real: true });
  const agent = path.join(w.repo.main, '.claude/worktrees/agent-a1');
  w.repo.git(['worktree', 'add', '-q', '--detach', agent, 'main']);
  assert.equal((await w.land(...OPEN)).answer.state, 'checks-running');
  w.end('success', '1 command passed');
  w.judge('PASS');
  const { answer } = await w.land();
  assert.deepEqual([answer.state, answer.left], ['merged', undefined]);
  assert.ok(fs.existsSync(agent));
});

test('a commit made while the checks run leads to land, with the check that failed when one did', async () => {
  for (const [log, state, failed] of [['bstack/checks: 1 command passed\n', 'head-moved'], ['FAILED (exit 1): npm test\nbstack/checks: 1 of 1 failed: npm test\n', 'checks-failed', 'npm test']]) {
    const { w } = await opened();
    const first = w.head();
    w.commit('more', { 'c.js': 'export const c = 3;\n' });
    w.end('failure', null, log);
    const { answer } = await w.land('wait', '1', first);
    assert.deepEqual([answer.next, answer.state, answer.failed?.[0].command], ['fix', state, failed]);
    assert.match(answer.command, /land\.mjs"$/);
    assert.equal((await w.land()).answer.next, 'judge');
  }
});

test('a rerun by hand that fails elsewhere is reported by its own result, not by the log of the first run', async () => {
  const { w } = await opened();
  w.end('failure', '1 of 2 failed: npm test', 'FAILED (exit 1): npm test\n');
  w.post(w.head(), 'failure', '1 of 2 failed: npm run types');
  const { failed } = (await w.land()).answer;
  assert.deepEqual([failed.length, failed[0].command], [1, 'npm run types']);
});

for (const [why, setUp, reason] of [
  ['GitHub does not call the PR mergeable', w => { w.hub.mergeable = 'UNKNOWN'; }, /UNKNOWN, not MERGEABLE/],
  ['checks and judge share a cargo target dir', w => { w.commit('cargo', { '.github/bstack-checks.txt': 'cargo test\n' }); w.deps.env = { CARGO_TARGET_DIR: '/shared' }; }, /shared cargo target dir/],
]) {
  test(`the judge waits for the checks when ${why}, and is called once they are green`, async () => {
    const w = world();
    setUp(w);
    const { answer } = await w.land(...OPEN);
    assert.equal(answer.next, 'wait');
    assert.match(answer.command, /land\.mjs" wait 1 [0-9a-f]{40}$/);
    assert.match(answer.why, /t3_background_wait/);
    assert.match(answer.judge, reason);
    w.end('success', '1 command passed');
    assert.deepEqual((({ next, state }) => [next, state])((await w.land()).answer), ['judge', 'checks-green']);
  });
}

test('#905: one land call takes a documents-only PR to done and starts no checks, also when main changed the same file and a lockfile', async () => {
  for (const moved of [false, true]) {
    const docs = world({ files: { 'README.md': 'Hello\n' } });
    if (moved) docs.baseMoves({ 'README.md': 'Hello\n', ...LOCKFILE });
    const { answer } = await docs.land(...OPEN);
    assert.deepEqual([answer.next, answer.state, docs.hub.merges, docs.runs.started.length, answer.head], ['done', 'merged', 1, 0, docs.head()]);
  }
});

test('#905: a documents-only PR whose workflow GitHub requires waits for that workflow, then merges', async () => {
  const w = world({ base: { '.github/workflows/ci.yml': 'on: pull_request\n' }, files: { 'README.md': 'Hello\n' } });
  w.hub.refuses = 'X Pull request o/r#1 is not mergeable: the base branch policy prohibits the merge.';
  const { answer } = await w.land(...OPEN);
  assert.deepEqual([answer.next, answer.state, w.runs.started.length], ['wait', 'checks-running', 0]);
  assert.match(answer.command, /land\.mjs" wait 1 [0-9a-f]{40}$/);
  const run = (status, conclusion) => [{ __typename: 'CheckRun', name: 'check', status, conclusion }];
  w.hub.rollup = run('IN_PROGRESS', '');
  w.hub.onPause = () => { w.hub.rollup = run('COMPLETED', 'SUCCESS'); };
  assert.deepEqual(brief(await w.land('wait', '1', w.head())), ['land', 'ready-to-merge']);
  assert.deepEqual([...brief(await w.land()), w.hub.merges], ['fix', 'merge-failed', 0]);
  w.hub.refuses = null;
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('a fast-lane head gets no judge call', async () => {
  const lane = world({ base: { '.github/bstack-exposure.txt': 'internal\n' }, files: { 'app/orders.py': 'x = 1\n' } });
  assert.equal((await lane.land(...OPEN)).answer.next, 'wait');
  lane.end('success', '1 command passed');
  assert.deepEqual([(await lane.land()).answer.next, lane.hub.merges], ['done', 1]);
});

test('a verdict on the head, also one carried over a merge of the base, is not asked for again', async () => {
  const { w } = await opened();
  w.judge('PASS tier=1');
  w.end('success', '1 command passed');
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  w.mergeBase();
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state], ['wait', 'checks-running']);
  w.end('success', '1 command passed');
  w.commit('own change', { 'b.js': 'export const b = 3;\n' });
  assert.equal((await w.land()).answer.next, 'judge');
});

test('a FAIL waits for the checks and is then one round of fixes; UNPROVEN goes to the owner', async () => {
  const { w } = await opened();
  w.judge('FAIL tier=1 blocking=1');
  assert.equal((await w.land()).answer.next, 'wait');
  w.end('success', '1 command passed');
  assert.deepEqual((({ next, state }) => [next, state])((await w.land()).answer), ['fix', 'judged-fail']);

  const other = (await opened()).w;
  other.judge('UNPROVEN tier=1 missing=a Windows machine');
  const unproven = (await other.land()).answer;
  assert.deepEqual([unproven.next, unproven.state], ['owner', 'unproven']);
  assert.match(unproven.question, /a Windows machine/);
});

test('#614: a FAIL whose report GitHub does not answer for waits for GitHub, never leaves the findings out', async () => {
  const { w } = await opened();
  w.hub.reports[71] = commentBody({ result: 'FAIL', tier: 1, blocking: 1 }, w.head(), reportWith([FINDING]));
  w.judge('FAIL tier=1 blocking=1', w.head(), '', 71);
  w.end('success', '1 command passed');
  w.hub.down = /issues\/comments\/71 /;
  const { answer, code } = await w.land();
  assert.deepEqual([code, answer.next, answer.state], [1, 'wait', 'github-unreachable']);
  w.hub.down = null;
  const fix = (await w.land()).answer;
  assert.deepEqual([fix.next, fix.state, fix.findings.map(f => f.id)], ['fix', 'judged-fail', ['F1']]);
});

const YES = 'Ja, merge den.\nOgså selvom noget står åbent.';
const answers = w => w.hub.comments.map(c => c.body).filter(body => body.startsWith('<!-- bstack-owner-ok'));
const cappedAt = async () => {
  const { w } = await opened();
  for (const n of [1, 2, 3]) {
    w.end('success', '1 command passed');
    w.judge('FAIL tier=1 blocking=1');
    if (n === 3) break;
    w.commit(`fix ${n}`, { 'b.js': `export const b = ${n + 2};\n` });
    assert.equal((await w.land()).answer.next, 'judge');
  }
  return w;
};

test('#901: after three FAILs land stops as capped; a fix gets a fourth judge, and its PASS merges without an OK', async () => {
  const w = await cappedAt();
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, w.hub.merges], ['owner', 'capped', 0]);
  assert.match(answer.question, /One more round, a smaller change, closing the PR, or merging it as it is\?/);
  w.commit('fix 3', { 'b.js': 'export const b = 9;\n' });
  assert.equal((await w.land()).answer.next, 'judge');
  w.judge('PASS tier=1');
  w.end('success', '1 command passed');
  assert.deepEqual([...brief(await w.land()), w.hub.merges, answers(w)], ['done', 'merged', 1, []]);
});

test('PR 923 F1: after three FAILs an UNPROVEN on a merge of main still gives the owner the open findings', async () => {
  const w = await cappedAt();
  w.hub.reports[73] = commentBody({ result: 'FAIL', tier: 1, blocking: 1 }, w.head(), reportWith([FINDING]));
  w.tick(1000);
  w.judge('FAIL tier=1 blocking=1', w.head(), '', 73);
  w.baseMoves(LOCKFILE);
  w.mergeBase();
  await w.land();
  w.end('success', '1 command passed');
  w.tick(1000);
  w.judge('UNPROVEN tier=1 missing=a phone');
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answer.findings.map(f => f.id)], ['owner', 'capped', ['F1']]);
  assert.match(answer.question, /could not run this proof here: a phone/);
});

test('PR 923 F3: an UNPROVEN that withdraws the disputed finding leaves land the question about the missing proof', async () => {
  const { w } = await opened();
  w.end('success', '1 command passed');
  w.hub.reports[71] = commentBody({ result: 'FAIL', tier: 1, blocking: 1 }, w.head(), reportWith([FINDING]));
  w.judge('FAIL tier=1 blocking=1', w.head(), '', 71);
  w.tick(1000);
  w.hub.reports[72] = commentBody({ result: 'UNPROVEN', tier: 1, missing: 'a phone' }, w.head(), reportWith([WITHDRAWN]));
  w.judge('UNPROVEN tier=1 missing=a phone', w.head(), '', 72);
  assert.deepEqual(brief(await w.land()), ['owner', 'unproven']);
  w.tick(1000);
  w.judge('PASS tier=1');
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('#901: a second judge of a disputed FAIL on the same version clears it only when its report names the finding', async () => {
  for (const [ruled, expected] of [[[], ['fix', 'judged-fail']], [[WITHDRAWN], ['done', 'merged']]]) {
    const { w } = await opened();
    w.end('success', '1 command passed');
    w.hub.reports[71] = commentBody({ result: 'FAIL', tier: 1, blocking: 1 }, w.head(), reportWith([FINDING]));
    w.judge('FAIL tier=1 blocking=1', w.head(), '', 71);
    w.tick(1000);
    w.hub.reports[72] = commentBody({ result: 'PASS', tier: 1 }, w.head(), reportWith(ruled));
    w.judge('PASS tier=1', w.head(), '', 72);
    assert.deepEqual(brief(await w.land()), expected);
  }
});

const lined = (first, last) => `${[first, ...Array.from({ length: 12 }, (_, i) => `export const s${i} = ${i};`), last].join('\n')}\n`;
for (const [what, moved, mergedIn, own = {}] of [
  ['another file', { 'z.js': 'const z = 1;\n' }, false],
  ['a file the PR also changes', { 'shared.js': lined('// main', '// base') }, true],
  ['a lockfile', LOCKFILE, true],
  ['a manifest', { 'tools/pyproject.toml': '[project]\n' }, true],
  ['a migration, and so did the PR', { 'migrations/3.sql': 'CREATE TABLE b (id int);\n' }, true, { 'migrations/2.sql': 'CREATE TABLE a (id int);\n' }],
  ['a migration, and the PR has none', { 'migrations/3.sql': 'CREATE TABLE b (id int);\n' }, false],
  ['so many files that GitHub\'s list may be cut off', Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`many/${i}.txt`, `${i}\n`])), true],
]) {
  test(`#901: main changed ${what}: ${mergedIn ? 'land merges main in, the checks run again, and the verdict follows' : 'the PR merges as it was judged'}`, async () => {
    const { w } = await opened({ real: 'shared.js' in moved, base: { 'shared.js': lined('// base', '// base') }, files: { 'shared.js': lined('// base', '// pr'), ...own } });
    w.judge(`PASS tier=${Object.keys(own).length ? 2 : 1}`);
    w.end('success', '1 command passed');
    const judged = w.head();
    w.baseMoves(moved);
    if (mergedIn) {
      assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
      assert.notEqual(w.see(), judged);
      assert.equal(w.runs.started.length, 2);
      w.end('success', '1 command passed');
    }
    const { answer } = await w.land();
    assert.deepEqual([answer.next, answer.state, answer.head, w.runs.started.length], ['done', 'merged', w.head(), mergedIn ? 2 : 1]);
  });
}

test('#898: one land command records the owner\'s words on the head land asked about, and merges it', async () => {
  const w = await cappedAt();
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, w.hub.merges], ['owner', 'capped', 0]);
  assert.match(answer.command, /land\.mjs" --owner-said "<the owner's words>"$/);
  assert.doesNotMatch(`${answer.question} ${answer.why}`, /[0-9a-f]{40}/);
  const head = w.head();
  assert.deepEqual(brief(await w.land('--owner-said', YES)), ['done', 'merged']);
  assert.deepEqual(answers(w), [`<!-- bstack-owner-ok v1 -->\nbstack-owner-ok sha=${head}\n\n> Ja, merge den.\n> Også selvom noget står åbent.\n`]);
});

test('#898: a merge of main that land makes gets the owner\'s answer again, a change of the PR gets a fresh judge', async () => {
  const w = await cappedAt();
  w.baseMoves(LOCKFILE);
  assert.deepEqual(brief(await w.land('--owner-said', YES)), ['wait', 'checks-running']);
  const asked = w.head();
  w.see();
  assert.notEqual(w.head(), asked);
  w.end('success', '1 command passed');
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
  const [first, second] = answers(w);
  assert.equal(second, first.replace(asked, w.head()));

  const changed = await cappedAt();
  changed.hub.refuses = 'GraphQL: something (mergePullRequest)';
  assert.deepEqual(brief(await changed.land('--owner-said', YES)), ['fix', 'merge-failed']);
  changed.hub.refuses = null;
  changed.commit('own change', { 'b.js': 'export const b = 4;\n' });
  assert.deepEqual([(await changed.land('--owner-said', YES)).answer.next, changed.hub.merges, answers(changed).length], ['judge', 0, 1], 'an answer does not count for a version nobody asked about');
});

test('#898: when the answer cannot be written on the merge of main, the next run makes both', async () => {
  const w = await cappedAt();
  w.hub.refuses = 'GraphQL: something (mergePullRequest)';
  await w.land('--owner-said', YES);
  w.hub.refuses = null;
  w.baseMoves(LOCKFILE);
  w.hub.refusesComments = true;
  assert.deepEqual(brief(await w.land()), ['wait', 'github-unreachable']);
  assert.equal(w.repo.git(['rev-parse', 'HEAD']).trim(), w.head());
  w.hub.refusesComments = false;
  assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
  assert.equal(answers(w).length, 2);
});

test('#898: an answer land did not ask for is not written', async () => {
  const { w } = await opened();
  assert.equal((await w.land('--owner-said', YES)).answer.next, 'judge');
  assert.deepEqual(answers(w), []);
  assert.deepEqual((await w.land('--owner-said', ' ')).answer.problems, ['--owner-said is empty: give the owner\'s own words']);
});

test('#645 F1: the owner\'s answer covers the UNPROVEN it saw, not a fresh UNPROVEN after it', async () => {
  const okd = async () => {
    const { w } = await opened();
    w.judge('UNPROVEN tier=1 missing=a phone');
    w.end('success', '1 command passed');
    w.baseMoves(LOCKFILE);
    assert.deepEqual(brief(await w.land('--owner-said', YES)), ['wait', 'checks-running']);
    w.see();
    w.end('success', '1 command passed');
    return w;
  };
  assert.deepEqual(brief(await (await okd()).land()), ['done', 'merged']);
  const fresh = await okd();
  fresh.tick(1000);
  fresh.judge('UNPROVEN tier=1 missing=a car');
  const { answer } = await fresh.land();
  assert.deepEqual([answer.next, answer.state, fresh.hub.merges], ['owner', 'unproven', 0]);
  assert.match(answer.question, /a car/);
});

test('PR 914 F1: the owner\'s yes to a loosened check does not cover a judge FAIL that came after it', async () => {
  const { w } = await opened({ real: true, base: { 'shared.js': lined('// base', '// base') }, files: { '.github/risk-paths.txt': 'a.js\n', 'shared.js': lined('// base', '// pr') } });
  for (const n of [1, 2]) {
    w.judge('FAIL tier=2 loosens=yes blocking=1');
    w.commit(`fix ${n}`, { 'b.js': `export const b = ${n + 5};\n` });
    await w.land();
  }
  w.tick(1000);
  w.judge('PASS tier=2 loosens=yes');
  w.end('success', '1 command passed');
  assert.deepEqual(brief(await w.land()), ['owner', 'owner-ok']);
  w.baseMoves({ 'shared.js': lined('// moved', '// base') });
  assert.equal((await w.land('--owner-said', YES)).answer.state, 'checks-running');
  assert.equal(answers(w).length, 2);
  w.see();
  w.end('success', '1 command passed');
  w.tick(1000);
  w.judge('FAIL tier=2 loosens=yes blocking=1');
  assert.deepEqual([...brief(await w.land()), w.hub.merges], ['owner', 'capped', 0]);
});

// A policy change in a file that main changes too: the owner answers `before`, land merges main in, and a new judge answers `after`.
const answeredThenJudged = async (before, after) => {
  const { w } = await opened({ real: true, base: { 'shared.js': lined('// base', '// base') }, files: { '.github/risk-paths.txt': 'a.js\n', 'shared.js': lined('// base', '// pr') } });
  w.judge(before);
  w.end('success', '1 command passed');
  w.tick(1000);
  const asked = brief(await w.land());
  w.baseMoves({ 'shared.js': lined('// moved', '// base') });
  assert.deepEqual(brief(await w.land('--owner-said', YES)), ['wait', 'checks-running']);
  assert.equal(answers(w).length, 2);
  w.see();
  w.end('success', '1 command passed');
  w.tick(1000);
  w.judge(after);
  return { w, asked };
};

test('#917: a yes to an unproven policy change does not cover a loosened check a later judge reports', async () => {
  for (const loosens of ['', ' loosens=no', ' loosens=yes']) {
    const { w, asked } = await answeredThenJudged(`UNPROVEN tier=2${loosens} missing=a phone`, 'PASS tier=2 loosens=yes');
    assert.deepEqual(asked, ['owner', 'unproven']);
    const { answer } = await w.land();
    assert.deepEqual([answer.next, answer.state, w.hub.merges], ['owner', 'owner-ok', 0], loosens);
    assert.match(answer.question, /loosens a check/);
    w.tick(1000);
    assert.deepEqual(brief(await w.land('--owner-said', YES)), ['done', 'merged']);
  }
});

test('#917: a yes to a loosened check holds when land merges main in and the new judge says the same', async () => {
  const { w, asked } = await answeredThenJudged('PASS tier=2 loosens=yes', 'PASS tier=2 loosens=yes');
  assert.deepEqual(asked, ['owner', 'owner-ok']);
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('a change of the risk policy needs the owner after its verdict', async () => {
  const { w, first } = await opened({ files: { '.github/risk-paths.txt': 'a.js\n' } });
  assert.deepEqual([first.answer.next, first.answer.tier], ['judge', 2]);
  w.judge('PASS tier=2');
  w.end('success', '1 command passed');
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state], ['owner', 'owner-ok']);
  assert.deepEqual(brief(await w.land('--owner-said', YES)), ['done', 'merged']);
});

test('#881: land merges a policy change the judge calls not looser, and asks the owner about any other', async () => {
  const judgedAs = async result => {
    const { w } = await opened({ files: { '.github/risk-paths.txt': 'a.js\n' } });
    w.judge(result);
    w.end('success', '1 command passed');
    return { w, answer: (await w.land()).answer };
  };
  assert.deepEqual((({ next, state }) => [next, state])((await judgedAs('PASS tier=2 loosens=no')).answer), ['done', 'merged']);
  const { w, answer } = await judgedAs('PASS tier=2 loosens=yes');
  assert.deepEqual([answer.next, answer.state, w.hub.merges], ['owner', 'owner-ok', 0]);
  assert.match(answer.question, /a judge says it loosens a check.*plain language/);
});

test('a conflict with the base is a fix that names the files, before anything is pushed', async () => {
  const w = world({ files: { 'a.js': 'const a = 2;\n' }, real: true });
  w.baseMoves({ 'a.js': 'const a = 3;\n' });
  const { answer } = await w.land(...OPEN);
  assert.deepEqual([answer.next, answer.state, answer.files, w.hub.pushes], ['fix', 'conflict', ['a.js'], 0]);
});

test('a repo gated by a workflow waits for it, and a failed job gives its lines without a look at the base', async () => {
  const w = world({ base: { '.github/bstack-checks.txt': '# none\n', '.github/workflows/ci.yml': 'on: pull_request\n' } });
  const run = more => [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/1/job/2', ...more }];
  assert.equal((await w.land(...OPEN)).answer.next, 'judge');
  assert.equal(w.runs.started.length, 0);
  w.hub.rollup = run({ status: 'IN_PROGRESS', conclusion: '' });
  assert.equal((await w.land()).answer.next, 'judge');
  w.hub.rollup = run();
  const { answer } = await w.land();
  assert.deepEqual([answer.state, answer.failed[0].command, answer.failed[0].lines[0]], ['checks-failed', 'gh run view --job 2 -R o/r --log-failed', 'not ok 3 - adds']);
  assert.ok(!w.hub.calls.some(call => call.includes('/check-runs')));
});

test('wait answers when the checks of its head ended, outlives a GitHub that is away, and neither pushes nor starts', async () => {
  const { w } = await opened();
  const { handle } = w.runs.started[0];
  let pauses = 0;
  w.hub.onPause = () => {
    pauses++;
    w.hub.down = pauses === 2 ? /^pr view/ : null;
    if (pauses === 4) w.end('success', '1 command passed');
  };
  const { answer } = await w.land('wait', '1', w.head());
  assert.deepEqual([answer.next, answer.state], ['judge', 'checks-green']);
  assert.equal(w.runs.started.length, 1);
  w.hub.onPause = null;
  w.hub.statuses = {};
  w.runs.states[handle] = null;
  assert.deepEqual(brief(await w.land('wait', '1', w.head())), ['land', 'checks-lost']);
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  w.repo.push('feat/it');
  assert.deepEqual(brief(await w.land('wait', '1', 'a'.repeat(40))), ['land', 'head-moved']);
  assert.deepEqual([w.hub.pushes, w.runs.started.length], [1, 1]);
});

test('input land refuses exits 2, says all that is missing, and leaves GitHub as it was', async () => {
  const w = world({ body: ' \n' });
  const bad = await w.land('--body', 'body.md', '--title', ' ');
  assert.deepEqual([bad.code, bad.answer.next, bad.answer.problems.length], [2, 'fix', 2]);
  assert.match((await w.land()).answer.problems.join('; '), /--title.*--body/);
  assert.match((await w.land('--body', 'gone.md', '--title', 'fix: x')).answer.problems[0], /cannot read the body file gone\.md/);
  const good = world();
  good.repo.leave('left.txt');
  assert.match((await good.land(...OPEN)).answer.problems[0], /uncommitted or untracked/);
  good.repo.checkout('main');
  assert.match((await good.land(...OPEN)).answer.problems[0], /main is a base branch/);
  assert.deepEqual([w.hub.pushes, good.hub.pushes, w.hub.prs.length, good.hub.prs.length], [0, 0, 0, 0]);
});

test('a detached HEAD with other work never touches the PR of the branch before it', async () => {
  for (const ended of [true, false]) {
    const { w } = await opened();
    if (ended) w.end('success', '1 command passed');
    w.repo.detach('origin/main');
    w.repo.workDetached();
    const { answer, code } = await w.land('--body', 'body.md', '--title', 'fix: other work');
    assert.equal(code, 2);
    assert.match(answer.problems[0], /HEAD is on no branch/);
    assert.equal(w.hub.prs[0].title, 'feat(app): add it');
  }
});

test('another base than the open PR has is refused, not a second PR', async () => {
  const { w } = await opened();
  const { answer, code } = await w.land('--base', 'release');
  assert.equal(code, 2);
  assert.match(answer.problems[0], /PR #1 of feat\/it goes into main, not release/);
  assert.equal(w.hub.prs.length, 1);
});

for (const [state, ended] of [['MERGED', head => ({ merged: head })], ['CLOSED', () => ({})]]) {
  test(`a PR ${state.toLowerCase()} into main does not count for --base release: a PR into release is opened (#620)`, async () => {
    const { w } = await opened();
    Object.assign(w.hub.prs[0], { state, ...ended(w.head()) });
    w.repo.checkout('main');
    w.repo.branch('release');
    w.repo.push('release');
    w.repo.checkout('feat/it');
    const { answer, code } = await w.land(...OPEN, '--base', 'release');
    assert.deepEqual([code, answer.next, answer.pr], [0, 'judge', 2]);
    assert.deepEqual(w.hub.prs.map(({ state, baseRefName }) => [state, baseRefName]), [[state, 'main'], ['OPEN', 'release']]);
  });
}

// --- the second half (#596) ---
const ready = async options => {
  const { w } = await opened(options);
  w.judge('PASS tier=1');
  w.end('success', '1 command passed');
  return w;
};
const brief = ({ answer: { next, state } }) => [next, state];

test('a judged, green head is merged, read back, cleaned up and its ticket read as closed, after a fresh base when the base moved', async () => {
  const w = await ready();
  const first = w.head();
  w.baseMoves(LOCKFILE);
  const { answer: fresh } = await w.land();
  assert.deepEqual([fresh.next, fresh.state, w.hub.merges], ['wait', 'checks-running', 0]);
  assert.match(fresh.then, /land\.mjs"$/);
  assert.notEqual(w.see(), first);
  assert.equal(fresh.head, w.head());
  w.end('success', '1 command passed');
  const { answer, code } = await w.land();
  assert.equal(code, 0);
  const kept = [{ what: '/memory', why: 'the shell stands in it, so it waits on origin/main for the next branch (git switch -c <branch>). Once the session is done with it, run the command', command: 'git -C "/main" worktree remove "/memory"' }];
  assert.deepEqual(answer, { state: 'merged', next: 'done', pr: 1, url: 'https://github.com/o/r/pull/1', head: w.head(), commit: w.repo.remote('main'), tickets: ['#5'], removed: ['origin/feat/it', 'feat/it'], gone: [], kept });
  assert.deepEqual([w.repo.remote('feat/it'), w.repo.hasTree(), w.repo.git(['rev-parse', 'HEAD']), w.trees], [null, true, w.repo.remote('main'), { previews: [] }]);
  assert.ok(w.lock.take(REPO, { pr: 'other', head: 'x' }, () => false).held, 'the merge lock is free again');
});

test('the clean-up on real git: branch, worktree and remote branch are gone, the main checkout is left alone, and again it finds nothing', () => {
  const repo = realRepo(path.join(tmp, String(made++)));
  repo.commit('base', { 'a.js': 'a\n' });
  repo.push('main');
  repo.branch('feat/it');
  const head = repo.commit('change', { 'b.js': 'b\n' });
  repo.push('feat/it');
  repo.checkout('main');
  const tree = path.join(path.dirname(repo.main), 'tree').replaceAll('\\', '/');
  repo.git(['worktree', 'add', '-q', tree, 'feat/it']);
  const deps = { git: repo.git, folder: { exists: fs.existsSync, hasFiles: () => true }, stopPreview: () => null };
  const merged = { branch: 'feat/it', head, baseName: 'main', usedBy: [], here: repo.main.replaceAll('\\', '/') };
  assert.deepEqual(cleanUp(merged, deps), { removed: ['origin/feat/it', tree, 'feat/it'], gone: [], left: [] });
  assert.deepEqual([repo.remote('feat/it'), fs.existsSync(tree)], [null, false]);
  assert.deepEqual(cleanUp(merged, deps), { removed: [], gone: ['origin/feat/it', 'feat/it'], left: [] });
});

test('#871, #873: the worktrees and branches the judges of the merged PR left are gone, on real git; what may hold work, or is not theirs, stays', () => {
  const repo = realRepo(path.join(tmp, String(made++)));
  repo.commit('base', { 'a.js': 'a\n' });
  repo.push('main');
  repo.branch('feat/it');
  const first = repo.commit('change', { 'b.js': 'b\n' });
  const head = repo.commit('fix', { 'b.js': 'c\n' });
  repo.push('feat/it');
  repo.checkout('main');
  repo.commit('not pushed', { 'c.js': 'c\n' });
  const main = repo.main.replaceAll('\\', '/');
  const [url, other] = [7, 8].map(n => `https://github.com/o/r/pull/${n}`);
  const agent = (id, judged, sha = head) => {
    const tree = `${main}/.claude/worktrees/agent-${id}`;
    repo.git(['worktree', 'add', '-q', '-b', `worktree-agent-${id}`, tree, 'main']);
    const inTree = args => repo.git(['-C', tree, ...args]);
    inTree(['checkout', '-q', '--detach', sha]);
    if (judged) {
      const dir = path.resolve(tree, inTree(['rev-parse', '--git-path', 'bstack-judge-packet']).trim());
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'last.json'), JSON.stringify({ url: judged, head: sha }));
    }
    return { tree, inTree, branch: `worktree-agent-${id}` };
  };
  const rounds = [agent('a1', url, first), agent('a2', url)];
  const running = agent('b1', url);
  repo.git(['worktree', 'lock', '--reason', 'claude agent b1', running.tree]);
  const changed = agent('b2', url);
  fs.writeFileSync(path.join(changed.tree, 'notes.txt'), 'x\n');
  const committed = agent('b3', url);
  committed.inTree(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'work']);
  const foreign = [agent('c1', other), agent('c2', null), agent('c3', url)];
  const stopped = [];
  const deps = { git: repo.git, judgedIn: tree => lastPacketIn(tree, repo.git), folder: { exists: fs.existsSync, hasFiles: () => true }, stopPreview: tree => { stopped.push(tree); return null; } };
  const merged = { url, branch: 'feat/it', head, baseName: 'main', usedBy: [], here: foreign[2].tree };
  const branches = () => repo.git(['branch', '--list', 'worktree-agent-*', '--format=%(refname:short)']).trim().split('\n');

  const { removed, left } = cleanUp(merged, deps);
  assert.deepEqual(removed, ['origin/feat/it', ...rounds.flatMap(r => [r.tree, r.branch]), 'feat/it']);
  assert.deepEqual(left.map(l => l.what), [running.tree, changed.tree, committed.tree]);
  assert.match(left.map(l => l.why).join('\n'), /locked.*claude agent b1\n.*uncommitted or untracked.*\n.*commit that is on no other branch/);
  assert.deepEqual(stopped, rounds.map(r => r.tree), 'the preview of a judge that still runs is not stopped');
  assert.deepEqual([...rounds, running, changed, committed, ...foreign].map(t => fs.existsSync(t.tree)), [false, false, true, true, true, true, true, true]);
  assert.deepEqual(branches(), [running, changed, committed, ...foreign].map(t => t.branch));

  repo.git(['worktree', 'unlock', running.tree]);
  fs.rmSync(path.join(changed.tree, 'notes.txt'));
  committed.inTree(['checkout', '-q', '--detach', head]);
  assert.deepEqual(cleanUp(merged, deps).left, []);
  assert.deepEqual(cleanUp(merged, deps), { removed: [], gone: ['origin/feat/it', 'feat/it'], left: [] });
  assert.deepEqual(branches(), foreign.map(t => t.branch));
});

test('#639: two tickets as two PRs from one lane worktree, on real git: the worktree the shell stands in stays for the next branch', () => {
  const repo = realRepo(path.join(tmp, String(made++)));
  repo.commit('base', { 'a.js': 'a\n' });
  repo.push('main');
  const tree = path.join(path.dirname(repo.main), 'lane').replaceAll('\\', '/');
  repo.git(['worktree', 'add', '-q', '-b', 'feat/one', tree, 'main']);
  repo.detach('main');
  const inTree = args => repo.git(['-C', tree, ...args]);
  const build = (branch, file) => {
    fs.writeFileSync(path.join(tree, file), `${file}\n`);
    inTree(['add', '-A']);
    inTree(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', branch]);
    inTree(['push', '-q', 'origin', branch]);
    const head = inTree(['rev-parse', 'HEAD']).trim();
    repo.git(['push', '-q', 'origin', `${head}:refs/heads/main`]);
    inTree(['fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    return head;
  };
  const deps = { git: repo.git, folder: { exists: fs.existsSync, hasFiles: () => true }, stopPreview: () => assert.fail('the kept worktree keeps its preview'), leftovers: leftoverFolders(path.join(path.dirname(repo.main), 'leftovers')) };
  const remove = `git -C "${repo.main.replaceAll('\\', '/')}" worktree remove "${tree}"`;
  for (const [branch, file] of [['feat/one', 'one.js'], ['feat/two', 'two.js']]) {
    if (branch === 'feat/two') inTree(['switch', '-q', '-c', branch, 'origin/main']);
    const head = build(branch, file);
    const cleaned = cleanUp({ branch, head, baseName: 'main', usedBy: [], here: tree }, deps);
    assert.deepEqual([cleaned.removed, cleaned.left, cleaned.kept.map(k => [k.what, k.command])], [[`origin/${branch}`, branch], [], [[tree, remove]]], branch);
    assert.deepEqual([fs.existsSync(tree), inTree(['rev-parse', 'HEAD']).trim(), inTree(['branch', '--show-current']).trim(), repo.remote(branch)], [true, head, '', null], branch);
    assert.equal(repo.git(['branch', '--list', branch]).trim(), '', `${branch} is gone, and no worktree is on it`);
  }
  repo.git(['switch', '-q', 'main']);
  assert.equal(repo.git(['branch', '--show-current']).trim(), 'main', 'the main checkout can still take the base branch');
  repo.git(['-C', repo.main, 'worktree', 'remove', tree]);
  assert.equal(fs.existsSync(tree), false, 'the command land gives removes it once the session is done');
});

test('#585: the worktree a lane removes while its own shell stands in it leaves no folder after the next land run; a folder with a file stays', async () => {
  const repo = realRepo(path.join(tmp, String(made++)));
  repo.commit('base', { 'a.js': 'a\n' });
  repo.push('main');
  const tree = path.join(path.dirname(repo.main), 'lane').replaceAll('\\', '/');
  repo.git(['worktree', 'add', '-q', '-b', 'feat/one', tree, 'main']);
  const head = repo.git(['-C', tree, 'rev-parse', 'HEAD']).trim();
  const leftovers = leftoverFolders(path.join(path.dirname(repo.main), 'leftovers'));
  const deps = { git: repo.git, folder: { exists: fs.existsSync, hasFiles: () => true }, stopPreview: () => null, leftovers };
  const { kept: [{ command }] } = cleanUp({ branch: 'feat/one', head, baseName: 'main', usedBy: [], here: tree }, deps);

  const shell = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: tree, stdio: 'ignore' });
  await once(shell, 'spawn');
  spawnSync(command, { shell: true });
  assert.equal(repo.git(['worktree', 'list', '--porcelain']).includes(tree), false, 'git forgets the worktree');

  const held = path.join(path.dirname(repo.main), 'held');
  fs.mkdirSync(path.join(held, 'sub', 'empty'), { recursive: true });
  fs.writeFileSync(path.join(held, 'sub', 'notes.txt'), 'x\n');
  leftovers.add(held);
  const w = world();
  w.deps.leftovers = leftovers;
  await w.land(...OPEN);
  shell.kill();
  await once(shell, 'exit');
  await w.land();
  assert.deepEqual([fs.existsSync(tree), fs.readFileSync(path.join(held, 'sub', 'notes.txt'), 'utf8'), fs.existsSync(path.join(held, 'sub', 'empty'))], [false, 'x\n', true]);
});

test('a second worktree on the merged branch, a dead lane\'s with changes, keeps the branch, on real git', () => {
  const repo = realRepo(path.join(tmp, String(made++)));
  repo.commit('base', { 'a.js': 'a\n' });
  repo.push('main');
  repo.branch('feat/it');
  const head = repo.commit('change', { 'b.js': 'b\n' });
  repo.push('feat/it');
  repo.checkout('main');
  const [done, dead] = ['a-done', 'b-dead'].map(name => path.join(path.dirname(repo.main), name).replaceAll('\\', '/'));
  for (const tree of [done, dead]) repo.git(['worktree', 'add', '-q', '-f', tree, 'feat/it']);
  fs.writeFileSync(path.join(dead, 'notes.txt'), 'x\n');
  const deps = { git: repo.git, folder: { exists: fs.existsSync, hasFiles: () => true }, stopPreview: () => null };
  const cleaned = cleanUp({ branch: 'feat/it', head, baseName: 'main', usedBy: [], here: repo.main.replaceAll('\\', '/') }, deps);
  assert.deepEqual([cleaned.removed, cleaned.left.map(l => l.what)], [['origin/feat/it', done], [dead, 'feat/it']]);
  assert.deepEqual([repo.git(['-C', dead, 'branch', '--show-current']).trim(), repo.git(['rev-parse', 'feat/it']).trim()], ['feat/it', head]);
});

test('a tip with nothing but merges of the base as git makes them has no work of its own, on real git: images and lines near the base\'s too', () => {
  const repo = realRepo(path.join(tmp, String(made++)));
  const lines = (...changed) => [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `${n}${changed.includes(n) ? ' changed' : ''}\n`).join('');
  repo.commit('base', { 'a.txt': lines() });
  repo.branch('feat/it');
  const head = repo.commit('change', { 'img.png': 'a\0b\n', 'a.txt': lines(5) });
  repo.checkout('main');
  repo.commit('base moves', { 'a.txt': lines(8) });
  repo.checkout('feat/it');
  const tip = repo.merge('main');
  const holds = sha => addsOnlyBase(repo.git, 'main', head, sha);
  assert.deepEqual([holds(head), holds(tip)], [true, true]);
  fs.writeFileSync(path.join(repo.main, 'own.txt'), 'work\n');
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '--amend', '--no-edit']);
  assert.equal(holds(repo.git(['rev-parse', 'HEAD']).trim()), false, 'a file added to the merge commit is work');
  repo.reset(tip);
  assert.equal(holds(repo.commit('more', { 'own.txt': 'work\n' })), false);
});

test('land refuses what the merge gate refuses, with its reason, and merges nothing', async () => {
  const other = { pr: 'https://github.com/o/r/pull/7', head: '7'.repeat(40) };
  for (const [what, make, expected, reason] of [
    ['no verdict', async () => { const { w } = await opened(); w.end('success', '1 command passed'); return w; }, ['judge', 'checks-green'], /no verdict for head/],
    ['red checks', async () => { const { w } = await opened(); w.judge('PASS tier=1'); w.end('failure', '1 of 1 failed: npm test'); return w; }, ['fix', 'checks-failed'], /CI is not green/],
    ['a FAIL', async () => { const { w } = await opened(); w.judge('FAIL tier=1 blocking=1'); w.end('success', '1 command passed'); return w; }, ['fix', 'judged-fail'], /is FAIL/],
    ['another merge running', async () => { const w = await ready(); w.lock.take(REPO, other, () => false); const { gh } = w.deps.gate; w.deps.gate.gh = (cwd, args) => (args[2] === other.pr ? '{"state":"OPEN"}' : gh(cwd, args)); return w; }, ['wait', 'other-merge-running'], /holds the merge lock/],
    ['a changed PR diff', async () => { const w = await ready(); w.commit('own change', { 'b.js': 'export const b = 3;\n' }); await w.land(); w.end('success', '1 command passed'); return w; }, ['judge', 'checks-green'], /no verdict for head/],
  ]) {
    const w = await make();
    const { answer } = await w.land();
    assert.deepEqual([answer.next, answer.state], expected, what);
    assert.match(answer.gate ?? answer.why, reason, what);
    assert.equal(w.hub.calls.filter(c => c.startsWith('pr merge')).length, 0, what);
    if (what !== 'another merge running') assert.ok(w.lock.take(REPO, other, () => false).held, `${what}: the lock is free`);
  }
});

test('#902: a lock a killed land run left makes the next run wait, and not longer than its limit', async () => {
  const w = await ready();
  w.lock.take(REPO, { pr: 'https://github.com/o/r/pull/1', head: w.head() }, () => false);
  const { gh } = w.deps.gate;
  w.deps.gate.gh = (cwd, args) => gh(cwd, args.map(a => a.replace(/^https:.*\/pull\//, '')));
  assert.deepEqual([...brief(await w.land()), w.hub.merges], ['wait', 'other-merge-running', 0]);
  w.tick(LOCK_TTL_MS);
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('a base that moves after the last look at it is caught by the gate, and the head gets it merged in', async () => {
  const w = await ready();
  const gh = w.deps.gate.gh;
  w.deps.gate.gh = (cwd, args) => { if (!w.movedBase && args[1] === 'view') { w.movedBase = true; w.baseMoves(LOCKFILE); } return gh(cwd, args); };
  assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
  assert.equal(w.hub.merges, 0);
  w.see();
  w.end('success', '1 command passed');
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('a base that conflicts by then is a fix with the files, and the worktree is as it was', async () => {
  const w = await ready({ files: { 'a.js': 'const a = 2;\n' } });
  const gh = w.deps.gate.gh;
  w.deps.gate.gh = (cwd, args) => { if (!w.movedBase && args[1] === 'view') { w.movedBase = true; w.baseMoves({ 'a.js': 'const a = 3;\n' }); } return gh(cwd, args); };
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answer.files, w.hub.merges], ['fix', 'conflict', ['a.js'], 0]);
  assert.equal(w.repo.git(['rev-parse', 'HEAD']), w.head());
});

test('a merge GitHub refuses is a fix with its reason and frees the lock; one it does not answer goes on at the next run', async () => {
  const refused = await ready();
  refused.hub.refuses = 'GraphQL: Required status check "x" is expected.';
  const { answer } = await refused.land();
  assert.deepEqual([answer.next, answer.state], ['fix', 'merge-failed']);
  assert.match(answer.why, /Required status check/);
  assert.ok(refused.lock.take(REPO, { pr: 'other', head: 'x' }, () => false).held);

  const silent = await ready();
  silent.hub.silent = true;
  assert.deepEqual(brief(await silent.land()), ['wait', 'github-unreachable']);
  assert.ok(silent.lock.take(REPO, { pr: 'other', head: 'x' }, () => false).held, 'no answer frees the lock too');
  silent.tick(LOCK_TTL_MS + 1);
  silent.hub.down = null;
  assert.deepEqual(brief(await silent.land()), ['done', 'merged']);
  assert.equal(silent.hub.merges, 1);
});

const POLICY = 'X Pull request o/r#1 is not mergeable: the base branch policy prohibits the merge.';
const carriedReady = async () => {
  const { w } = await opened();
  w.judge('PASS tier=1');
  w.end('success', '1 command passed');
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  w.mergeBase();
  assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
  w.end('success', '1 command passed');
  return w;
};
const refusedOnce = (w, refusal, { late = 0 } = {}) => {
  const gh = w.deps.gh;
  let first = true;
  w.deps.gh = (args, options) => {
    if (args[0] === 'pr' && args[1] === 'merge' && first) { first = false; w.hub.calls.push(args.join(' ')); w.tick(late); throw new Error(refusal); }
    return gh(args, options);
  };
};
const mergeCalls = w => w.hub.calls.filter(c => c.startsWith('pr merge')).length;

test('#519: a merge refused by the base branch policy right after the gate posted a status is tried once more after a short wait', async () => {
  const w = await carriedReady();
  refusedOnce(w, POLICY);
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
  assert.deepEqual([w.hub.merges, w.hub.holds.filter(ms => ms === 5000).length], [1, 1]);

  const twice = await carriedReady();
  twice.hub.refuses = POLICY;
  const { answer } = await twice.land();
  assert.deepEqual([answer.next, answer.state, twice.hub.merges, mergeCalls(twice)], ['fix', 'merge-failed', 0, 2]);
  assert.match(answer.why, /base branch policy prohibits the merge/);
  assert.ok(twice.lock.take(REPO, { pr: 'other', head: 'x' }, () => false).held);
});

test('#519: any other refusal, or that one with no status the gate posted moments before, is not tried again', async () => {
  const other = await carriedReady();
  refusedOnce(other, 'GraphQL: Required status check "x" is expected.');
  assert.deepEqual([...brief(await other.land()), mergeCalls(other), other.hub.holds.length], ['fix', 'merge-failed', 1, 0]);

  const unposted = await ready();
  unposted.hub.refuses = POLICY;
  assert.deepEqual([...brief(await unposted.land()), mergeCalls(unposted)], ['fix', 'merge-failed', 1]);

  const late = await carriedReady();
  refusedOnce(late, POLICY, { late: 11000 });
  assert.deepEqual([...brief(await late.land()), mergeCalls(late), late.hub.merges], ['fix', 'merge-failed', 1, 0]);
});

test('a PR another session merged is cleaned up the same way, and a clean-up stopped anywhere goes on', async () => {
  const w = await ready();
  w.merged(1, w.head());
  w.repo.standIn('/main');
  w.hub.previewStays = 'port in use';
  const stuck = (await w.land()).answer;
  assert.deepEqual([stuck.next, stuck.state, stuck.removed, stuck.left.map(l => l.what)], ['fix', 'cleanup-left', ['origin/feat/it'], ['/memory', 'feat/it']]);
  assert.match(stuck.command, /land\.mjs" clean 1$/);
  w.hub.previewStays = null;
  w.repo.git(['worktree', 'remove', '/memory']);
  const { answer } = await w.land('clean', '1');
  assert.deepEqual([answer.next, answer.removed, answer.gone], ['done', ['feat/it'], ['origin/feat/it']]);
  const twice = (await w.land('clean', '1')).answer;
  assert.deepEqual([twice.next, twice.removed, twice.gone], ['done', [], ['origin/feat/it', 'feat/it']]);
  assert.equal(w.hub.calls.filter(c => c.startsWith('pr merge')).length, 0);
});

test('a branch whose tip is not the merged head stays, here and on GitHub, and so does a worktree with changes', async () => {
  const w = await ready();
  const merged = w.head();
  w.merged(1, merged);
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  w.repo.push('feat/it');
  const { answer } = await w.land('clean', '1');
  assert.deepEqual([answer.next, answer.state, answer.removed, answer.left.map(l => l.what)], ['fix', 'cleanup-left', [], ['origin/feat/it', 'feat/it']]);
  assert.deepEqual([w.repo.remote('feat/it'), w.repo.git(['rev-parse', 'feat/it']), w.repo.hasTree()], [w.head(), w.head(), true]);

  const dirty = await ready();
  dirty.merged(1, dirty.head());
  dirty.repo.leave('notes.txt');
  const kept = (await dirty.land()).answer;
  assert.match(kept.left[0].why, /uncommitted or untracked/);
  assert.deepEqual([dirty.repo.hasTree(), dirty.repo.git(['rev-parse', 'feat/it']), dirty.trees.previews], [true, dirty.head(), []]);
});

test('a branch another open PR comes from stays', async () => {
  const w = await ready();
  w.merged(1, w.head());
  w.hub.prs.push({ number: 2, state: 'OPEN', baseRefName: 'release', url: 'https://github.com/o/r/pull/2', merged: w.head() });
  const { answer } = await w.land('clean', '1');
  assert.deepEqual([answer.state, answer.removed], ['cleanup-left', []]);
  assert.match(answer.left[0].why, /^#2 is open from the same branch/);
});

test('a ticket GitHub left open is a fix, after the clean-up', async () => {
  const w = await ready();
  w.hub.closes = [];
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answer.open, answer.command, answer.removed.length], ['fix', 'ticket-open', ['#5'], 'gh issue close 5 -R o/r', 2]);
});

test('#603: every ticket a PR closes is read back, and one GitHub left open is named', async () => {
  const closing = async closes => {
    const w = await ready();
    Object.assign(w.hub, { tickets: { 5: 'OPEN', 6: 'OPEN', 7: 'OPEN' }, closes });
    return (await w.land()).answer;
  };
  const all = await closing([5, 6, 7]);
  assert.deepEqual([all.next, all.tickets], ['done', ['#5', '#6', '#7']]);
  const some = await closing([5, 7]);
  assert.deepEqual([some.state, some.tickets, some.open, some.command], ['ticket-open', ['#5', '#7'], ['#6'], 'gh issue close 6 -R o/r']);
});

test('#898: a judged tier 2 change with a migration merges without a question about a revert', async () => {
  const { w } = await opened({ files: { 'migrations/2.sql': 'DROP TABLE old_orders;\n' } });
  w.judge('PASS tier=2');
  w.end('success', '1 command passed');
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answers(w)], ['done', 'merged', []]);
});

test('#900: a FAIL behind an UNPROVEN on an empty commit is still a round of fixes, never a question to the owner', async () => {
  const w = await ready();
  w.tick(1000);
  w.judge('FAIL tier=1 blocking=1');
  w.commit('chore: refute F1', {});
  await w.land();
  w.end('success', '1 command passed');
  w.tick(1000);
  w.judge('UNPROVEN tier=1 missing=a phone');
  assert.deepEqual(brief(await w.land()), ['fix', 'judged-fail']);
});

test('wait merges nothing', async () => {
  const w = await ready();
  assert.deepEqual(brief(await w.land('wait', '1', w.head())), ['land', 'ready-to-merge']);
  assert.equal(w.hub.merges, 0);
});

test('#900: land merges with a carried verdict whose status GitHub refuses, and says so', async () => {
  const w = await ready();
  w.baseMoves(LOCKFILE);
  await w.land();
  w.see();
  w.end('success', '1 command passed');
  const { gh } = w.deps.gate;
  w.deps.gate.gh = (cwd, args) => { if (args.includes('context=bstack/judge')) throw new Error('gh: Server Error (HTTP 502)'); return gh(cwd, args); };
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state], ['done', 'merged']);
  assert.match(answer.warning, /could not post the bstack\/judge status carried from .*HTTP 502/);
});

test('clean is for a merged PR', async () => {
  const w = await ready();
  const { answer, code } = await w.land('clean', '1');
  assert.equal(code, 2);
  assert.match(answer.problems[0], /#1 is open/);
});

test('a PR merged while its lane merges the base in is cleaned up, with the merge of the base here or pushed; other work stays', async () => {
  for (const pushed of [false, true]) {
    const w = await ready();
    const old = w.head();
    w.baseMoves(LOCKFILE);
    const { git } = w.deps;
    w.deps.git = (args, options) => {
      if (args[0] === (pushed ? 'push' : 'merge')) { w.deps.git = git; const out = git(args, options); w.merged(1, old); return out; }
      return git(args, options);
    };
    const { answer } = await w.land();
    assert.deepEqual([answer.next, answer.state, answer.head, answer.removed, answer.kept[0].what], ['done', 'merged', old, ['origin/feat/it', 'feat/it'], '/memory']);
    assert.deepEqual([w.repo.remote('feat/it'), w.repo.hasTree()], [null, true]);
  }
  const w = await ready();
  const old = w.head();
  w.baseMoves(LOCKFILE);
  w.mergeBase();
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  w.merged(1, old);
  assert.deepEqual(brief(await w.land()), ['fix', 'merged-before']);
  assert.equal((await w.land('clean', '1')).answer.state, 'cleanup-left');
});

test('#905: a 90-character title and a two-part text ship as they are', async () => {
  const title = `Let the owner see ${'x'.repeat(72)}`;
  const body = `## Change\n${RECORD}\n\n## Request\nAdd it.\n\nCloses #5\n\nProof: node --test, 1 passed\n`;
  const w = world({ body });
  assert.equal(title.length, 90);
  assert.equal((await w.land('--body', 'body.md', '--title', title)).answer.next, 'judge');
  assert.deepEqual([w.hub.prs[0].title, w.hub.prs[0].body], [title, body]);
  w.judge('PASS tier=1');
  w.end('success', '1 command passed');
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

const recordBody = record => `## Change\n${record}\n\n## Request\nAdd it.\n\nCloses #5\n`;
const green = w => { w.judge('PASS tier=1'); w.end('success', '1 command passed'); };

test('#958: the squash commit body is the change record, then the spec of the closed ticket and the ticket', async () => {
  const { w } = await opened();
  w.hub.parents[5] = { number: 3, url: `https://github.com/${REPO}/issues/3` };
  green(w);
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
  assert.equal(w.hub.squashBody, `${RECORD}\nSpec: #3\nCloses: #5`);
});

test('#966: the squash commit subject is the PR title with its number, not the title of the one branch commit', async () => {
  const { w } = await opened();
  green(w);
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
  assert.equal(w.hub.squashSubject, 'feat(app): add it (#1)');
  const renamed = (await opened()).w;
  renamed.hub.prs[0].title = 'feat(app): add it from the list';
  green(renamed);
  await renamed.land();
  assert.equal(renamed.hub.squashSubject, 'feat(app): add it from the list (#1)');
});

test('#961: a ticket\'s PR whose Request is the link and the closing line, with no quoted criteria, is not refused', async () => {
  const w = world({ body: `## Change\n${RECORD}\n\n## Request\nhttps://github.com/${REPO}/issues/5\n\nCloses #5\n\n## Proof\n1 passed\n` });
  assert.equal((await w.land(...OPEN)).answer.next, 'judge');
  green(w);
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('#958: a ticket with no parent gets no Spec line, a PR that closes nothing no Closes line, and a ticket elsewhere its repo', async () => {
  const { w } = await opened();
  green(w);
  await w.land();
  assert.equal(w.hub.squashBody, `${RECORD}\nCloses: #5`);
  const none = (await opened()).w;
  none.hub.tickets = {};
  green(none);
  await none.land();
  assert.equal(none.hub.squashBody, RECORD);
  const far = (await opened()).w;
  far.hub.ticketHome = 'o/x';
  far.hub.parents[5] = { number: 3, url: 'https://github.com/o/x/issues/3' };
  green(far);
  await far.land();
  assert.equal(far.hub.squashBody, `${RECORD}\nSpec: o/x#3\nCloses: o/x#5`);
});

test('#958: a record written over several lines, with Spec and Closes lines of its own, is one record', async () => {
  const w = world({ body: recordBody('Orders can be added\nfrom the list.\nWhy: adding one took\nthree pages.\nAudience: user\nSpec: #99\nCloses: #98') });
  await w.land(...OPEN);
  green(w);
  await w.land();
  assert.equal(w.hub.squashBody, `${RECORD}\nCloses: #5`);
});

test('#958: a fast-lane PR gets the same body', async () => {
  const { w, first } = await opened({ base: { '.github/bstack-exposure.txt': 'internal\n' } });
  assert.equal(first.answer.next, 'wait');
  w.end('success', '1 command passed');
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
  assert.equal(w.hub.squashBody, `${RECORD}\nCloses: #5`);
});

test('#958: land refuses a PR with no change record, a wrong audience or a record over the limit, and says what is missing', async () => {
  const REFUSED = {
    '## Request\nAdd it.\n\nCloses #5\n': [/no change record: add a part `## Change`/],
    [recordBody('Why: it took three pages.\nAudience: team')]: [/does not say what changes/, /`Audience: team`: write `Audience: user`/],
    [recordBody('Orders can be added.')]: [/no `Why: <the reason>` line/, /no `Audience: user` or `Audience: internal` line/],
    [recordBody('Orders can be added.\nWhy:\nAudience: User')]: [/no `Why/, /`Audience: User`/],
    [recordBody(`${'Orders can be added. '.repeat(20)}\nWhy: it took three pages.\nAudience: internal`)]: [/is 465 characters and the limit is 400/],
    [`\`\`\`\n## Change\n${RECORD}\n\`\`\`\n\nCloses #5\n`]: [/no change record/],
  };
  for (const [body, problems] of Object.entries(REFUSED)) {
    const w = world({ body });
    const { answer, code } = await w.land(...OPEN);
    assert.deepEqual([code, answer.next, answer.state], [2, 'fix', 'refused'], body);
    assert.equal(answer.problems.length, problems.length, body);
    problems.forEach((problem, i) => assert.match(answer.problems[i], problem));
    assert.deepEqual([w.hub.prs.length, w.hub.pushes], [0, 0], 'nothing is pushed or opened');
  }
});

test('#958: an open PR whose text loses its change record does not merge', async () => {
  const { w } = await opened();
  green(w);
  w.hub.prs[0].body = '## Request\nAdd it.\n\nCloses #5\n';
  const { answer, code } = await w.land();
  assert.deepEqual([code, answer.next, mergeCalls(w)], [2, 'fix', 0]);
  assert.match(answer.problems[0], /no change record/);
});

test('a Closes line of the PR stays when a new body leaves it out, once', () => {
  assert.equal(withClosesKept('New\n\nCloses #5\n', 'Old\r\nCloses #5\r\nCloses o/x#7\r\n'), 'New\n\nCloses #5\n\nCloses o/x#7\n');
  assert.equal(withClosesKept('New\n', '```\nCloses #5\n```'), 'New\n');
  assert.equal(withClosesKept('New\n\nCloses #5\n', 'Old\n\nCloses #5, closes #6\n'), 'New\n\nCloses #5\n\nCloses #6\n');
});

test('a run bounded-run starts under a given handle is found again by that handle', async () => {
  const handle = newHandle();
  assert.equal(stateOf(handle), null);
  start([process.execPath, '-e', 'setTimeout(() => process.exit(3), 300)'], handle);
  assert.deepEqual(runningNow().find(run => run.handle === handle)?.cwd, process.cwd());
  for (const until = Date.now() + 20000; stateOf(handle).running && Date.now() < until;) await new Promise(r => setTimeout(r, 50));
  const { running, code, log } = stateOf(handle);
  assert.deepEqual([running, code], [false, 3]);
  assert.ok(fs.existsSync(log));
  fs.rmSync(path.dirname(log), { recursive: true, force: true });
});

test('#852: under another temp dir land still sees the checks it started: none are lost and none start twice', async t => {
  const w = world();
  const gate = path.join(tmp, 'gate-852');
  const waits = `const t = setInterval(() => { if (require('fs').existsSync(${JSON.stringify(gate)})) clearInterval(t); }, 50);`;
  const started = [];
  w.deps.runs = { stateOf, running: runningNow, start: (_command, handle) => { started.push(handle); start([process.execPath, '-e', waits], handle); } };
  await w.land(...OPEN);
  const names = ['TMPDIR', 'TEMP', 'TMP'];
  const before = names.map(name => process.env[name]);
  t.after(() => { fs.writeFileSync(gate, ''); names.forEach((name, i) => { process.env[name] = before[i]; }); });
  const other = path.join(tmp, 'other-temp');
  fs.mkdirSync(other);
  for (const name of names) process.env[name] = other;
  assert.equal((await w.land()).answer.state, 'checks-running');
  w.hub.onPause = () => { w.hub.onPause = null; fs.writeFileSync(gate, ''); w.post(w.head(), 'success', '1 command passed'); };
  assert.equal((await w.land('wait', '1', w.head())).answer.state, 'checks-green');
  assert.equal(started.length, 1);
});

test('the script prints one JSON object and exits 2 on arguments it does not know', () => {
  const head = 'a'.repeat(40);
  for (const args of [['--force'], ['wait', '1', head, '--force'], ['--revert-undoes'], ['wait', '1', head, '--owner-said', 'yes'], ['wait', '1', head, '--fast-passed']]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [LAND, ...args], { encoding: 'utf8' });
    assert.equal(status, 2, stderr);
    const answer = JSON.parse(stdout);
    assert.equal(answer.state, 'refused');
    assert.match(answer.problems[0], /land\.mjs wait <pr> <head> \|/);
  }
});
