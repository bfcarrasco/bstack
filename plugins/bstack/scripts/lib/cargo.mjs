import path from 'node:path';

const VALUED_GLOBALS = new Set(['--color', '--config', '--manifest-path', '--explain', '-Z', '-C']);

export const isCargo = program => /^cargo(\.exe)?$/i.test(path.basename(String(program ?? '').replace(/\\/g, '/')));

function subcommandIndex(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUED_GLOBALS.has(a)) i++;
    else if (!a.startsWith('-') && !a.startsWith('+')) return i;
  }
  return args.length;
}

export const cargoSubcommand = args => args[subcommandIndex(args)];

export const runsApp = subcommand => /^(run|r)$/.test(subcommand ?? '');

export const buildsNothing = subcommand => /^(fmt|machete|metadata|tree|fetch|update|audit|deny)$/.test(subcommand ?? '');

const OPTION = /^-(?!-?$)/;
const VALUED_RUN_OPTION = /^(-[qvr]*[CFZjmp]|--(bin|color|config|example|features|jobs|lockfile-path|manifest-path|message-format|package|profile|target|target-dir))$/;

// external: `cargo run` gives its first word that is no option, and all that follows, to the app (cargo run --help: [OPTIONS] [ARGS]...).
function withoutAppArgs(args) {
  let end = subcommandIndex(args) + 1;
  if (!runsApp(args[end - 1])) return args;
  while (OPTION.test(args[end] ?? '')) end += VALUED_RUN_OPTION.test(args[end]) && !OPTION.test(args[end + 1] ?? '-x') ? 2 : 1;
  return args.slice(0, end);
}

// Cargo's own options end at `--`; what follows goes to the test binary or the app.
export function optionValues(allArgs, name) {
  const args = withoutAppArgs(allArgs);
  const values = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === name) values.push(args[++i]);
    else if (args[i].startsWith(`${name}=`)) values.push(args[i].slice(name.length + 1));
    else if (/^-\w$/.test(name) && args[i].length > name.length && args[i].startsWith(name)) values.push(args[i].slice(name.length));
  }
  return values.filter(v => v !== undefined);
}

// external: cargo ignores every --config before the subcommand when one follows it (cargo 1.100), so those are repeated after it.
export function withConfig(args, setting) {
  const at = subcommandIndex(args) + 1;
  const before = optionValues(args.slice(0, at), '--config');
  return [...args.slice(0, at), ...[...before, setting].flatMap(value => ['--config', value]), ...args.slice(at)];
}

const runnerVariable = triple => `CARGO_TARGET_${triple.toUpperCase().replace(/[-.]/g, '_')}_RUNNER`;

// Where a runner is set that cargo would use instead of a cfg(...) one, or undefined. `config` is cargo's merged config.
export function ownRunner(args, env, config, hostTriple) {
  const targets = config.target ?? {};
  const set = Object.keys(targets).some(key => !key.startsWith('cfg(') && targets[key].runner) || Object.keys(env).some(key => /^CARGO_TARGET_.+_RUNNER$/.test(key));
  if (!set) return undefined;
  const given = optionValues(args, '--target');
  const triples = given.length ? given : [env.CARGO_BUILD_TARGET || config.build?.target || 'host-tuple'].flat();
  for (const triple of triples.map(given => (given === 'host-tuple' ? hostTriple() : given)).filter(Boolean)) {
    if (targets[triple]?.runner) return `target.${triple}.runner`;
    if (env[runnerVariable(triple)]) return runnerVariable(triple);
  }
  return undefined;
}

export const cfgRunners = config => Object.entries(config.target ?? {}).filter(([key, value]) => key.startsWith('cfg(') && value.runner).map(([key]) => `target.${key}.runner`);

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
