import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LANE_ENV = fileURLToPath(new URL('../lane-env.mjs', import.meta.url));

export function startPrune(node = process.execPath) {
  const child = spawn(node, [LANE_ENV, '--prune'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}
