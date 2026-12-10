#!/usr/bin/env node
// Builds the Antigravity plugin from the same rules, skills and scripts as the Claude Code plugin,
// plus the Antigravity-only files in antigravity/ (plugin.json, hooks.json, hooks/), and checks a built
// or installed copy against those sources.
//   node antigravity-plugin.mjs build <folder>   writes the plugin there, replacing an earlier build, stamped
//                                                with the bstack version: a digest of the files it holds
//   node antigravity-plugin.mjs check <folder>   exits 1 and names each stale file when it differs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// [folder in the Claude Code plugin, folder in the built plugin]. Left out: the setup skill configures Claude Code
// only, and the builder and installer need the sources, which a built copy does not have.
const PARTS = [['antigravity', ''], ['rules', 'rules'], ['scripts', 'scripts'], ['skills', 'skills']];
const LEFT_OUT = new Set(['skills/setup', 'scripts/antigravity-plugin.mjs', 'scripts/install-antigravity.mjs']);
export const STAMP = 'bstack-version';

const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(e => {
  const child = rel ? `${rel}/${e.name}` : e.name;
  return e.isDirectory() ? walk(dir, child) : [child];
});

export function pluginFiles(source = SOURCE) {
  const files = new Map();
  for (const [from, to] of PARTS) {
    for (const rel of walk(path.join(source, from))) {
      const target = to ? `${to}/${rel}` : rel;
      if ([...LEFT_OUT].some(p => target === p || target.startsWith(`${p}/`))) continue;
      files.set(target, path.join(source, from, rel));
    }
  }
  return files;
}

const emptyDirs = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(e => {
  if (!e.isDirectory()) return [];
  const child = rel ? `${rel}/${e.name}` : e.name;
  return fs.readdirSync(path.join(dir, child)).length ? emptyDirs(dir, child) : [`${child}/`];
});

export function version(source = SOURCE) {
  const hash = crypto.createHash('sha256');
  for (const [rel, from] of [...pluginFiles(source)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(`${rel}\0`).update(fs.readFileSync(from)).update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

export function stampOf(dir) {
  try { return fs.readFileSync(path.join(dir, STAMP), 'utf8').trim(); } catch { return null; }
}

const isBuild = dir => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).name === 'bstack'; } catch { return false; }
};

export function build(out, source = SOURCE) {
  const target = path.resolve(out);
  const inside = path.relative(source, target);
  const outside = inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
  if (!outside) throw new Error(`will not build inside the plugin it builds from: ${target}`);
  if (fs.existsSync(target) && fs.readdirSync(target).length && !isBuild(target)) throw new Error(`${target} is not empty and holds no bstack plugin; not replacing it`);
  const files = pluginFiles(source);
  fs.rmSync(target, { recursive: true, force: true });
  for (const [rel, from] of files) {
    fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
    fs.copyFileSync(from, path.join(target, rel));
  }
  fs.writeFileSync(path.join(target, STAMP), `${version(source)}\n`);
  return { out: target, files: files.size };
}

export function check(dir, source = SOURCE) {
  const target = path.resolve(dir);
  if (!fs.existsSync(target)) return { stale: [`${target} does not exist`] };
  const expected = pluginFiles(source);
  const present = new Set(walk(target));
  const stale = [];
  for (const [rel, from] of expected) {
    if (!present.has(rel)) stale.push(`missing ${rel}`);
    else if (!fs.readFileSync(from).equals(fs.readFileSync(path.join(target, rel)))) stale.push(`differs ${rel}`);
  }
  if (stampOf(target) !== version(source)) stale.push(`${present.has(STAMP) ? 'differs' : 'missing'} ${STAMP}`);
  for (const rel of present) if (!expected.has(rel) && rel !== STAMP) stale.push(`extra ${rel}`);
  for (const rel of emptyDirs(target)) stale.push(`extra ${rel}`);
  return { stale: stale.sort() };
}

function main([command, dir]) {
  if (!['build', 'check'].includes(command) || !dir) {
    console.error('usage: antigravity-plugin.mjs <build|check> <folder>');
    return 2;
  }
  if (command === 'build') {
    const { out, files } = build(dir);
    console.log(`built the Antigravity plugin in ${out}: ${files} files`);
    return 0;
  }
  const { stale } = check(dir);
  if (!stale.length) {
    console.log(`up to date: ${path.resolve(dir)}`);
    return 0;
  }
  console.error(`stale against the sources: ${path.resolve(dir)}\n${stale.map(s => `  ${s}`).join('\n')}\nRebuild it: node antigravity-plugin.mjs build <folder>`);
  return 1;
}

if (isMain(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`bstack antigravity-plugin: ${e.message}`); process.exitCode = 1; }
}
