#!/usr/bin/env node
// Gives a repo with a web UI its preview: the launcher, and a t3.json whose script starts it in each new T3 Code worktree.
//   t3-preview.mjs [repo]            writes .claude/preview.mjs and t3.json; needs .claude/launch.json
//   t3-preview.mjs --saved <file>    <file> holds the scripts saved in a T3 project, as a JSON list. Prints the list to
//                                    save, with the command of this repo's t3.json, or "unchanged"
// Other scripts and keys stay. Exits 1, with nothing written, when a file that is there is not valid.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../scripts/lib/is-main.mjs';
import { cargoRunAt, isCargo, parseJson, readConfig } from './preview.mjs';

const LAUNCHER = fileURLToPath(new URL('./preview.mjs', import.meta.url));
const FLAGS = { runOnWorktreeCreate: true, stopOnSettle: true, async: true };
const SCRIPT = { name: 'Preview', command: 'node .claude/preview.mjs start', icon: 'play', ...FLAGS };
const SCHEMA_URL = 'https://t3.codes/schema/t3.json';
const EXAMPLE = JSON.stringify({
  version: '0.0.1',
  configurations: [{
    name: 'app', runtimeExecutable: 'python', runtimeArgs: ['-m', 'uvicorn', 'app.main:app', '--port', '8765'], port: 8765, env: { DATA_DIR: '.preview/data' },
  }],
});

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isPreview = ({ command }) => command === SCRIPT.command || String(command).startsWith(`${SCRIPT.command} `);
const isScripts = value => Array.isArray(value) && value.every(isObject);

function mergeScripts(scripts, entry = SCRIPT) {
  const at = scripts.findIndex(isPreview);
  const merged = at < 0 ? [...scripts, entry] : scripts.map((s, i) => (i === at ? { ...s, ...FLAGS } : s));
  const first = merged.find(s => s.runOnWorktreeCreate);
  return {
    scripts: merged,
    changed: JSON.stringify(merged) !== JSON.stringify(scripts),
    blockedBy: isPreview(first) ? null : first.name,
  };
}

function freeId(scripts) {
  const taken = new Set(scripts.map(s => s.id));
  for (let n = 1; ; n++) {
    const id = n === 1 ? 'preview' : `preview-${n}`;
    if (!taken.has(id)) return id;
  }
}

function readT3File(file) {
  if (!fs.existsSync(file)) return { file, text: '', value: { $schema: SCHEMA_URL } };
  const text = fs.readFileSync(file, 'utf8');
  let value;
  try { value = parseJson(text); } catch (e) { throw new Error(`t3.json is not valid JSON and was left alone: ${e.message}`); }
  if (!isObject(value) || !isScripts(value.scripts ?? [])) throw new Error('t3.json was left alone: it must be an object, and its "scripts" a list of objects');
  return { file, text, value };
}

function writeLike({ file, text }, value) {
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
  const json = `${JSON.stringify(value, null, indent)}\n`;
  fs.writeFileSync(file, text.includes('\r\n') ? json.replaceAll('\n', '\r\n') : json);
}

const lf = text => text.replaceAll('\r\n', '\n');

function placeLauncher(root) {
  const target = path.join(root, '.claude', 'preview.mjs');
  const source = fs.readFileSync(LAUNCHER, 'utf8');
  const was = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
  if (was !== null && lf(was) === lf(source)) return 'unchanged';
  fs.writeFileSync(target, source);
  return was === null ? 'added' : 'updated';
}

const blocked = name => `warning: T3 Code runs only the first script marked "runOnWorktreeCreate", and that is "${name}". The preview starts by itself only when that mark is gone. If the app needs what that script does, such as installing packages, make it part of the command in .claude/launch.json first`;

function setUp(root) {
  const config = readConfig(root);
  if (!config) return [`no .claude/launch.json, so no preview and no t3.json. A repo with a web UI needs one that starts the app on fixture data, for example: ${EXAMPLE}`];
  if (isCargo(config.command) && cargoRunAt(config.command) < 0) return ['a cargo command other than `cargo run`: the preview can only build and copy what `cargo run` starts, so no t3.json was written'];
  const t3 = readT3File(path.join(root, 't3.json'));
  const { scripts, changed, blockedBy } = mergeScripts(t3.value.scripts ?? []);
  const lines = [`.claude/preview.mjs: ${placeLauncher(root)}`];
  if (changed) writeLike(t3, { ...t3.value, scripts });
  lines.push(`t3.json: ${!changed ? 'unchanged' : t3.text ? 'script merged in' : 'added'}`);
  if (blockedBy) lines.push(blocked(blockedBy));
  const files = ['.claude/launch.json', '.claude/preview.mjs', 't3.json'];
  const ignored = spawnSync('git', ['-C', root, 'check-ignore', ...files], { encoding: 'utf8' }).stdout.trim().split(/\r?\n/).filter(Boolean);
  if (ignored.length) lines.push(`warning: git ignores ${ignored.join(', ')}. A new worktree only gets committed files: add them with git add -f`);
  return lines;
}

function gitTop(dir) {
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return top.status === 0 ? path.resolve(top.stdout.trim()) : null;
}

function repoRoot(dir) {
  const root = gitTop(dir);
  if (!root) throw new Error(`${dir} is not in a git repo`);
  return root;
}

function repoCommand(dir) {
  const root = gitTop(dir);
  const scripts = root ? readT3File(path.join(root, 't3.json')).value.scripts ?? [] : [];
  return scripts.find(isPreview)?.command ?? SCRIPT.command;
}

function printSaved(file) {
  const saved = parseJson(fs.readFileSync(file, 'utf8'));
  if (!isScripts(saved)) throw new Error(`${file} must hold the project's "scripts" list`);
  const entry = { id: freeId(saved), ...SCRIPT, command: repoCommand(process.cwd()) };
  const { scripts, changed, blockedBy } = mergeScripts(saved, entry);
  if (blockedBy) console.error(blocked(blockedBy));
  console.log(changed ? JSON.stringify(scripts, null, 2) : 'unchanged');
}

function main(args) {
  if (args[0] === '--saved' && args.length === 2) {
    printSaved(args[1]);
    return 0;
  }
  if (args.length > 1 || args[0]?.startsWith('-')) {
    console.error('usage: t3-preview.mjs [repo] | --saved <file>');
    return 2;
  }
  for (const line of setUp(repoRoot(args[0] ?? process.cwd()))) console.log(line);
  return 0;
}

if (isMain(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`t3-preview: ${e.message}`); process.exitCode = 1; }
}
