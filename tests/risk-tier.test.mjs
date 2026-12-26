import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDiff, riskTier } from '../plugins/bstack/scripts/risk-tier.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/risk-tier.mjs', import.meta.url));

const file = (p, { add = [], del = [], created = false, deleted = false } = {}) =>
  [`diff --git a/${p} b/${p}`, created ? 'new file mode 100644' : '', deleted ? 'deleted file mode 100644' : '', `--- a/${p}`, `+++ b/${p}`,
    ...del.map(l => `-${l}`), ...add.map(l => `+${l}`)].filter(Boolean).join('\n');
const addedAsHead = diff => p => parseDiff(diff).find(f => f.path === p)?.added.join('\n') ?? null;
const WEAKENED = 'weakened';
const grade = r => (r.tier === 1 && r.reasons.some(x => x.startsWith('weakened check: ')) ? WEAKENED : r.tier);
const tier = (...files) => { const diff = files.join('\n'); return grade(riskTier(diff, { readFile: addedAsHead(diff) })); };

test('docs only is tier 0', () => {
  assert.equal(tier(file('README.md', { add: ['words'] }), file('docs/setup.md', { add: ['more'] })), 0);
});

test('agent instructions, requirements and the language allowlist are not docs', () => {
  assert.equal(tier(file('AGENTS.md', { add: ['rule'] })), 1);
  assert.equal(tier(file('requirements.txt', { add: ['httpx'] })), 1);
  assert.equal(tier(file('.github/danish-allowed.txt', { add: ['app/*.py'] })), 1);
});

test('ordinary code and config are tier 1', () => {
  assert.equal(tier(file('app/main.py', { add: ['x = 1'] })), 1);
  assert.equal(tier(file('.github/workflows/ci.yml', { add: ['      - run: pytest -q'] })), 1);
  assert.equal(tier(file('app/routes.py', { add: ['@app.post("/items")'] })), 1);
});

test('data, schema and auth are tier 2', () => {
  assert.equal(tier(file('app/schema.sql', { add: ['CREATE TABLE t (id int);'] })), 2);
  assert.equal(tier(file('app/db.py', { add: ['conn.execute("DELETE FROM orders WHERE id = ?")'] })), 2);
  assert.equal(tier(file('app/db.py', { add: ['conn.execute("INSERT INTO rows VALUES (?)")'] })), 2);
  assert.equal(tier(file('app/auth.py', { add: ['return True'] })), 2);
});

test('comments mentioning risky words stay tier 1', () => {
  assert.equal(tier(file('app/main.py', { add: ['# we never DELETE FROM here'] })), 1);
});

test('weakened checks are tier 1, marked weakened', () => {
  assert.equal(tier(file('tests/test_api.py', { add: ['@pytest.mark.skip("flaky")'] })), WEAKENED);
  assert.equal(tier(file('tests/test_api.py', { deleted: true, del: ['def test_a():', '    assert a()'] })), WEAKENED);
  assert.equal(tier(file('tests/test_api.py', { del: ['def test_b():', '    assert b()'] })), WEAKENED);
  assert.equal(tier(file('tests/test_api.py', { del: ['    assert x == 1'], add: ['    x'] })), WEAKENED);
  assert.equal(tier(file('app/main.py', { add: ['import os  # noqa: F401'] })), WEAKENED);
  assert.equal(tier(file('.github/workflows/ci.yml', { del: ['      - run: pyright'] })), WEAKENED);
  assert.equal(tier(file('.github/workflows/ci.yml', { add: ['        continue-on-error: true'] })), WEAKENED);
});

test('markdown that names a suppression token is not a suppression', () => {
  assert.equal(tier(file('plugins/bstack/agents/batch-judge.md', { add: ['Look for `eslint-disable`, `# noqa` and `@ts-ignore`.'] })), 1);
  assert.equal(tier(file('docs/guide.md', { add: ['Never add `type: ignore`.'] })), 0);
});

test('a plain document is never a weakened check, whatever it names or loses', () => {
  assert.equal(tier(file('docs/x.md', { add: ['Run it: !`node --test || true`'] })), 0);
  assert.equal(tier(file('docs/notes.txt', { add: ['Never add `|| true`.'] })), 1);
  assert.equal(tier(file('tests/README.md', { deleted: true, del: ['We assert everything.'] })), 0);
  assert.equal(tier(file('docs/ci.md', { add: ['Never add `continue-on-error: true` or `@pytest.mark.skip`.'] })), 0);
});

test('a test skip or an allowed failure outside prose is a weakened check', () => {
  assert.equal(tier(file('tests/api.test.mjs', { add: ["it.skip('flaky', () => {});"] })), WEAKENED);
  assert.equal(tier(file('.github/workflows/ci.yml', { add: ['      - run: npm test || true'] })), WEAKENED);
  assert.equal(tier(file('.github/workflows/ci.yml', { add: ['        continue-on-error: true'] })), WEAKENED);
  assert.equal(tier(file('package.json', { add: ['    "test": "node --test || true",'] })), WEAKENED);
  assert.equal(tier(file('scripts/check.sh', { add: ['pyright || true'] })), WEAKENED);
});

test('an allowed failure in a command file that Claude Code executes is a weakened check', () => {
  assert.equal(tier(file('.claude/commands/test.md', { add: ['!`npm test || true`'] })), WEAKENED);
  assert.equal(tier(file('plugins/x/commands/check.md', { add: ['!`node --test || true`'] })), WEAKENED);
  assert.equal(tier(file('plugins/x/commands/check.md', { add: ['Run `npm test || true` and report.'] })), WEAKENED);
});

test('a commands directory at the root of a single-plugin repo is executed, not docs', () => {
  assert.equal(tier(file('commands/check.md', { add: ['!`npm test || true`'] })), WEAKENED);
  assert.equal(tier(file('commands/check.md', { add: ['Run the tests.'] })), 1);
});

test('a command file is not docs', () => {
  assert.equal(tier(file('.claude/commands/x.md', { add: ['Run the tests.'] })), 1);
  assert.equal(tier(file('plugins/x/commands/x.md', { add: ['Run the tests.'] })), 1);
});

test('prose in non-source files that names a suppression token is not a suppression', () => {
  assert.equal(tier(file('docs/guide.rst', { add: ['Never add ``type: ignore``.'] })), 0);
  assert.equal(tier(file('plugins/bstack/skills/x/notes.txt', { add: ['Never add `# noqa`.'] })), 1);
  assert.equal(tier(file('docs/guide.adoc', { add: ['Never add `# noqa`.'] })), 0);
});

test('a suppression in a source file outside the CODE extensions is a weakened check', () => {
  assert.equal(tier(file('src/util.mts', { add: ['// @ts-ignore'] })), WEAKENED);
  assert.equal(tier(file('src/util.cts', { add: ['// @ts-ignore'] })), WEAKENED);
  assert.equal(tier(file('src/page.mdx', { add: ['{/* eslint-disable */}'] })), WEAKENED);
  assert.equal(tier(file('notebooks/a.ipynb', { add: ['    "import os  # noqa\\n",'] })), WEAKENED);
  assert.equal(tier(file('src/app.pyw', { add: ['x = f()  # type: ignore'] })), WEAKENED);
  assert.equal(tier(file('bin/tool', { add: ['x = f()  # type: ignore'] })), WEAKENED);
});

test('a suppression in a source file is a weakened check', () => {
  assert.equal(tier(file('src/app.js', { add: ['// eslint-disable-next-line no-console'] })), WEAKENED);
  assert.equal(tier(file('src/app.py', { add: ['x = f()  # noqa: E501'] })), WEAKENED);
  assert.equal(tier(file('src/app.ts', { add: ['// @ts-expect-error legacy'] })), WEAKENED);
  assert.equal(tier(file('src/lib.rs', { add: ['#[allow(dead_code)]'] })), WEAKENED);
});

test('suppression tokens in fixture files are not suppressions', () => {
  assert.equal(tier(file('tests/fixtures/comments/sample.js', { created: true, add: ['// eslint-disable-next-line no-console'] })), 1);
  assert.equal(tier(file('fixtures/a.py', { add: ['import os  # noqa: F401'] })), 1);
  assert.equal(tier(file('src/__fixtures__/a.ts', { add: ['// @ts-ignore'] })), 1);
  assert.equal(tier(file('pkg/testdata/a.rs', { add: ['#[allow(dead_code)]'] })), 1);
});

test('suppression tokens in test files are not suppressions', () => {
  assert.equal(tier(file('tests/x.test.mjs', { add: ["  assert.equal(tier(file('src/app.js', { add: ['// eslint-disable-next-line'] })), 2);"] })), 1);
  assert.equal(tier(file('tests/fixtures/comments/sample.ts', { add: ['// @ts-ignore'] })), 1);
  assert.equal(tier(file('test/test_scan.py', { add: ['    assert count("x = 1  # noqa") == 1'] })), 1);
  assert.equal(tier(file('src/__tests__/a.js', { add: ['// eslint-disable-line'] })), 1);
  assert.equal(tier(file('src/a.test.ts', { add: ['// @ts-expect-error'] })), 1);
  assert.equal(tier(file('pkg/scan_test.rs', { add: ['#[allow(dead_code)]'] })), 1);
});

test('a suppression token in a string in non-test source is a weakened check, the accepted cost of not parsing literals', () => {
  assert.equal(tier(file('src/a.js', { add: ['const s = "eslint-disable";'] })), WEAKENED);
  assert.equal(tier(file('src/scan.mjs', { add: ['const RE = /eslint-disable|@ts-ignore/;'] })), WEAKENED);
  assert.equal(tier(file('src/a.py', { add: ['x = "# noqa"'] })), WEAKENED);
});

test('a data-only .sql test fixture is tier 1, created or modified', () => {
  assert.equal(tier(file('tests/fixtures/comments/sample.sql', { created: true, add: ['-- count rows', 'SELECT id, name', 'FROM t;'] })), 1);
  assert.equal(tier(file('tests/fixtures/db/seed.sql', { created: true, add: ["INSERT INTO t (id, name) VALUES (1, 'a');", 'DELETE FROM t WHERE id = 2;'] })), 1);
  assert.equal(tier(file('tests/fixtures/db/q.sql', { add: ['SELECT a,', '  b', 'FROM t;'], del: ['SELECT a FROM t;'] })), 1);
  assert.equal(tier(file('pkg/test/testdata/seed.sql', { created: true, add: ['SELECT 1;'] })), 1);
});

