import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIFF_PREFIXES, riskTier, uiOnly } from '../plugins/bstack/scripts/risk-tier.mjs';
import { laneGithub, mergeByShell } from './fast-lane-github.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/risk-tier.mjs', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });

function inRepo(run) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-ui-only-'));
  try {
    git(repo, 'init', '-q', '-b', 'main');
    return run(repo);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
}

function write(repo, files) {
  for (const [p, content] of Object.entries(files)) {
    const at = path.join(repo, p);
    if (content === null) { fs.rmSync(at); continue; }
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, content);
  }
}

function commit(repo, files) {
  write(repo, files);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'state');
}

// Every diff in this file also goes through the whole merge gate, without a verdict: only a UI-only one merges, or a docs-only one at tier 0.
const judged = (diff, { extraPaths = [], exposure = 'internal', readFile } = {}) => {
  const risk = riskTier(diff, { extraPaths, exposure, readFile });
  const result = uiOnly(diff, risk, { exposure });
  const github = laneGithub({ diff: diff ?? '', exposure: `${exposure}\n`, riskPaths: extraPaths.join('\n'), ...(readFile ? { readFile } : {}) });
  const refused = mergeByShell(github);
  if (result.uiOnly || (risk.tier === 0 && !risk.reasons.includes('empty diff'))) assert.equal(refused, null);
  else assert.match(refused, /no verdict for head|^The PR diff bstack read for \w+ names no file/, result.notUiOnly);
  assert.deepEqual(github.state.labels, result.uiOnly ? ['fast-lane'] : []);
  return result;
};
// A real git diff of the two states; null removes a file.
const resultOf = (before, after, options) => inRepo(repo => {
  commit(repo, { keep: 'x', ...before });
  write(repo, after);
  git(repo, 'add', '.');
  return judged(git(repo, 'diff', '--cached', ...DIFF_PREFIXES), { readFile: p => fs.readFileSync(path.join(repo, p), 'utf8'), ...options });
});
const edited = (...paths) => [Object.fromEntries(paths.map(p => [p, 'a\nb\nc\n'])), Object.fromEntries(paths.map(p => [p, 'a\nx\nc\n']))];
const YES = { uiOnly: true, notUiOnly: null };
const no = (result, reason) => {
  assert.equal(result.uiOnly, false);
  assert.match(result.notUiOnly, reason);
};

const PNG = byte => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, byte]);
const CSS = 'app/static/app.css';
const UI_TEST = 'tests/page.test.mjs';

const UI = {
  'a stylesheet': edited(CSS),
  'a Sass file': edited('src/styles/a.scss'),
  'a template': edited('app/templates/page.html'),
  'a template with a template suffix': edited('templates/page.html.j2'),
  'a login page': edited('app/templates/login.html'),
  'a client script': edited('app/static/app.js'),
  'a client script in a package': edited('crates/web/static/js/plan.js'),
  'a client script in a public folder at the top': edited('public/js/menu.mjs'),
  'a replaced PNG': [{ 'app/static/a.png': PNG(1) }, { 'app/static/a.png': PNG(2) }],
  'a new font': [{}, { 'app/static/fonts/a.woff2': PNG(1) }],
  'a removed stylesheet': [{ [CSS]: 'a\n' }, { [CSS]: null }],
  'a script that posts to the app': [{ 'app/static/app.js': 'go()\n' }, { 'app/static/app.js': "fetch('/x', { method: 'POST' })\n" }],
  'a stylesheet whose changed line imports another': [{ [CSS]: 'a\n' }, { [CSS]: '@import url(https://cdn.example/x.css);\n' }],
};
for (const [name, [before, after]] of Object.entries(UI)) {
  test(`UI only: ${name}, alone, with its test, and with a document`, () => {
    assert.deepEqual(resultOf(before, after), YES);
    assert.deepEqual(resultOf(before, { ...after, [UI_TEST]: "test('a', () => {});\n" }), YES);
    assert.deepEqual(resultOf(before, { ...after, 'tests/test_page.py': 'def test_a():\n    assert page()\n', 'README.md': 'x\n' }), YES);
  });
}

