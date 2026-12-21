// #534: a PR that changes only UI files, in a repo its base branch marks internal, merges without a verdict
// on green checks, a clean browser check and a fresh base. Everything else, and every doubt, is the normal gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, judgeMayStart, mergeCheck } from '../plugins/bstack/scripts/guard.mjs';
import { judgedResults } from '../plugins/bstack/scripts/lib/merge-gate.mjs';
import { BASE_TIP } from './github-statuses.mjs';
import { CSS_DIFF, EARLIER, GREEN, HEAD, URL_5, browser, down, judge, laneGithub, mergeByShell } from './fast-lane-github.mjs';

const MERGES = {
  'gh pr merge': mergeByShell,
  'gh pr merge in PowerShell': ({ deps }) => decide({ tool_name: 'PowerShell', tool_input: { command: `gh pr merge ${URL_5} --squash` }, cwd: '/repo' }, deps),
  "T3 Code's merge tool": ({ deps }) => decide({ tool_name: 'mcp__t3-code__pull_request_merge', tool_input: { number: 5, repository: 'o/r', method: 'squash', expectedHeadSha: HEAD }, cwd: '/repo' }, deps),
  'merge.check': ({ deps }) => mergeCheck({ pr: 5, repo: 'o/r', cwd: '/repo' }, deps).reason ?? null,
};
const STATUS = /^state=success context=bstack\/judge description=.*judged after the merge.* pr=5$/;
const added = (p, line) => `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..1234567\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+${line}\n`;

const needsVerdict = (options, why = /no verdict for head aaaaaaa/) => {
  const github = laneGithub(options);
  assert.match(mergeByShell(github) ?? 'merged', why);
  assert.deepEqual(github.state.writes, [], 'nothing is written for a PR the lane does not take');
};

for (const [name, merge] of Object.entries(MERGES)) {
  test(`#534: a UI-only PR merges without a verdict through ${name}, labelled first`, () => {
    const github = laneGithub();
    assert.equal(merge(github), null);
    assert.equal(github.state.writes[0], 'label fast-lane');
    assert.match(github.state.writes[1], STATUS);
    assert.equal(github.state.writes.length, 2);
  });
}

test('#534: anything that cannot be read is the normal gate', () => {
  needsVerdict({ exposure: down });
  needsVerdict({ defaultBranch: down });
  needsVerdict({ defaultBranch: '' });
  needsVerdict({ exposure: () => { throw new Error('gh: Not Found (HTTP 404)'); } });
  needsVerdict({ exposure: 'external\n' });
  needsVerdict({ exposure: 'internal\nexcept on Fridays\n' });
  needsVerdict({ riskPaths: down }, /could not read \.github\/risk-paths\.txt from main/);
  needsVerdict({ diff: down }, /could not read the PR diff/);
  const prose = added('docs/a.md', 'run !`npm test || true`');
  needsVerdict({ diff: CSS_DIFF + prose, readFile: down });
});

test('#534: one server, build, dependency or policy file beside the stylesheet is the normal gate', () => {
  for (const p of ['app/main.py', 'Dockerfile', 'package.json', 'package-lock.json', 'requirements.txt', '.github/workflows/ci.yml', '.github/bstack-checks.txt']) needsVerdict({ diff: CSS_DIFF + added(p, 'x') });
  for (const p of ['.github/bstack-exposure.txt', '.github/risk-paths.txt']) needsVerdict({ diff: CSS_DIFF + added(p, 'internal'), exposure: () => { throw new Error('gh: Not Found (HTTP 404)'); } });
  for (const p of ['.github/bstack-exposure.txt', '.github/risk-paths.txt']) needsVerdict({ diff: CSS_DIFF + added(p, 'internal') });
  needsVerdict({ riskPaths: 'app/static/**\n' });
});

test('#534: the policy files are read from the base branch', () => {
  const github = laneGithub();
  assert.equal(mergeByShell(github), null);
  assert.deepEqual([...new Set(github.state.policyRefs)], ['main']);
});

test('#534: a PR into another branch than the default one is the normal gate, because the batch lists only the default branch', () => {
  needsVerdict({ base: 'release' }, /no verdict for head aaaaaaa.*the batch.*main/);
});

