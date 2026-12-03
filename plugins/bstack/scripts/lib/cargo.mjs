import path from 'node:path';

const VALUED_GLOBALS = new Set(['--color', '--config', '--manifest-path', '--explain', '-Z', '-C']);

export const isCargo = program => /^cargo(\.exe)?$/i.test(path.basename(String(program ?? '').replace(/\\/g, '/')));

export function cargoSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUED_GLOBALS.has(a)) i++;
    else if (!a.startsWith('-') && !a.startsWith('+')) return a;
  }
  return undefined;
}

export const holdsNoLock = subcommand => /^(run|r)$/.test(subcommand ?? '');

export const buildsNothing = subcommand => /^(fmt|machete|metadata|tree|fetch|update|audit|deny)$/.test(subcommand ?? '');

// Cargo's own options end at `--`; what follows goes to the test binary or the app.
export function optionValues(args, name) {
  const values = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === name) values.push(args[++i]);
    else if (args[i].startsWith(`${name}=`)) values.push(args[i].slice(name.length + 1));
    else if (/^-\w$/.test(name) && args[i].length > name.length && args[i].startsWith(name)) values.push(args[i].slice(name.length));
  }
  return values.filter(v => v !== undefined);
}

const TOML_STRING = String.raw`"((?:[^"\\]|\\.)*)"|'([^']*)'`;
const TABLE = /^\[\s*([^\]]*?)\s*\]\s*(?:#.*)?$/;
const KEY_VALUE = new RegExp(String.raw`^([\w."' -]+?)\s*=\s*(?:${TOML_STRING})\s*(?:#.*)?$`);
const INLINE_BUILD = new RegExp(String.raw`^build\s*=\s*\{(?:.*,)?\s*target-dir\s*=\s*(?:${TOML_STRING})`);
const bareKey = key => key.replace(/["'\s]/g, '');

function tomlString(basic, literal) {
  if (literal !== undefined) return literal;
  try { return JSON.parse(`"${basic}"`); } catch { return basic; }
}

// build.target-dir as a cargo config file or a --config KEY=VALUE writes it: a [build] table, a dotted key or an inline table.
export function configTargetDir(text) {
  let table = '';
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const header = TABLE.exec(line);
    if (header) { table = bareKey(header[1]); continue; }
    const inline = table === '' && INLINE_BUILD.exec(line);
    if (inline) return tomlString(inline[1], inline[2]);
    const pair = KEY_VALUE.exec(line);
    if (pair && `${table ? `${table}.` : ''}${bareKey(pair[1])}` === 'build.target-dir') return tomlString(pair[2], pair[3]);
  }
  return undefined;
}

// The last --config build.target-dir=... before `--` wins, as cargo merges --config left to right.
export const configArgTargetDir = args => optionValues(args, '--config').map(configTargetDir).filter(Boolean).at(-1);

const CONFIG_NAMES = ['config', 'config.toml'];

// The build.target-dir of the nearest .cargo config from `start` up, then of CARGO_HOME, and the dir it is
// relative to (the parent of the folder holding the file). Cargo reads `config` over `config.toml`.
export function configFileTargetDir(start, { resolve, readFile, cargoHome }) {
  const folders = [];
  for (let dir = start; ; ) {
    folders.push(resolve(dir, '.cargo'));
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  if (cargoHome) folders.push(cargoHome);
  for (const folder of folders) {
    const text = CONFIG_NAMES.map(name => readFile(resolve(folder, name))).find(t => t !== null && t !== undefined);
    const dir = configTargetDir(text);
    if (dir) return { dir, base: resolve(folder, '..') };
  }
  return null;
}
