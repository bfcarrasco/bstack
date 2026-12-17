// #595: one command takes a committed branch to a pushed PR with its checks running, and prints the one next step. GitHub is
// held in memory; every test asks land what it would print.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newHandle, runningNow, start, stateOf } from '../plugins/bstack/scripts/bounded-run.mjs';
import { bodyProblems, land, titleProblems, withClosesKept } from '../plugins/bstack/scripts/land.mjs';
import { memoryRepo, realRepo } from './land-git.mjs';

const LAND = fileURLToPath(new URL('../plugins/bstack/scripts/land.mjs', import.meta.url));
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-land-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

const REPO = 'o/r';
const CHECKS = 'bstack/checks';
const BODY = '## Request\n\nAdd it.\n\nCloses #5\n\n## Verification\n\n```\n1 passed\n```\n';
const OPEN = ['--body', 'body.md', '--title', 'feat(app): add it'];
let made = 0;

function world({ files = {}, base = {}, body = BODY, real = false } = {}) {
  const dir = path.join(tmp, String(made++));
  const repo = real ? realRepo(dir) : memoryRepo();
  repo.commit('base', { 'a.js': 'const a = 1;\n', '.github/bstack-checks.txt': 'npm test\n', '.github/bstack-checks-fast.txt': 'npm run lint\n', ...base });
  repo.push('main');
  repo.branch('feat/it');
  let head = repo.commit('change', Object.keys(files).length ? files : { 'b.js': 'export const b = 2;\n' });

  const hub = { prs: [], statuses: {}, rollup: [], comments: [], mergeable: 'MERGEABLE', down: null, calls: [], pushes: 0, baseRuns: [] };
  const shaped = pr => ({ ...pr, headRefOid: pr.merged ?? repo.remote('feat/it'), mergeable: hub.mergeable, comments: hub.comments, isCrossRepository: false, statusCheckRollup: [...hub.rollup, ...(hub.statuses[repo.remote('feat/it')] ?? []).slice(0, 1).map(s => ({ __typename: 'StatusContext', context: s.context, state: s.state.toUpperCase() }))] });
  const open = fields => hub.prs.push({ number: hub.prs.length + 1, url: `https://github.com/${REPO}/pull/${hub.prs.length + 1}`, state: 'OPEN', baseRefName: 'main', ...fields });
  const judged = [];
  let clock = Date.parse('2026-12-17T12:00:00Z');
  const gh = (args, { input } = {}) => {
    const call = args.join(' ');
    hub.calls.push(call);
    if (hub.down?.test(call)) throw new Error('error connecting to api.github.com');
    if (call.startsWith('repo view')) return JSON.stringify({ nameWithOwner: REPO, defaultBranchRef: { name: 'main' } });
    if (call.startsWith('pr list')) return JSON.stringify(hub.prs.map(shaped));
    if (call.startsWith('pr view')) return JSON.stringify(shaped(hub.prs.find(pr => pr.number === Number(args[2]))));
    if (call.startsWith('api user')) return 'me\n';
    if (call.startsWith('api graphql')) return judged.map(j => JSON.stringify(j)).join('\n');
    if (call.startsWith('api -X POST')) { const { title, body: text } = JSON.parse(input); open({ title, body: text }); return JSON.stringify({ number: hub.prs.length }); }
    if (call.startsWith('api -X PATCH')) { Object.assign(hub.prs.at(-1), JSON.parse(input)); return '{}'; }
    if (args[1]?.startsWith(`repos/${REPO}/statuses/`)) {
      const field = name => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
      post(args[1].split('/').at(-1), field('state'), field('description'));
      return '{}';
    }
    if (/\/commits\/[0-9a-f]{40}\/statuses/.test(args[1])) return JSON.stringify(hub.statuses[args[1].split('/')[4]] ?? []);
    if (/\/check-runs/.test(args[1])) return JSON.stringify(hub.baseRuns);
    if (call.startsWith('run view')) return 'check\tTests\t2026-12-17T12:00:00Z not ok 3 - adds\ncheck\tTests\t2026-12-17T12:00:01Z # fail 1\n';
    throw new Error(`unexpected gh ${call}`);
  };
  const post = (sha, state, description) => (hub.statuses[sha] ??= []).unshift({ context: CHECKS, state, description, created_at: new Date(clock).toISOString() });
  const runs = { started: [], states: {}, start: (command, handle) => { runs.started.push({ command, handle }); runs.states[handle] = { running: true, code: null, log: path.join(dir, handle, 'output.log') }; }, stateOf: handle => runs.states[handle] ?? null, running: () => runs.started.filter(({ handle }) => runs.states[handle]?.running).map(({ command, handle }) => ({ command, handle, cwd: '.' })) };
  const fast = { failing: false, ran: [] };
  const deps = {
    git: (args, options) => { if (args[0] === 'push') hub.pushes++; return repo.git(args, options); },
    gh, runs, machine: 'here', env: {}, now: () => clock, pause: async ms => { clock += ms; await hub.onPause?.(); },
    run: command => { fast.ran.push(command); return fast.failing ? { status: 1, output: 'b.js:1:1: error: unused b\n' } : { status: 0, output: '' }; },
    readFile: file => (file === 'body.md' ? body : null), judgeModel: () => 'sonnet',
  };
  return {
    repo, hub, runs, fast, deps, post, head: () => head,
    commit: (...args) => (head = repo.commit(...args)),
    baseMoves: files => { repo.checkout('main'); repo.commit('base moves', files); repo.push('main'); repo.checkout('feat/it'); },
    mergeBase: () => (head = repo.merge('main')),
    judge: (result, sha = head) => judged.push({ sha, context: 'bstack/judge', description: `${result} pr=1`, targetUrl: `https://github.com/${REPO}/pull/1`, createdAt: new Date(clock).toISOString() }),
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
  assert.deepEqual(w.fast.ran, ['npm run lint']);
  assert.equal(w.runs.started.length, 1);
  assert.match(w.runs.started[0].command.join(' ').replaceAll('\\', '/'), /\/checks\.mjs --pr 1 -R o\/r$/);
  assert.equal(answer.next, 'judge');
  assert.equal(answer.state, 'checks-running');
  assert.deepEqual(answer.judge, { agent: 'bstack:judge', prompt: 'PR 1 in o/r', model: 'sonnet' });
  assert.match(answer.wait.command, new RegExp(`land\\.mjs" wait 1 ${w.head()}$`));
  assert.deepEqual([answer.pr, answer.head, answer.tier], [1, w.head(), 1]);
});

