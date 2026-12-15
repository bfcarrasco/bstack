// #400: the Antigravity plugin is built from the Claude Code plugin's sources, a check names a stale
// copy, and its session-start hook injects context.text for the built plugin's own scripts folder.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const BUILDER = path.join(PLUGIN, 'scripts', 'antigravity-plugin.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-antigravity-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const run = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...opts });
const builder = (command, dir, builderFile = BUILDER) => run([builderFile, command, dir]);
const built = name => {
  const out = path.join(temp, name);
  const res = builder('build', out);
  assert.equal(res.status, 0, res.stderr);
  return out;
};

const SESSION_INPUT = {
  conversationId: '38150cf1-09b6-41f6-b98f-aff3fb8125d6',
  rootConversationId: '38150cf1-09b6-41f6-b98f-aff3fb8125d6',
  cwd: '/home/u/.t3/scratch/x',
  hookEventName: 'SessionStart',
  lastUserInput: 'build the ticket',
  modelName: 'gemini-4-carbon-low',
  workspacePaths: ['/home/u/.t3/scratch/x'],
};
const sessionStart = (out, input, env = {}) => {
  const { CARGO_TARGET_DIR, ...rest } = process.env;
  return run(['./hooks/session-start.mjs'], { cwd: out, input, env: { ...rest, ...env } });
};
const injected = res => {
  assert.equal(res.status, 0, res.stderr);
  const steps = JSON.parse(res.stdout).injectSteps;
  assert.equal(steps.length, 1);
  return steps[0].systemMessage.systemMessage;
};

test('#400: one command builds a plugin with plugin.json and hooks.json at its root, and hook commands as node ./hooks/<script>.mjs', () => {
  const out = built('plain');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'plugin.json'), 'utf8')).name, 'bstack');
  const hooks = JSON.parse(fs.readFileSync(path.join(out, 'hooks.json'), 'utf8')).bstack;
  const commands = Object.values(hooks).flat().flatMap(h => h.hooks ?? [h]).map(h => h.command);
  assert.deepEqual(commands, ['node ./hooks/session-start.mjs', 'node ./hooks/pre-tool.mjs']);
  for (const c of commands) assert.ok(fs.existsSync(path.join(out, c.split(' ')[1])), c);
  for (const part of ['rules/core.md', 'rules/style.md', 'scripts/context.mjs', 'scripts/decide.mjs', 'scripts/lib/is-main.mjs', 'skills/mode/SKILL.md', 'skills/mode/playbooks/ship.md']) {
    assert.ok(fs.readFileSync(path.join(out, part)).equals(fs.readFileSync(path.join(PLUGIN, part))), part);
  }
  assert.equal(builder('check', out).status, 0);
});

test('#400: the built plugin has only the session-start and pre-tool hooks, no Claude Code agent definitions and no Claude Code-only skill or manifest', () => {
  const out = built('contents');
  const hooks = JSON.parse(fs.readFileSync(path.join(out, 'hooks.json'), 'utf8')).bstack;
  assert.deepEqual(Object.keys(hooks), ['SessionStart', 'PreToolUse']);
  for (const absent of ['agents', '.claude-plugin', 'skills/setup', 'hooks/hooks.json', 'antigravity', 'scripts/antigravity-plugin.mjs', 'scripts/install-antigravity.mjs']) assert.ok(!fs.existsSync(path.join(out, absent)), absent);
});

test('#400: the check fails and names the file when a built copy is stale against the sources', () => {
  const source = path.join(temp, 'source');
  fs.cpSync(PLUGIN, source, { recursive: true });
  const sourceBuilder = path.join(source, 'scripts', 'antigravity-plugin.mjs');
  const out = path.join(temp, 'stale');
  assert.equal(builder('build', out, sourceBuilder).status, 0);
  assert.equal(builder('check', out, sourceBuilder).status, 0);

  fs.appendFileSync(path.join(source, 'skills', 'mode', 'SKILL.md'), '\nA new rule.\n');
  fs.writeFileSync(path.join(source, 'scripts', 'new.mjs'), 'export {};\n');
  fs.writeFileSync(path.join(out, 'skills', 'leftover.md'), 'old\n');
  const res = builder('check', out, sourceBuilder);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /differs skills\/mode\/SKILL\.md/);
  assert.match(res.stderr, /missing scripts\/new\.mjs/);
  assert.match(res.stderr, /extra skills\/leftover\.md/);

  assert.equal(builder('build', out, sourceBuilder).status, 0);
  assert.equal(builder('check', out, sourceBuilder).status, 0);
  assert.equal(builder('check', path.join(temp, 'never-built')).status, 1);
});

