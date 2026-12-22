#!/usr/bin/env node
// Files a defect in bstack itself as an issue in the public bstack repo, from whatever repo the agent works in:
//   report-defect.mjs <report.json> [--dry-run]     the file holds {"kind", "command", "answer", "why"}
// A file, not stdin or flags: the guard reads a command line, and a report quotes the commands it stops.
// Kinds are those of `harness_problems` in lane-result.schema.json. Paths, repo names and private names are
// replaced by <x>; with no private name list, or a private name left after that, nothing is sent. The same
// defect again becomes a comment on its open issue, found by the marker on the first line of the body.
// `--dry-run` reads GitHub but writes nothing. Prints the URL; exits 1 with "not filed" and why.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { SCHEMA } from './lane.mjs';
import { UNKNOWN_VERSION, pluginVersionOf } from './transcripts.mjs';

const DEFAULT_REPO = 'bfcarrasco/bstack';
export const KINDS = SCHEMA.properties.harness_problems.items.properties.kind.enum;
const FIELDS = {
  kind: 'Kind',
  command: 'Command',
  answer: 'What bstack answered',
  why: 'Why that is wrong',
};
const FIELD_NAMES = Object.keys(FIELDS);
const LABEL = 'needs-triage';
const GONE = '<x>';
const FIELD_LIMIT = 8000;
const TITLE_LIMIT = 100;

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BSTACK_SCRIPTS = new Set(fs.readdirSync(SCRIPTS_DIR).filter(f => f.endsWith('.mjs')));
const PUBLIC_NAMES = new Set(['bstack', ...DEFAULT_REPO.split('/')]);

const INVISIBLE = /[​-‏⁠﻿­]/g;
const plain = text => text.normalize('NFC').replace(INVISIBLE, '').replace(/\r\n?/g, '\n').trim();

export function parseReport(input) {
  let given;
  try { given = JSON.parse(input.replace(/^﻿/, '')); } catch { given = null; }
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Error(`the report must be a JSON object with ${FIELD_NAMES.join(', ')}`);
  const unknown = Object.keys(given).filter(k => !FIELD_NAMES.includes(k));
  if (unknown.length) throw new Error(`unknown field ${unknown.join(', ')}; the fields are ${FIELD_NAMES.join(', ')}`);
  const missing = FIELD_NAMES.filter(k => typeof given[k] !== 'string' || !plain(given[k]));
  if (missing.length) throw new Error(`missing or empty field: ${missing.join(', ')}`);
  const report = Object.fromEntries(FIELD_NAMES.map(k => [k, plain(given[k])]));
  if (!KINDS.includes(report.kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
  return report;
}

function parseAliases(text, file) {
  if (text === null) return {};
  let aliases;
  try { aliases = JSON.parse(text); } catch { aliases = null; }
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || !Object.values(aliases).every(v => typeof v === 'string')) {
    throw new Error(`${file} is not a JSON object of label to alias`);
  }
  return aliases;
}

export function shareConfig(home = os.homedir()) {
  const dir = path.join(home, '.config', 'bstack');
  const read = name => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return null; } };
  const aliases = parseAliases(read('repo-aliases.json'), path.join(dir, 'repo-aliases.json'));
  const privateNames = (read('private-names.txt') ?? '').split(/\r?\n/).map((line, i) => [line.trim(), i + 1])
    .filter(([line]) => line && !line.startsWith('#'))
    .map(([line, n]) => {
      try { return new RegExp(line, 'gi'); } catch { throw new Error(`private-names.txt line ${n} is not a valid regex`); }
    });
  return { aliases, privateNames };
}

const PATH = /(?:\b[A-Za-z]:)?(?:[\w.$~-]*[\\/])+[\w.$-]*/g;
const VARIABLE = /\$\{?[A-Za-z_]\w*\}?|%[A-Za-z_]\w*%|\$env:\w+|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g;

export const scrubReason = (reason, privateNames) => privateNames
  .reduce((s, re) => s.replace(re, GONE), reason.replace(PATH, GONE).replace(VARIABLE, GONE));