test('run twice, it opens no second PR, pushes the head once and starts the checks once, and still gives the judge call', async () => {
  const { w, first } = await opened();
  for (const argv of [OPEN, []]) assert.deepEqual((await w.land(...argv)).answer, first.answer);
  assert.deepEqual([w.hub.prs.length, w.hub.pushes, w.runs.started.length, w.fast.ran.length], [1, 1, 1, 1]);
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

test('checks whose run was killed, or never started, start again, and a run on another machine is waited for', async () => {
  const { w } = await opened();
  for (const state of [{ running: false, code: null, log: 'x' }, null]) {
    w.runs.states[w.runs.started.at(-1).handle] = state;
    assert.equal((await w.land()).answer.next, 'judge');
  }
  assert.equal(w.runs.started.length, 3);
  w.post(w.head(), 'pending', 'running on away as 0123abcd, fast checks passed');
  assert.equal((await w.land()).answer.state, 'checks-running');
  assert.equal(w.runs.started.length, 3);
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
  assert.deepEqual(['done', 'merged'], (({ next, state }) => [next, state])((await w.land()).answer));
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  const { answer } = await w.land(...OPEN);
  assert.deepEqual([answer.next, answer.state, w.hub.pushes], ['fix', 'merged-before', 1]);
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

test('a new commit waits for the checks of the commit before it, then is pushed and checked as a new head of the same PR', async () => {
  const { w } = await opened();
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  const { answer: early } = await w.land();
  assert.deepEqual([early.next, early.state, w.hub.pushes, w.runs.started.length, w.fast.ran.length], ['wait', 'other-checks-running', 1, 1, 1]);
  assert.match(early.command, new RegExp(`bounded-run\\.mjs" wait ${w.runs.started[0].handle}$`));
  w.end('failure', null);
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.head, w.hub.prs.length, w.hub.pushes, w.runs.started.length], ['judge', w.head(), 1, 2, 2]);
});

test('failed checks give the failed command, its decisive lines and whose failure it is', async () => {
  const { w } = await opened();
  w.end('failure', '1 of 1 failed: npm test', 'ok 1 - a\nError: b is wrong\nFAILED (exit 1): npm test\nCHANGE: npm test passes on main abc, so this change broke it.\n');
  let { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answer.failed[0].command], ['fix', 'checks-failed', 'npm test']);
  assert.ok(answer.failed[0].lines.includes('Error: b is wrong'));
  assert.match(answer.failed[0].base, /^CHANGE: /);
  assert.equal(w.runs.started.length, 1);

  fs.writeFileSync(w.runs.states[w.runs.started[0].handle].log, 'Error: old\nFAILED (exit 1): npm test\nBASE BROKEN: npm test fails on main abc too, so the base broke it, not this change.\nbstack/checks: 1 of 1 failed: npm test\n');
  ({ answer } = await w.land());
  assert.equal(answer.state, 'base-broken');
  assert.match(answer.failed[0].base, /^BASE BROKEN: npm test fails on main/);

  delete w.runs.states[w.runs.started[0].handle];
  w.post(w.head(), 'failure', '1 of 1 failed: npm test; 1 of 1 fails on main abcdef0 too');
  ({ answer } = await w.land());
  assert.deepEqual([answer.state, answer.failed[0].command], ['base-broken', 'npm test']);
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
  w.end('failure', '1 of 2 failed: npm test', 'FAILED (exit 1): npm test\nCHANGE: npm test passes on main abc, so this change broke it.\n');
  w.post(w.head(), 'failure', '1 of 2 failed: npm run types');
  const { failed } = (await w.land()).answer;
  assert.deepEqual([failed.length, failed[0].command, failed[0].base], [1, 'npm run types', undefined]);
});

test('failing fast checks stop before the push', async () => {
  const w = world();
  w.fast.failing = true;
  const { answer } = await w.land(...OPEN);
  assert.deepEqual([answer.next, answer.state, answer.failed[0].command, w.hub.pushes, w.hub.prs.length], ['fix', 'fast-checks-failed', 'npm run lint', 0, 0]);
  assert.match(answer.failed[0].lines.join('\n'), /unused b/);
});

for (const [why, setUp, reason] of [
  ['the repo has no fast checks and the builder ran none', w => w.commit('no fast', { '.github/bstack-checks-fast.txt': null }), /no fast checks passed/],
  ['GitHub does not call the PR mergeable', w => { w.hub.mergeable = 'UNKNOWN'; }, /UNKNOWN, not MERGEABLE/],
  ['checks and judge share a cargo target dir', w => { w.commit('cargo', { '.github/bstack-checks.txt': 'cargo test\n' }); w.deps.env = { CARGO_TARGET_DIR: '/shared' }; }, /shared cargo target dir/],
]) {
  test(`the judge waits for the checks when ${why}, and is called once they are green`, async () => {
    const w = world();
    setUp(w);
    const { answer } = await w.land(...OPEN);
    assert.equal(answer.next, 'wait');
    assert.match(answer.command, /land\.mjs" wait 1 [0-9a-f]{40}$/);
    assert.match(answer.judge, reason);
    w.end('success', '1 command passed');
    assert.deepEqual((({ next, state }) => [next, state])((await w.land()).answer), ['judge', 'checks-green']);
  });
}

test('--fast-passed is the builder\'s word in a repo without a fast list, and a later run still knows it', async () => {
  const w = world({ base: { '.github/bstack-checks-fast.txt': '# none\n' } });
  assert.equal((await w.land(...OPEN, '--fast-passed')).answer.next, 'judge');
  assert.equal((await w.land()).answer.next, 'judge');
});

test('a docs-only head and a fast-lane head get no judge call', async () => {
  const docs = world({ files: { 'README.md': 'Hello\n' } });
  assert.equal((await docs.land(...OPEN)).answer.next, 'wait');
  docs.end('success', '1 command passed');
  const done = (await docs.land()).answer;
  assert.deepEqual([done.next, done.state, done.tier, docs.fast.ran.length], ['done', 'ready-to-merge', 0, 0]);

  const ui = world({ base: { '.github/bstack-exposure.txt': 'internal\n' }, files: { 'app/static/a.css': 'a { color: red; }\n' } });
  assert.equal((await ui.land(...OPEN)).answer.next, 'wait');
  ui.end('success', '1 command passed');
  assert.equal((await ui.land()).answer.state, 'browser-check-missing');
  ui.hub.rollup.push({ __typename: 'StatusContext', context: 'bstack/browser', state: 'SUCCESS' });
  assert.equal((await ui.land()).answer.next, 'done');
});

test('a verdict on the head, also one carried over a merge of the base, is not asked for again', async () => {
  const { w } = await opened();
  w.judge('PASS tier=1');
  w.end('success', '1 command passed');
  assert.equal((await w.land()).answer.next, 'done');
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  w.mergeBase();
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, w.fast.ran.length], ['wait', 'checks-running', 1]);
  w.end('success', '1 command passed');
  w.commit('own change', { 'b.js': 'export const b = 3;\n' });
  assert.equal((await w.land()).answer.next, 'judge');
});

