// #534, #766: a PR below tier 2 in a repo its base branch marks internal merges without a verdict on green
// checks and a fresh base, unless it changes a workflow or the check list, loses tests or
// assertions on balance or holds more than plain files.
// Everything else, and every doubt, is the normal gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../plugins/bstack/scripts/guard.mjs';
import { judgedResults } from '../plugins/bstack/scripts/lib/merge-gate.mjs';
import { fastLane } from '../plugins/bstack/scripts/risk-tier.mjs';
import { CSS_DIFF, EARLIER, GREEN, HEAD, URL_5, down, judge, laneGithub, mergeAnswer, notFound } from './fast-lane-github.mjs';

const STATUS = /^state=success context=bstack\/judge description=.*judged after the merge.* pr=5$/;
const added = (p, line) => `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..1234567\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+${line}\n`;

const needsVerdict = (options, why = /no verdict for head aaaaaaa/) => {
  const github = laneGithub(options);
  assert.match(mergeAnswer(github) ?? 'merged', why);
  assert.deepEqual(github.state.writes, [], 'nothing is written for a PR the lane does not take');
};

test('#534: a stylesheet PR merges without a verdict, labelled first', () => {
  const github = laneGithub();
  assert.equal(mergeAnswer(github), null);
  assert.equal(github.state.writes[0], 'label fast-lane');
  assert.match(github.state.writes[1], STATUS);
  assert.equal(github.state.writes.length, 2);
});

