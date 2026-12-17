#!/usr/bin/env node
// Creates or updates the lean Claude profile build threads start from (#601): bstack, what a repo itself declares, and
// nothing personal. It only writes in <normal config dir>-lean, then reads back what a session there starts with.
// Usage: node lean-profile.mjs <normal config dir>
// Exits 1 when the profile cannot be made or still carries something personal, which it names and never deletes. Settings
// beside its own, such as hooks or permission rules, may be there on purpose: it names them and exits 0.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMain } from './lib/is-main.mjs';
import { isLean, leanOf } from './lib/lean.mjs';

const USAGE = 'usage: lean-profile.mjs <normal config dir>';
const PLUGIN = 'bstack@bstack';
const SOURCE = 'bfcarrasco/bstack';
const PERSONAL = ['CLAUDE.md', 'rules', 'skills', 'agents', 'commands', 'output-styles'];
const PROBE_ARGS = ['-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--no-session-persistence'];

const SETTINGS = {
  attribution: { commit: '', pr: '', sessionUrl: false },
  enabledPlugins: { [PLUGIN]: true },
  disableClaudeAiConnectors: true,
  disableArtifact: true,
  syncClaudeAiSkills: false,
  syncClaudeAiPlugins: false,
  disableBundledSkills: true,
  autoMemoryEnabled: false,
};
const MARKETPLACES = { bstack: { source: { source: 'github', repo: SOURCE }, autoUpdate: true } };

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { throw new Error(`${file} is not readable JSON, so it was left alone: ${e.message}`); }
}

function ownDir(normal) {
  if (!fs.existsSync(normal) || !fs.statSync(normal).isDirectory()) throw new Error(`${normal} is not a config dir`);
  if (isLean(normal)) throw new Error(`${normal} is a lean profile; name the normal one`);
  const lean = leanOf(normal);
  fs.mkdirSync(lean, { recursive: true });
  for (const name of ['', 'settings.json', 'plugins']) {
    const file = path.join(lean, name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${file} is a link, so writing there would change another profile; remove the link`);
  }
  return lean;
}

function writeSettings(lean) {
  const file = path.join(lean, 'settings.json');
  const before = readJson(file);
  const after = { ...before, ...SETTINGS, extraKnownMarketplaces: MARKETPLACES };
  const added = Object.keys(before).filter(key => !(key in SETTINGS) && key !== 'extraKnownMarketplaces');
  const wrote = !isDeepStrictEqual(before, after);
  if (wrote) fs.writeFileSync(file, `${JSON.stringify(after, null, 2)}\n`);
  return { wrote, added };
}

function installPlugin(lean, claude) {
  if (readJson(path.join(lean, 'plugins', 'installed_plugins.json')).plugins?.[PLUGIN]?.length) return false;
  for (const args of [['plugin', 'marketplace', 'add', SOURCE], ['plugin', 'install', PLUGIN]]) {
    const r = claude(args, lean);
    if (r.status !== 0) throw new Error(`claude ${args.join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`);
  }
  return true;
}

export function startOf(streamJson) {
  const init = streamJson.split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(e => e?.type === 'system' && e.subtype === 'init');
  if (!init) throw new Error('a session on the lean profile did not start');
  return {
    plugins: init.plugins.filter(p => !p.source.endsWith('@builtin')).map(p => p.source),
    connectors: init.mcp_servers.map(s => s.name),
    skills: init.skills.filter(name => !name.startsWith('bstack:')),
    hasJudge: init.agents.includes('bstack:judge'),
  };
}

function personalIn(lean, start) {
  return [
    ...PERSONAL.filter(name => fs.existsSync(path.join(lean, name))).map(name => path.join(lean, name)),
    ...start.plugins.filter(p => p !== PLUGIN).map(p => `plugin ${p}`),
    ...start.connectors.map(c => `connector ${c}`),
  ];
}

const signedIn = ({ stdout }) => { try { return JSON.parse(stdout).loggedIn === true; } catch { return false; } };

// Windows holds the folder for a while after the session in it ended; a leftover temp folder is no reason to lose the result.
function removeTemp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { return; }
}

function probe(lean, claude) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-lean-'));
  try { return startOf(claude(PROBE_ARGS, lean, { cwd, input: 'Reply with OK only.' }).stdout ?? ''); } finally { removeTemp(cwd); }
}

const realClaude = (args, configDir, options = {}) => spawnSync('claude', args, {
  encoding: 'utf8', timeout: 180000, ...options, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
});

export function setUp(normalDir, claude = realClaude) {
  const lean = ownDir(path.resolve(normalDir));
  const { wrote, added } = writeSettings(lean);
  const installed = installPlugin(lean, claude);
  const start = probe(lean, claude);
  if (!start.hasJudge) throw new Error(`a session on ${lean} starts without bstack`);
  return { lean, changed: wrote || installed, added, start, personal: personalIn(lean, start), signedIn: signedIn(claude(['auth', 'status'], lean)) };
}

export function report({ lean, changed, added, start, personal, signedIn: ready }) {
  const list = names => names.join(', ') || 'none';
  return [
    `${lean}: ${changed ? 'updated' : 'unchanged'}`,
    `  a session there starts with plugins ${list(start.plugins)}; connectors ${list(start.connectors)}; skills beside bstack's ${list(start.skills)}`,
    ...(added.length ? [`  settings beside bstack's, kept: ${list(added)}; remove what is personal`] : []),
    ...personal.map(item => `  personal, remove it: ${item}`),
    ...(ready ? ['  signed in'] : [
      '  not signed in; the owner runs one of these:',
      `    sh: CLAUDE_CONFIG_DIR="${lean}" claude auth login`,
      `    PowerShell: $env:CLAUDE_CONFIG_DIR = "${lean}"; claude auth login; Remove-Item Env:CLAUDE_CONFIG_DIR`,
    ]),
  ].join('\n');
}

if (isMain(import.meta.url)) {
  const [dir, ...rest] = process.argv.slice(2);
  if (!dir || dir.startsWith('-') || rest.length) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    const state = setUp(dir);
    process.stdout.write(`${report(state)}\n`);
    if (state.personal.length) process.exitCode = 1;
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}