test('#400: the build replaces an earlier build but refuses a folder holding something else, or one inside its source', () => {
  const out = built('again');
  fs.writeFileSync(path.join(out, 'skills', 'leftover.md'), 'old\n');
  assert.equal(builder('build', out).status, 0);
  assert.ok(!fs.existsSync(path.join(out, 'skills', 'leftover.md')));

  const other = path.join(temp, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'notes.txt'), 'keep\n');
  const refused = builder('build', other);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not empty and holds no bstack plugin/);
  assert.equal(fs.readFileSync(path.join(other, 'notes.txt'), 'utf8'), 'keep\n');

  for (const name of ['build-here', '..build-here']) {
    const inside = builder('build', path.join(PLUGIN, name));
    assert.equal(inside.status, 1, name);
    assert.match(inside.stderr, /will not build inside the plugin it builds from/);
    assert.ok(!fs.existsSync(path.join(PLUGIN, name)), name);
  }
});

test('#411: the check reports an empty extra folder and a missing or stale version stamp', () => {
  const out = built('stamp');
  assert.match(fs.readFileSync(path.join(out, 'bstack-version'), 'utf8'), /^[0-9a-f]{16}\n$/);
  fs.mkdirSync(path.join(out, 'skills', 'empty'));
  fs.writeFileSync(path.join(out, 'bstack-version'), '0000000000000000\n');
  const res = builder('check', out);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /extra skills\/empty\//);
  assert.match(res.stderr, /differs bstack-version/);
  fs.rmSync(path.join(out, 'bstack-version'));
  assert.match(builder('check', out).stderr, /missing bstack-version/);
});

