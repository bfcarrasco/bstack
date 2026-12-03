import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOLDERS = fileURLToPath(new URL('./holders.ps1', import.meta.url));
const WRAPPER = fileURLToPath(new URL('../plugins/bstack/scripts/cargo-lock.mjs', import.meta.url));
const holders = file => spawnSync('powershell', ['-NoProfile', '-File', HOLDERS, file], { encoding: 'utf8' }).stdout.trim();
const runningFrom = file => spawnSync('powershell', ['-NoProfile', '-Command',
  `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${file}' } | ForEach-Object { "$($_.ProcessId) parent $($_.ParentProcessId): $($_.CommandLine)" }`], { encoding: 'utf8' }).stdout.trim();
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function fakeCargo(dir) {
  const bin = path.join(dir, 'cargo.exe');
  try { fs.linkSync(process.execPath, bin); return [bin, 'link']; } catch { fs.copyFileSync(process.execPath, bin); return [bin, 'copy']; }
}

function unlinkReport(bin) {
  const start = Date.now();
  let seen = '';
  for (;;) {
    try { fs.unlinkSync(bin); break; } catch (e) {
      if (!seen) seen = `${e.code} held by [${holders(bin)}] running from it: [${runningFrom(bin)}]`;
      if (Date.now() - start > 40000) { seen += ' STILL LOCKED AFTER 40s'; break; }
      sleepMs(100);
    }
  }
  return seen ? `${seen}, freed after ${Date.now() - start} ms` : 'unlinked at once';
}

const modes = {
  async running(dir) {
    const [bin, how] = fakeCargo(dir);
    const child = spawn(bin, ['-e', 'setTimeout(() => {}, 3000)']);
    await new Promise(r => setTimeout(r, 500));
    const r = unlinkReport(bin);
    await new Promise(r => child.on('exit', r));
    return `${how}: ${r}`;
  },
  async killed(dir) {
    const [bin, how] = fakeCargo(dir);
    const app = fs.mkdtempSync(path.join(dir, 'app-'));
    fs.writeFileSync(path.join(app, 'run'), 'console.log("server listening"); setTimeout(() => {}, 30000);');
    const server = spawn(process.execPath, [WRAPPER, bin, 'run'], { cwd: app, env: { ...process.env, CARGO_TARGET_DIR: path.join(dir, 'target') } });
    await new Promise(resolve => server.stdout.once('data', resolve));
    const tk = spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { encoding: 'utf8' });
    server.stdout.destroy();
    server.stderr.destroy();
    return `${how}: taskkill ${tk.status} ${JSON.stringify(tk.stdout.trim() + tk.stderr.trim())} -> ${unlinkReport(bin)}`;
  },
};

const mode = process.argv[2];
let bad = 0;
for (let i = 0; i < 12; i++) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w297-'));
  const line = await modes[mode](dir);
  if (!line.endsWith('unlinked at once') && !line.includes('-> unlinked at once')) bad++;
  console.log(`${mode} #${i} ${line}`);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}
console.log(`${mode}: ${bad} of 12 not unlinked at once`);
