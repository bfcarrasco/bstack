// #601: build threads start from a lean profile that setup makes beside the normal one, which it never changes.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { report, setUp, startOf } from '../plugins/bstack/scripts/lean-profile.mjs';
import { options } from '../plugins/bstack/scripts/usage-report.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/lean-profile.mjs', import.meta.url));
const root = tempFolder('bstack-lean-test-');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const INIT = { type: 'system', subtype: 'init', plugins: [{ source: 'bstack@bstack' }, { source: 'cc-plugin-telemetry@builtin' }], mcp_servers: [], skills: ['bstack:mode', 'doctor'], agents: ['bstack:judge'] };

function normalProfile(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'skills', 'own'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"enabledPlugins":{"own@own":true}}');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'personal');
  fs.writeFileSync(path.join(dir, '.credentials.json'), 'secret');
  return dir;
}

const contents = dir => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
  .map(e => path.join(e.parentPath ?? e.path, e.name)).map(file => [path.relative(dir, file), fs.readFileSync(file, 'utf8')]));

// Claude Code 2.1.353 adds the marketplace to settings.json without autoUpdate when the entry is missing, and keeps one already there.
function addMarketplaceAsTheCliDoes(configDir) {
  const file = path.join(configDir, 'settings.json');
  const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (settings.extraKnownMarketplaces?.bstack) return;
  settings.extraKnownMarketplaces = { ...settings.extraKnownMarketplaces, bstack: { source: { source: 'github', repo: 'bfcarrasco/bstack' } } };
  fs.writeFileSync(file, JSON.stringify(settings));
}

function fakeClaude({ init = INIT, loggedIn = false, failOn } = {}) {
  const calls = [];
  const claude = (args, configDir, options) => {
    const line = args.join(' ');
    calls.push({ line, configDir, cwd: options?.cwd });
    if (failOn && line.startsWith(failOn)) return { status: 1, stdout: '', stderr: 'no network' };
    if (line.startsWith('plugin marketplace add')) addMarketplaceAsTheCliDoes(configDir);
    if (line.startsWith('plugin install')) {
      fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'bstack@bstack': [{ scope: 'user' }] } }));
    }
    return { status: 0, stderr: '', stdout: args[0] === '-p' ? `${JSON.stringify({ type: 'system', subtype: 'hook_started' })}\n${JSON.stringify(init)}\n` : args[0] === 'auth' ? JSON.stringify({ loggedIn }) : '' };
  };
  return { claude, calls };
}

test('setup makes the lean profile beside the normal one, which stays byte for byte as it was', () => {
  const normal = normalProfile('first');
  const before = contents(normal);
  const { claude, calls } = fakeClaude();
  const state = setUp(normal, claude);
  assert.deepEqual(contents(normal), before);
  assert.equal(state.lean, `${normal}-lean`);
  assert.deepEqual([state.changed, state.personal, state.signedIn], [true, [], false]);
  assert.ok(calls.every(c => c.configDir === state.lean));
  const settings = JSON.parse(fs.readFileSync(path.join(state.lean, 'settings.json'), 'utf8'));
  assert.deepEqual(settings.enabledPlugins, { 'bstack@bstack': true });
  assert.deepEqual([settings.disableClaudeAiConnectors, settings.syncClaudeAiSkills, settings.disableArtifact], [true, false, true]);
  assert.deepEqual(fs.readdirSync(state.lean).sort(), ['plugins', 'settings.json'], 'no credentials, skills or CLAUDE.md come along');
  assert.match(report(state), /not signed in; the owner runs this, on Windows in Git Bash:\n.*CLAUDE_CONFIG_DIR=".*first-lean" claude auth login/);
});

test('the first run on an empty home leaves the bstack marketplace updating itself (#612)', () => {
  const normal = path.join(root, 'empty');
  fs.mkdirSync(normal);
  const { claude, calls } = fakeClaude();
  const { lean } = setUp(normal, claude);
  assert.ok(calls.some(c => c.line === 'plugin marketplace add bfcarrasco/bstack'));
  const settings = JSON.parse(fs.readFileSync(path.join(lean, 'settings.json'), 'utf8'));
  assert.equal(settings.extraKnownMarketplaces.bstack.autoUpdate, true);
});