test('#400: the session-start hook, given Antigravity SessionStart input, injects the rules naming the built plugin scripts folder', () => {
  const out = built('hook');
  const scripts = path.join(out, 'scripts').replace(/\\/g, '/');
  const text = injected(sessionStart(out, JSON.stringify(SESSION_INPUT)));
  assert.match(text, /^# bstack: always-on rules/);
  assert.ok(text.includes(`bstack scripts live in \`${scripts}\``), text.slice(0, 400));
  assert.match(text, /# Answer style/);
  assert.doesNotMatch(text, /cargo-lock/);
  assert.match(injected(sessionStart(out, JSON.stringify(SESSION_INPUT), { CARGO_TARGET_DIR: '/shared' })), /cargo-lock\.mjs/);
});

test('#400: a subagent conversation gets the rules without the answer style', () => {
  const out = built('subagent');
  const text = injected(sessionStart(out, JSON.stringify({ ...SESSION_INPUT, conversationId: '0df473b9-222d-4433-aff9-e0fe9d670c58', lastUserInput: '' })));
  assert.match(text, /^# bstack: always-on rules/);
  assert.doesNotMatch(text, /# Answer style/);
});

test('#416: the session-start hook names the conversation\'s own id, also in a subagent, and leaves out one that is no plain id', () => {
  const out = built('conversation');
  const subagent = '0df473b9-222d-4433-aff9-e0fe9d670c58';
  const named = conversationId => /conversation id: `([^`]*)`/.exec(injected(sessionStart(out, JSON.stringify({ ...SESSION_INPUT, conversationId }))))?.[1];
  assert.equal(named(SESSION_INPUT.conversationId), SESSION_INPUT.conversationId);
  assert.equal(named(subagent), subagent);
  for (const odd of [undefined, 42, '', '--repo', 'a b', 'x`; rm -rf ~', 'a\nb']) assert.equal(named(odd), undefined, JSON.stringify(odd));
});

test('#400: with empty or malformed input the session-start hook still exits 0 with the rules', () => {
  const out = built('malformed');
  for (const input of ['', 'not json', 'null', '[1,2]', '{"conversationId":42}']) {
    assert.match(injected(sessionStart(out, input)), /^# bstack: always-on rules/, JSON.stringify(input));
  }
});

test('#400: a broken install still exits 0 with valid JSON', () => {
  const out = built('broken');
  fs.rmSync(path.join(out, 'rules'), { recursive: true });
  const res = sessionStart(out, JSON.stringify(SESSION_INPUT));
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout), {});
  assert.match(res.stderr, /bstack session-start failed/);
});

const JUDGE_SKILL = 'skills/judge/SKILL.md';
const agentBody = text => text.split('\n---\n').slice(1).join('\n---\n');

test('#403: the built plugin has a judge skill made from the judge agent, ending with the verdict command and what to do when it refuses', () => {
  const out = built('judge');
  const skill = fs.readFileSync(path.join(out, JUDGE_SKILL), 'utf8');
  assert.match(skill, /^---\nname: judge\ndescription: Judges a pull request before merge: .*verdict command/);
  const agent = fs.readFileSync(path.join(PLUGIN, 'agents', 'judge.md'), 'utf8');
  for (const line of agentBody(agent).split('\n').filter(l => l && !/CLAUDE_PLUGIN_ROOT|never commit, push or post|As a subagent/.test(l))) {
    assert.ok(skill.includes(line), `the judge agent's line is in the skill: ${line}`);
  }
  assert.doesNotMatch(skill, /CLAUDE_PLUGIN_ROOT|a hook posts|the guard picks/);
  const [command] = /node "<bstack scripts>\/verdict\.mjs" post .*$/m.exec(skill);
  const paragraphs = skill.trimEnd().split('\n\n');
  assert.match(paragraphs.at(-1), /^When it refuses, it exits 1 and nothing is posted: .*Correct the report file and run the same command again, in this session/);
  assert.ok(skill.lastIndexOf(command) > skill.lastIndexOf('bstack-judge: <PASS'), 'the verdict command comes after the report format');

  const report = path.join(temp, 'judge report.md');
  fs.writeFileSync(report, 'No result line.\n');
  const args = command.replace('node "<bstack scripts>/verdict.mjs" ', '').replace('<report-file>', '').replace('<owner/repo>', 'o/r')
    .replace('<your model>', 'gemini-4-carbon').replace('<your conversation id>', SESSION_INPUT.conversationId).split(' ').filter(Boolean);
  const res = run([path.join(out, 'scripts', 'verdict.mjs'), args[0], report, ...args.slice(1)], { cwd: temp });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /bstack: nothing was posted\. Correct the report and run the command again\.\n- The bstack:judge report has no result line\./);
});

test('#403: a change to the judge agent shows as a stale judge skill, and one that drops a phrase the skill rewords fails the build', () => {
  const source = path.join(temp, 'judge-source');
  fs.cpSync(PLUGIN, source, { recursive: true });
  const sourceBuilder = path.join(source, 'scripts', 'antigravity-plugin.mjs');
  const out = path.join(temp, 'judge-stale');
  assert.equal(builder('build', out, sourceBuilder).status, 0);
  const agent = path.join(source, 'agents', 'judge.md');
  fs.appendFileSync(agent, '\nA new rule for judges.\n');
  assert.match(builder('check', out, sourceBuilder).stderr, /differs skills\/judge\/SKILL\.md/);
  assert.equal(builder('build', out, sourceBuilder).status, 0);
  assert.match(fs.readFileSync(path.join(out, JUDGE_SKILL), 'utf8'), /A new rule for judges\.\n\n## Post the verdict/);

  fs.writeFileSync(agent, fs.readFileSync(agent, 'utf8').replace('never commit, push or post.', 'never commit or push.'));
  const res = builder('build', path.join(temp, 'judge-drift'), sourceBuilder);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /agents\/judge\.md no longer says "never commit, push or post\." once; update JUDGE_WORDING/);
});
