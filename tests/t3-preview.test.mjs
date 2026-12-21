// #527: setup adds the preview launcher and its t3.json script to a repo, and the same script to the list a T3
// project has saved, without losing what is there. A second run changes nothing.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SETUP = fileURLToPath(new URL('../plugins/bstack/skills/setup/t3-preview.mjs', import.meta.url));
const LAUNCHER = fileURLToPath(new URL('../plugins/bstack/skills/setup/preview.mjs', import.meta.url));
const temp = tempFolder('bstack t3-preview-');
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const SCRIPT = { name: 'Preview', command: 'node .claude/preview.mjs start', icon: 'play', runOnWorktreeCreate: true, stopOnSettle: true, async: true };
const APP = { name: 'app', runtimeExecutable: 'python', runtimeArgs: ['-m', 'app', '--port', '8765'], port: 8765 };

function repo(name, { t3, app = APP, ignore } = {}) {
  const root = path.join(temp, name);
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  if (app) {
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, '.claude', 'launch.json'), JSON.stringify({ configurations: [app] }));
  }
  if (t3 !== undefined) fs.writeFileSync(path.join(root, 't3.json'), t3);
  if (ignore) fs.writeFileSync(path.join(root, '.gitignore'), ignore);
  return root;
}

const run = (cwd, ...args) => spawnSync(process.execPath, [SETUP, ...args], { cwd, encoding: 'utf8' });
const t3Text = root => fs.readFileSync(path.join(root, 't3.json'), 'utf8');
const launcher = root => path.join(root, '.claude', 'preview.mjs');

test('a repo without t3.json gets one and the launcher; the second run changes nothing', () => {
  const root = repo('new');
  const first = run(root);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /preview\.mjs: added\nt3\.json: added/);
  assert.deepEqual(JSON.parse(t3Text(root)), { $schema: 'https://t3.codes/schema/t3.json', scripts: [SCRIPT] });
  assert.equal(fs.readFileSync(launcher(root), 'utf8'), fs.readFileSync(LAUNCHER, 'utf8'));
  const before = t3Text(root);
  assert.match(run(path.join(root, '.claude')).stdout, /preview\.mjs: unchanged\nt3\.json: unchanged/);
  assert.equal(t3Text(root), before);
});

test('a t3.json with other scripts keeps them, its keys and its layout', () => {
  const given = { iconPath: 'logo.svg', scripts: [{ name: 'Test', command: 'npm test', later: { a: 1 } }], defaultThreadEnvMode: 'worktree' };
  const root = repo('other', { t3: `${JSON.stringify(given, null, '\t')}\n`.replaceAll('\n', '\r\n') });
  assert.match(run(root).stdout, /t3\.json: script merged in/);
  const text = t3Text(root);
  assert.equal(text, `${JSON.stringify({ ...given, scripts: [...given.scripts, SCRIPT] }, null, '\t')}\n`.replaceAll('\n', '\r\n'));
  assert.match(run(root).stdout, /t3\.json: unchanged/);
  assert.equal(t3Text(root), text);
});

test('a preview script with old flags gets the new ones and keeps its own name and keys', () => {
  const root = repo('old', { t3: JSON.stringify({ scripts: [{ name: 'Dev', command: SCRIPT.command, icon: 'debug', stopOnSettle: false }] }) });
  run(root);
  assert.deepEqual(JSON.parse(t3Text(root)).scripts, [{ name: 'Dev', command: SCRIPT.command, icon: 'debug', stopOnSettle: true, runOnWorktreeCreate: true, async: true }]);
});

test('a preview script with a longer time limit is the preview script', () => {
  const command = `${SCRIPT.command} --timeout 300`;
  const root = repo('slow', { t3: JSON.stringify({ scripts: [{ ...SCRIPT, command }] }) });
  const result = run(root);
  assert.match(result.stdout, /t3\.json: unchanged/);
  assert.doesNotMatch(result.stdout, /warning/);
});

test('a script that T3 Code runs instead is named', () => {
  const root = repo('first', { t3: JSON.stringify({ scripts: [{ name: 'Install', command: 'npm ci', runOnWorktreeCreate: true }] }) });
  assert.match(run(root).stdout, /warning: T3 Code runs only the first script.*"Install"/);
  assert.equal(JSON.parse(t3Text(root)).scripts[0].runOnWorktreeCreate, true);
});

