import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WATCH = fileURLToPath(new URL('./watch.ps1', import.meta.url));
const how = process.argv[2];
for (let i = 0; i < 6; i++) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w297-'));
  const bin = path.join(dir, 'cargo.exe');
  if (how === 'copy') fs.copyFileSync(process.execPath, bin); else fs.linkSync(process.execPath, bin);
  const watcher = spawn('powershell', ['-NoProfile', '-File', WATCH, bin, '10'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let log = '';
  watcher.stdout.on('data', d => { log += d; });
  await new Promise(r => setTimeout(r, 2500));
  const t0 = Date.now();
  spawnSync(bin, ['-e', '']);
  const ran = Date.now() - t0;
  await new Promise(r => watcher.on('exit', r));
  let unlink = 'ok';
  try { fs.unlinkSync(bin); } catch (e) { unlink = e.code; }
  console.log(`${how} #${i}: ran ${ran} ms (watch started 2.5 s before), unlink after watch: ${unlink}\n${log.trimEnd()}`);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20 });
}
