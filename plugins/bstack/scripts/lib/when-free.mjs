const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Windows refuses to read, link or replace a file for a moment while another process has it open.
const IN_USE = new Set(['EPERM', 'EBUSY', 'EACCES']);
export function whenFree(op) {
  for (let tries = 1; ; tries++) {
    try { return op(); } catch (e) { if (!IN_USE.has(e.code) || tries === 100) throw e; }
    pause(10);
  }
}
