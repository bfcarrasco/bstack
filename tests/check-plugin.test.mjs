import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../tools/check-plugin.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const missing = path.join(os.tmpdir(), 'bstack-no-such-names-file');

function fixture(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-check-plugin-'));
  fs.cpSync(path.join(source, 'plugins'), path.join(root, 'plugins'), { recursive: true });
  const namesFile = path.join(root, '..', `${path.basename(root)}-names.txt`);
  fs.writeFileSync(namesFile, '# made-up name\nacme-secret-co\n');
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return { root, namesFile };
}

function check(root, { args = [], env = {} } = {}) {
  const lines = [];
  const code = run({ repo: root, args, env, defaultFile: missing, log: l => lines.push(l), error: l => lines.push(l) });
  return { code, out: lines.join('\n') };
}

test('a plugin file with a name from the private list fails, naming the file and pattern index only', () => {
  const { root, namesFile } = fixture({ 'plugins/bstack/notes.txt': 'built for Acme-Secret-Co last year' });
  const { code, out } = check(root, { args: ['--names', namesFile] });
  assert.equal(code, 1);
  assert.match(out, /plugins\/bstack\/notes\.txt: matches private-name pattern 0\. Keep it in the private layer\./);
  assert.doesNotMatch(out, /acme-secret-co/i);
});

test('the same tree without the name passes against the list', () => {
  const { root, namesFile } = fixture({ 'plugins/bstack/notes.txt': 'built for a customer last year' });
  const { code, out } = check(root, { args: ['--names', namesFile] });
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /skipped/);
});

test('the list also comes from BSTACK_PRIVATE_NAMES', () => {
  const { root } = fixture({ 'plugins/bstack/notes.txt': 'acme-secret-co' });
  assert.equal(check(root, { env: { BSTACK_PRIVATE_NAMES: 'acme-secret-co' } }).code, 1);
});

test('without a list the other checks still run and one line says the name check was skipped', () => {
  const { root } = fixture({ 'plugins/bstack/notes.txt': 'acme-secret-co' });
  const { code, out } = check(root);
  assert.equal(code, 0, out);
  assert.equal(out.split('\n').filter(l => /name check skipped/.test(l)).length, 1);
});

test('files under .claude/ (agent worktrees) are not scanned', () => {
  const { root, namesFile } = fixture({ '.claude/worktrees/agent-x/notes.txt': 'acme-secret-co' });
  const { code, out } = check(root, { args: ['--names', namesFile] });
  assert.equal(code, 0, out);
});