const QUOTED_PATH = /(["'`])(?:file:\/\/|[A-Za-z]:|~|\.{1,2}|\$\{?[\w:]+\}?|%\w+%|<x>)?[\\/](?:(?!\1)[^\n])*\1/g;
const WORD = /(?:<x>|[^\s"'`<>|])+/g;
const SCRIPT_AT_END = /[\\/]([\w-]+\.mjs)(?::\d+)*[^\w]*$/;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const LONG_TOKEN = /[A-Za-z0-9_+=-]{32,}/g;

function withoutPaths(text) {
  const instead = word => {
    const script = SCRIPT_AT_END.exec(word)?.[1];
    return BSTACK_SCRIPTS.has(script) ? script : GONE;
  };
  return text
    .replace(QUOTED_PATH, (quoted, quote) => `${quote}${instead(quoted.slice(1, -1))}${quote}`)
    .replace(WORD, word => (/[\\/]/.test(word) ? instead(word) : word));
}

// A shorter name only counts as a whole word, or a repo called "app" would blank out half the report.
const SUBSTRING_FROM = 6;

function namePattern(name) {
  const body = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).join('[-_.\\s]*');
  return new RegExp(name.length < SUBSTRING_FROM ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body, 'giu');
}

const isName = name => /[\p{L}\p{N}]/u.test(name) && !PUBLIC_NAMES.has(name.toLowerCase());

export function cleaner({ privateNames, repoNames }) {
  const names = [...new Set(repoNames)].filter(isName).sort((a, b) => b.length - a.length).map(namePattern);
  const without = (text, patterns) => patterns.reduce((s, re) => s.replace(re, GONE), text);
  return text => {
    const pathless = withoutPaths(without(text, privateNames)).replace(EMAIL, GONE).replace(LONG_TOKEN, GONE);
    return scrubReason(without(pathless, names), privateNames);
  };
}

function assertNoPrivateName(texts, privateNames) {
  const readings = texts.flatMap(t => [t, t.replace(/\s+/g, ' ')]);
  if (privateNames.some(re => readings.some(t => t.search(re) >= 0))) {
    throw new Error('a name on the private list is still in the text after cleaning; write the report again without it');
  }
}

// Paths, numbers and SHAs differ between two reports of one defect, so the key leaves them out.
const keyText = text => text.toLowerCase()
  .replace(/["'`]/g, '')
  .replace(/\b(?:[0-9a-f]{7,40}|(?=[a-f]*\d)[0-9a-f]{4,})\b/g, '<n>')
  .replace(/\d+(?:\.\d+)*/g, '<n>')
  .replace(/(?:<x>\s*)+/g, '<x> ')
  .replace(/\s+/g, ' ')
  .trim();

const defectKey = ({ command, answer }) => crypto.createHash('sha256').update(`${keyText(command)}\n${keyText(answer)}`).digest('hex').slice(0, 16);

const markerLine = key => `<!-- bstack-defect key=${key} -->`;

const cut = (text, limit) => {
  const chars = [...text];
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : text;
};

// Fenced, so an @name or #12 in a report mentions and links nothing.
function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(m => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

function titleOf({ kind, command, answer }) {
  const script = command.match(/[\w-]+\.mjs\b/g)?.find(name => BSTACK_SCRIPTS.has(name));
  return cut(`${script ?? kind}: ${answer.replace(/\s+/g, ' ')}`, TITLE_LIMIT);
}

function textOf(report, version) {
  const texts = FIELD_NAMES.filter(k => k !== 'kind').map(k => `**${FIELDS[k]}**\n${fenced(cut(report[k], FIELD_LIMIT))}`);
  return [`${FIELDS.kind}: \`${report.kind}\`\nbstack version: \`${version}\``, ...texts].join('\n\n');
}

const tryGit = (cwd, args) => {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }).trim(); } catch { return ''; }
};

const ANTIGRAVITY_STAMP = 'bstack-version';
const tryStamp = plugin => {
  try { return fs.readFileSync(path.join(plugin, ANTIGRAVITY_STAMP), 'utf8').trim(); } catch { return ''; }
};

export const bstackVersion = (scripts = SCRIPTS_DIR) => pluginVersionOf(`${scripts}${path.sep}`)
  || tryStamp(path.dirname(scripts)) || tryGit(scripts, ['rev-parse', '--short=12', 'HEAD']) || UNKNOWN_VERSION;

export function localRepoNames(cwd) {
  const top = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  const remotes = tryGit(cwd, ['config', '--get-regexp', '^remote\\..*\\.url$']).split('\n')
    .flatMap(line => line.trim().replace(/\/?(?:\.git)?\/?$/, '').split(/[\s\\/:]+/).slice(-2));
  return [path.basename(top || cwd), ...remotes].filter(Boolean);
}

export const ghApi = run => (method, apiPath, body) => {
  const args = ['api', '-X', method, apiPath, ...(method === 'GET' ? ['--paginate', '--slurp'] : []), ...(body ? ['--input', '-'] : [])];
  const out = run(args, body ? JSON.stringify(body) : undefined);
  const data = out.trim() ? JSON.parse(out) : null;
  return method === 'GET' ? (data ?? []).flat() : data;
};

const privateRepoNames = api => api('GET', 'user/repos?per_page=100').filter(r => r.private).flatMap(r => r.full_name.split('/'));

const runGh = (args, input) => execFileSync('gh', args, {
  input, encoding: 'utf8', env: { ...process.env, GH_HOST: 'github.com' }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 256 << 20,
});

const ghOrNotFiled = api => (...call) => {
  try { return api(...call); } catch (e) {
    throw new Error(`gh failed: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
  }
};

function withNames(config) {
  if (config.privateNames.length) return config;
  throw new Error('this machine has no private name list with a pattern in it, so the text cannot be checked before it becomes public. Add one: ~/.config/bstack/private-names.txt, one case-insensitive regex per line');
}

export function reportDefect({ input, dryRun = false, cwd = process.cwd(), config = shareConfig(), version = bstackVersion(), api: client = ghApi(runGh) }) {
  const given = parseReport(input);
  const { aliases, privateNames } = withNames(config);
  const api = ghOrNotFiled(client);
  const clean = cleaner({ privateNames, repoNames: [...localRepoNames(cwd), ...Object.keys(aliases), ...privateRepoNames(api)] });
  const report = { kind: given.kind, command: clean(given.command), answer: clean(given.answer), why: clean(given.why) };
  const title = titleOf(report);
  const text = textOf(report, version);
  assertNoPrivateName([title, text, report.command, report.answer, report.why], privateNames);

  const marker = markerLine(defectKey(report));
  const same = api('GET', `repos/${DEFAULT_REPO}/issues?state=all&per_page=100`)
    .filter(i => !i.pull_request && String(i.body ?? '').startsWith(marker))
    .sort((a, b) => a.number - b.number);
  const open = same.find(i => i.state === 'open');
  if (open) {
    const body = `Reported again.\n\n${text}`;
    if (dryRun) return { on: open.number, title: open.title, body };
    return { url: api('POST', `repos/${DEFAULT_REPO}/issues/${open.number}/comments`, { body }).html_url };
  }
  const before = same.length ? [`Reported before in #${same.at(-1).number}, now closed.`] : [];
  const body = [marker, ...before, text].join('\n\n');
  if (dryRun) return { title, body };
  return { url: api('POST', `repos/${DEFAULT_REPO}/issues`, { title, body, labels: [LABEL] }).html_url };
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const [file, ...extra] = argv.filter(a => a !== '--dry-run');
  if (!file || file.startsWith('-') || extra.length) throw new Error('usage: report-defect.mjs <report.json> [--dry-run]');
  const result = reportDefect({ input: fs.readFileSync(file, 'utf8'), dryRun });
  if (!dryRun) return process.stdout.write(`${result.url}\n`);
  process.stderr.write(result.on ? `dry run: a comment on open issue #${result.on}, which keeps its title\n` : 'dry run: a new issue\n');
  return process.stdout.write(`${result.title}\n\n${result.body}\n`);
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) {
    process.stderr.write(`report-defect: not filed: ${e.message}\n`);
    process.exitCode = 1;
  }
}
