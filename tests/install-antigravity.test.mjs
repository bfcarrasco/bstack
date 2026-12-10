// #402: the installer places the Antigravity plugin in every Antigravity profile of a home folder, replaces a
// copy stamped with another version, leaves a current one and everything else in a profile alone.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = fileURLToPath(new URL('../plugins/bstack', import.meta.url));
const INSTALLER = path.join(PLUGIN, 'scripts', 'install-antigravity.mjs');
const BUILDER = path.join(PLUGIN, 'scripts', 'antigravity-plugin.mjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack install antigravity-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const install = home => run(INSTALLER, ['--home', home]);

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const snapshot = dir => {
  const out = {};
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = path.join(rel, e.name);
      if (e.isDirectory()) { out[`${child}/`] = ''; walk(child); }
      else out[child] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, child))).digest('hex');
    }
  };
  walk('');
  return out;
};
const withoutPlugin = snap => Object.fromEntries(Object.entries(snap).filter(([k]) => !k.startsWith(path.join('plugins', 'bstack'))));

function homeWithProfiles(name) {
  const home = path.join(temp, name);
  const t3 = path.join(home, '.t3', 'userdata', 'providers', 'antigravity');
  const configs = [path.join(home, '.gemini', 'config'), path.join(t3, 'aaa', 'config'), path.join(t3, 'bbb', 'config')];
  for (const config of configs) {
    write(path.join(config, 'config.json'), '{"keep":true}\n');
    write(path.join(config, 'skills', 'own', 'SKILL.md'), '# own skill\n');
    write(path.join(config, 'plugins', 'other', 'plugin.json'), '{"name":"other"}\n');
    fs.mkdirSync(path.join(config, 'empty'), { recursive: true });
  }
  write(path.join(t3, 'aaa', 'mcp_config.json'), '{}\n');
  write(path.join(t3, 'not-a-profile.json'), '{}\n');
  return { home, configs };
}

const pluginIn = config => path.join(config, 'plugins', 'bstack');

test('#402: places the plugin in the plain profile and both T3 profiles, and leaves the rest of each config byte-identical', () => {
  const { home, configs } = homeWithProfiles('three');
  const before = configs.map(snapshot);
  const res = install(home);
  assert.equal(res.status, 0, res.stderr);
  for (const [i, config] of configs.entries()) {
    assert.match(res.stdout, new RegExp(`${pluginIn(config).replace(/[\\.]/g, '\\$&')}: placed`));
    const check = run(BUILDER, ['check', pluginIn(config)]);
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(withoutPlugin(snapshot(config)), before[i]);
  }
  assert.equal(res.stdout.trim().split('\n').length, 3);
});

test('#402: a second run changes nothing; a stale stamp gets that copy replaced and only that one', () => {
  const { home, configs } = homeWithProfiles('again');
  assert.equal(install(home).status, 0);
  const first = configs.map(snapshot);

  const second = install(home);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.match(/: current \(/g)?.length, 3, second.stdout);
  assert.deepEqual(configs.map(snapshot), first);

  const stale = pluginIn(configs[1]);
  fs.writeFileSync(path.join(stale, 'bstack-version'), '0000000000000000\n');
  fs.writeFileSync(path.join(stale, 'skills', 'leftover.md'), 'old\n');
  const third = install(home);
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stdout, /: replaced 0000000000000000 -> [0-9a-f]{16}/);
  assert.equal(third.stdout.match(/: current \(/g)?.length, 2, third.stdout);
  assert.ok(!fs.existsSync(path.join(stale, 'skills', 'leftover.md')));
  assert.deepEqual(configs.map(snapshot), first);
});

test('#402: with no Antigravity profile it exits 0 and says so', () => {
  const home = path.join(temp, 'empty');
  fs.mkdirSync(path.join(home, '.t3', 'userdata', 'providers', 'antigravity'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const res = install(home);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /no Antigravity profile under .*; nothing to install/);
  assert.deepEqual(snapshot(home), { [`.gemini${path.sep}`]: '', [`.t3${path.sep}`]: '', [path.join('.t3', 'userdata') + path.sep]: '', [path.join('.t3', 'userdata', 'providers') + path.sep]: '', [path.join('.t3', 'userdata', 'providers', 'antigravity') + path.sep]: '' });
});

test('#402: a plugins/bstack folder holding something else is not replaced; the other profiles still get the plugin and the run exits 1', () => {
  const { home, configs } = homeWithProfiles('foreign');
  write(path.join(pluginIn(configs[0]), 'notes.txt'), 'keep\n');
  const res = install(home);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /failed: .*not empty and holds no bstack plugin/);
  assert.equal(fs.readFileSync(path.join(pluginIn(configs[0]), 'notes.txt'), 'utf8'), 'keep\n');
  for (const config of configs.slice(1)) assert.equal(run(BUILDER, ['check', pluginIn(config)]).status, 0);
});