test('a FAIL waits for the checks and is then one round of fixes; UNPROVEN and the cap go to the owner', async () => {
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

  for (const sha of ['1', '2', '3'].map(n => n.repeat(40))) w.judge('FAIL tier=1 blocking=1', sha);
  w.commit('fixed', { 'b.js': 'export const b = 3;\n' });
  assert.deepEqual((({ next, state }) => [next, state])((await w.land()).answer), ['owner', 'capped']);
  w.hub.comments.push({ author: { login: 'me' }, body: `bstack-user-ok sha=${w.head()}` });
  assert.equal((await w.land()).answer.next, 'wait');
});

test('a change of the risk policy needs the owner after its verdict', async () => {
  const { w, first } = await opened({ files: { '.github/risk-paths.txt': 'a.js\n' } });
  assert.deepEqual([first.answer.next, first.answer.tier], ['judge', 2]);
  w.judge('PASS tier=2');
  w.end('success', '1 command passed');
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state], ['owner', 'owner-ok']);
  assert.match(answer.question, new RegExp(`bstack-user-ok sha=${w.head()}`));
});

test('a conflict with the base is a fix that names the files, before anything is pushed', async () => {
  const w = world({ files: { 'a.js': 'const a = 2;\n' }, real: true });
  w.baseMoves({ 'a.js': 'const a = 3;\n' });
  const { answer } = await w.land(...OPEN);
  assert.deepEqual([answer.next, answer.state, answer.files, w.hub.pushes], ['fix', 'conflict', ['a.js'], 0]);
});

