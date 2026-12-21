// Reads Claude Code transcripts (`projects/**/*.jsonl` under each config dir, subagents included)
// and the report CLI options the transcript reports share. Read-only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { leanOf, normalOf } from './lib/lean.mjs';

const DAY = 86400000;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? walk(p) : e.name.endsWith('.jsonl') ? [p] : [];
});

export const dayRange = ({ since, until }) => ({
  from: Date.parse(`${since}T00:00:00Z`),
  to: Date.parse(`${until}T00:00:00Z`) + DAY,
});

export const transcriptFiles = (configDirs, from) => configDirs.map(d => path.join(d, 'projects'))
  .filter(d => fs.existsSync(d)).flatMap(walk)
  .filter(f => fs.statSync(f).mtimeMs >= from);

export const agentTypeOf = file => {
  try { return JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')).agentType ?? null; } catch { return null; }
};

const PLUGIN_VERSION = /plugins[\\/]+cache[\\/]+bstack[\\/]+bstack[\\/]+([0-9a-f]{12})[\\/]/;
export const UNKNOWN_VERSION = 'unknown';
export const pluginVersionOf = line => PLUGIN_VERSION.exec(line)?.[1] ?? null;

// Reports from several machines must sort alike; localeCompare in da-DK puts "aa" after "z".
export const byCodePoint = (a, b) => (a > b) - (a < b);

export const parentTranscript = file => {
  const dir = path.dirname(file);
  return path.basename(dir) === 'subagents' ? `${path.dirname(dir)}.jsonl` : null;
};

export async function firstVersion(file) {
  if (!file || !fs.existsSync(file)) return null;
  for await (const { line } of transcriptLines(file)) {
    const v = pluginVersionOf(line);
    if (v) return v;
  }
  return null;
}

export const isHandback = block => block?.type === 'tool_use' && block.name === 'SubagentHandback';
const contentOf = entry => (Array.isArray(entry?.message?.content) ? entry.message.content : []);
export const writtenOf = block => (block?.type === 'text' ? block.text : isHandback(block) ? block.input?.message : null);

// Everything an agent wrote or handed back in its transcript, newest first. A run that ends with the
// SubagentHandback call has its report only in that call.
export const reportTexts = entries => entries.filter(e => e.type === 'assistant').flatMap(contentOf)
  .map(writtenOf).filter(Boolean).reverse();

export async function* transcriptLines(file) {
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    try { yield { line, o: JSON.parse(line) }; } catch { continue; }
  }
}

// Lanes write their transcripts in the lean profile, so a report on one profile of an account reads both.
function ownConfigDirs() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return [dir, ...[normalOf(dir), leanOf(dir)].filter(other => other !== dir && fs.existsSync(other))];
}

export function options(argv, flags = []) {
  const args = [...argv];
  const take = name => {
    const i = args.indexOf(name);
    return i < 0 ? null : args.splice(i, 2)[1];
  };
  const day = (name, fallback) => {
    const v = take(name) ?? fallback;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v ?? '')) throw new Error(`${name} needs a date like 2026-12-22`);
    return v;
  };
  const since = day('--since', isoDay(Date.now() - 6 * DAY));
  const until = day('--until', isoDay(Date.now()));
  const set = Object.fromEntries(flags.map(f => {
    const i = args.indexOf(f);
    if (i >= 0) args.splice(i, 1);
    return [f.replace(/^--/, ''), i >= 0];
  }));
  const unknown = args.find(a => a.startsWith('--'));
  if (unknown) throw new Error(`unknown option ${unknown}`);
  const configDirs = args.length ? args : ownConfigDirs();
  return { since, until, configDirs, ...set };
}