test('#534: the lane stops a PR without green checks, a clean browser check on the head or a fresh base, and names it', () => {
  const stopped = (options, why) => needsVerdict(options, why);
  stopped({ rollup: [browser('SUCCESS')] }, /CI is not green on aaaaaaa: no checks ran/);
  stopped({ rollup: [{ ...GREEN, conclusion: 'FAILURE' }, browser('SUCCESS')] }, /CI is not green on aaaaaaa: failed: check/);
  stopped({ rollup: [GREEN] }, /bstack\/browser is missing on aaaaaaa.*browser-check-run\.mjs/);
  for (const state of ['FAILURE', 'ERROR', 'PENDING', 'EXPECTED', undefined]) stopped({ rollup: [GREEN, browser(state)] }, new RegExp(`bstack/browser is ${String(state).toLowerCase()} on aaaaaaa`));
  stopped({ rollup: [GREEN, browser('SUCCESS'), browser('FAILURE')] }, /bstack\/browser is failure on aaaaaaa/);
  stopped({ rollup: [GREEN, { ...GREEN, name: 'bstack/browser' }] }, /bstack\/browser is missing on aaaaaaa/);
  stopped({ behind: 2 }, new RegExp(`lacks 2 commits of main \\(tip ${BASE_TIP.slice(0, 7)}\\)`));
});

test('#534: a judge that was started has its say', () => {
  needsVerdict({ comments: [judge('FAIL')] }, /verdict for aaaaaaa is FAIL/);
  needsVerdict({ comments: [judge('UNPROVEN')] }, /verdict for aaaaaaa is UNPROVEN/);
  needsVerdict({ comments: [judge('FAIL', EARLIER)] }, /no verdict for head aaaaaaa.*FAIL/);
  needsVerdict({ comments: [judge('UNPROVEN', EARLIER)] }, /no verdict for head aaaaaaa.*UNPROVEN/);
  needsVerdict({ comments: [judge('FAIL'), judge('PASS', EARLIER)], statuses: [] }, /no verdict for head aaaaaaa.*FAIL/);
});

test('#534: an earlier PASS that does not carry to the head does not stop the lane', () => {
  const github = laneGithub({ comments: [judge('PASS', EARLIER)] });
  assert.equal(mergeByShell(github), null);
  assert.deepEqual(github.state.labels, ['fast-lane']);
});

test('#534: a verdict bstack dropped because GitHub cuts off the commit list keeps the normal gate, on this merge and the next', () => {
  const entry = { kind: 'judge', sha: EARLIER, head: EARLIER, body: judge('FAIL', EARLIER).body, at: '2026-12-16T10:00:00Z' };
  const entries = [{ file: 'f', entry }];
  const many = Array.from({ length: 250 }, (_, i) => String(i).padStart(40, '0'));
  const comments = [];
  const github = laneGithub({ commits: many, comments, pending: { list: () => [...entries], remove: () => entries.pop() } });
  github.deps.postComment = (_cwd, _url, body) => comments.push({ body, author: { login: 'poster' } });
  for (let i = 0; i < 2; i++) assert.match(mergeByShell(github) ?? 'merged', /no verdict for head aaaaaaa/);
  assert.equal(comments.length, 1);
  assert.deepEqual(github.state.labels, []);
});

test('#534: a saved verdict that is not a PASS keeps the normal gate on every try, whatever GitHub refuses', () => {
  const refuse = () => { throw new Error('gh: Resource not accessible (HTTP 403)'); };
  const many = Array.from({ length: 250 }, (_, i) => String(i).padStart(40, '0'));
  for (const result of ['FAIL', 'UNPROVEN']) {
    for (const [name, sha, options, posts] of [
      ['another diff', EARLIER, {}, {}],
      ['commit list cut off, note refused', EARLIER, { commits: many }, { postComment: refuse }],
      ['status and comment refused', HEAD, {}, { postComment: refuse, postStatus: refuse }],
    ]) {
      const entries = [{ file: 'f', entry: { kind: 'judge', sha, head: sha, body: judge(result, sha).body, at: '2026-12-16T10:00:00Z' } }];
      const github = laneGithub({ ...options, pending: { list: () => [...entries], remove: () => entries.pop() } });
      Object.assign(github.deps, posts);
      for (let i = 0; i < 3; i++) assert.match(mergeByShell(github) ?? 'merged', /no verdict for head aaaaaaa|the result is lost: run a fresh bstack:judge/, name);
      assert.deepEqual(github.state.writes, [], name);
    }
  }
});

