// Worktree folders Windows keeps after git forgot the worktree (#585): a process that stands in a folder keeps it from being
// deleted, and the session that removes its own worktree stands in it. Land records each such folder and removes it at a later
// run, once it holds no file; a folder that holds one stays.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LEFTOVER_DIR = path.join(os.homedir(), '.claude', 'bstack', 'leftover-folders');

const entryName = folder => `${createHash('sha256').update(path.resolve(folder)).digest('hex').slice(0, 16)}.txt`;
const children = dir => fs.readdirSync(dir, { withFileTypes: true });
const holdsNoFile = dir => children(dir).every(child => child.isDirectory() && holdsNoFile(path.join(dir, child.name)));

function removeEmpty(dir) {
  for (const child of children(dir)) if (child.isDirectory()) removeEmpty(path.join(dir, child.name));
  fs.rmdirSync(dir);
}

export function leftoverFolders(dir = LEFTOVER_DIR) {
  return {
    add(folder) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, entryName(folder)), path.resolve(folder), 'utf8');
    },
    sweep() {
      let names;
      try { names = fs.readdirSync(dir); } catch { return []; }
      return names.flatMap(name => {
        const entry = path.join(dir, name);
        try {
          const folder = fs.readFileSync(entry, 'utf8');
          if (fs.existsSync(folder)) {
            if (!holdsNoFile(folder)) return [];
            removeEmpty(folder);
          }
          fs.rmSync(entry, { force: true });
          return [folder];
        } catch { return []; }
      });
    },
  };
}
