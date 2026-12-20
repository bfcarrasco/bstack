import { tempFolder } from './temp.mjs';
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
  const root = tempFolder('bstack-check-plugin-');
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

function withHook(edit) {
  const { root } = fixture();
  const file = path.join(root, 'plugins', 'bstack', 'hooks', 'hooks.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(config.hooks.PreToolUse);
  fs.writeFileSync(file, JSON.stringify(config));
  return root;
}
const handbackHook = groups => groups.find(g => g.matcher === '^SubagentHandback$').hooks[0];

test('#287: the hand-back hook may let a failing call through, since it guards nothing', () => {
  const root = withHook(groups => { handbackHook(groups).onFailure = 'continue'; });
  const { code, out } = check(root);
  assert.equal(code, 0, out);
});

test('#287: a guard hook that lets a failing call through still fails the check', () => {
  const root = withHook(groups => { delete groups.find(g => g.matcher === 'mcp__.*').hooks[0].onFailure; });
  const { code, out } = check(root);
  assert.equal(code, 1);
  assert.match(out, /PreToolUse guard must set "onFailure": "block"/);
});

test('#319: markdown of any size passes and the total is still printed', () => {
  const big = 'word '.repeat(40000);
  const { root } = fixture({
    'plugins/bstack/skills/mode/playbooks/long.md': big,
    'plugins/bstack/rules/core.md': big,
  });
  const { code, out } = check(root);
  assert.equal(code, 0, out);
  assert.match(out, /^ok: \d+ markdown files, \d+ bytes$/m);
  assert.ok(Number(/, (\d+) bytes/.exec(out)[1]) > 400000, out);
});

const skill = description => `---\nname: mode\ndescription: ${description}\n---\n`;

for (const [what, files, message] of [
  ['a skill without frontmatter', { 'plugins/bstack/skills/mode/SKILL.md': 'no frontmatter' }, /missing or without frontmatter/],
  ['a description over 400 characters', { 'plugins/bstack/skills/mode/SKILL.md': skill('x'.repeat(401)) }, /description over 400 characters/],
  ['a broken link', { 'plugins/bstack/rules/extra.md': '[x](nowhere.md)' }, /broken link nowhere\.md/],
  ['a missing plugin-root file', { 'plugins/bstack/rules/extra.md': '${CLAUDE_PLUGIN_ROOT}/scripts/nowhere.mjs' }, /references missing plugin file scripts\/nowhere\.mjs/],
]) {
  test(`#319: ${what} still fails the check`, () => {
    const { root } = fixture(files);
    const { code, out } = check(root);
    assert.equal(code, 1);
    assert.match(out, message);
  });
}

test('files under .claude/ (agent worktrees) are not scanned', () => {
  const { root, namesFile } = fixture({ '.claude/worktrees/agent-x/notes.txt': 'acme-secret-co' });
  const { code, out } = check(root, { args: ['--names', namesFile] });
  assert.equal(code, 0, out);
});

for (const [what, file, text] of [
  ['a script path by Claude Code variable in a playbook', 'plugins/bstack/skills/mode/playbooks/extra.md', 'run `node "${CLAUDE_PLUGIN_ROOT}/scripts/checks.mjs"`'],
  ['the bare variable in a rule', 'plugins/bstack/rules/extra.md', 'scripts live in $CLAUDE_PLUGIN_ROOT/scripts'],
  ['the old template marker in a rule', 'plugins/bstack/rules/extra.md', 'scripts live in `{{PLUGIN_ROOT}}/scripts`'],
  ["Claude Code's config folder in a skill", 'plugins/bstack/skills/plan/extra.md', 'see ~/.claude/settings.json'],
]) {
  test(`#399: ${what} fails the check, naming the file`, () => {
    const { root } = fixture({ [file]: text });
    const { code, out } = check(root);
    assert.equal(code, 1);
    assert.match(out, new RegExp(`${file.replace(/[./]/g, '\\$&')}: ".+" is a Claude Code-only path or variable`));
  });
}

test('#399: the setup skill and the agent definitions may name Claude Code paths', () => {
  const { root } = fixture({
    'plugins/bstack/skills/setup/extra.md': 'see ~/.claude/settings.json and ${CLAUDE_PLUGIN_ROOT}/scripts/checks.mjs',
    'plugins/bstack/agents/judge.md': fs.readFileSync(path.join(source, 'plugins/bstack/agents/judge.md'), 'utf8') + '\n${CLAUDE_PLUGIN_ROOT}/scripts/checks.mjs\n',
  });
  const { code, out } = check(root);
  assert.equal(code, 0, out);
});

test('#399: a <bstack scripts> reference to a script that does not exist fails', () => {
  const { root } = fixture({ 'plugins/bstack/skills/plan/extra.md': '`node "<bstack scripts>/nowhere.mjs"`' });
  const { code, out } = check(root);
  assert.equal(code, 1);
  assert.match(out, /plugins\/bstack\/skills\/plan\/extra\.md: references missing bstack script nowhere\.mjs/);
});
