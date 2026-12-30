#!/usr/bin/env node
// Says how full this session's context is (#948): context-size.mjs prints { tokens, next }, where next is "go on" or
// "hand over". The size is what the newest answer in the session's transcript read and wrote.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMain } from './lib/is-main.mjs';

const HAND_OVER_AT = 150_000;
const COUNTS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];

const parse = line => { try { return JSON.parse(line); } catch { return null; } };
const sizeOf = usage => COUNTS.reduce((sum, name) => sum + (usage[name] ?? 0), 0);

export function contextSize(transcript) {
  const sizes = transcript.split('\n').map(parse)
    .filter(entry => entry?.type === 'assistant' && !entry.isSidechain && entry.message?.usage)
    .map(entry => sizeOf(entry.message.usage)).filter(size => size > 0);
  const tokens = sizes.at(-1);
  return tokens ? { tokens, next: tokens < HAND_OVER_AT ? 'go on' : 'hand over' } : null;
}

function transcriptOf({ CLAUDE_CODE_SESSION_ID: session, CLAUDE_CONFIG_DIR: config = path.join(os.homedir(), '.claude') }) {
  if (!session) return null;
  const projects = path.join(config, 'projects');
  return fs.readdirSync(projects).map(folder => path.join(projects, folder, `${session}.jsonl`)).find(file => fs.existsSync(file)) ?? null;
}

if (isMain(import.meta.url)) {
  const file = transcriptOf(process.env);
  const size = file && contextSize(fs.readFileSync(file, 'utf8'));
  if (size) console.log(JSON.stringify(size));
  else {
    console.error('context-size: no transcript with an answer found for this session');
    process.exitCode = 1;
  }
}
