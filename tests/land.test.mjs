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
import { bodyProblems, land, titleProblems, withClosesKept } from '../plugins/bstack/scripts/land.mjs';
import { addsOnlyBase, cleanUp } from '../plugins/bstack/scripts/lib/land-cleanup.mjs';
import { leftoverFolders } from '../plugins/bstack/scripts/lib/leftover-folders.mjs';
import { mergeLock } from '../plugins/bstack/scripts/lib/merge-lock.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { memoryRepo, realRepo } from './land-git.mjs';

const LAND = fileURLToPath(new URL('../plugins/bstack/scripts/land.mjs', import.meta.url));
const tmp = fs.realpathSync.native(tempFolder('bstack-land-'));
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

  const hub = { prs: [], statuses: {}, rollup: [], comments: [], mergeable: 'MERGEABLE', down: null, calls: [], pushes: 0, baseRuns: [], tickets: { 5: 'OPEN' }, closes: [5], merges: 0, fetchFails: [], holds: [], reports: {} };
  const shaped = pr => ({ ...pr, headRefName: 'feat/it', headRefOid: pr.merged ?? repo.remote('feat/it'), closingIssuesReferences: Object.keys(hub.tickets).map(n => ({ number: Number(n), url: `https://github.com/${REPO}/issues/${n}` })), mergeable: hub.mergeable, comments: hub.comments, isCrossRepository: false, statusCheckRollup: [...hub.rollup, ...(hub.statuses[repo.remote('feat/it')] ?? []).slice(0, 1).map(s => ({ __typename: 'StatusContext', context: s.context, state: s.state.toUpperCase() }))] });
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
    if (call.startsWith('pr list')) return JSON.stringify(hub.prs.filter(pr => !pr.elsewhere && (!call.includes('--state open') || pr.state === 'OPEN')).map(shaped));
    if (call.startsWith('pr diff')) return repo.git(['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', `${baseTip()}...${repo.remote('feat/it')}`]);
    if (call.startsWith('pr merge')) {
      if (hub.refuses) throw Object.assign(new Error(hub.refuses), {});
      assert.equal(args[args.indexOf('--match-head-commit') + 1], repo.remote('feat/it'));
      merged(Number(args[2]), repo.remote('feat/it'));
      if (hub.silent) { hub.down = /./; throw new Error('error connecting to api.github.com'); }
      return '';
    }
    if (call.startsWith('issue view')) return JSON.stringify({ state: hub.tickets[args[2].split('/').at(-1)] });
    if (call.startsWith('pr view')) return JSON.stringify(shaped(hub.prs.find(pr => pr.number === Number(args[2]))));
    if (call.startsWith('api user')) return 'me\n';
    const report = /^api repos\/o\/r\/issues\/comments\/(\d+) /.exec(call)?.[1];
    if (report) return JSON.stringify({ author: 'me', body: hub.reports[report] });
    if (args.includes('label=merge-train')) return hub.prs.filter(pr => pr.state === 'OPEN' && pr.marked).map(pr => JSON.stringify({ number: pr.number, headRefOid: shaped(pr).headRefOid, timelineItems: { nodes: [{ createdAt: pr.marked, label: { name: 'merge-train' } }] } })).join('\n');
    if (call.startsWith('api graphql')) return judged.map(j => JSON.stringify(j)).join('\n');
    if (call.includes('DELETE') && call.endsWith('/labels/merge-train')) { hub.prs[call.match(/issues\/(\d+)/)[1] - 1].marked = null; return '[]'; }
    if (call.includes('labels[]=merge-train')) { hub.prs[call.match(/issues\/(\d+)/)[1] - 1].marked = new Date(clock).toISOString(); return '[]'; }
    if (call.startsWith('api -X POST') && call.includes('/labels')) return '["fast-lane"]';
    if (call.startsWith('api -X POST')) { const { title, body: text, base: baseRefName } = JSON.parse(input); open({ title, body: text, baseRefName }); return JSON.stringify({ number: hub.prs.length }); }
    if (call.startsWith('api -X PATCH')) { Object.assign(hub.prs.at(-1), JSON.parse(input)); return '{}'; }
    if (args[1]?.startsWith(`repos/${REPO}/statuses/`)) {
      const field = name => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
      if (field('context') === CHECKS) post(args[1].split('/').at(-1), field('state'), field('description'));
      return '{}';
    }
    if (/\/commits\/[0-9a-f]{40}\/statuses/.test(args[1])) return JSON.stringify(hub.statuses[args[1].split('/')[4]] ?? []);
    const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
    if (endpoint === `repos/${REPO}`) return args.includes('.default_branch') ? 'main\n' : REPO;
    const policy = /\/contents\/(.+)\?ref=main$/.exec(endpoint)?.[1];
    if (policy) { try { return repo.git(['show', `${baseTip()}:${policy}`]); } catch { throw new Error('gh: Not Found (HTTP 404)'); } }
    const compared = /\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(endpoint)?.[1];
    if (compared) return args.includes('--jq') ? `${repo.git(['rev-list', '--count', `${compared}..${baseTip()}`]).trim()}\t${baseTip()}\n` : repo.git(['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', `${baseTip()}...${compared}`]);
    if (/\/pulls\/\d+\/commits/.test(endpoint)) return repo.git(['rev-list', '--parents', `${baseTip()}..${repo.remote('feat/it')}`]);
    if (/\/check-runs/.test(args[1])) return JSON.stringify(hub.baseRuns);
    if (call.startsWith('run view')) return 'check\tTests\t2026-12-17T12:00:00Z not ok 3 - adds\ncheck\tTests\t2026-12-17T12:00:01Z # fail 1\n';
    throw new Error(`unexpected gh ${call}`);
  };
  const post = (sha, state, description) => (hub.statuses[sha] ??= []).unshift({ context: CHECKS, state, description, created_at: new Date(clock).toISOString() });
  const runs = { started: [], states: {}, start: (command, handle) => { runs.started.push({ command, handle }); runs.states[handle] = { running: true, code: null, log: path.join(dir, handle, 'output.log') }; }, stateOf: handle => runs.states[handle] ?? null, running: () => runs.started.filter(({ handle }) => runs.states[handle]?.running).map(({ command, handle }) => ({ command, handle, cwd: '/memory' })) };
  const fast = { failing: false, ran: [] };
  const lock = mergeLock(path.join(dir, 'locks'), () => clock);
  const trees = { previews: [] };
  const deps = {
    gate: { gh: (_cwd, args) => gh(args), git: () => { throw new Error('no git'); }, mergeLock: lock, pending: { list: () => [], remove: () => {} }, readFile: () => null, postComment: (_cwd, _url, text) => hub.comments.push({ author: { login: 'me' }, body: text }), postStatus: () => {}, host: { platform: 'linux', env: { CLAUDE_CODE_SESSION_ID: 'builder' }, tmpdir: () => tmp } },
    folder: { exists: () => repo.hasTree(), hasFiles: () => true }, leftovers: leftoverFolders(path.join(dir, 'leftovers')),
    stopPreview: at => { trees.previews.push(at); return hub.previewStays ?? null; },
    git: (args, options) => {
      if (args[0] === 'push') hub.pushes++;
      const fails = args[0] === 'fetch' && hub.fetchFails.shift();
      if (fails) throw Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${fails}\n`), { status: 128, stderr: `${fails}\n` });
      return repo.git(args, options);
    },
    hold: ms => hub.holds.push(ms),
    gh, runs, machine: 'here', env: { CLAUDE_CODE_SESSION_ID: 'builder' }, now: () => clock, pause: async ms => { clock += ms; await hub.onPause?.(); },
    run: command => { fast.ran.push(command); return fast.failing ? { status: 1, output: 'b.js:1:1: error: unused b\n' } : { status: 0, output: '' }; },
    readFile: file => (file === 'body.md' ? body : null), judgeModel: () => 'sonnet',
  };
  return {
    repo, hub, runs, fast, deps, post, lock, trees, merged, head: () => head, tick: ms => (clock += ms),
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

const MISSING_REF = "fatal: couldn't find remote ref refs/heads/main";
const NO_NETWORK = "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com";

for (const fails of [MISSING_REF, NO_NETWORK]) {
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
  assert.deepEqual([(await docs.land()).answer.next, docs.hub.merges, docs.fast.ran.length], ['done', 1, 0]);

  const ui = world({ base: { '.github/bstack-exposure.txt': 'internal\n' }, files: { 'app/static/a.css': 'a { color: red; }\n' } });
  assert.equal((await ui.land(...OPEN)).answer.next, 'wait');
  ui.end('success', '1 command passed');
  assert.equal((await ui.land()).answer.state, 'browser-check-missing');
  ui.hub.rollup.push({ __typename: 'StatusContext', context: 'bstack/browser', state: 'SUCCESS' });
  assert.deepEqual([(await ui.land()).answer.next, ui.hub.merges], ['done', 1]);
});

test('a verdict on the head, also one carried over a merge of the base, is not asked for again', async () => {
  const { w } = await opened();
  w.judge('PASS tier=1');
  w.end('success', '1 command passed');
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

test('#614: a FAIL whose report GitHub does not answer for waits for GitHub, never leaves the findings out', async () => {
  const { w } = await opened();
  const finding = { id: 'F1', title: 'Empty cart crashes', reproduction: 'node cart.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
  w.hub.reports[71] = commentBody('judge', { result: 'FAIL', tier: 1, blocking: 1 }, w.head(), `Broken.\n\n\`\`\`json bstack-findings\n${JSON.stringify([finding])}\n\`\`\``);
  w.judge('FAIL tier=1 blocking=1', w.head(), '', 71);
  w.end('success', '1 command passed');
  w.hub.down = /issues\/comments\/71 /;
  const { answer, code } = await w.land();
  assert.deepEqual([code, answer.next, answer.state], [1, 'wait', 'github-unreachable']);
  w.hub.down = null;
  const fix = (await w.land()).answer;
  assert.deepEqual([fix.next, fix.state, fix.findings.map(f => f.id)], ['fix', 'judged-fail', ['F1']]);
});