test('#534: anything that cannot be read is the normal gate', () => {
  needsVerdict({ exposure: down });
  needsVerdict({ defaultBranch: down });
  needsVerdict({ defaultBranch: '' });
  needsVerdict({ exposure: () => { throw new Error('gh: Not Found (HTTP 404)'); } });
  needsVerdict({ exposure: 'external\n' });
  needsVerdict({ exposure: 'internal\nexcept on Fridays\n' });
  needsVerdict({ riskPaths: down }, /could not read \.github\/risk-paths\.txt from main/);
  needsVerdict({ diff: down }, /could not read the PR diff/);
  const renamed = 'diff --git a/tests/test_a.py b/tests/a.py\nsimilarity index 90%\nrename from tests/test_a.py\nrename to tests/a.py\nindex 1234567..89abcde 100644\n--- a/tests/test_a.py\n+++ b/tests/a.py\n@@ -1 +1 @@\n-x\n+y\n';
  needsVerdict({ diff: CSS_DIFF + renamed, readFile: down });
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
  'config': ['Dockerfile', 'package.json'].map(p => added(p, 'x')).join(''),
  'a renamed test': testDiff("-test('a', () => {", "+test('b', () => {", '   assert.equal(a(), 1);', ' });'),
  'a test moved to another file': testDiff(...SUITE.trim().split('\n').map(l => `-${l}`)) + testDiff(...SUITE.trim().split('\n').map(l => `+${l}`)).replaceAll('a.test.mjs', 'b.test.mjs'),
  'more tests than it removes': testDiff("-test('a', () => {", '-  assert.equal(a(), 1);', "+test('b', () => {", '+  assert.equal(b(), 1);', '+});', "+test('c', () => {", '+  assert.equal(c(), 1);', ' });'),
  'a skipped test': testDiff("-test('a', () => {", "+test.skip('a', () => {", '   assert.equal(a(), 1);', ' });'),
  'a new suppression': added('app/a.py', 'import os  # noqa'),
  'a replaced image': 'diff --git a/a.png b/a.png\nindex 1234567..89abcde 100644\nBinary files a/a.png and b/a.png differ\n',
};
for (const [name, diff] of Object.entries(TAKES)) {
  test(`#766: an internal repo merges ${name} without a verdict, an external one does not`, () => {
    const github = laneGithub({ diff, readFile: () => 'x\n' });
    assert.equal(mergeAnswer(github), null);
    assert.deepEqual(github.state.labels, ['fast-lane']);
    needsVerdict({ diff, exposure: 'external\n' });
    needsVerdict({ diff, exposure: notFound });
  });
}

const manyCalls = Array.from({ length: 14 }, (_, i) => added(`app/a${i}.py`, "requests.post('x')")).join('');
const NEEDS = [
  ['an auth module', added('app/auth.py', 'x'), 'tier 2: auth or secrets code: app/auth.py'],
  ['an auth module after many lesser reasons', manyCalls + added('app/auth.py', 'x'), 'tier 2: auth or secrets code: app/auth.py'],
  ['a migration', added('migrations/1.sql', 'x'), 'tier 2: schema or migration file: migrations/1.sql'],
  ['a migration after many lesser reasons', manyCalls + added('migrations/1.sql', 'x'), 'tier 2: schema or migration file: migrations/1.sql'],
  ['a call that deletes', added('app/a.py', "requests.delete('/x')"), 'tier 2: call that deletes: app/a.py'],
  ['the exposure file', added(EXPOSURE_FILE, 'internal'), `tier 2: risk policy file: ${EXPOSURE_FILE}`],
  ['the risk paths file', added(RISK_FILE, 'x'), `tier 2: risk policy file: ${RISK_FILE}`],
  ['fewer assertions', testDiff(" test('a', () => {", '-  assert.equal(a(), 1);', ' });'), 'fewer assertions over the whole PR'],
  ['fewer tests', testDiff("-test('a', () => {", '-  run();', '-});'), 'fewer tests over the whole PR'],
  ['a test renamed out of the suite', 'diff --git a/tests/a.test.mjs b/lib/a.mjs\nsimilarity index 100%\nrename from tests/a.test.mjs\nrename to lib/a.mjs\n', 'weakened check: test file renamed out of the suite: tests/a.test.mjs -> lib/a.mjs'],
  ['a workflow', added('.github/workflows/ci.yml', 'x'), 'changes a workflow or the check list: .github/workflows/ci.yml'],
  ['a new check command', added('.github/bstack-checks.txt', 'x'), 'changes a workflow or the check list: .github/bstack-checks.txt'],
  ['an executable', ofMode('100755', 'app/run.py'), 'not shown to be a plain file: app/run.py'],
  ['a symlink', ofMode('120000', 'app/link'), 'not shown to be a plain file: app/link'],
  ['a submodule', ofMode('160000', 'vendor'), 'not shown to be a plain file: vendor'],
  ['a moved file whose mode the diff does not show', 'diff --git a/a.py b/b.py\nsimilarity index 100%\nrename from a.py\nrename to b.py\n', 'not shown to be a plain file: b.py'],
  ['an entry without a change', 'diff --git a/a.py b/a.py\nindex 1234567..89abcde 100644\n', 'no change shown: a.py'],
  ['an entry the parser cannot read', 'diff --cc server.py\nindex 1,2..3\n', 'cannot be parsed: diff --cc server.py'],
];
for (const [name, diff, why] of NEEDS) {
  test(`#766: an internal repo needs a verdict for ${name}, and the refusal names it`, () => {
    const refused = mergeAnswer(laneGithub({ diff: CODE_DIFF + diff })) ?? 'merged';
    assert.match(refused, /no verdict for head aaaaaaa/);
    assert.ok(refused.includes(`It does not take the fast lane: ${why}`), refused);
    needsVerdict({ diff: CODE_DIFF + diff });
  });
}

test('#804: an auth folder, an .env file and a credentials file need a verdict', () => {
  for (const p of ['src/auth/handlers.mjs', '.env', 'config/credentials/production.yml.enc']) {
    needsVerdict({ diff: CODE_DIFF + added(p, 'x') }, new RegExp(`no verdict for head aaaaaaa.*It does not take the fast lane: tier 2: auth or secrets code: ${p.replaceAll('.', '\\.')}`));
  }
});

test('#804: a file moved out of an auth folder needs a verdict', () => {
  const moved = 'diff --git a/src/auth/a.mjs b/src/a.mjs\nsimilarity index 90%\nrename from src/auth/a.mjs\nrename to src/a.mjs\nindex 1234567..89abcde 100644\n--- a/src/auth/a.mjs\n+++ b/src/a.mjs\n@@ -1 +1 @@\n-x\n+y\n';
  needsVerdict({ diff: moved }, /auth or secrets code: src\/auth\/a\.mjs/);
});

test('#804: a stylesheet, a document and a runnable test in an auth folder keep the lane open', () => {
  const diff = ['src/auth/form.css', 'src/auth/README.md', 'src/auth/handlers.test.mjs', 'docs/credentials.md'].map(p => added(p, 'x')).join('');
  assert.equal(mergeAnswer(laneGithub({ diff, readFile: () => 'x\n' })), null);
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
  assert.equal(mergeAnswer(github), null);
  assert.deepEqual([...new Set(github.state.policyRefs)], ['main']);
});

test('#534: a PR into another branch than the default one is the normal gate, because the batch lists only the default branch', () => {
  needsVerdict({ base: 'release' }, /no verdict for head aaaaaaa.*the batch.*main/);
});

test('#534: the lane stops a PR without green checks or a change of the base it needs, and names it', () => {
  needsVerdict({ rollup: [] }, /CI is not green on aaaaaaa: no checks ran/);
  needsVerdict({ rollup: [{ __typename: 'StatusContext', context: 'bstack/browser', state: 'SUCCESS' }] }, /CI is not green on aaaaaaa: no checks ran/);
  needsVerdict({ rollup: [{ ...GREEN, conclusion: 'FAILURE' }] }, /CI is not green on aaaaaaa: failed: check/);
  needsVerdict({ behind: 2, baseFiles: ['app/static/app.css'] }, /lacks 2 commits of main.*it changed app\/static\/app\.css, which the PR also changes/);
});

test('#534: a judge that was started has its say', () => {
  needsVerdict({ comments: [judge('FAIL')] }, /verdict for aaaaaaa is FAIL/);
  needsVerdict({ comments: [judge('UNPROVEN')] }, /verdict for aaaaaaa is UNPROVEN/);
  needsVerdict({ comments: [judge('FAIL', EARLIER)] }, /no verdict for head aaaaaaa.*FAIL/);
  needsVerdict({ comments: [judge('UNPROVEN', EARLIER)] }, /no verdict for head aaaaaaa.*UNPROVEN/);
  needsVerdict({ comments: [judge('FAIL'), judge('PASS', EARLIER)], statuses: [] }, /verdict for aaaaaaa is FAIL/);
});

test('#534: an earlier PASS that does not carry to the head does not stop the lane', () => {
  const github = laneGithub({ comments: [judge('PASS', EARLIER)] });
  assert.equal(mergeAnswer(github), null);
  assert.deepEqual(github.state.labels, ['fast-lane']);
});

test('#534: a label that cannot be set or cannot be seen stops the merge', () => {
  for (const options of [{ onLabel: down }, { onLabel: () => { throw new Error('gh: Resource not accessible (HTTP 403)'); } }, { labels: ['fast-lane-judged'], onUnlabel: down }]) {
    assert.match(mergeAnswer(laneGithub(options)), /label.*the batch.*never/s);
  }
  const silent = laneGithub();
  const { gh } = silent.deps;
  silent.deps.gh = (cwd, args) => (args.some(a => String(a).endsWith('/issues/5/labels')) ? '[]' : gh(cwd, args));
  assert.match(mergeAnswer(silent), /label.*the batch.*never/s);
});

test('#534: a PR already marked as judged loses that mark, or the batch would skip it', () => {
  const github = laneGithub({ labels: ['fast-lane-judged'] });
  assert.equal(mergeAnswer(github), null);
  assert.deepEqual(github.state.labels, ['fast-lane']);
});

test('#534: a status GitHub refuses stops the merge', () => {
  assert.match(mergeAnswer(laneGithub({ onStatus: down })), /could not post.*bstack\/judge/);
});

test('#534: nothing reads the status the lane posts as a judge result', () => {
  const github = laneGithub();
  assert.equal(mergeAnswer(github), null);
  const description = github.state.writes[1].split('description=')[1];
  const line = JSON.stringify({ sha: HEAD, context: 'bstack/judge', description, targetUrl: URL_5, createdAt: '2026-12-16T10:00:00Z' });
  assert.deepEqual(judgedResults({ number: 5, url: URL_5, headRefOid: HEAD }, 'o/r', () => line), []);
  assert.equal(decide({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', prompt: 'PR 5 in o/r', model: 'sonnet' }, cwd: '/repo' }, github.deps), null);
  const server = laneGithub({ diff: CSS_DIFF + added('app/auth.py', 'x') });
  const { gh } = server.deps;
  server.deps.gh = (cwd, args) => (args[1] === 'graphql' ? line : gh(cwd, args));
  assert.match(mergeAnswer(server), /no verdict for head aaaaaaa/);
});
