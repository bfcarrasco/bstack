import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HOLDERS = fileURLToPath(new URL('./holders.ps1', import.meta.url));

export function rmReporting(dir, where) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    const file = e.path ?? dir;
    const holders = spawnSync('powershell', ['-NoProfile', '-File', HOLDERS, file], { encoding: 'utf8' }).stdout.trim();
    const procs = spawnSync('powershell', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Where-Object { $_.Name -match "node|cargo|taskkill|powershell" } | ForEach-Object { "$($_.ProcessId) parent $($_.ParentProcessId) $($_.ExecutablePath): $($_.CommandLine)" }'], { encoding: 'utf8' }).stdout.trim();
    console.log(`W297 ${where}: ${e.code} on ${file}\nW297 held by [${holders}]\nW297 processes:\n${procs.split('\n').map(l => 'W297   ' + l).join('\n')}`);
    throw e;
  }
}
