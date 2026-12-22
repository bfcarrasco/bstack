#!/usr/bin/env node
// PreToolUse hook of the experiment for Bash: refuses a call in a session whose gates never got into its environment file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envLines } from './session-start.mjs';

const { session_id: session } = JSON.parse(fs.readFileSync(0, 'utf8'));
const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'session-env', String(session));
const files = fs.existsSync(dir) ? fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8')) : [];
if (!files.some(text => text.includes(envLines))) {
  process.stderr.write('bstack gate: this session has no gates for push, merge and gh writes, so nothing would check them. Start a new session.\n');
  process.exit(2);
}
