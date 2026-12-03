// Node gives a module its real path but leaves argv[1] as typed, so a plugin root reached through a
// symlink or junction only matches once both sides are resolved.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const realPath = p => {
  try { return fs.realpathSync(p); } catch { return null; }
};

export function isMain(moduleUrl, started = process.argv[1]) {
  if (!started) return false;
  const real = realPath(started);
  return real !== null && real === realPath(fileURLToPath(moduleUrl));
}