const NOT_A_UI_FILE = [
  'app/main.py', 'src/main.rs',
  'server.js', 'server/static.js', 'src/index.ts', 'src/App.tsx', 'src/Card.vue', 'lib/static/a.js',
  'routes/static/index.js', 'api/public/send.js', 'pages/public/index.js', 'src/public/orders.js',
  'app/static/route.js', 'app/static/orders/page.js', 'app/static/actions.js', 'apps/shop/app/static/route.js', 'app/static/sitemap.js', 'app/static/[id]/a.js', 'app/public/a.js',
  'public/_worker.js', 'public/server/a.js', 'static/ssrEntry.js', 'public/middleware.js', 'static/a.ts', 'static/a.cjs',
  'scripts/build.js', 'static/build.js', 'static/gulpfile.js',
  'vite.config.js', 'static/tailwind.config.js', 'eslint.config.mjs', 'app/static/manifest.json',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'requirements.txt', 'Cargo.lock', 'Dockerfile',
  'tests/package.json', 'tests/package-lock.json', 'tests/requirements.txt', 'tests/vitest.config.ts', 'tests/compose.yml', 'app/spec/handler.py', 'server/test/handler.js',
  '.github/workflows/ci.yml', '.github/bstack-checks.txt', '.github/CODEOWNERS', '.claude/page.html', 'AGENTS.md', 'skills/a/SKILL.md',
  'deploy/vhost.conf.j2', 'app/mail.jinja2', 'views/a.ejs', 'views/a.php', 'views/a.cshtml', 'docs/conf.py', 'app/static/a.unknown', 'app/static/a',
  'public/electron.js', 'public/scripts/generate-icons.mjs', 'app/test_connection.py', 'spec/openapi.json',
  'public/app.js', 'wwwroot/site.js', 'web/public/app.js', 'static/scripts/a.mjs', 'app/static/jobs/a.js', 'public/js/tools/a.mjs', 'crates/web/static/js/tools/a.js',
  'app/speed_test.py', 'src/connection_test.rs', 'app/tests/test_a.py', 'src/a.test.js', 'pages/a.spec.js', 'spec/a.spec.js', 'server/__tests__/a.js',
  'app/static/app.test.js', 'spec/page.html', 'server/tests/page.html', 'web/__tests__/a.png',
];
for (const p of NOT_A_UI_FILE) {
  test(`not UI only: ${p} beside a template`, () => {
    no(resultOf(...edited('app/templates/page.html', p)), /^not a UI file, a test or a document: |^weakened check: /);
    assert.ok(resultOf(...edited('app/templates/page.html', p)).notUiOnly.endsWith(p));
  });
}

test('not UI only: a diff at tier 2, of each kind that an internal repo has', () => {
  no(resultOf(...edited(CSS, 'migrations/001.sql')), /^tier 2: schema or migration file/);
  no(resultOf(...edited('package.json', CSS, 'zz/migrations/001.sql')), /^tier 2: schema or migration file/);
  no(resultOf(...edited(CSS, '.github/risk-paths.txt')), /^tier 2: risk policy file/);
  no(resultOf(...edited(CSS, '.github/bstack-exposure.txt')), /^tier 2: risk policy file/);
  no(resultOf(...edited(CSS), { extraPaths: ['app/static/**'] }), /^tier 2: listed in \.github\/risk-paths\.txt/);
  no(resultOf({ 'app/static/a.js': 'go()\n' }, { 'app/static/a.js': "axios.delete('/x')\n" }), /^tier 2: call that deletes/);
});

