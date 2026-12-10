#!/usr/bin/env node
// Places the Antigravity plugin in every Antigravity profile under a home folder: the plain one and each one T3
// Code made. A copy stamped with another bstack version is replaced, a current one is left alone, and nothing
// outside <profile>/config/plugins/bstack is touched.
//   node install-antigravity.mjs [--home <folder>]   default: the user's home folder
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMain } from './lib/is-main.mjs';
import { build, stampOf, version } from './antigravity-plugin.mjs';

const isDir = dir => {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
};

export function profiles(home) {
  const t3 = path.join(home, '.t3', 'userdata', 'providers', 'antigravity');
  const t3Profiles = isDir(t3) ? fs.readdirSync(t3).sort().map(name => path.join(t3, name, 'config')) : [];
  return [path.join(home, '.gemini', 'config'), ...t3Profiles].filter(isDir);
}

export function install(home, current = version()) {
  return profiles(home).map(config => {
    const target = path.join(config, 'plugins', 'bstack');
    const was = stampOf(target);
    if (was === current) return { target, action: 'current' };
    try {
      build(target);
      return { target, action: was ? `replaced ${was}` : 'placed' };
    } catch (e) {
      return { target, action: 'failed', error: e.message };
    }
  });
}

function main(args) {
  const at = args.indexOf('--home');
  if ((at !== -1 && !args[at + 1]) || args.length !== (at === -1 ? 0 : 2)) {
    console.error('usage: install-antigravity.mjs [--home <folder>]');
    return 2;
  }
  const home = path.resolve(at === -1 ? os.homedir() : args[at + 1]);
  const current = version();
  const results = install(home, current);
  if (!results.length) {
    console.log(`no Antigravity profile under ${home}; nothing to install`);
    return 0;
  }
  for (const { target, action, error } of results) {
    console.log(`${target}: ${action === 'current' ? `current (${current})` : action === 'failed' ? `failed: ${error}` : `${action} -> ${current}`}`);
  }
  return results.some(r => r.action === 'failed') ? 1 : 0;
}

if (isMain(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`bstack install-antigravity: ${e.message}`); process.exitCode = 1; }
}
