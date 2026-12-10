#!/usr/bin/env node
// Structural checks for the plugin that `claude plugin validate` does not cover: skill and agent
// frontmatter, links and plugin-root references that resolve, no Claude Code-only path in text every agent gets, the plugin's markdown total (reported, not capped),
// shell hooks that also cover PowerShell, PreToolUse guards that block when they fail, and no private name from the private list in this public repo.
//   node tools/check-plugin.mjs [--names file]
// The private list loads as in check-public-text.mjs; without one the name check is skipped.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_NAMES_FILE, namesSource, parsePatterns } from './check-public-text.mjs';
import { isMain } from '../plugins/bstack/scripts/lib/is-main.mjs';

const SKIPPED_DIRS = new Set(['.git', 'node_modules', '.claude']);
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  if (SKIPPED_DIRS.has(e.name)) return [];
  return e.isDirectory() ? walk(p) : [p];
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Rule and skill text every agent's plugin gets; the setup skill stays Claude Code-specific (#399).
const sharedWithEveryAgent = file => /^plugins\/bstack\/(rules|skills)\//.test(file) && !file.startsWith('plugins/bstack/skills/setup/');
const CLAUDE_CODE_ONLY = /\$\{?CLAUDE_[A-Z_]+\}?|\{\{PLUGIN_ROOT\}\}|~[/\\]\.claude\b/g;

// PreToolUse hooks that only ask a judge to restate its report: blocking on their failure would
// refuse every hand-back, so they let a failing call through.
const NOT_GUARDS = new Set(['${CLAUDE_PLUGIN_ROOT}/scripts/verdict.mjs handback']);

function frontmatter(file) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8'));
  if (!m) return null;
  return Object.fromEntries(m[1].split(/\r?\n/).map(l => /^([\w-]+):\s*(.*)$/.exec(l)).filter(Boolean).map(x => [x[1], x[2]]));
}

function privatePatterns({ args, env, defaultFile, fail, log }) {
  const i = args.indexOf('--names');
  try {
    const source = namesSource({ namesFile: i >= 0 ? args[i + 1] : undefined, env, defaultFile });
    const patterns = source ? parsePatterns(source.text) : [];
    if (patterns.length) return patterns;
    log(`private-name check skipped: no list (--names, BSTACK_PRIVATE_NAMES or ${defaultFile})`);
  } catch (e) {
    fail(`private-name list: ${e.code ?? e.message}`);
  }
  return null;
}

export function run({ repo = REPO, args = [], env = process.env, defaultFile = DEFAULT_NAMES_FILE, log = console.log, error = console.error }) {
  const plugin = path.join(repo, 'plugins', 'bstack');
  const errors = [];
  const fail = msg => errors.push(msg);
  const rel = p => path.relative(repo, p).replace(/\\/g, '/');

  // Skills and agents
  for (const dir of fs.readdirSync(path.join(plugin, 'skills'))) {
    const file = path.join(plugin, 'skills', dir, 'SKILL.md');
    const fm = fs.existsSync(file) ? frontmatter(file) : null;
    if (!fm) { fail(`${rel(file)}: missing or without frontmatter`); continue; }
    if (fm.name !== dir) fail(`${rel(file)}: name "${fm.name}" must equal the directory "${dir}"`);
    if (!fm.description || fm.description.length < 40) fail(`${rel(file)}: description missing or too short to route on`);
    if (fm.description && fm.description.length > 400) fail(`${rel(file)}: description over 400 characters; it is always in context`);
  }
  for (const name of fs.readdirSync(path.join(plugin, 'agents'))) {
    const file = path.join(plugin, 'agents', name);
    const fm = frontmatter(file);
    if (!fm?.name || !fm?.description) fail(`${rel(file)}: needs name and description frontmatter`);
    if (fm?.name && `${fm.name}.md` !== name) fail(`${rel(file)}: name "${fm.name}" must match the file name`);
  }

  const md = walk(plugin).filter(f => f.endsWith('.md'));
  const total = md.reduce((sum, f) => sum + fs.statSync(f).size, 0);

  // Links and plugin-root references
  for (const f of md) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/\]\(([^)#\s]+)(#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(m[1])) continue;
      if (!fs.existsSync(path.resolve(path.dirname(f), m[1]))) fail(`${rel(f)}: broken link ${m[1]}`);
    }
    for (const m of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) {
      if (!fs.existsSync(path.join(plugin, m[1]))) fail(`${rel(f)}: references missing plugin file ${m[1]}`);
    }
    for (const m of text.matchAll(/<bstack scripts>\/([\w./-]+)/g)) {
      if (!fs.existsSync(path.join(plugin, 'scripts', m[1]))) fail(`${rel(f)}: references missing bstack script ${m[1]}`);
    }
    if (sharedWithEveryAgent(rel(f))) {
      for (const m of text.matchAll(CLAUDE_CODE_ONLY)) fail(`${rel(f)}: "${m[0]}" is a Claude Code-only path or variable; write <bstack scripts>/<script> instead`);
    }
  }

  // Hooks: every referenced script exists, and shell guards cover PowerShell
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks', 'hooks.json'), 'utf8')).hooks;
  for (const [event, groups] of Object.entries(hooks)) {
    for (const g of groups) {
      if (event === 'PreToolUse' && /\bBash\b/.test(g.matcher ?? '') && !/PowerShell/.test(g.matcher)) fail(`hooks.json: PreToolUse matcher "${g.matcher}" must also match PowerShell (Windows routes shell commands there)`);
      for (const h of g.hooks) {
        for (const a of h.args ?? []) {
          const m = /^\$\{CLAUDE_PLUGIN_ROOT\}\/(.+)$/.exec(a);
          if (m && !fs.existsSync(path.join(plugin, m[1]))) fail(`hooks.json: ${event} references missing ${m[1]}`);
        }
        if (event === 'PreToolUse' && !NOT_GUARDS.has((h.args ?? []).join(' ')) && h.onFailure !== 'block') fail(`hooks.json: PreToolUse guard must set "onFailure": "block" so a crash does not let actions through`);
      }
    }
  }

  // Public repo: no name from the private list
  const patterns = privatePatterns({ args, env, defaultFile, fail, log });
  for (const f of patterns ? walk(repo) : []) {
    if (/\.(png|jpe?g|gif|webp|ico)$/i.test(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    patterns.forEach((re, index) => { if (re.test(text)) fail(`${rel(f)}: matches private-name pattern ${index}. Keep it in the private layer.`); });
  }

  if (errors.length) {
    error(errors.map(e => `x ${e}`).join('\n'));
    return 1;
  }
  log(`ok: ${md.length} markdown files, ${total} bytes`);
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = run({ args: process.argv.slice(2) });
}