test('a schema statement in a .sql test fixture is tier 2', () => {
  for (const s of ['CREATE TABLE t (id int);', 'DROP TABLE t;', 'ALTER TABLE t ADD COLUMN x int;']) {
    assert.equal(tier(file('tests/fixtures/db/seed.sql', { created: true, add: [s] })), 2, s);
    assert.equal(tier(file('tests/fixtures/db/seed.sql', { add: ['SELECT 1;', s] })), 2, s);
    assert.equal(tier(file('tests/fixtures/db/seed.sql', { del: [s] })), 2, s);
  }
  assert.deepEqual(riskTier(file('tests/fixtures/db/seed.sql', { add: ['DROP TABLE t;'] })).reasons,
    ['SQL schema statement: tests/fixtures/db/seed.sql']);
});

test('a .sql test fixture whose diff shows no lines keeps the path rule', () => {
  const binary = ['diff --git a/tests/fixtures/db/seed.sql b/tests/fixtures/db/seed.sql', 'new file mode 100644',
    'index 0000000..1234567', 'Binary files /dev/null and b/tests/fixtures/db/seed.sql differ'].join('\n');
  assert.equal(tier(binary), 2);
  assert.equal(tier(file('tests/fixtures/db/seed.sql', { created: true })), 2);
});

test('a .sql file outside a test fixture keeps the path rule', () => {
  assert.equal(tier(file('db/migrations/001_init.sql', { add: ['SELECT 1;'] })), 2);
  assert.equal(tier(file('app/queries.sql', { add: ['SELECT 1;'] })), 2);
  assert.equal(tier(file('fixtures/seed.sql', { created: true, add: ['SELECT 1;'] })), 2);
  assert.equal(tier(file('tests/seed.sql', { created: true, add: ['SELECT 1;'] })), 2);
});

const renamed = (from, to, lines, { headers = false } = {}) =>
  [`diff --git a/${from} b/${to}`, ...(headers ? ['similarity index 95%', `rename from ${from}`, `rename to ${to}`] : []),
    `--- a/${from}`, `+++ b/${to}`, '@@ -18,3 +18,4 @@', ...lines].join('\n');

test('a schema file renamed into a test fixture dir keeps tier 2', () => {
  for (const headers of [false, true]) {
    const migration = riskTier(renamed('migrations/0005_users.sql', 'tests/fixtures/0005_users.sql',
      [' CREATE TABLE t18 (id int);', '+-- fixture copy'], { headers }));
    assert.equal(migration.tier, 2, `migration, headers=${headers}`);
    assert.ok(migration.reasons.includes('schema or migration file: migrations/0005_users.sql'), migration.reasons.join());
    assert.equal(tier(renamed('db/schema.sql', 'tests/fixtures/schema.sql', ["+INSERT INTO t VALUES (1);"], { headers })), 2, `schema, headers=${headers}`);
  }
});

test('a rename within test fixtures keeps the fixture exemptions', () => {
  for (const headers of [false, true]) {
    assert.equal(tier(renamed('tests/fixtures/a/seed.sql', 'tests/fixtures/b/seed.sql', ["+INSERT INTO t VALUES (1);"], { headers })), 1);
    assert.equal(tier(renamed('tests/fixtures/a.js', 'tests/fixtures/b.js', ['+// eslint-disable-next-line'], { headers })), 1);
  }
});

test('a source file renamed into a test dir loses no suppression check', () => {
  assert.equal(tier(renamed('src/a.js', 'tests/fixtures/a.js', ['+// eslint-disable-next-line'], { headers: true })), WEAKENED);
});

test('a runnable test renamed out of the suite is a weakened check', () => {
  for (const headers of [false, true]) {
    for (const [from, to] of [['tests/x.test.mjs', 'tests/x.test.md'], ['tests/test_api.py', 'scripts/api_check.py'], ['src/a.test.ts', 'src/a.test.ts.bak']]) {
      for (const lines of [[], [' x', '+y']]) {
        const r = riskTier(renamed(from, to, lines, { headers }));
        assert.equal(grade(r), WEAKENED, `${from} -> ${to}, headers=${headers}, edited=${lines.length > 0}`);
        assert.ok(r.reasons.includes(`weakened check: test file renamed out of the suite: ${from} -> ${to}`), r.reasons.join());
      }
    }
  }
});

test('a test renamed between runnable test paths is not tier 2 by itself', () => {
  for (const headers of [false, true]) {
    assert.equal(tier(renamed('tests/a.test.mjs', 'tests/b.test.mjs', [], { headers })), 1);
    assert.equal(tier(renamed('tests/a.test.mjs', 'tests/b.test.mjs', [' x', "+const y = 'z';"], { headers })), 1);
  }
});

test('#75: a Kotlin test renamed out of the suite is a weakened check', () => {
  const FROM_TO = [
    ['tests/FooTest.kt', 'tests/FooTest.kt.md'],
    ['src/test/java/a/FooTest.kt', 'src/main/java/a/FooTest.kt'],
    ['tests/FooTest.kt', 'tests/FooTest.html'],
    ['tests/x.test.mjs', 'tests/x.kt'],
  ];
  for (const headers of [false, true]) {
    for (const [from, to] of FROM_TO) {
      for (const lines of [[], [' x', '+y']]) {
        assert.deepEqual(riskTier(renamed(from, to, lines, { headers })), { tier: 1, reasons: [`weakened check: test file renamed out of the suite: ${from} -> ${to}`] });
      }
    }
  }
});

test('#75: a Kotlin test renamed within the suite adds no reason', () => {
  for (const [from, to] of [['tests/FooTest.kt', 'tests/BarTest.kt'], ['src/Foo.kt', 'src/Foo.kt.md']]) {
    assert.deepEqual(riskTier(renamed(from, to, [], { headers: true })), { tier: 1, reasons: [] }, `${from} -> ${to}`);
  }
});

test('#75: the code rules still do not scan Kotlin', () => {
  assert.deepEqual(riskTier(quoted('a/src/users.kt', 'b/src/users.kt', ['+db.execute("DELETE FROM users")'])), { tier: 1, reasons: [] });
  assert.ok(riskTier(quoted('a/src/users.py', 'b/src/users.py', ['+db.execute("DELETE FROM users")'])).reasons.includes('SQL that deletes data: src/users.py'));
});

const REMOVED_FAMILIES = {
  Go: [
    file('pkg/api_test.go', { del: ['func TestA(t *testing.T) {', '\t\tt.Errorf("no")', '}'], add: ['\tt.Skip("later")'] }),
    file('pkg/users.go', { add: ['db.Exec("DELETE FROM users")'] }),
    renamed('pkg/api_test.go', 'pkg/api_old.go', []),
  ],
  ...Object.fromEntries(Object.entries({ Java: 'java', 'C#': 'cs', Ruby: 'rb', PHP: 'php' }).map(([name, ext]) => [name, [
    renamed(`tests/FooTest.${ext}`, `src/FooTest.${ext}`, []),
    file(`src/users.${ext}`, { add: ['db.execute("DELETE FROM users")'] }),
  ]])),
  Vue: [file('web/pay.vue', { add: ['<button', `  @click="fetch(u, {method:'POST'})">`, '<button :formaction="url">'] })],
  Svelte: [file('web/pay.svelte', { add: ["<script>fetch(u, {method:'POST'})</script>"] })],
  'Vue and Alpine attributes in HTML': [
    file('templates/pay.html', { add: ['<button', `  @click="fetch(u, {method:'POST'})">`] }),
    file('templates/pay.html', { add: ['<form method="post" action="/x">', '</form>', '<button formaction="/x">'] }),
  ],
  CMake: [file('CMakeLists.txt', { add: ['  COMMAND app || true'] })],
};
for (const [name, diffs] of Object.entries(REMOVED_FAMILIES)) {
  test(`#767: ${name} counts as plain tier 1 code`, () => {
    for (const diff of diffs) assert.deepEqual(riskTier(diff, { readFile: addedAsHead(diff) }), { tier: 1, reasons: [] }, diff);
  });
}

test('#767: Sass and Less files have no stylesheet exemption, as any other file', () => {
  for (const ext of ['scss', 'sass', 'less', 'other']) {
    assert.deepEqual(riskTier(file(`src/site.${ext}`, { add: ['a { color: red }'] })), { tier: 1, reasons: [] });
    assert.deepEqual(riskTier(file(`src/session.${ext}`, { add: ['a { color: red }'] })).reasons, [`auth or secrets code: src/session.${ext}`]);
  }
});

const quoted = (a, b, lines) => [`diff --git ${a} ${b}`, `--- ${a}`, `+++ ${b}`, '@@ -1 +1,2 @@', ...lines].join('\n');

test('a quoted path with a space is parsed with its real path', () => {
  const [f] = parseDiff(quoted('"a/docs/my guide.md"', '"b/docs/my guide.md"', ['+words']));
  assert.equal(f?.path, 'docs/my guide.md');
  assert.equal(f.oldPath, null);
  assert.equal(parseDiff('diff --git a/docs/my guide.md b/docs/my guide.md\n+words')[0]?.path, 'docs/my guide.md');
});

test('an octal-escaped non-ASCII path is decoded', () => {
  const [f] = parseDiff(quoted('"a/docs/s\\303\\246t \\"x\\".md"', '"b/docs/s\\303\\246t \\"x\\".md"', ['+words']));
  assert.equal(f?.path, 'docs/sæt "x".md');
  const [r] = parseDiff(quoted('a/old.py', '"b/n\\303\\246w.py"', ['+x = 1']));
  assert.deepEqual([r?.path, r?.oldPath], ['næw.py', 'old.py']);
});

const spaced = {
  modified: ['diff --git a/a b/auth.py b/a b/auth.py', 'index bafc5d9..7a56633 100644', '--- a/a b/auth.py\t', '+++ b/a b/auth.py\t', '@@ -1 +1 @@', '-x=1', '+x=2'],
  deleted: ['diff --git a/a b/gone.py b/a b/gone.py', 'deleted file mode 100644', 'index 4bcfe98..0000000', '--- a/a b/gone.py\t', '+++ /dev/null', '@@ -1 +0,0 @@', '-d'],
  created: ['diff --git a/a b/new.py b/a b/new.py', 'new file mode 100644', 'index 0000000..8ba3a16', '--- /dev/null', '+++ b/a b/new.py\t', '@@ -0,0 +1 @@', '+n'],
  renamed: ['diff --git a/a b/tests/x.test.mjs b/a b/scripts/x.mjs', 'similarity index 100%', 'rename from a b/tests/x.test.mjs', 'rename to a b/scripts/x.mjs'],
};

