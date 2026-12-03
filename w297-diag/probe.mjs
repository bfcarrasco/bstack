import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOLDERS = fileURLToPath(new URL('./holders.ps1', import.meta.url));
const holders = file => spawnSync('powershell', ['-NoProfile', '-File', HOLDERS, file], { encoding: 'utf8' }).stdout.trim();
const label = process.argv[2];
let busy = 0;
for (let i = 0; i < 15; i++) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w297-'));
  const bin = path.join(dir, 'cargo.exe');
  let how = 'link';
  try { fs.linkSync(process.execPath, bin); } catch { fs.copyFileSync(process.execPath, bin); how = 'copy'; }
  spawnSync(bin, ['-e', '']);
  const start = Date.now();
  let seen = '';
  for (;;) {
    try { fs.unlinkSync(bin); break; } catch (e) {
      if (!seen) seen = `${e.code} held by [${holders(bin)}]`;
      if (Date.now() - start > 30000) { seen += ' STILL LOCKED AFTER 30s'; break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  if (seen) busy++;
  console.log(`${label} #${i} ${how}: ${seen ? `${seen}, freed after ${Date.now() - start} ms` : 'unlinked at once'}`);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`${label}: ${busy} of 15 busy`);