test('the reason names what makes a diff tier 2, also after many lesser reasons', () => {
  const created = (p, line) => `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..1234567\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+${line}\n`;
  const calls = Array.from({ length: 14 }, (_, i) => created(`app/a${i}.py`, "requests.post('x')")).join('');
  const migrations = created('migrations/1.sql', 'x') + created('migrations/2.sql', 'x');
  const shown = riskTier(calls, { exposure: 'internal' }).reasons;
  assert.equal(shown.length, 12);
  assert.deepEqual(riskTier(calls + migrations, { exposure: 'internal' }), { tier: 2, reasons: [...shown, 'schema or migration file: migrations/1.sql'] });
  no(judged(calls + migrations), /^tier 2: schema or migration file: migrations\/1\.sql$/);
  no(judged(calls + created(CSS, 'x'), { extraPaths: ['app/static/**'] }), /^tier 2: listed in \.github\/risk-paths\.txt: app\/static\/app\.css$/);
});

test('not UI only: a weakened or deleted test beside a client script', () => {
  const script = edited('app/static/app.js');
  const suite = "test('a', () => {\n  assert.equal(a(), 1);\n});\n";
  const withTest = after => resultOf({ ...script[0], [UI_TEST]: suite }, { ...script[1], ...after });
  no(withTest({ [UI_TEST]: null }), /^weakened check: test file deleted/);
  no(withTest({ [UI_TEST]: suite.replace('test(', 'test.skip(') }), /^weakened check: test/);
  no(withTest({ [UI_TEST]: suite.replace(/ {2}assert.*\n/, '') }), /^weakened check: fewer assertions/);
  no(withTest({ [UI_TEST]: null, 'app/static/page.js': suite }), /^weakened check: test file renamed out of the suite/);
});

test('not UI only: a code file renamed to a UI extension or into a served folder', () => {
  const code = 'let a = 1;\nlet b = 2;\nlet c = 3;\n';
  for (const [from, to] of [['app/a.py', 'app/a.css'], ['server/a.js', 'app/static/a.js'], ['app/a.py', 'app/templates/a.html']]) {
    no(resultOf({ [from]: code }, { [from]: null, [to]: code }), new RegExp(`: ${from}$`));
    no(resultOf({ [from]: code }, { [from]: null, [to]: `${code}let d = 4;\n` }), new RegExp(`: ${from}$`));
  }
});

test('not UI only: a symlink, a submodule or a changed file mode', () => {
  inRepo(repo => {
    commit(repo, { [CSS]: 'a\n' });
    const staged = (mode, p, content = 'a\n') => {
      write(repo, { blob: content });
      git(repo, 'update-index', '--add', '--cacheinfo', `${mode},${mode === '160000' ? git(repo, 'rev-parse', 'HEAD').trim() : git(repo, 'hash-object', '-w', 'blob').trim()},${p}`);
      const diff = git(repo, 'diff', '--cached', ...DIFF_PREFIXES);
      git(repo, 'reset', '-q');
      return judged(diff);
    };
    assert.deepEqual(staged('100644', 'app/static/b.css'), YES);
    for (const [mode, p] of [['120000', 'app/static/b.css'], ['160000', 'app/static/b.css'], ['100755', 'app/static/b.css'], ['100755', CSS], ['120000', CSS]]) no(staged(mode, p), /^not shown to be a plain file/);
    commit(repo, { [CSS]: 'a\n', other: 'x' });
    git(repo, 'update-index', '--add', '--cacheinfo', `120000,${git(repo, 'hash-object', '-w', 'blob').trim()},link.css`);
    git(repo, 'commit', '-q', '-m', 'link');
    git(repo, 'update-index', '--force-remove', 'link.css');
    git(repo, 'update-index', '--add', '--cacheinfo', `120000,${git(repo, 'hash-object', '-w', 'blob').trim()},moved.css`);
    no(judged(git(repo, 'diff', '--cached', ...DIFF_PREFIXES)), /^not shown to be a plain file/);
  });
});

test('not UI only: tests or documents alone', () => {
  for (const paths of [[UI_TEST], ['README.md'], [UI_TEST, 'README.md'], ['tests/baseline.png', 'tests/fixtures/page.html'], ['docs/guide.md', 'docs/screen.png']]) {
    no(resultOf(...edited(...paths)), /^only tests or documents$/);
  }
});