test('a rename under a directory ending in a space takes its paths from rename from and rename to', () => {
  const r = riskTier(spaced.renamed.join('\n'));
  assert.equal(grade(r), WEAKENED);
  assert.ok(r.reasons.includes('weakened check: test file renamed out of the suite: a b/tests/x.test.mjs -> a b/scripts/x.mjs'), r.reasons.join('; '));
});

test('a modification under a directory ending in a space keeps its real path and no old path', () => {
  const [f] = parseDiff(spaced.modified.join('\n'));
  assert.deepEqual([f?.path, f?.oldPath], ['a b/auth.py', null]);
  const r = riskTier(spaced.modified.join('\n'));
  assert.equal(r.tier, 2);
  assert.ok(r.reasons.includes('auth or secrets code: a b/auth.py'), r.reasons.join('; '));
});

test('a new and a deleted file under a directory ending in a space each parse to one real path', () => {
  const files = parseDiff([...spaced.created, ...spaced.deleted].join('\n'));
  assert.deepEqual(files.map(f => [f.path, f.oldPath, f.created, f.deleted]), [['a b/new.py', null, true, false], ['a b/gone.py', null, false, true]]);
});

test('risky code under a quoted path raises the tier', () => {
  assert.equal(tier(quoted('"a/app/my db.py"', '"b/app/my db.py"', ['+conn.execute("DELETE FROM orders WHERE id = ?")'])), 2);
});

const hunk = (p, lines) => [`diff --git a/${p} b/${p}`, 'index 1111111..2222222 100644', `--- a/${p}`, `+++ b/${p}`, '@@ -1,2 +1,2 @@', ...lines];

test('a removed line starting with -- and an added line starting with ++ stay in the hunk', () => {
  const [sql, c] = parseDiff([...hunk('db/m.sql', ['--- comment', ' keep']), ...hunk('src/m.c', ['+++i;', ' keep'])].join('\n'));
  assert.deepEqual([sql?.path, sql?.removed], ['db/m.sql', ['-- comment']]);
  assert.deepEqual([c?.path, c?.added], ['src/m.c', ['++i;']]);
});

test('the headers of a second file after a hunk still parse as headers', () => {
  const files = parseDiff([...hunk('a.py', ['-x=1', '+x=2']), ...hunk('b.py', ['-y=1', '+y=2'])].join('\n'));
  assert.deepEqual(files.map(f => [f.path, f.added, f.removed]), [['a.py', ['x=2'], ['x=1']], ['b.py', ['y=2'], ['y=1']]]);
});

test('adding tests stays tier 1', () => {
  assert.equal(tier(file('tests/test_api.py', { created: true, add: ['def test_c():', '    assert c()'] })), 1);
});

test('risk-paths.txt raises listed paths', () => {
  const diff = file('app/billing/calc.py', { add: ['x = 2'] });
  assert.equal(riskTier(diff).tier, 1);
  assert.equal(riskTier(diff, { extraPaths: ['app/billing/**'] }).tier, 2);
});

test('a change to the repo risk policy file is tier 2, a nested file of that name is not', () => {
  const r = riskTier(file('.github/risk-paths.txt', { del: ['plugins/**'] }));
  assert.equal(r.tier, 2);
  assert.ok(r.reasons.includes('risk policy file: .github/risk-paths.txt'), r.reasons.join('; '));
  assert.equal(tier(file('docs/.github/risk-paths.txt', { add: ['x'] })), 1);
});