test('a repo gated by a workflow waits for it, and a failed job gives its lines and whether the base fails it too', async () => {
  const w = world({ base: { '.github/bstack-checks.txt': '# none\n', '.github/bstack-checks-fast.txt': '# none\n', '.github/workflows/ci.yml': 'on: pull_request\n' } });
  const run = more => [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/1/job/2', ...more }];
  assert.equal((await w.land(...OPEN)).answer.next, 'wait');
  assert.equal((await w.land('--fast-passed')).answer.next, 'judge');
  assert.equal(w.runs.started.length, 0);
  w.hub.rollup = run({ status: 'IN_PROGRESS', conclusion: '' });
  assert.equal((await w.land()).answer.next, 'wait');
  w.hub.rollup = run();
  let { answer } = await w.land();
  assert.deepEqual([answer.state, answer.failed[0].command, answer.failed[0].lines[0]], ['checks-failed', 'gh run view --job 2 -R o/r --log-failed', 'not ok 3 - adds']);
  w.hub.baseRuns = ['check'];
  ({ answer } = await w.land());
  assert.equal(answer.state, 'base-broken');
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
  assert.equal((await w.land('wait', '1', w.head())).answer.state, 'checks-lost');
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  w.repo.push('feat/it');
  assert.equal((await w.land('wait', '1', 'a'.repeat(40))).answer.state, 'head-moved');
  assert.deepEqual([w.hub.pushes, w.runs.started.length], [1, 1]);
});

test('input land refuses exits 2, says all that is missing, and leaves GitHub as it was', async () => {
  const w = world({ body: 'Just text\n' });
  const bad = await w.land('--body', 'body.md', '--title', 'Added a thing');
  assert.deepEqual([bad.code, bad.answer.next, bad.answer.problems.length], [2, 'fix', 3]);
  assert.match((await w.land()).answer.problems.join('; '), /--title.*--body/);
  assert.match((await w.land('--body', 'gone.md', '--title', 'fix: x')).answer.problems[0], /cannot read the body file gone\.md/);
  const good = world();
  good.repo.leave('left.txt');
  assert.match((await good.land(...OPEN)).answer.problems[0], /uncommitted or untracked/);
  good.repo.checkout('main');
  assert.match((await good.land(...OPEN)).answer.problems[0], /main is a base branch/);
  assert.deepEqual([w.hub.pushes, good.hub.pushes, w.hub.prs.length, good.hub.prs.length], [0, 0, 0, 0]);
});

test('a checks run that has the base tip checked out does not stop a second run', async () => {
  const { w, first } = await opened();
  w.repo.detach('origin/main');
  assert.deepEqual((await w.land()).answer, first.answer);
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

test('the title and the sections of a body', () => {
  assert.deepEqual(titleProblems('feat(a b)!: x'), []);
  assert.equal(titleProblems(`feat: ${'x'.repeat(67)}`).length, 1);
  assert.deepEqual(titleProblems(`feat: ${'x'.repeat(66)}`), []);
  assert.deepEqual(bodyProblems('**Request**: do it\n\n**Verification**\n- ran it'), []);
  assert.deepEqual(bodyProblems('**Request**\n**Add** it\n**Verification:** ran it'), []);
  assert.deepEqual(bodyProblems('## Request\n### The ask\nx\n## Verification\n```\nok\n```'), []);
  assert.deepEqual(bodyProblems('```\n## Request\nx\n```\n## Verification\n<!-- later -->\n'), ['the body has no Request section', 'the Verification section of the body is empty']);
  assert.equal(bodyProblems(null).length, 2);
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

test('the script prints one JSON object and exits 2 on arguments it does not know', () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [LAND, '--force'], { encoding: 'utf8' });
  assert.equal(status, 2, stderr);
  assert.equal(JSON.parse(stdout).state, 'refused');
});