test('#645: the owner\'s OK at the cap carries over a merge of main that keeps the PR diff, never over a change of the PR\'s files', async () => {
  const capped = async () => {
    const { w } = await opened();
    for (const sha of ['1', '2', '3'].map(n => n.repeat(40))) w.judge('FAIL tier=1 blocking=1', sha);
    w.commit('fixed', { 'b.js': 'export const b = 3;\n' });
    w.hub.comments.push({ author: { login: 'me' }, body: `bstack-user-ok sha=${w.head()}` });
    assert.equal((await w.land()).answer.next, 'wait');
    w.end('success', '1 command passed');
    return w;
  };
  const w = await capped();
  const okd = w.head();
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
  w.see();
  assert.notEqual(w.head(), okd);
  w.end('success', '1 command passed');
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);

  const changed = await capped();
  changed.commit('own change', { 'b.js': 'export const b = 4;\n' });
  const { answer } = await changed.land();
  assert.deepEqual([answer.next, answer.state, changed.hub.merges], ['owner', 'capped', 0]);
  assert.match(answer.question, new RegExp(`bstack-user-ok sha=${changed.head()}`));
});

test('#645 F1: land counts a carried owner OK for the UNPROVEN it saw, not for a fresh UNPROVEN after it', async () => {
  const okd = async () => {
    const { w } = await opened();
    w.judge('UNPROVEN tier=1 missing=a phone');
    w.hub.comments.push({ author: { login: 'me' }, body: `bstack-user-ok sha=${w.head()}` });
    w.end('success', '1 command passed');
    w.baseMoves({ 'z.js': 'const z = 1;\n' });
    assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
    w.see();
    w.end('success', '1 command passed');
    return w;
  };
  const seen = await okd();
  assert.deepEqual(brief(await seen.land()), ['done', 'merged']);
  const fresh = await okd();
  fresh.judge('UNPROVEN tier=1 missing=a car');
  const { answer } = await fresh.land();
  assert.deepEqual([answer.next, answer.state, fresh.hub.merges], ['owner', 'unproven', 0]);
  assert.match(answer.question, /a car.*bstack-user-ok sha=/);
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
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  const { answer: fresh } = await w.land();
  assert.deepEqual([fresh.next, fresh.state, w.hub.merges, w.fast.ran.length], ['wait', 'checks-running', 0, 1]);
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
  if (process.platform === 'win32') assert.equal(fs.existsSync(tree), true, 'Windows keeps the folder a process stands in');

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
    ['a verdict of the merging session', async () => { const { w } = await opened(); w.judge('PASS tier=1', w.head(), ' by=claude-code/opus/builder'); w.end('success', '1 command passed'); return w; }, ['fix', 'merge-refused'], /the session asking to merge/],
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

test('a base that moves after the last look at it is caught by the gate, and the head gets it merged in', async () => {
  const w = await ready();
  const gh = w.deps.gate.gh;
  w.deps.gate.gh = (cwd, args) => { if (!w.movedBase && args[1] === 'view') { w.movedBase = true; w.baseMoves({ 'z.js': 'const z = 1;\n' }); } return gh(cwd, args); };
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

test('a tier 2 change merges on the builder\'s word that a revert undoes it, or the owner\'s OK, also one carried over a fresh base', async () => {
  const made = async () => {
    const { w } = await opened({ files: { 'db.js': 'fs.rmSync(file);\n' } });
    w.judge('PASS tier=2');
    w.end('success', '1 command passed');
    return w;
  };
  const w = await made();
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, w.hub.merges], ['owner', 'revert-unknown', 0]);
  assert.match(answer.question, /code that removes files.*bstack-user-ok sha=/);
  assert.match(answer.command, /--revert-undoes$/);
  assert.deepEqual(brief(await w.land('--revert-undoes')), ['done', 'merged']);

  const { first: { answer: running } } = await opened({ files: { 'db.js': 'fs.rmSync(file);\n' } }, '--revert-undoes');
  assert.match(running.wait.command, /land\.mjs" wait 1 [0-9a-f]{40} --revert-undoes$/);
  const waited = await made();
  const { answer: green } = await waited.land('wait', '1', waited.head(), '--revert-undoes');
  assert.deepEqual([green.next, green.state], ['fix', 'ready-to-merge']);
  assert.match(green.command, /land\.mjs" --revert-undoes$/);
  assert.deepEqual(brief(await waited.land('--revert-undoes')), ['done', 'merged']);

  const okd = await made();
  okd.hub.comments.push({ author: { login: 'me' }, body: `bstack-user-ok sha=${okd.head()}` });
  okd.baseMoves({ 'z.js': 'const z = 1;\n' });
  assert.deepEqual(brief(await okd.land()), ['wait', 'checks-running']);
  okd.see();
  okd.end('success', '1 command passed');
  assert.deepEqual(brief(await okd.land()), ['done', 'merged']);
});

test('land that cannot name its session leaves the merge to the guard, and wait merges nothing', async () => {
  const w = await ready();
  assert.deepEqual(brief(await w.land('wait', '1', w.head())), ['fix', 'ready-to-merge']);
  w.deps.env = {};
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, w.hub.merges], ['fix', 'session-unknown', 0]);
  assert.equal(answer.command, `gh pr merge 1 -R o/r --squash --match-head-commit ${w.head()}`);
  w.merged(1, w.head());
  assert.deepEqual(brief(await w.land('wait', '1', w.head())), ['fix', 'merged']);
});

test('clean is for a merged PR', async () => {
  const w = await ready();
  const { answer, code } = await w.land('clean', '1');
  assert.equal(code, 2);
  assert.match(answer.problems[0], /#1 is open/);
});

// --- the merge train (#600) ---
// Another lane's PR that was handed to the train, and what the train answers, one answer per run.
const withTrain = async (answers, options) => {
  const w = await ready(options);
  const asked = [];
  w.hub.prs.push({ number: 2, state: 'OPEN', baseRefName: 'main', url: 'https://github.com/o/r/pull/2', merged: '2'.repeat(40), marked: '2026-12-17T11:00:00Z', elsewhere: true });
  w.deps.train = async base => { asked.push(base); return answers[Math.min(asked.length, answers.length) - 1](w); };
  return Object.assign(w, { asked });
};
const GREEN_TRAIN = { state: 'green', tier: 'fast', record: 'd'.repeat(40), members: [{ pr: 2 }, { pr: 1 }] };
const MARK = /labels\[\]=merge-train/;

test('with another PR handed over, land hands this one over, runs the train and cleans up after its own merge', async () => {
  for (const moved of [false, true]) {
    const w = await withTrain([w => { w.merged(1, w.head()); return { ...GREEN_TRAIN, merged: [{ pr: 2 }, { pr: 1 }] }; }]);
    if (moved) w.baseMoves({ 'z.js': 'const z = 1;\n' });
    const { answer } = await w.land();
    assert.deepEqual([answer.next, answer.state, answer.train, answer.tickets], ['done', 'merged', { merged: [2, 1], checked: 'fast', record: 'd'.repeat(40) }, ['#5']]);
    assert.deepEqual([w.asked, w.hub.pushes, w.hub.calls.filter(c => MARK.test(c)).length, w.hub.calls.filter(c => c.startsWith('pr merge')).length], [['main'], 2, 1, 0]);
  }
});

test('a tier 2 PR is handed over only after the question whether a revert undoes it, with a mark of its own time', async () => {
  const { w } = await opened({ files: { 'db.js': 'fs.rmSync(file);\n' } });
  w.judge('PASS tier=2');
  w.end('success', '1 command passed');
  const old = '2026-12-17T10:00:00Z';
  w.hub.prs[0].marked = old;
  w.hub.prs.push({ number: 2, state: 'OPEN', baseRefName: 'main', url: 'https://github.com/o/r/pull/2', merged: '2'.repeat(40), marked: '2026-12-17T11:00:00Z', elsewhere: true });
  w.deps.train = async () => { w.merged(1, w.head()); return { ...GREEN_TRAIN, merged: [{ pr: 1 }] }; };
  assert.equal((await w.land()).answer.state, 'revert-unknown');
  assert.equal(w.hub.prs[0].marked, old);
  assert.deepEqual(brief(await w.land('--revert-undoes')), ['done', 'merged']);
  assert.notEqual(w.hub.prs[0].marked, old);
});

test('alone, land takes the fresh-base path, and leaves its mark for the next lane', async () => {
  const w = await ready();
  w.deps.train = () => assert.fail('no train for one PR');
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
  assert.ok(w.hub.prs[0].marked);
  w.see();
  w.end('success', '1 command passed');
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('while another lane\'s train has the base, land waits, and cleans up when that train merged its PR', async () => {
  const busy = () => ({ state: 'busy', holder: { machine: 'away', age: '3 min' } });
  const w = await withTrain([busy]);
  let pauses = 0;
  w.hub.onPause = () => { if (++pauses === 3) w.merged(1, w.head()); };
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
  assert.equal(w.asked.length, 3);
  const long = await withTrain([busy]);
  const { answer } = await long.land();
  assert.deepEqual([answer.next, answer.state, long.hub.merges], ['wait', 'other-train-running', 0]);
  assert.match(answer.why, /machine away has had main for 3 min/);
});

const CLAIM = 'refs/bstack/train/main';
const HELD = '9'.repeat(40);
// Another lane's train holds the claim while `held()`.
const claimed = (w, held) => {
  const { git } = w.deps;
  w.deps.git = (args, options) => {
    if (args.at(-1) === CLAIM) return args[0] === 'ls-remote' && held() ? `${HELD}\t${CLAIM}\n` : '';
    if (args[0] === 'show' && args.at(-1) === HELD) return `${w.deps.now() / 1000}\n{"machine":"away"}\n`;
    return git(args, options);
  };
};

test('the last marked PR of a train that still runs is not alone: land pushes no new head, and cleans up after the merge', async () => {
  for (const moved of [true, false]) {
    const w = await withTrain([() => assert.fail('the other train has the base')]);
    Object.assign(w.hub.prs[1], { state: 'MERGED' });
    w.hub.prs[0].marked = '2026-12-17T11:00:00Z';
    if (moved) w.baseMoves({ 'z.js': 'const z = 1;\n' });
    let pauses = 0;
    claimed(w, () => pauses < 2);
    w.hub.onPause = () => { if (++pauses === 2) w.merged(1, w.head()); };
    assert.deepEqual([...brief(await w.land()), w.hub.pushes, w.hub.merges], ['done', 'merged', 2, 1]);
  }
});

test('a train that ended without the PR sends its lane to the fresh-base path', async () => {
  const w = await ready();
  w.hub.prs[0].marked = '2026-12-17T11:00:00Z';
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  let held = true;
  claimed(w, () => held);
  w.hub.onPause = () => { held = false; };
  assert.deepEqual([...brief(await w.land()), w.hub.pushes], ['wait', 'checks-running', 2]);
});

test('a PR merged just before its hand-over is cleaned up', async () => {
  const w = await withTrain([() => assert.fail('no train')]);
  const { gh } = w.deps;
  w.deps.gh = (args, options) => { const out = gh(args, options); if (args.includes('label=merge-train')) w.merged(1, w.head()); return out; };
  assert.deepEqual(brief(await w.land()), ['done', 'merged']);
});

test('a PR merged while its lane merges the base in is cleaned up, with the merge of the base here or pushed; other work stays', async () => {
  for (const pushed of [false, true]) {
    const w = await ready();
    const old = w.head();
    w.baseMoves({ 'z.js': 'const z = 1;\n' });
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
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  w.mergeBase();
  w.commit('more', { 'c.js': 'export const c = 3;\n' });
  w.merged(1, old);
  assert.deepEqual(brief(await w.land()), ['fix', 'merged-before']);
  assert.equal((await w.land('clean', '1')).answer.state, 'cleanup-left');
});

test('a red train sends the PR to the fresh-base path, also after the merge-in, and only its own failing head is a fix', async () => {
  const w = await withTrain([w => { w.hub.statuses[w.head()].push({ context: 'bstack/train', state: 'failure' }); return { state: 'red', members: [{ pr: 2 }, { pr: 1 }], failures: [] }; }]);
  w.baseMoves({ 'z.js': 'const z = 1;\n' });
  assert.deepEqual(brief(await w.land()), ['wait', 'checks-running']);
  w.see();
  w.end('failure', '1 of 1 failed: npm test', 'FAILED (exit 1): npm test\n');
  assert.deepEqual(brief(await w.land()), ['fix', 'checks-failed']);
  w.post(w.head(), 'success', '1 command passed');
  assert.deepEqual([...brief(await w.land()), w.asked.length], ['done', 'merged', 1]);
});

test('a PR the train left out, or stopped at, takes the fresh-base path; one it did not reach rides the next train', async () => {
  for (const answer of [{ state: 'green', members: [{ pr: 2 }], merged: [{ pr: 2 }] }, { ...GREEN_TRAIN, merged: [{ pr: 2 }], stopped: { pr: 1, reason: 'x' } }]) {
    const w = await withTrain([w => { w.baseMoves({ 'z.js': 'const z = 1;\n' }); w.hub.prs[1].state = 'MERGED'; return answer; }]);
    assert.deepEqual([...brief(await w.land()), w.asked.length, w.hub.pushes], ['wait', 'checks-running', 1, 2]);
  }
  const unreached = () => ({ ...GREEN_TRAIN, merged: [], stopped: { pr: 2, reason: 'x' } });
  const w = await withTrain([unreached, w => { w.merged(1, w.head()); return { ...GREEN_TRAIN, merged: [{ pr: 1 }] }; }]);
  assert.deepEqual([...brief(await w.land()), w.asked.length], ['done', 'merged', 2]);
});

test('a base the train broke is a fix that names its issue, with the own PR cleaned up when it merged', async () => {
  const broke = { ...GREEN_TRAIN, differs: { pr: 2, tip: 't', tree: 'x', expected: 'y' }, baseChecks: { tip: 't', failures: [{ command: 'npm test', lines: ['Error: a'] }], issue: { url: 'https://github.com/o/r/issues/9', filed: true } } };
  const w = await withTrain([() => ({ ...broke, merged: [{ pr: 2 }] })]);
  const { answer } = await w.land();
  assert.deepEqual([answer.next, answer.state, answer.issue.url, answer.failed[0].command, w.repo.hasTree()], ['fix', 'base-broken', 'https://github.com/o/r/issues/9', 'npm test', true]);
  const own = await withTrain([w => { w.merged(1, w.head()); return { ...broke, merged: [{ pr: 2 }, { pr: 1 }] }; }]);
  assert.deepEqual([...brief(await own.land()), own.repo.remote('feat/it')], ['fix', 'base-broken', null]);
});

test('a PR that must not ride goes its own way: no check list, no session, a verdict of this session, no verdict', async () => {
  const none = { base: { '.github/bstack-checks.txt': '# none\n', '.github/bstack-checks-fast.txt': '# none\n', '.github/workflows/ci.yml': 'on: pull_request\n' } };
  const workflow = world(none);
  await workflow.land(...OPEN);
  workflow.judge('PASS tier=1');
  workflow.hub.rollup = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
  workflow.hub.prs.push({ number: 2, state: 'OPEN', baseRefName: 'main', url: 'https://github.com/o/r/pull/2', merged: '2'.repeat(40), marked: '2026-12-17T11:00:00Z', elsewhere: true });
  assert.deepEqual(brief(await workflow.land()), ['done', 'merged']);

  const anonymous = await withTrain([() => assert.fail('no train')]);
  anonymous.deps.env = {};
  assert.deepEqual(brief(await anonymous.land()), ['fix', 'session-unknown']);

  const own = await withTrain([() => assert.fail('no train')]);
  own.judge('PASS tier=1', own.head(), ' by=claude-code/opus/builder');
  assert.deepEqual(brief(await own.land()), ['fix', 'merge-refused']);

  const ui = await opened({ base: { '.github/bstack-exposure.txt': 'internal\n' }, files: { 'app/static/a.css': 'a { color: red; }\n' } });
  ui.w.end('success', '1 command passed');
  ui.w.hub.rollup.push({ __typename: 'StatusContext', context: 'bstack/browser', state: 'SUCCESS' });
  ui.w.hub.prs.push({ number: 2, state: 'OPEN', baseRefName: 'main', url: 'https://github.com/o/r/pull/2', merged: '2'.repeat(40), marked: '2026-12-17T11:00:00Z', elsewhere: true });
  assert.deepEqual(brief(await ui.w.land()), ['done', 'merged']);
  for (const w of [workflow, anonymous, own, ui.w]) assert.ok(!w.hub.calls.some(c => MARK.test(c)));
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
  const head = 'a'.repeat(40);
  for (const args of [['--force'], ['wait', '1', head, '--force'], ['wait', '1', head, '--revert-undoes', '--revert-undoes'], ['wait', '1', head, '--fast-passed']]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [LAND, ...args], { encoding: 'utf8' });
    assert.equal(status, 2, stderr);
    const answer = JSON.parse(stdout);
    assert.equal(answer.state, 'refused');
    assert.match(answer.problems[0], /land\.mjs wait <pr> <head> \[--revert-undoes\]/);
  }
});