test('an invalid t3.json is reported and nothing is written', () => {
  for (const [i, t3] of ['{ // x\n}', '', '[]', '{"scripts":{}}', '{"scripts":["npm test"]}'].entries()) {
    const root = repo(`invalid-${i}`, { t3 });
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /t3\.json.*left alone/);
    assert.equal(t3Text(root), t3);
    assert.equal(fs.existsSync(launcher(root)), false);
  }
});

test('an app that cargo run starts gets a preview', () => {
  assert.match(run(repo('cargo-run', { app: { ...APP, runtimeExecutable: 'cargo', runtimeArgs: ['+stable', '--color', 'never', 'run', '-p', 'web'] } })).stdout, /t3\.json: added/);
});

test('no launch configuration, or another cargo command: no t3.json, and why', () => {
  for (const [name, app, why] of [['none', null, /no \.claude\/launch\.json.*"runtimeExecutable"/], ['cargo', { ...APP, runtimeExecutable: 'cargo', runtimeArgs: ['watch', '-x', 'run'] }, /a cargo command other than/]]) {
    const root = repo(name, { app });
    const result = run(root);
    assert.equal(result.status, 0);
    assert.match(result.stdout, why);
    assert.equal(fs.existsSync(path.join(root, 't3.json')), false);
    assert.equal(fs.existsSync(launcher(root)), false);
  }
  assert.match(run(repo('no-port', { app: { ...APP, port: undefined } })).stderr, /has no port/);
  assert.match(run(temp).stderr, /is not in a git repo/);
});

test('an outdated launcher is replaced, one with Windows line ends is current, and an ignored one is named', () => {
  const root = repo('launcher', { ignore: '.claude/\n' });
  assert.match(run(root).stdout, /git ignores \.claude\/launch\.json, \.claude\/preview\.mjs\./);
  fs.writeFileSync(launcher(root), fs.readFileSync(LAUNCHER, 'utf8').replaceAll('\n', '\r\n'));
  assert.match(run(root).stdout, /preview\.mjs: unchanged/);
  fs.writeFileSync(launcher(root), '// old\n');
  assert.match(run(root).stdout, /preview\.mjs: updated/);
});

test('--saved adds the script to a T3 project\'s list once, with an id of its own', () => {
  const saved = list => {
    const file = path.join(temp, 'saved.json');
    fs.writeFileSync(file, JSON.stringify(list));
    return run(temp, '--saved', file);
  };
  const theirs = { id: 'preview', name: 'Storybook', command: 'npm run storybook', icon: 'play', runOnWorktreeCreate: false };
  const printed = JSON.parse(saved([theirs]).stdout);
  assert.deepEqual(printed, [theirs, { id: 'preview-2', ...SCRIPT }]);
  assert.equal(saved(printed).stdout, 'unchanged\n');
  assert.equal(JSON.parse(saved([]).stdout)[0].id, 'preview');
  const refused = saved({ scripts: [] });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
});

test('--saved keeps the start arguments of the repo\'s t3.json (#581)', () => {
  const file = path.join(temp, 'saved-empty.json');
  fs.writeFileSync(file, '[]');
  const command = `${SCRIPT.command} --timeout 600`;
  const slow = repo('saved-slow', { t3: JSON.stringify({ scripts: [{ ...SCRIPT, command }] }) });
  assert.equal(JSON.parse(run(slow, '--saved', file).stdout)[0].command, command);
  const plain = repo('saved-plain', { t3: JSON.stringify({ scripts: [{ name: 'Lint', command: 'npm run lint' }] }) });
  assert.equal(JSON.parse(run(plain, '--saved', file).stdout)[0].command, SCRIPT.command);
});

test('the script starts in PowerShell and in a POSIX shell', t => {
  const root = repo('shells');
  run(root);
  fs.writeFileSync(path.join(root, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ ...APP, runtimeExecutable: process.execPath, runtimeArgs: ['-e', 'process.exit(7)'] }] }));
  const shells = [['powershell.exe', '-NoProfile', '-Command'], ['pwsh', '-NoProfile', '-Command'], ['sh', '-c'], ['bash', '-c']];
  const tried = shells.map(([shell, ...args]) => [shell, spawnSync(shell, [...args, SCRIPT.command], { cwd: root, encoding: 'utf8' })]).filter(([, r]) => !r.error);
  assert.ok(tried.length);
  for (const [shell, result] of tried) assert.match(result.stderr, /the app exited with code 7/, shell);
  t.diagnostic(`ran in ${tried.map(([shell]) => shell).join(', ')}`);
});
