// #534, #766: a PR below tier 2 in a repo its base branch marks internal merges without a verdict on green
// checks and a fresh base, unless it weakens a check, touches auth or holds more than plain files.
// Everything else, and every doubt, is the normal gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, judgeMayStart, mergeCheck } from '../plugins/bstack/scripts/guard.mjs';
import { judgedResults } from '../plugins/bstack/scripts/lib/merge-gate.mjs';
import { fastLane, riskTier } from '../plugins/bstack/scripts/risk-tier.mjs';
import { BASE_TIP } from './github-statuses.mjs';
import { CSS_DIFF, EARLIER, GREEN, HEAD, URL_5, down, judge, laneGithub, mergeByShell, notFound } from './fast-lane-github.mjs';

const MERGES = {
  'gh pr merge': mergeByShell,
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
  test(`#534: a stylesheet PR merges without a verdict through ${name}, labelled first`, () => {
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

const [EXPOSURE_FILE, RISK_FILE] = ['.github/bstack-exposure.txt', '.github/risk-paths.txt'];
const SUITE = "test('a', () => {\n  assert.equal(a(), 1);\n});\n";
const testDiff = (...lines) => `diff --git a/tests/a.test.mjs b/tests/a.test.mjs\nindex 1234567..89abcde 100644\n--- a/tests/a.test.mjs\n+++ b/tests/a.test.mjs\n@@ -1,3 +1,3 @@\n${lines.join('\n')}\n`;
const ofMode = (mode, p) => added(p, 'x').replace('100644', mode);
const CODE_DIFF = added('app/orders.py', "requests.post('/x')") + testDiff(" test('a', () => {", '-  assert.equal(a(), 1);', '+  assert.equal(a(), 2);', ' });');

const TAKES = {
  'a server module and its tests': CODE_DIFF,
  'a stylesheet': CSS_DIFF,
  'tests alone': testDiff(...SUITE.trim().split('\n').map(l => `+${l}`)),
  'config, CI and a new check command': ['Dockerfile', 'package.json', '.github/workflows/ci.yml', '.github/bstack-checks.txt'].map(p => added(p, 'x')).join(''),
  'a replaced image': 'diff --git a/a.png b/a.png\nindex 1234567..89abcde 100644\nBinary files a/a.png and b/a.png differ\n',
};
for (const [name, diff] of Object.entries(TAKES)) {
  test(`#766: an internal repo merges ${name} without a verdict, an external one does not`, () => {
    const github = laneGithub({ diff, readFile: () => 'x\n' });
    assert.equal(mergeByShell(github), null);
    assert.deepEqual(github.state.labels, ['fast-lane']);
    needsVerdict({ diff, exposure: 'external\n' });
    needsVerdict({ diff, exposure: notFound });
  });
}

const manyCalls = Array.from({ length: 14 }, (_, i) => added(`app/a${i}.py`, "requests.post('x')")).join('');
const NEEDS = [
  ['an auth module', added('app/auth.py', 'x'), 'auth or secrets code: app/auth.py'],
  ['an auth module after many lesser reasons', manyCalls + added('app/auth.py', 'x'), 'auth or secrets code: app/auth.py'],
  ['a migration', added('migrations/1.sql', 'x'), 'tier 2: schema or migration file: migrations/1.sql'],
  ['a migration after many lesser reasons', manyCalls + added('migrations/1.sql', 'x'), 'tier 2: schema or migration file: migrations/1.sql'],
  ['a call that deletes', added('app/a.py', "requests.delete('/x')"), 'tier 2: call that deletes: app/a.py'],
  ['the exposure file', added(EXPOSURE_FILE, 'internal'), `tier 2: risk policy file: ${EXPOSURE_FILE}`],
  ['the risk paths file', added(RISK_FILE, 'x'), `tier 2: risk policy file: ${RISK_FILE}`],
  ['a skipped test', testDiff("-test('a', () => {", "+test.skip('a', () => {", '   assert.equal(a(), 1);', ' });'), 'weakened check: test'],
  ['fewer assertions', testDiff(" test('a', () => {", '-  assert.equal(a(), 1);', ' });'), 'weakened check: fewer assertions: tests/a.test.mjs'],
  ['an executable', ofMode('100755', 'app/run.py'), 'not shown to be a plain file: app/run.py'],
  ['a symlink', ofMode('120000', 'app/link'), 'not shown to be a plain file: app/link'],
  ['a submodule', ofMode('160000', 'vendor'), 'not shown to be a plain file: vendor'],
  ['a moved file whose mode the diff does not show', 'diff --git a/a.py b/b.py\nsimilarity index 100%\nrename from a.py\nrename to b.py\n', 'not shown to be a plain file: b.py'],
  ['an entry without a change', 'diff --git a/a.py b/a.py\nindex 1234567..89abcde 100644\n', 'no change shown: a.py'],
  ['an entry the parser cannot read', 'diff --cc server.py\nindex 1,2..3\n', 'cannot be parsed: diff --cc server.py'],
];
for (const [name, diff, why] of NEEDS) {
  test(`#766: an internal repo needs a verdict for ${name}, and the refusal names it`, () => {
    const refused = mergeByShell(laneGithub({ diff: CODE_DIFF + diff })) ?? 'merged';
    assert.match(refused, /no verdict for head aaaaaaa/);
    assert.ok(refused.includes(`It does not take the fast lane: ${why}`), refused);
    needsVerdict({ diff: CODE_DIFF + diff });
  });
}

const LANE_ONLY_AUTH = ['src/auth/handlers.mjs', 'src/Login/form/config.json', '.env', 'app/.env.production', 'config/credentials.json', 'config/credentials/production.yml.enc'];
for (const p of LANE_ONLY_AUTH) {
  test(`#804: an internal repo needs a verdict for ${p}, whose tier stays 1`, () => {
    const diff = CODE_DIFF + added(p, 'x');
    needsVerdict({ diff }, new RegExp(`no verdict for head aaaaaaa.*It does not take the fast lane: auth or secrets code: ${p.replaceAll('.', '\\.')}`));
    for (const exposure of ['internal', 'external']) assert.deepEqual(riskTier(added(p, 'x'), { exposure }), { tier: 1, reasons: [] });
  });
}

test('#804: a file moved out of an auth folder needs a verdict', () => {
  const moved = 'diff --git a/src/auth/a.mjs b/src/a.mjs\nsimilarity index 90%\nrename from src/auth/a.mjs\nrename to src/a.mjs\nindex 1234567..89abcde 100644\n--- a/src/auth/a.mjs\n+++ b/src/a.mjs\n@@ -1 +1 @@\n-x\n+y\n';
  needsVerdict({ diff: moved }, /auth or secrets code: src\/auth\/a\.mjs/);
});

test('#804: a stylesheet, a document and a runnable test in an auth folder keep the lane open', () => {
  const diff = ['src/auth/form.css', 'src/auth/README.md', 'src/auth/handlers.test.mjs', 'docs/credentials.md'].map(p => added(p, 'x')).join('');
  assert.equal(mergeByShell(laneGithub({ diff, readFile: () => 'x\n' })), null);
});

test('#766: a listed risk path needs a verdict', () => {
  needsVerdict({ riskPaths: 'app/static/**\n' }, /no verdict for head aaaaaaa.*tier 2: listed in \.github\/risk-paths\.txt/);
});

test('#766: a diff that is empty, unreadable or without a known exposure is not in the lane', () => {
  const risk = { tier: 1, reasons: [] };
  for (const diff of ['', '\n', null, undefined, 'garbage']) assert.equal(fastLane(diff, risk, { exposure: 'internal' }).notFastLane, 'empty or unparsed diff');
  assert.deepEqual(fastLane(CSS_DIFF, risk), { fastLane: false, notFastLane: 'the base branch does not mark the repo internal' });
  assert.match(fastLane(added('docs/a.md', 'x'), { tier: 0, reasons: [] }, { exposure: 'internal' }).notFastLane, /^tier 0/);
});

test('#534: the policy files are read from the base branch', () => {
  const github = laneGithub();
  assert.equal(mergeByShell(github), null);
  assert.deepEqual([...new Set(github.state.policyRefs)], ['main']);
});

test('#534: a PR into another branch than the default one is the normal gate, because the batch lists only the default branch', () => {
  needsVerdict({ base: 'release' }, /no verdict for head aaaaaaa.*the batch.*main/);
});

test('#534: the lane stops a PR without green checks or a fresh base, and names it', () => {
  needsVerdict({ rollup: [] }, /CI is not green on aaaaaaa: no checks ran/);
  needsVerdict({ rollup: [{ __typename: 'StatusContext', context: 'bstack/browser', state: 'SUCCESS' }] }, /CI is not green on aaaaaaa: no checks ran/);
  needsVerdict({ rollup: [{ ...GREEN, conclusion: 'FAILURE' }] }, /CI is not green on aaaaaaa: failed: check/);
  needsVerdict({ behind: 2 }, new RegExp(`lacks 2 commits of main \\(tip ${BASE_TIP.slice(0, 7)}\\)`));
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
  const server = laneGithub({ diff: CSS_DIFF + added('app/auth.py', 'x') });
  const { gh } = server.deps;
  server.deps.gh = (cwd, args) => (args[1] === 'graphql' ? line : gh(cwd, args));
  assert.match(mergeByShell(server), /no verdict for head aaaaaaa/);
});
