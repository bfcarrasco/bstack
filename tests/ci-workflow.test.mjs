import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const ruleset = JSON.parse(fs.readFileSync(path.join(root, '.github/ruleset-main.json'), 'utf8'));

function windowsTestGlobs() {
  const section = /^  windows-part:\r?\n([\s\S]*?)(?=^  \S|$(?![\s\S]))/m.exec(workflow);
  assert.ok(section, 'windows-part job missing in .github/workflows/ci.yml');
  return [...section[1].matchAll(/^\s+tests:\s*['"]?([^'"\r\n]+)['"]?\s*$/gm)].map(m => `tests/${m[1]}.test.mjs`);
}

function jobNames() {
  const jobs = /^jobs:\r?\n([\s\S]*)$/m.exec(workflow)[1];
  const names = [];
  for (const [, id, body] of jobs.matchAll(/^  ([\w-]+):\r?\n([\s\S]*?)(?=^  [\w-]+:|$(?![\s\S]))/gm)) {
    const explicit = /^    name:\s*['"]?([^'"\r\n]+)['"]?\s*$/m.exec(body);
    names.push(explicit ? explicit[1] : id);
  }
  return names;
}

test('Windows CI parts cover every test file once with no overlap and no missing file', () => {
  const globs = windowsTestGlobs();
  assert.ok(globs.length >= 2, 'expected Windows tests to be split across parts');
  const all = fs.globSync('tests/*.test.mjs', { cwd: root }).map(p => p.replace(/\\/g, '/')).sort();
  const seen = new Map();
  for (const pattern of globs) {
    const matched = fs.globSync(pattern, { cwd: root }).map(p => p.replace(/\\/g, '/')).sort();
    assert.ok(matched.length > 0, `Windows CI pattern matches no test file: ${pattern}`);
    for (const file of matched) {
      assert.ok(!seen.has(file), `Windows CI runs ${file} in both ${seen.get(file)} and ${pattern}`);
      seen.set(file, pattern);
    }
  }
  const covered = [...seen.keys()].sort();
  assert.deepEqual(covered, all);
});

test('CI workflow defines every GitHub Actions required status check in ruleset-main.json', () => {
  const required = ruleset.rules
    .flatMap(r => r.parameters?.required_status_checks ?? [])
    .filter(c => c.integration_id === 15368)
    .map(c => c.context);
  const defined = new Set(jobNames());
  for (const context of required) {
    assert.ok(defined.has(context), `required status check "${context}" is not defined as a CI job`);
  }
});

const { NODE_TEST_CONTEXT, ...outsideTheRunner } = process.env;
const suiteCommand = fs.readFileSync(path.join(root, '.github/bstack-checks.txt'), 'utf8').split(/\r?\n/).find(line => line.includes('node --test'));

test('the check job and the local checks run the suite with one command', () => {
  const inWorkflow = `run: ${suiteCommand.replace('"tests/*.test.mjs"', "'${{ env.TEST_FILES }}'")}`;
  assert.ok(workflow.split(/\r?\n/).some(line => line.trim() === inWorkflow), inWorkflow);
});

test('a test that never ends fails at the suite time limit, naming itself and its file, and the run ends (#703)', () => {
  const file = path.join(tempFolder('hang-'), 'hang.test.mjs');
  fs.writeFileSync(file, `import { test, after } from 'node:test';
const server = setTimeout(() => {}, 60000);
after(() => clearTimeout(server));
test('waits for a request that never comes', () => new Promise(() => {}));
`);
  const [command, ...args] = suiteCommand.split(' ').map(arg => arg.replace(/^"(.*)"$/, '$1'));
  const shortLimit = args.map(arg => arg.replace(/^--test-timeout=\d+$/, '--test-timeout=1000')).map(arg => arg === 'tests/*.test.mjs' ? file : arg);
  const run = spawnSync(command, shortLimit, { cwd: root, encoding: 'utf8', env: outsideTheRunner, timeout: 30000 });
  assert.equal(run.signal, null, `the run was still going after 30 s:\n${run.stdout}`);
  assert.notEqual(run.status, 0);
  assert.match(run.stdout, /waits for a request that never comes/);
  assert.match(run.stdout, /test timed out after 1000ms/);
  assert.match(run.stdout, /hang\.test\.mjs:\d+:\d+/);
});