test('a second run changes nothing and installs nothing; a drifted setting is put back and other keys are kept', () => {
  const normal = normalProfile('again');
  const { lean } = setUp(normal, fakeClaude().claude);
  const before = contents(lean);
  const second = fakeClaude({ loggedIn: true });
  const state = setUp(normal, second.claude);
  assert.deepEqual([state.changed, state.signedIn], [false, true]);
  assert.deepEqual(contents(lean), before);
  assert.ok(second.calls.every(c => !c.line.startsWith('plugin')));
  assert.match(report(state), /unchanged[\s\S]*signed in$/);
  const file = path.join(lean, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(before['settings.json']), hooks: { Stop: [] }, permissions: { allow: ['Bash(x)'] }, enabledPlugins: { 'bstack@bstack': true, 'own@own': true } }));
  const drifted = setUp(normal, fakeClaude().claude);
  assert.deepEqual([drifted.changed, drifted.added], [true, ['hooks', 'permissions']]);
  assert.match(report(drifted), /settings beside bstack's, kept: hooks, permissions; remove what is personal/);
  const fixed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([fixed.permissions.allow, fixed.enabledPlugins], [['Bash(x)'], { 'bstack@bstack': true }]);
});

test('personal content that reached the lean profile is named and left in place', () => {
  const normal = normalProfile('leak');
  fs.mkdirSync(path.join(`${normal}-lean`, 'skills'), { recursive: true });
  const init = { ...INIT, plugins: [...INIT.plugins, { source: 'own@own' }], mcp_servers: [{ name: 'mail' }] };
  const state = setUp(normal, fakeClaude({ init }).claude);
  assert.deepEqual(state.personal, [path.join(state.lean, 'skills'), 'plugin own@own', 'connector mail']);
  assert.match(report(state), /personal, remove it: connector mail/);
  assert.ok(fs.existsSync(path.join(state.lean, 'skills')));
});

test('a lean profile that links into another one is refused before anything is written', () => {
  const normal = normalProfile('linked');
  const before = contents(normal);
  fs.symlinkSync(normal, `${normal}-lean`, 'junction');
  assert.throws(() => setUp(normal, fakeClaude().claude), /is a link, so writing there would change another profile/);
  assert.deepEqual(contents(normal), before);
});

test('a temp folder Windows still holds after the session does not cost the result', async () => {
  const { claude, calls } = fakeClaude();
  let holder;
  let held;
  const ready = path.join(root, 'holder-ready');
  const holding = (args, configDir, options) => {
    if (options?.cwd) {
      holder = spawn(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000)`], { cwd: options.cwd, stdio: 'ignore' });
      while (!fs.existsSync(ready)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      held = new Promise(resolve => holder.once('exit', resolve));
    }
    return claude(args, configDir, options);
  };
  try {
    assert.equal(setUp(normalProfile('held'), holding).start.hasJudge, true);
  } finally {
    holder.kill();
    await held;
    fs.rmSync(calls.find(c => c.cwd).cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a missing dir, a lean dir, unreadable settings and a failed install stop with the reason', () => {
  assert.throws(() => setUp(path.join(root, 'none'), fakeClaude().claude), /is not a config dir/);
  assert.equal(fs.existsSync(path.join(root, 'none-lean')), false);
  const normal = normalProfile('broken');
  assert.throws(() => setUp(normal, fakeClaude({ failOn: 'plugin install' }).claude), /claude plugin install bstack@bstack failed: no network/);
  assert.throws(() => setUp(`${normal}-lean`, fakeClaude().claude), /is a lean profile; name the normal one/);
  fs.writeFileSync(path.join(`${normal}-lean`, 'settings.json'), '{ broken');
  assert.throws(() => setUp(normal, fakeClaude().claude), /not readable JSON, so it was left alone/);
  assert.equal(fs.readFileSync(path.join(`${normal}-lean`, 'settings.json'), 'utf8'), '{ broken');
  assert.throws(() => setUp(normalProfile('bare'), fakeClaude({ init: { ...INIT, agents: [] } }).claude), /starts without bstack/);
  assert.throws(() => startOf('not json'), /did not start/);
  for (const args of [[], ['--help'], [normal, 'x']]) assert.equal(spawnSync(process.execPath, [SCRIPT, ...args]).status, 2);
});

test('a report without a config dir reads the normal and the lean profile of the account, from either one', () => {
  const normal = normalProfile('reports');
  const saved = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = normal;
    assert.deepEqual(options([]).configDirs, [normal]);
    fs.mkdirSync(`${normal}-lean`);
    assert.deepEqual(options([]).configDirs, [normal, `${normal}-lean`]);
    process.env.CLAUDE_CONFIG_DIR = `${normal}-lean`;
    assert.deepEqual(options([]).configDirs, [`${normal}-lean`, normal]);
    assert.deepEqual(options(['x']).configDirs, ['x']);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});
