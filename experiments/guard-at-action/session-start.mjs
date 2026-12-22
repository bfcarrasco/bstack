#!/usr/bin/env node
// SessionStart hook of the experiment: adds the session's gates to CLAUDE_ENV_FILE.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../plugins/bstack/scripts/lib/is-main.mjs';

const posix = p => p.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => (process.env.MSYSTEM || process.platform === 'win32' ? `/${drive.toLowerCase()}` : `${drive}:`));
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const dir = posix(path.dirname(fileURLToPath(import.meta.url)));
export const envLines = `export BSTACK_ACTION_DIR=${quote(dir)} BSTACK_NODE=${quote(posix(process.execPath))}\n. ${quote(`${dir}/session.sh`)}\n`;

if (isMain(import.meta.url)) {
  if (process.env.CLAUDE_ENV_FILE) fs.appendFileSync(process.env.CLAUDE_ENV_FILE, envLines);
  else process.stdout.write(envLines);
}