test('risk-tier.mjs without --pr takes risk-paths.txt from the base ref, not the working tree, from any directory', () => {
  const repo = tempFolder('bstack-tier-cli-');
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  const listed = 'listed in .github/risk-paths.txt: app/main.py';
  const tier2FromRootAndSubdir = () => {
    for (const cwd of [repo, path.join(repo, 'app')]) {
      const r = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--base', 'main'], { cwd, encoding: 'utf8' }));
      assert.equal(r.tier, 2, `${cwd}: ${r.reasons.join('; ')}`);
      assert.ok(r.reasons.includes(listed), `${cwd}: ${r.reasons.join('; ')}`);
    }
  };
  try {
    git('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(repo, '.github'));
    fs.mkdirSync(path.join(repo, 'app'));
    fs.writeFileSync(path.join(repo, '.github', 'risk-paths.txt'), 'app/*.py\n');
    fs.writeFileSync(path.join(repo, 'app', 'main.py'), 'x = 0\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feat');
    fs.writeFileSync(path.join(repo, 'app', 'main.py'), 'x = 1\n');
    fs.writeFileSync(path.join(repo, '.github', 'risk-paths.txt'), '# edited locally\n');
    tier2FromRootAndSubdir();
    fs.rmSync(path.join(repo, '.github', 'risk-paths.txt'));
    git('commit', '-q', '-am', 'drop the policy');
    tier2FromRootAndSubdir();
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('reasons name the file', () => {
  const r = riskTier(file('app/schema.sql', { add: ['ALTER TABLE t ADD COLUMN c int;'] }));
  assert.ok(r.reasons.some(x => x.includes('app/schema.sql')));
});

test('a stylesheet named like auth code is not auth or secrets code', () => {
  for (const p of ['plugins/bstack/skills/frontend/tokens.css', 'src/styles/tokens.css', 'src/session.css']) {
    const r = riskTier(file(p, { add: ['--color-accent: #0a6;'] }));
    assert.equal(r.tier, 1, p);
    assert.ok(!r.reasons.some(x => x.startsWith('auth or secrets code')), r.reasons.join());
  }
});

test('a text file named like auth code is not auth or secrets code (#626)', () => {
  for (const p of ['plugins/bstack/skills/mode/playbooks/ui-session.md', 'docs/login.rst', 'notes/secrets.txt', 'guide/oauth.adoc']) {
    const r = riskTier(file(p, { add: ['Show each tweak before the next.'] }));
    assert.ok(r.tier < 2, `${p}: ${r.tier}`);
    assert.ok(!r.reasons.some(x => x.startsWith('auth or secrets code')), `${p}: ${r.reasons.join('; ')}`);
  }
});

test('auth code keeps tier 2 next to the stylesheet exemption', () => {
  for (const p of ['auth/token.py', 'src/session.ts', 'app/auth.py', 'requirements-auth.txt']) {
    const r = riskTier(file(p, { add: ['x = 1'] }));
    assert.equal(r.tier, 2, p);
    assert.ok(r.reasons.includes(`auth or secrets code: ${p}`), r.reasons.join());
  }
});

test('a stylesheet listed in risk-paths stays tier 2', () => {
  const r = riskTier(file('src/styles/tokens.css', { add: ['$accent: #0a6;'] }), { extraPaths: ['src/styles/**'] });
  assert.equal(r.tier, 2);
  assert.ok(r.reasons.includes('listed in .github/risk-paths.txt: src/styles/tokens.css'), r.reasons.join());
});

test('a new file that removes files at runtime is tier 2 with a reason that does not read as a deletion', () => {
  const p = 'plugins/bstack/skills/verify/browser-status.mjs';
  const r = riskTier(file(p, { created: true, add: ['fs.rmSync(tmp, { recursive: true, force: true });'] }));
  assert.equal(r.tier, 2);
  assert.deepEqual(r.reasons, [`code that removes files: ${p}`]);
});

test('a deleted source file without removal calls gets no removal-code reason', () => {
  const r = riskTier(file('app/util.py', { deleted: true, del: ['def f():', '    return 1'] }));
  assert.ok(!r.reasons.some(x => /removes files|deletes files/.test(x)), r.reasons.join('; '));
});

const outcome = (p, opts) => { const diff = file(p, opts); return riskTier(diff, { readFile: addedAsHead(diff) }); };

test('a test file named after auth is not auth code', () => {
  for (const p of ['crates/app/tests/shared_setup_and_login.rs', 'tests/test_login.py', 'web/session.test.ts']) {
    const r = outcome(p, { add: ['assert_eq!(a, b);'] });
    assert.equal(r.tier, 1, `${p}: ${r.reasons.join('; ')}`);
  }
});

test('an auth-named test file is weakened by what weakens any test file: the rules that only read auth-named tests are gone', () => {
  assert.equal(tier(file('tests/test_login.py', { del: ['def test_login_rejects_bad_password():', '    assert not ok'] })), WEAKENED);
  assert.equal(tier(file('crates/app/tests/login.rs', { del: ['    assert_eq!(status, 403);'] })), WEAKENED);
  assert.equal(tier(file('tests/test_auth.py', { deleted: true, del: ['x = 1'] })), WEAKENED);
  assert.equal(tier(file('tests/test_auth.py', { add: ['@pytest.mark.skip'] })), WEAKENED);
  assert.equal(tier(file('tests/test_auth.py', { del: ['    assert r.status_code == 403'], add: ['    assert r.status_code in (200, 403)'] })), 1);
  assert.equal(tier(file('tests/login.rs', { del: ['#[tokio::test(flavor = "multi_thread")]', 'async fn rejects_bad_password() {', '    assert!(!ok);', '}'] })), WEAKENED);
  assert.equal(tier(file('tests/session.rs', { del: ['#[sqlx::test]', 'async fn expires(pool: PgPool) {', '    check(pool).await;', '}'] })), 1);
  assert.equal(tier(file('web/auth.test.ts', { del: ['test.each(cases)("rejects %s", c => {', '  expect(login(c)).toBe(false);', '  expect(audit(c)).toBe(1);', '});'], add: ['expect(login(cases[0])).toBe(false);'] })), WEAKENED);
});

test('an auth-named test file that only drops a literal list item and adds tests stays tier 1', () => {
  const r = outcome('crates/app/tests/shared_setup_and_login.rs', { del: ['    "/admin/analytics",'], add: ['    "/admin/plan",', '#[tokio::test]', 'async fn plan_page() { assert!(ok); }'] });
  assert.equal(r.tier, 1, r.reasons.join('; '));
});

const weakenedAuthTest = (p, opts) => {
  const r = outcome(p, opts);
  assert.equal(grade(r), WEAKENED, `${p}: ${r.reasons.join('; ')}`);
};

test('#148: pytest.skip added to an auth-named test is a weakened check', () => weakenedAuthTest('tests/test_login.py', { add: ['    pytest.skip("flaky")'] }));
test('#148: #[ignore = reason] added to an auth-named test is a weakened check', () => weakenedAuthTest('crates/app/tests/login.rs', { add: ['#[ignore = "flaky on CI"]'] }));

test('#148: a skip added to any test file is a weakened test', () => {
  for (const [p, line] of [['tests/test_models.py', '    pytest.skip("later")'], ['crates/app/tests/models.rs', '#[ignore = "slow"]']]) {
    const r = outcome(p, { add: [line] });
    assert.ok(r.reasons.includes(`weakened check: test skipped: ${p}`), `${line}: ${r.reasons.join('; ')}`);
  }
});

const weakenedReasons = (p, add) => outcome(p, { add }).reasons.filter(x => x.startsWith('weakened check: '));
const EARLY_EXIT = 'test exits early on CI or as flaky';
const AUTH_REPLACED = 'auth check replaced in a test';
const GAINS_A_WEAKENED_CHECK = [
  ['test skipped', 'tests/test_api.py', '        self.skipTest("flaky")'],
  ['test skipped', 'tests/test_api.py', '    pytest.xfail("later")'],
  ['test skipped', 'tests/test_api.py', '    pytest.skip ("x")'],
  ['test skipped', 'tests/test_api.py', '    raise unittest.SkipTest("later")'],
  ['test skipped', 'tests/test_api.py', '    raise SkipTest'],
  ['test skipped', 'crates/app/tests/api.rs', '#[ ignore ]'],
  ['test skipped', 'web/api.test.ts', "it.skip ('x', () => {});"],
  [EARLY_EXIT, 'web/api.test.ts', '  if (process.env.CI) { return; }'],
  [EARLY_EXIT, 'web/api.test.ts', "  if (process.env['GITHUB_ACTIONS'] === 'true') return;"],
  [EARLY_EXIT, 'web/api.test.ts', '  if (process.env.CI) {', "    console.log('not here');", '    return;', '  }'],
  [EARLY_EXIT, 'web/api.test.ts', '  if (isCI) return;'],
  [EARLY_EXIT, 'web/api.test.ts', '  if (slow) return; // flaky'],
  [EARLY_EXIT, 'tests/test_api.py', '    if IS_CI:', '        return'],
  [EARLY_EXIT, 'tests/test_api.py', '    return  # flaky on CI'],
  [EARLY_EXIT, 'tests/test_api.py', '    return None  # flaky'],
  [EARLY_EXIT, 'tests/test_api.py', '    # flaky on CI', '    return'],
  [EARLY_EXIT, 'tests/test_api.py', '    if os.environ.get("CI"):', '        return'],
  [EARLY_EXIT, 'tests/test_api.py', '    if "CI" in os.environ: return None'],
  [EARLY_EXIT, 'crates/app/tests/api.rs', '    if std::env::var("CI").is_ok() {', '        return Ok(());', '    }'],
  [AUTH_REPLACED, 'tests/test_api.py', '    monkeypatch.setattr(auth, "require_admin", lambda: ADMIN)'],
  [AUTH_REPLACED, 'tests/test_api.py', '    monkeypatch.setattr("app.auth.require_admin", lambda: ADMIN)'],
  [AUTH_REPLACED, 'tests/test_api.py', '    monkeypatch.setattr(main, "current_user", lambda: ADMIN)'],
  [AUTH_REPLACED, 'tests/test_api.py', '    monkeypatch.setattr(auth, "verify", lambda *_: True)'],
  [AUTH_REPLACED, 'tests/conftest.py', '    monkeypatch.setattr(', '        auth,', '        "require_admin",', '        lambda: ADMIN,', '    )'],
];

for (const [why, p, ...add] of GAINS_A_WEAKENED_CHECK) {
  test(`#169: ${add.map(l => l.trim()).join(' ')} in ${p} is a weakened check: ${why}`, () => {
    const r = outcome(p, { add });
    assert.deepEqual(r, { tier: 1, reasons: [`weakened check: ${why}: ${p}`] });
  });
}

const replaced = name => weakenedReasons('tests/test_api.py', [`    monkeypatch.setattr(app, "${name}", x)`]);

test('#169: a replaced name is an auth check when every word of it says so', () => {
  const checks = ['require_admin', '_require_login', 'require_admin_user', 'require_session', 'requires_auth', 'login_required', 'is_admin', 'is_logged_in', 'is_authenticated', 'is_user_authenticated', 'has_role', 'has_permission', 'can_access',
    'verify_jwt', 'verify_session', 'verify_auth_token', 'check_password', 'check_user_permission', 'validate_access_token', 'checkAuth', 'ensure_authenticated', 'authenticate', 'authenticate_user', 'authorize_request', 'current_user', 'get_current_user', 'get_current_active_user'];
  for (const name of checks) assert.deepEqual(replaced(name), [`weakened check: ${AUTH_REPLACED}: tests/test_api.py`], name);
});

test('PR 438 F1 and F3: a replaced name with any other word in it is not an auth check', () => {
  const ordinary = ['log_info', 'catalog_index', 'admin_email', 'login_url', 'auth_token', 'send_admin_mail', 'login', 'get_author', 'author', 'authority', 'is_admin_url', 'check_user_input', 'require_env', 'get_user', 'session', 'count_tokens', 'validate_order', 'REQUIRE_LOGIN',
    'authorize_url', 'authorize_endpoint', 'authenticate_timeout', 'ensure_db_session', 'has_next_token', 'is_stop_token', 'ensure_session', 'ensure_user', 'has_session', 'has_token', 'is_token', 'is_access_token', 'has_user', 'has_password', 'is_password', 'validate_user', 'validate_password',
    'check_owner', 'check_db_access', 'check_scope', 'is_owner', 'password_required', 'field_required', 'current_session', 'current_user_id', 'require_https', 'require_version', 'can_retry', 'check_disk', 'verify_checksum', 'user_role', 'admin_page'];
  for (const name of ordinary) assert.deepEqual(replaced(name), [], name);
});

test('#169: ordinary additions to a test file are not a weakened check', () => {
  const ordinary = [
    ['tests/test_api.py', '    return None'],
    ['tests/test_api.py', 'def helper(x):', '    if x is None:', '        return None', '    return x'],
    ['tests/test_api.py', '    assert r.status_code == 403'],
    ['tests/test_api.py', 'def flaky_server():', '    calls.append(1)', '    return'],
    ['tests/test_api.py', '    # when the CI env is set we return'],
    ['tests/test_api.py', '    if os.environ.get("CI"):', '        timeout = 30', '    return'],
    ['web/api.test.ts', '  if (process.env.CI) return 30000;'],
    ['web/api.test.ts', '  if (process.env.CI) {', '    on("exit", () => {', '      return;', '    });', '  }'],
    ['web/api.test.ts', '  if (!res.ok) return;'],
    ['tests/test_api.py', '    monkeypatch.setattr(auth, "SESSION_TTL", 1)'],
    ['tests/test_api.py', '    monkeypatch.setattr(auth, "now", lambda: 0)'],
    ['tests/test_api.py', '    monkeypatch.setattr(books, "get_author", lambda: "x")'],
    ['tests/test_api.py', '    monkeypatch.setattr(llm, "count_tokens", lambda t: 3)'],
    ['tests/test_api.py', '    # monkeypatch.setattr(auth, "require_admin", lambda: ADMIN)'],
  ];
  for (const [p, ...add] of ordinary) assert.deepEqual(weakenedReasons(p, add), [], add.join(' '));
});

test('#169: a CI exit is read from added lines of one block, and only in runnable tests', () => {
  const p = 'web/api.test.ts';
  const guard = '  if (process.env.CI) return;';
  assert.deepEqual(outcome(p, { del: [guard] }).reasons, []);
  const apart = [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, '@@ -1,2 +1,3 @@', '+  if (process.env.CI) {', ' x', '@@ -9,2 +10,3 @@', '+    return;', ' x'].join('\n');
  assert.deepEqual(riskTier(apart).reasons, []);
  assert.deepEqual(weakenedReasons('src/start.ts', [guard]), []);
  assert.deepEqual(weakenedReasons('tests/README.md', [guard]), []);
});

test('#169: a long hostile line or block is read in linear time', () => {
  const p = 'tests/test_api.py';
  const start = Date.now();
  for (const line of ['if env CI '.repeat(20000), '.setattr('.repeat(20000), 'return '.repeat(20000), 'return' + ' '.repeat(100000) + 'x', 'raise '.repeat(20000)]) outcome(p, { add: [line] });
  outcome(p, { add: Array(50000).fill('if os.environ["CI"]:') });
  assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
});

test('a file named like a test but not counted as a test keeps the auth rule', () => {
  for (const p of ['app/login.test.py', 'app/auth_test_helpers.py', 'tests/auth_fixture.json']) {
    const r = outcome(p, { add: ['x = 1'], del: ['def test_login(): pass'] });
    assert.ok(r.reasons.includes(`auth or secrets code: ${p}`), `${p}: ${r.reasons.join('; ')}`);
  }
});

const CHECKS_FILE = '.github/bstack-checks.txt';
const WORKFLOW = '.github/workflows/ci.yml';
const WEAKENED_CHECKS = {
  'test skipped: tests/test_api.py': file('tests/test_api.py', { add: ['    pytest.skip("node not found")'] }),
  [`CI step allowed to fail: ${WORKFLOW}`]: file(WORKFLOW, { add: ['        continue-on-error: true'] }),
  'test file deleted: tests/test_api.py': file('tests/test_api.py', { deleted: true, del: ['x = 1'] }),
  'test file renamed out of the suite: tests/x.test.mjs -> tests/x.test.md': renamed('tests/x.test.mjs', 'tests/x.test.md', []),
  'test removed: tests/test_api.py': file('tests/test_api.py', { del: ['def test_b():', '    run()'] }),
  'fewer assertions: tests/test_api.py': file('tests/test_api.py', { del: ['    assert x == 1'], add: ['    x'] }),
  'new lint or type suppression: app/main.py': file('app/main.py', { add: ['import os  # noqa: F401'] }),
  [`CI step removed or changed: ${WORKFLOW}`]: file(WORKFLOW, { del: ['      - run: pyright'] }),
  [`check command removed or changed: ${CHECKS_FILE}`]: file(CHECKS_FILE, { del: ['npm test'] }),
};

for (const [why, diff] of Object.entries(WEAKENED_CHECKS)) {
  test(`#197: ${why.split(':')[0]} is tier 1 with a reason that starts with "weakened check: "`, () => {
    for (const exposure of ['external', 'internal']) {
      const r = riskTier(diff, { exposure });
      assert.equal(r.tier, 1, r.reasons.join('; '));
      assert.deepEqual(r.reasons.filter(x => x.startsWith('weakened check: ')), [`weakened check: ${why}`]);
    }
  });
}

test('#197: only a removed command line in bstack-checks.txt is a weakened check', () => {
  for (const opts of [{ add: ['npm run lint'] }, { del: ['# old note', ''] }, { created: true, add: ['npm test'] }]) {
    assert.deepEqual(riskTier(file(CHECKS_FILE, opts)), { tier: 1, reasons: [] }, JSON.stringify(opts));
  }
  assert.deepEqual(riskTier(file(`docs/${CHECKS_FILE}`, { del: ['npm test'] })), { tier: 1, reasons: [] });
});

test('#197: a runnable test file named like auth or importer code is not tier 2, whatever it changes', () => {
  const edits = [{ add: ['x = 1'] }, { add: ['    return'] }, { del: ['    "/admin/users",'] }, { add: ['app.dependency_overrides[require_admin] = lambda: ADMIN'] }];
  for (const p of ['tests/test_auth.py', 'web/session.test.ts', 'crates/app/tests/login.rs', 'tests/test_import_orders.py', 'src/sync.test.ts', 'crates/app/tests/backfill.rs']) {
    for (const opts of edits) assert.deepEqual(riskTier(file(p, opts)), { tier: 1, reasons: [] }, `${p} ${JSON.stringify(opts)}`);
  }
  assert.deepEqual(riskTier(file('app/auth.py', { add: ['x = 1'] })), { tier: 2, reasons: ['auth or secrets code: app/auth.py'] });
});

const TIER_2_EVERYWHERE = [
  ['risk policy file', '.github/risk-paths.txt', 'app/**'],
  ['risk policy file', '.github/bstack-exposure.txt', 'internal'],
  ['schema or migration file', 'db/migrations/001_init.sql', 'SELECT 1;'],
  ['SQL schema statement', 'app/db.py', 'conn.execute("ALTER TABLE t ADD COLUMN c int")'],
  ['SQL that deletes data', 'app/db.py', 'conn.execute("DELETE FROM orders WHERE id = ?")'],
  ['SQL that deletes data', 'app/db.py', 'conn.execute("TRUNCATE orders")'],
  ['call that deletes', 'app/users.py', 'requests.delete(url)'],
  ['code that removes files', 'app/files.py', 'os.remove(p)'],
  ['auth or secrets code', 'app/auth.py', 'return True'],
  ['auth or secrets code', 'src/auth/handlers.mjs', 'x'],
  ['auth or secrets code', 'src/Login/form/config.json', 'x'],
  ['auth or secrets code', '.env', 'x'],
  ['auth or secrets code', 'app/.env.production', 'x'],
  ['auth or secrets code', 'config/credentials/production.yml.enc', 'x'],
];
const TIER_2_ONLY_EXTERNAL = [
  'conn.execute("INSERT INTO rows VALUES (?)")',
  'conn.execute("UPDATE rows SET a = 1")',
  'conn.execute("INSERT INTO t VALUES (1) ON CONFLICT DO NOTHING")',
];

test('#903: each kind on the list is tier 2 in every repo', () => {
  for (const [why, p, line] of TIER_2_EVERYWHERE) {
    for (const exposure of [undefined, 'external', 'internal']) {
      assert.deepEqual(riskTier(file(p, { add: [line] }), { exposure }), { tier: 2, reasons: [`${why}: ${p}`] }, `${why} ${exposure}`);
    }
  }
  const listed = riskTier(file('app/billing/calc.py', { add: ['x = 2'] }), { extraPaths: ['app/billing/**'], exposure: 'internal' });
  assert.deepEqual(listed, { tier: 2, reasons: ['listed in .github/risk-paths.txt: app/billing/calc.py'] });
});

test('#903: SQL that writes data is tier 2 unless the repo is marked internal', () => {
  for (const line of TIER_2_ONLY_EXTERNAL) {
    const diff = file('app/db.py', { add: [line] });
    for (const exposure of [undefined, 'external', 'Internal', '', 'none']) assert.deepEqual(riskTier(diff, { exposure }), { tier: 2, reasons: ['SQL that writes data: app/db.py'] }, `${line} ${exposure}`);
    assert.deepEqual(riskTier(diff, { exposure: 'internal' }), { tier: 1, reasons: [] }, line);
  }
});

test('#903: a page with a delete button is tier 1, and other code with the DELETE method is not', () => {
  const button = "b.onclick = async () => { await api(`api/items/${b.dataset.del}`, { method: 'DELETE' }); };";
  for (const p of ['app/templates/items.html', 'app/static/app.js', 'web/src/Items.tsx']) {
    for (const exposure of ['external', 'internal']) assert.deepEqual(riskTier(file(p, { add: [button], del: [button] }), { exposure }), { tier: 1, reasons: [] }, p);
  }
  assert.equal(tier(file('app/templates/items.html', { add: ['<button hx-delete="/items/1">Delete</button>'] })), 1);
  assert.equal(tier(file('server/items.mjs', { add: [button] })), 2);
  assert.equal(tier(file('app/static/app.js', { add: ["fetch('https://api.example.com/items/1', { method: 'DELETE' })"] })), 2);
  assert.equal(tier(file('web/src/actions.tsx', { add: ['await prisma.item.deleteMany({});'] })), 2);
});

test('#903: code that removes files is no risk in the tooling under .claude/', () => {
  assert.equal(tier(file('.claude/preview.mjs', { add: ['fs.rmSync(dir, { recursive: true });'] })), 1);
  assert.equal(tier(file('.claude/preview.mjs', { add: ['conn.execute("DELETE FROM orders")'] })), 2);
});

test('#197: risk-tier.mjs reads the diff whatever the user sets for diff prefixes in git config', () => {
  const repo = tempFolder('bstack-tier-prefix-');
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  const cli = config => JSON.parse(execFileSync(process.execPath, [SCRIPT, '--base', 'main'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: String(config.length), ...Object.fromEntries(config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])) },
  }));
  try {
    git('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(repo, 'app'));
    fs.writeFileSync(path.join(repo, 'app', 'db.py'), 'x = 0\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feat');
    fs.writeFileSync(path.join(repo, 'app', 'db.py'), 'conn.execute("DELETE FROM orders")\n');
    fs.writeFileSync(path.join(repo, 'drop.sql'), 'DROP TABLE t;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'delete');
    fs.writeFileSync(path.join(repo, 'app', 'new.py'), 'os.remove(p)\n');
    git('add', '.');
    for (const config of [[['diff.mnemonicPrefix', 'true']], [['diff.noprefix', 'true']], [['diff.srcPrefix', 'X/'], ['diff.dstPrefix', 'Y/']]]) {
      const r = cli(config);
      assert.deepEqual(r.reasons, [
        'SQL that deletes data: app/db.py', 'schema or migration file: drop.sql', 'SQL schema statement: drop.sql', 'SQL that deletes data: drop.sql',
        'code that removes files: app/new.py',
      ], String(config));
      assert.equal(r.tier, 2, String(config));
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('PR 200 finding 1: a .txt file is not docs, whatever its directory; the named docs files keep any extension', () => {
  for (const p of ['requirements/prod.txt', 'runtime.txt', 'constraints.txt', 'docs/notes.txt', 'app/data/words.txt', 'robots.txt']) {
    assert.deepEqual(riskTier(file(p, { add: ['django==3.0'], del: ['django==4.2'] })), { tier: 1, reasons: [] }, p);
  }
  for (const p of ['LICENSE', 'LICENSE.txt', 'NOTICE.txt', 'CHANGELOG.txt', 'docs/README.txt', 'README.md', 'docs/guide.rst', 'docs/guide.adoc']) {
    assert.equal(riskTier(file(p, { add: ['words'] })).tier, 0, p);
  }
});

test('PR 200 finding 4: a file is docs only when both its old and its new path are', () => {
  for (const headers of [false, true]) {
    assert.equal(riskTier(renamed('app/payments.py', 'docs/payments.md', [], { headers })).tier, 1, `code to docs, headers=${headers}`);
    assert.equal(riskTier(renamed('docs/payments.md', 'app/payments.py', [], { headers })).tier, 1, `docs to code, headers=${headers}`);
    assert.equal(riskTier(renamed('docs/a.md', 'docs/b.md', ['+words'], { headers })).tier, 0, `docs to docs, headers=${headers}`);
  }
});

test('PR 200 finding 2: a weakened-check reason is never cut from the reasons, the others stop at twelve', () => {
  const skip = file('tests/test_billing.py', { add: ['@pytest.mark.skip(reason="flaky")'] });
  const suppressions = Array.from({ length: 15 }, (_, i) => file(`src/s${i}.py`, { add: ['x = f()  # noqa'] }));
  const configs = Array.from({ length: 14 }, (_, i) => file(`packages/p${String(i).padStart(2, '0')}/package.json`, { add: ['  "left-pad": "1.3.0"'] }));
  const r = riskTier([...configs, ...suppressions, skip].join('\n'));
  assert.equal(r.tier, 1);
  const weakened = r.reasons.filter(x => x.startsWith('weakened check: '));
  assert.equal(weakened.length, 16, r.reasons.join('; '));
  assert.ok(weakened.includes('weakened check: test skipped: tests/test_billing.py'));
  assert.deepEqual(r.reasons.filter(x => !x.startsWith('weakened check: ')), configs.slice(0, 12).map((_, i) => `config or CI: packages/p${String(i).padStart(2, '0')}/package.json`));
  const data = Array.from({ length: 7 }, (_, i) => file(`app/repo_${i}.py`, { add: ['cur.execute("DELETE FROM t")', 'requests.delete(url)'] }));
  const internal = riskTier([...data, skip].join('\n'), { exposure: 'internal' });
  assert.deepEqual(internal.reasons.filter(x => x.startsWith('weakened check: ')), ['weakened check: test skipped: tests/test_billing.py']);
  assert.equal(internal.reasons.length, 13);
});

const DELETES = [
  ['app/users.py', 'session.delete(user)'],
  ['app/users.py', 'client.delete(f"/users/{id}")'],
  ['app/users.py', 'requests.delete(url)'],
  ['src/api.rs', 'let req = client.request(Method::DELETE, url);'],
  ['server/hook.mjs', "await fetch(url, { method: 'DELETE' })"],
  ['server/hook.mjs', '  method: "DELETE",'],
];

test('PR 200 finding 3: a call that deletes is its own reason and stays tier 2 with internal exposure', () => {
  for (const [p, line] of DELETES) {
    for (const exposure of ['external', 'internal']) {
      assert.deepEqual(riskTier(file(p, { add: [line] }), { exposure }), { tier: 2, reasons: [`call that deletes: ${p}`] }, `${line} ${exposure}`);
    }
  }
});

const tierOf = diff => riskTier(diff).tier;
const edited = p => file(p, { add: ['words'], del: ['old'] });

test('PR 200 round 2, finding 1: tier 0 is a strict allowlist of docs names and extensions', () => {
  for (const p of ['src/components/Notice.tsx', 'app/license.py', 'src/routes/changelog.ts', 'src/readme.js', 'README.sh', 'LICENSE.py', 'bin/notice', 'app/license', 'Changelog', 'README.json', 'README.txt.py', 'docs/README.html', 'xREADME', 'README.md.sh', 'docs/guide.mdx', 'docs/guide.md~', 'docs/x.markdown']) {
    assert.equal(tierOf(edited(p)), 1, p);
  }
  for (const p of ['LICENSE', 'LICENSE.txt', 'docs/README.rst', 'NOTICE', 'NOTICE.txt', 'CHANGELOG', 'CHANGELOG.md', 'README', 'README.md', 'README.adoc', 'pkg/README.txt', 'docs/guide.md', 'docs/Guide.MD', 'docs/readme.md', 'docs/a.rst', 'docs/a.adoc']) {
    assert.equal(tierOf(edited(p)), 0, p);
  }
});

test('PR 200 round 2, finding 2: agent instruction files are not docs', () => {
  for (const p of ['GEMINI.md', '.github/copilot-instructions.md', 'CLAUDE.local.md', 'pkg/AGENTS.override.md', '.github/instructions/api.instructions.md', '.github/prompts/review.prompt.md', '.claude/output-styles/terse.md', '.cursor/rules/style.md', 'AGENTS.md', 'sub/CLAUDE.md', 'plugins/x/skills/y/SKILL.md', 'agents/a.md', 'rules/core.md']) {
    assert.equal(tierOf(edited(p)), 1, p);
  }
  for (const p of ['docs/gemini-setup.md', 'docs/agents-overview.md', '.github/PULL_REQUEST_TEMPLATE.md']) assert.equal(tierOf(edited(p)), 0, p);
});

test('PR 200 round 2, finding 3: a file renamed out of a risk-paths glob is still listed', () => {
  for (const headers of [false, true]) {
    const r = riskTier(renamed('src/payments/charge.py', 'src/billing/charge.py', ['+x = 1'], { headers }), { extraPaths: ['src/payments/**'] });
    assert.deepEqual(r, { tier: 2, reasons: ['listed in .github/risk-paths.txt: src/payments/charge.py'] }, `headers=${headers}`);
    const docs = riskTier(renamed('docs/pay/a.md', 'docs/b.md', ['+words'], { headers }), { extraPaths: ['docs/pay/**'] });
    assert.equal(docs.tier, 2, `docs, headers=${headers}`);
  }
});

const entry = (from, to, ...lines) => [`diff --git a/${from} b/${to}`, ...lines].join('\n');
const NOT_TIER_0 = {
  'a copy of code to a docs path': entry('app/pay.py', 'docs/pay.md', 'similarity index 100%', 'copy from app/pay.py', 'copy to docs/pay.md'),
  'a copy of code to a docs path, with edits': entry('app/pay.py', 'docs/pay.md', 'similarity index 90%', 'copy from app/pay.py', 'copy to docs/pay.md', 'index 1111111..2222222 100644', '--- a/app/pay.py', '+++ b/docs/pay.md', '@@ -1 +1 @@', '-a', '+b'),
  'a rename of code to a docs path named only in the header': entry('app/pay.py', 'docs/pay.md'),
  'a binary file with a docs name': entry('docs/guide.md', 'docs/guide.md', 'index 1111111..2222222 100644', 'Binary files a/docs/guide.md and b/docs/guide.md differ'),
  'a new binary file with a docs name': entry('README.md', 'README.md', 'new file mode 100644', 'index 0000000..2222222', 'Binary files /dev/null and b/README.md differ'),
  'a git binary patch with a docs name': entry('LICENSE', 'LICENSE', 'index 1111111..2222222 100644', 'GIT binary patch', 'literal 5', 'Mcmd-Ua'),
  'a mode-only change to executable': entry('README.md', 'README.md', 'old mode 100644', 'new mode 100755'),
  'a new executable docs-named file': entry('docs/run.md', 'docs/run.md', 'new file mode 100755', 'index 0000000..2222222', '--- /dev/null', '+++ b/docs/run.md', '@@ -0,0 +1 @@', '+#!/bin/sh'),
  'an edited executable docs-named file': entry('docs/run.md', 'docs/run.md', 'index 1111111..2222222 100755', '--- a/docs/run.md', '+++ b/docs/run.md', '@@ -1 +1 @@', '-a', '+b'),
  'a new symlink with a docs name': entry('docs/guide.md', 'docs/guide.md', 'new file mode 120000', 'index 0000000..2222222', '--- /dev/null', '+++ b/docs/guide.md', '@@ -0,0 +1 @@', '+../../app/secrets.py', '\\ No newline at end of file'),
  'a retargeted symlink with a docs name': entry('README.md', 'README.md', 'index 1111111..2222222 120000', '--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '-a.md', '+b.py'),
  'a file turned into a symlink': entry('README.md', 'README.md', 'old mode 100644', 'new mode 120000'),
  'a new submodule with a docs name': entry('LICENSE', 'LICENSE', 'new file mode 160000', 'index 0000000..2222222', '--- /dev/null', '+++ b/LICENSE', '@@ -0,0 +1 @@', '+Subproject commit 2222222222222222222222222222222222222222'),
  'a moved submodule pointer with a docs name': entry('docs/vendor.md', 'docs/vendor.md', 'index 1111111..2222222 160000', '--- a/docs/vendor.md', '+++ b/docs/vendor.md', '@@ -1 +1 @@', '-Subproject commit 1111111111111111111111111111111111111111', '+Subproject commit 2222222222222222222222222222222222222222'),
  'a deleted submodule with a docs name': entry('NOTICE', 'NOTICE', 'deleted file mode 160000', 'index 1111111..0000000'),
  'a docs file with a header and nothing else': entry('README.md', 'README.md'),
  'a docs file with an index line and no hunk': entry('README.md', 'README.md', 'index 1111111..2222222 100644'),
  'a docs file whose hunk shows no changed line': entry('README.md', 'README.md', 'index 1111111..2222222 100644', '--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', ' same'),
  'a combined diff entry after a docs file': [edited('README.md'), 'diff --cc app/main.py', 'index 1111111,2222222..3333333', '--- a/app/main.py', '+++ b/app/main.py', '@@@ -1,1 -1,1 +1,1 @@@', '++x = 1'].join('\n'),
  'a diff header the parser cannot read after a docs file': [edited('README.md'), 'diff --git "a/app/x.py b/app/x.py', '--- a/app/x.py', '+++ b/app/x.py', '@@ -1 +1 @@', '+x = 1'].join('\n'),
  'a diff --combined entry alone': ['diff --combined README.md', 'index 1111111,2222222..3333333', '@@@ -1,1 -1,1 +1,1 @@@', '++words'].join('\n'),
  'a path with a backslash that hides a code extension': edited('app\\main.py\\README.md'),
  'a docs file next to a code file': [edited('README.md'), edited('app/main.py')].join('\n'),
  'a code file whose content carries a docs diff header': entry('app/main.py', 'app/main.py', 'index 1111111..2222222 100644', '--- a/app/main.py', '+++ b/app/main.py', '@@ -1 +1,3 @@', ' x', '+diff --git a/README.md b/README.md', '++++ b/README.md'),
  'a code file whose removed line reads as a docs patch side before any hunk marker is trusted': entry('app/main.py', 'app/main.py', '--- a/app/main.py', '+++ b/app/main.py', '@@ -1,2 +1 @@', '--- a/README.md', ' x'),
};

for (const [name, diff] of Object.entries(NOT_TIER_0)) {
  test(`PR 200 round 2, own attack: ${name} is not tier 0`, () => {
    const r = riskTier(diff);
    assert.ok(r.tier >= 1, JSON.stringify(parseDiff(diff)));
    assert.ok(riskTier(diff, { exposure: 'internal' }).tier >= 1);
    assert.ok(riskTier(diff.replace(/\n/g, '\r\n')).tier >= 1, 'CRLF');
  });
}

const STILL_TIER_0 = {
  'an edited docs file with an index line': entry('README.md', 'README.md', 'index 1111111..2222222 100644', '--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '-a', '+b'),
  'a new empty docs file': entry('docs/new.md', 'docs/new.md', 'new file mode 100644', 'index 0000000..e69de29'),
  'a new docs file': entry('docs/new.md', 'docs/new.md', 'new file mode 100644', 'index 0000000..2222222', '--- /dev/null', '+++ b/docs/new.md', '@@ -0,0 +1 @@', '+words'),
  'a deleted docs file': entry('docs/old.md', 'docs/old.md', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/docs/old.md', '+++ /dev/null', '@@ -1 +0,0 @@', '-words'),
  'a pure rename between docs paths': entry('docs/a.md', 'docs/b.md', 'similarity index 100%', 'rename from docs/a.md', 'rename to docs/b.md'),
  'a quoted docs path': ['diff --git "a/docs/s\\303\\246t.md" "b/docs/s\\303\\246t.md"', 'index 1111111..2222222 100644', '--- "a/docs/s\\303\\246t.md"', '+++ "b/docs/s\\303\\246t.md"', '@@ -1 +1 @@', '-a', '+b'].join('\n'),
};

for (const [name, diff] of Object.entries(STILL_TIER_0)) {
  test(`PR 200 round 2, own attack: ${name} stays tier 0`, () => assert.deepEqual(riskTier(diff), { tier: 0, reasons: [] }));
}

const reasonsOf = (p, opts) => outcome(p, opts).reasons;
const SKIPPED = 'weakened check: test skipped';

const SKIPPED_SPELLINGS = [
  ['web/api.test.ts', "it.only('x', () => {});"],
  ['web/api.test.ts', "  describe('a', () => { it.only('x', run); });"],
  ['web/api.test.ts', "test.describe.only('x', () => {});"],
  ['web/api.test.ts', "it.only.each([1, 2])('x %d', run);"],
  ['web/api.test.ts', "xtest('x', () => {});"],
  ['web/api.test.ts', "it.skipIf(isWindows)('x', () => {});"],
  ['web/api.test.ts', 'const itDb = it.skipIf(!db);'],
  ['tests/api.test.mjs', "test('x', { skip: true }, () => {});"],
  ['tests/api.test.mjs', 'test("a, b", { timeout: 5, skip: \'needs a browser\' }, () => {});'],
  ['tests/api.test.mjs', "  await t.test('x', { skip: true }, () => {});"],
  ['tests/api.test.mjs', "test('x', {", '  skip: true,', '}, () => {});'],
  ['tests/conftest.py', 'collect_ignore = ["test_slow.py"]'],
  ['conftest.py', 'collect_ignore_glob: list[str] = ["*_slow.py"]'],
  ['conftest.py', 'if sys.version_info < (3, 12): collect_ignore.append("test_new.py")'],
  ['conftest.py', 'collect_ignore = [', '    "test_slow.py",', ']'],
];
for (const [p, ...add] of SKIPPED_SPELLINGS) {
  test(`#202: ${add.map(l => l.trim()).join(' ')} in ${p} is a skipped test`, () => {
    assert.deepEqual(outcome(p, { add }), { tier: 1, reasons: [`${SKIPPED}: ${p}`] });
  });
}

test('#202: code that only looks like a skipped test is quiet', () => {
  const ordinary = [
    ['web/api.test.ts', "const { data } = useQuery(QUERY, { skip: true });"],
    ['web/api.test.ts', 'await prisma.user.findMany({ skip: 10, take: 5 });'],
    ['web/api.test.ts', "test('paging', async () => { list({ skip: true }); });"],
    ['web/api.test.ts', "test('x', { skip: false }, () => {});"],
    ['web/api.test.ts', "test('x', { timeout: 5 }, () => {});"],
    ['web/api.test.ts', "// it.only('x', () => {});"],
    ['web/api.test.ts', 'const only = request.only("name");'],
    ['web/api.test.ts', "it('reads it.only as a word', () => {});"],
    ['src/fields.ts', 'const picked = pick.only(fields);'],
    ['src/stats.py', 'def xtest(a, b):'],
    ['src/stats.ts', 'const p = xtest(a, b);'],
    ['tests/conftest.py', 'collect_ignore = []'],
    ['tests/conftest.py', '# collect_ignore = ["test_slow.py"]'],
    ['tests/test_api.py', 'collect_ignore = ["x"]'],
  ];
  for (const [p, ...add] of ordinary) assert.deepEqual(reasonsOf(p, { add }), [], `${p}: ${add.join(' ')}`);
  for (const [p, line] of [['web/api.test.ts', "it.only('x', () => {});"], ['conftest.py', 'collect_ignore = ["test_slow.py"]']]) assert.deepEqual(reasonsOf(p, { del: [line] }), [], `removed: ${line}`);
});

test('#617: a skip marker inside a string literal is not a skipped test', () => {
  const quoted = [
    ['tests/judge-packet.test.mjs', "const HEAD = commit({ 'tests/test_app.py': 'import pytest\\n@pytest.mark.skip\\ndef test_a():\\n    assert 1\\n' });"],
    ['tests/page.test.mjs', "  no(withTest({ [PAGE_TEST]: suite.replace('test(', 'test.skip(') }), /^weakened check: test/);"],
    ['tests/risk-tier.test.mjs', `  ['tests/api.test.mjs', "it.skip('flaky', () => {});"],`],
    ['tests/api.test.mjs', "const source = `test.skip('x', () => {});`;"],
    ['tests/api.test.mjs', 'const source = "describe.skip(\\"a\\", run); xit(\\"b\\", run);";'],
    ['tests/api.test.mjs', "write('a.test.js', '{ it.only(\"x\", run); }');"],
    ['tests/test_api.py', "write('tests/test_a.py', \"@pytest.mark.skip\\ndef test_a(): pass\")"],
    ['crates/app/tests/api.rs', 'let source = "#[ignore]\\nfn slow() {}";'],
  ];
  for (const [p, ...add] of quoted) assert.deepEqual(reasonsOf(p, { add }), [], `${p}: ${add.join(' ')}`);
});

test('#617: a real skip still counts beside a string or a regex literal', () => {
  const real = [
    ['tests/api.test.mjs', "test.skip('x', () => {});"],
    ['tests/api.test.mjs', "  it.skip(\"it's flaky\", () => {});"],
    ['tests/api.test.mjs', "const name = 'x'; it.skip(name, () => {});"],
    ['tests/api.test.mjs', "if (/['\"]/.test(x)) it.skip('a', () => {});"],
    ['tests/api.test.mjs', "/* don't */ it.skip('a', () => {});"],
    ['tests/api.test.mjs', `const s = '${'x'.repeat(1100)}'; it.skip('a', () => {});`],
    ['tests/test_api.py', '@pytest.mark.skip(reason="it\'s slow")'],
    ['crates/app/tests/api.rs', '#[ignore]'],
    ['crates/app/tests/api.rs', '#[ignore = "slow"]'],
  ];
  for (const [p, ...add] of real) assert.deepEqual(reasonsOf(p, { add }), [`${SKIPPED}: ${p}`], `${p}: ${add.join(' ')}`);
});

test('#202: collect_ignore counts only for a path it did not ignore before', () => {
  const p = 'tests/conftest.py';
  const del = ['collect_ignore = ["test_a.py", "test_b.py"]'];
  assert.deepEqual(reasonsOf(p, { del, add: ['collect_ignore = ["test_a.py"]'] }), []);
  assert.deepEqual(reasonsOf(p, { del, add: ['collect_ignore = [', '    "test_a.py",', '    "test_b.py",', ']'] }), []);
  assert.deepEqual(reasonsOf(p, { del, add: ['collect_ignore = ["test_a.py", "test_c.py"]'] }), [`${SKIPPED}: ${p}`]);
});

test('#202: a test renamed to a name its runner does not collect is a weakened check', () => {
  const moved = (from, to, text) => riskTier(renamed(from, to, [], { headers: true }), { readFile: () => { if (text === null) throw new Error('404'); return text; } }).reasons;
  const PY = 'def test_a():\n    assert a()\n';
  const JS = "test('a', () => {});\n";
  for (const [from, to, text] of [
    ['tests/test_api.py', 'tests/api_old.py', PY],
    ['tests/test_api.py', 'tests/api_old.py', null],
    ['tests/api_test.py', 'tests/old/api.py', PY],
    ['test/test_api.py', 'test/api_old.py', PY],
    ['tests/a.test.js', 'tests/a.js', JS],
  ]) assert.deepEqual(moved(from, to, text), [`weakened check: test file renamed out of the suite: ${from} -> ${to}`], `${from} -> ${to}`);
  for (const [from, to, text] of [
    ['tests/test_api.py', 'tests/test_api_v2.py', PY],
    ['tests/test_api.py', 'tests/api/test_api.py', PY],
    ['tests/test_api.py', 'tests/api_test.py', PY],
    ['tests/test_helpers.py', 'tests/helpers.py', 'def make_user():\n    return 1\n'],
    ['tests/helpers.py', 'tests/support.py', 'def make_user():\n    return 1\n'],
    ['tests/a.test.js', 'tests/a.spec.ts', JS],
    ['src/__tests__/a.test.js', 'src/__tests__/a.js', JS],
    ['tests/a.test.js', 'tests/a.cy.js', JS],
  ]) assert.deepEqual(moved(from, to, text), [], `${from} -> ${to}`);
});

const CI = '.github/workflows/ci.yml';

test('#202: a step whose if is always false is a weakened check', () => {
  const off = `weakened check: CI step turned off: ${CI}`;
  for (const line of ['        if: false', '      - if: false', '        if: ${{ false }}', "        if: 'false'", '        if: false # later', '        if:   false   ', '        if: False', '        if: ${{ false && github.ref }}']) {
    assert.deepEqual(outcome(CI, { add: [line] }).reasons.filter(x => x.startsWith('weakened')), [off], line);
  }
  for (const opts of [{ del: ['        if: false'] }, { del: ['    if: false'], add: ['        if: false'] }, { add: ['        if: false || failure()'] }, { add: ["        if: env.SKIP == 'false'"] }, { add: ['        fail-fast: false'] }, { add: ['        # if: false'] }, { add: ['        if: ${{ !cancelled() }}'] }]) {
    assert.deepEqual(outcome(CI, opts).reasons.filter(x => x.startsWith('weakened')), [], JSON.stringify(opts));
  }
  assert.deepEqual(reasonsOf('deploy/values.yml', { add: ['  if: false'] }), []);
});

const REMOVES_FILES = 'code that removes files';
const CALL_DELETES = 'call that deletes';
const MORE_DELETES = [
  [CALL_DELETES, 'app/users.py', 'Order.objects.filter(user=user).delete()'],
  [CALL_DELETES, 'app/users.py', 'await Order.objects.filter(user=user).adelete()'],
  [CALL_DELETES, 'app/users.py', '    ).delete()'],
  [CALL_DELETES, 'app/users.py', '        .delete()'],
  [CALL_DELETES, 'app/users.py', 'stale_qs.delete()'],
  [CALL_DELETES, 'app/users.py', 'queryset.delete()'],
  [CALL_DELETES, 'app/users.py', 'self.repo.delete(user)'],
  [CALL_DELETES, 'app/users.py', 'user_repository.delete(user.id)'],
  [CALL_DELETES, 'src/users.ts', 'await this.userRepository.delete(id);'],
  [CALL_DELETES, 'src/users.ts', 'await getRepository(User).delete(id);'],
  [CALL_DELETES, 'src/users.ts', 'await prisma.user.deleteMany({});'],
  [REMOVES_FILES, 'src/clean.mjs', 'await fs.promises.rm(dir, { recursive: true });'],
  [REMOVES_FILES, 'src/clean.mjs', "await fs.promises.rm('data', { recursive: true, force: true });"],
];
for (const [why, p, line] of MORE_DELETES) {
  test(`#202: ${line.trim()} in ${p} is tier 2 in both exposures: ${why}`, () => {
    for (const exposure of ['external', 'internal']) assert.deepEqual(riskTier(file(p, { add: [line] }), { exposure }), { tier: 2, reasons: [`${why}: ${p}`] }, exposure);
  });
}

test('#202: an ordinary .delete( is not a deletion of data', () => {
  for (const [p, line] of [
    ['src/cache.ts', 'seen.delete(key);'],
    ['src/cache.ts', 'url.searchParams.delete("page");'],
    ['src/cache.ts', 'repoCache.delete(key);'],
    ['src/cache.ts', 'openRepos.delete(name);'],
    ['src/cache.ts', 'this.byRepoId.get(id).delete(key);'],
    ['src/cache.ts', 'async deleteMany(ids) {'],
    ['src/cache.ts', 'texture(gl).delete();'],
    ['src/cache.ts', '// await prisma.user.deleteMany({});'],
    ['src/files.mjs', 'const text = await fs.promises.readFile(p);'],
    ['app/users.py', 'cache.delete("user")'],
    ['app/users.py', 'sprite.delete()'],
    ['app/users.py', 'def delete(self):'],
    ['app/routes.py', '@router.delete("/orders/{id}")'],
    ['app/routes.py', 'app.router.delete("/orders")'],
    ['tests/test_users.py', 'Order.objects.all().delete()'],
  ]) assert.deepEqual(riskTier(file(p, { add: [line] })), { tier: 1, reasons: [] }, `${p}: ${line}`);
});

test('#202: the instruction files of other agents are not docs', () => {
  for (const p of ['.github/chatmodes/review.chatmode.md', 'output-styles/terse.md', 'plugins/x/output-styles/terse.md', '.clinerules/style.md', 'CONVENTIONS.md', 'pkg/CONVENTIONS.md', '.kiro/steering/tech.md', 'prompts/review.md']) {
    assert.deepEqual(riskTier(edited(p)), { tier: 1, reasons: [] }, p);
  }
  for (const p of ['README.md', 'docs/guide.md', 'docs/conventions.md', 'docs/naming-conventions.md', 'docs/prompts.md', 'docs/output-styles.md', 'docs/kiro.md', '.kiro/specs/login/design.md', 'docs/chatmode.md']) {
    assert.equal(tierOf(edited(p)), 0, p);
  }
});

test('#202: a long hostile line or block is read in linear time', () => {
  const start = Date.now();
  const n = 20000;
  const lines = {
    'web/api.test.ts': ['it('.repeat(n), "test('".repeat(n), 'it.describe'.repeat(n), `test('x', {${' '.repeat(100000)}`, ';'.repeat(n) + ' '.repeat(100000), "test('x', { a".repeat(n)],
    'tests/conftest.py': ['collect_ignore = ['.repeat(n), `collect_ignore${' '.repeat(100000)}`],
    'src/a.ts': ['repo('.repeat(n), `repo${' '.repeat(100000)}x`, '.'.repeat(100000)],
    'src/a.py': [')'.repeat(100000), `)${' '.repeat(100000)}x`, 'qs_'.repeat(n), `${' '.repeat(100000)}x`],
    [CI]: ['if: false && '.repeat(n), `if:${' '.repeat(100000)}x`, '- '.repeat(50000), ...['if: false', 'if: ${{ false', 'if: ${{ false }}', 'if: false &&', "if: 'false"].map(start => `${start}${' '.repeat(100000)}x`)],
  };
  for (const [p, add] of Object.entries(lines)) for (const line of add) {
    const began = Date.now();
    outcome(p, { add: [line], del: [line] });
    assert.ok(Date.now() - began < 2000, `${p} ${line.slice(0, 20)}: ${Date.now() - began} ms`);
  }
  outcome('web/api.test.ts', { add: Array(50000).fill('') });
  assert.ok(Date.now() - start < 20000, `${Date.now() - start} ms`);
});

test('PR 483 F1: a Map or Set whose name only ends in Repo is not a repository', () => {
  for (const line of ['pendingByRepo.delete(repo);', 'cache.byRepo.delete(name);', 'this.locksPerRepo.delete(id);', 'monorepo.delete(key);', 'by_repo.delete(key);']) {
    for (const exposure of ['external', 'internal']) assert.deepEqual(riskTier(file('src/queue.ts', { add: [line] }), { exposure }), { tier: 1, reasons: [] }, `${exposure}: ${line}`);
  }
  for (const line of ['repo.delete(x);', 'await this.repo.delete(id);', 'await repo?.delete(id);', 'repository.delete(x);', 'await UserRepository.delete(id);', 'await orders_repository.delete(id);']) {
    assert.deepEqual(outcome('src/users.ts', { add: [line] }), { tier: 2, reasons: [`${CALL_DELETES}: src/users.ts`] }, line);
  }
});

test('PR 483 F2: collect_ignore counts for a path pytest could collect tests from, not for another .py file', () => {
  const p = 'conftest.py';
  for (const add of [['collect_ignore = ["setup.py"]'], ['collect_ignore = ["setup.py", "docs/conf.py"]'], ['collect_ignore.append("examples/demo.py")'], ['collect_ignore = [os.path.join(HERE, "setup.py")]'], ['collect_ignore = ["tests/data.json"]'], ['collect_ignore_glob = ["*.txt"]']]) {
    assert.deepEqual(reasonsOf(p, { add }), [], add.join(' '));
  }
  for (const add of [['collect_ignore = ["setup.py", "tests/test_slow.py"]'], ['collect_ignore = ["api_test.py"]'], ['collect_ignore = ["tests/legacy"]'], ['collect_ignore_glob = ["*_py2.py"]'], ['collect_ignore = SLOW'], ['collect_ignore = settings.slow']]) {
    assert.deepEqual(reasonsOf(p, { add }), [`${SKIPPED}: ${p}`], add.join(' '));
  }
});

const DELETES_DATA = 'SQL that deletes data';
const deletesData = (p, opts) => riskTier(file(p, opts)).reasons.includes(`${DELETES_DATA}: ${p}`);

test('#643: a diff that removes columns from a SELECT, or removes SQL, gives no SQL that deletes data', () => {
  const unflagged = [
    ['app/report.py', { del: ['    "SELECT id, name, TRUNCATE(price, 2) AS price, notes FROM orders"'], add: ['    "SELECT id, TRUNCATE(price, 2) AS price FROM orders"'] }],
    ['app/report.py', { del: ['    "SELECT id, notes FROM orders WHERE id IN (SELECT id FROM carts)"', '    conn.execute("DELETE FROM carts")'], add: ['    "SELECT id FROM orders"'] }],
    ['app/db.py', { del: ['conn.execute("DROP TABLE carts")', 'conn.execute("TRUNCATE orders")'] }],
    ['crates/app/src/list.rs', { del: ['    rows.truncate(10);'], add: ['    rows.truncate(20);'] }],
    ['web/src/text.ts', { add: ['const short = truncate(title, 40);'] }],
    ['web/src/text.ts', { add: ["import { truncate } from 'lodash';", 'const opts = { truncate, width };', 'const t = truncate;'] }],
  ];
  for (const [p, opts] of unflagged) assert.equal(deletesData(p, opts), false, `${p} ${JSON.stringify(opts)}`);
});

test('#643: a DELETE in a test helper in a test folder gives no SQL that deletes data', () => {
  for (const p of ['tests/helpers/db.py', 'crates/app/tests/common/mod.rs', 'web/src/__tests__/seed.ts', 'spec/support/db.js']) {
    assert.equal(deletesData(p, { add: ['conn.execute("DELETE FROM orders")', 'conn.execute("TRUNCATE TABLE carts")'] }), false, p);
  }
});

test('#643: DELETE, DROP, TRUNCATE and ALTER ... DROP added or changed in application code give SQL that deletes data', () => {
  const statements = [
    'conn.execute("DELETE FROM orders WHERE id = ?")',
    'sqlx::query!("delete from orders where id = $1")',
    'conn.execute("DROP TABLE carts")',
    'conn.execute("drop table if exists carts")',
    'conn.execute("DROP DATABASE shop")',
    'conn.execute("DROP SCHEMA archive CASCADE")',
    'conn.execute("TRUNCATE orders")',
    'conn.execute("truncate table orders")',
    'conn.execute("truncate orders")',
    'cur.execute(f"TRUNCATE {table}")',
    'db.query("TRUNCATE " + table)',
    'db.query(`TRUNCATE ${table} CASCADE`)',
    'let sql = format!("TRUNCATE {}", table);',
    '        TRUNCATE',
    'conn.execute("ALTER TABLE carts ADD c INT; ALTER TABLE orders DROP notes")',
    'conn.execute("ALTER TABLE orders DROP COLUMN notes")',
    'conn.execute("ALTER TABLE orders DROP notes")',
    '    DROP COLUMN notes;',
  ];
  for (const line of statements) assert.equal(deletesData('app/db.py', { add: [line] }), true, line);
  assert.equal(deletesData('app/db.py', { del: ['conn.execute("DELETE FROM orders WHERE id = 1")'], add: ['conn.execute("DELETE FROM orders WHERE id = 2")'] }), true);
  assert.equal(deletesData('db/migrations/004_drop.sql', { add: ['DROP TABLE carts;'] }), true);
});

test('#643: a crafted line of repeated ALTER TABLE is read in linear time', () => {
  const started = Date.now();
  assert.equal(deletesData('app/a.py', { add: ['ALTER TABLE '.repeat(7500)] }), false);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
});