test('not UI only: an external repo, or one whose exposure is not given', () => {
  no(resultOf(...edited(CSS), { exposure: 'external' }), /does not mark the repo internal/);
  const diff = `diff --git a/${CSS} b/${CSS}\nindex 1234567..89abcde 100644\n--- a/${CSS}\n+++ b/${CSS}\n@@ -1 +1 @@\n-a\n+b\n`;
  assert.deepEqual(judged(diff), YES);
  no(uiOnly(diff, riskTier(diff)), /does not mark the repo internal/);
});

test('not UI only: an empty, unreadable or unparsed diff', () => {
  for (const diff of ['', '\n', null, undefined, 'garbage', `--- a/${CSS}\n+++ b/${CSS}\n@@ -1 +1 @@\n-a\n+b\n`]) no(judged(diff), /^empty or unparsed diff$/);
  no(judged('diff --git nonsense\n'), /^cannot be parsed/);
  no(judged(`diff --git a/${CSS} b/${CSS}\nindex 1234567..89abcde 100644\n--- a/${CSS}\n+++ b/${CSS}\n@@ -1 +1 @@\n-a\n+b\ndiff --cc server.py\nindex 1,2..3\n`), /^cannot be parsed/);
  no(judged(`diff --git a/${CSS} b/${CSS}\n`), /^not shown to be a plain file/);
  no(judged(`diff --git a/${CSS} b/${CSS}\nindex 1234567..89abcde 100644\n`), /^no change shown/);
});

test('the answer does not depend on what a file holds, however large or hostile', () => {
  const lines = ['`', '@x ', '<!--', '<math><style>', "'", '/*', '\\', '{{'];
  for (const line of lines) {
    const n = 300000;
    const diff = `diff --git a/${CSS} b/${CSS}\nindex 1234567..89abcde 100644\n--- a/${CSS}\n+++ b/${CSS}\n@@ -1 +1,${n} @@\n-a\n${`+${line}\n`.repeat(n)}`;
    const started = performance.now();
    assert.deepEqual(uiOnly(diff, { tier: 1, reasons: [] }, { exposure: 'internal' }), YES);
    assert.ok(performance.now() - started < 10000, line);
  }
  const oneLine = `diff --git a/${CSS} b/${CSS}\nindex 1234567..89abcde 100644\n--- a/${CSS}\n+++ b/${CSS}\n@@ -1 +1 @@\n-${'A'.repeat(2e7)}\n+b\n`;
  assert.deepEqual(uiOnly(oneLine, { tier: 1, reasons: [] }, { exposure: 'internal' }), YES);
});

test("risk-tier.mjs prints uiOnly and the reason beside today's fields", () => inRepo(repo => {
  const output = () => JSON.parse(execFileSync(process.execPath, [SCRIPT, '--base', 'main'], { cwd: repo, encoding: 'utf8' }));
  const today = { tier: 1, reasons: [], exposure: 'internal', flow: null, steps: ['checks green', 'judge verdict for the head'] };
  commit(repo, { '.github/bstack-exposure.txt': 'internal\n', [CSS]: 'a\n', 'app/main.py': 'a\n' });
  assert.deepEqual(output(), { ...today, tier: 0, reasons: ['empty diff'], steps: [], uiOnly: false, notUiOnly: 'empty or unparsed diff' });
  write(repo, { [CSS]: 'b\n' });
  const lane = output();
  assert.deepEqual({ ...lane, steps: today.steps }, { ...today, ...YES });
  assert.match(lane.steps.join('; '), /^checks green; bstack\/browser success on the head; no verdict/);
  write(repo, { 'app/main.py': 'b\n' });
  assert.deepEqual(output(), { ...today, uiOnly: false, notUiOnly: 'not a UI file, a test or a document: app/main.py' });
  commit(repo, { '.github/bstack-exposure.txt': null });
  write(repo, { [CSS]: 'c\n' });
  const external = output();
  assert.deepEqual([external.uiOnly, external.notUiOnly], [false, 'the base branch does not mark the repo internal']);
}));