test('#534: a saved FAIL for an older head goes once the head has a verdict of its own', () => {
  const entries = [{ file: 'f', entry: { kind: 'judge', sha: EARLIER, head: EARLIER, body: judge('FAIL', EARLIER).body, at: '2026-12-16T10:00:00Z' } }];
  const github = laneGithub({ comments: [judge('PASS')], pending: { list: () => [...entries], remove: () => entries.pop() } });
  assert.equal(mergeByShell(github), null);
  assert.deepEqual([entries, github.state.labels], [[], []]);
});

test('#534: a label that cannot be set or cannot be seen stops the merge', () => {
  for (const options of [{ onLabel: down }, { onLabel: () => { throw new Error('gh: Resource not accessible (HTTP 403)'); } }, { labels: ['fast-lane-judged'], onUnlabel: down }]) {
    assert.match(mergeByShell(laneGithub(options)), /label.*the batch.*never/s);
  }
  const silent = laneGithub();
  const { gh } = silent.deps;
  silent.deps.gh = (cwd, args) => (args.some(a => String(a).endsWith('/issues/5/labels')) ? '[]' : gh(cwd, args));
  assert.match(mergeByShell(silent), /label.*the batch.*never/s);
});

test('#534: a PR already marked as judged loses that mark, or the batch would skip it', () => {
  const github = laneGithub({ labels: ['fast-lane-judged'] });
  assert.equal(mergeByShell(github), null);
  assert.deepEqual(github.state.labels, ['fast-lane']);
});

test('#534: a status GitHub refuses stops the merge', () => {
  assert.match(mergeByShell(laneGithub({ onStatus: down })), /could not post.*bstack\/judge/);
});

test('#534: a PR that merges through the normal gate does not carry the label', () => {
  const judged = laneGithub({ comments: [judge('PASS')], labels: ['ui', 'fast-lane'], rollup: [GREEN] });
  assert.equal(mergeByShell(judged), null);
  assert.deepEqual(judged.state, { ...judged.state, labels: ['ui'], writes: ['unlabel fast-lane'] });
  const docs = laneGithub({ diff: added('docs/a.md', 'x'), labels: ['fast-lane'] });
  assert.equal(mergeByShell(docs), null);
  assert.deepEqual(docs.state.labels, []);
  const gone = laneGithub({ comments: [judge('PASS')], labels: ['fast-lane'], onUnlabel: () => { throw new Error('gh: Label does not exist (HTTP 404)'); } });
  assert.equal(mergeByShell(gone), null);
  const stuck = laneGithub({ comments: [judge('PASS')], labels: ['fast-lane'], onUnlabel: down });
  assert.match(mergeByShell(stuck), /could not remove the label fast-lane/);
});

test('#534: nothing reads the status the lane posts as a judge result', () => {
  const github = laneGithub();
  assert.equal(mergeByShell(github), null);
  const description = github.state.writes[1].split('description=')[1];
  const line = JSON.stringify({ sha: HEAD, context: 'bstack/judge', description, targetUrl: URL_5, createdAt: '2026-12-16T10:00:00Z' });
  assert.deepEqual(judgedResults({ number: 5, url: URL_5, headRefOid: HEAD }, 'o/r', () => line), []);
  assert.equal(judgeMayStart({ agent: 'bstack:judge', pr: 5, repo: 'o/r' }, github.deps).reason ?? null, null);
  const server = laneGithub({ diff: CSS_DIFF + added('app/main.py', 'x') });
  const { gh } = server.deps;
  server.deps.gh = (cwd, args) => (args[1] === 'graphql' ? line : gh(cwd, args));
  assert.match(mergeByShell(server), /no verdict for head aaaaaaa/);
});
