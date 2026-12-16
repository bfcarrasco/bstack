// Two measures of work that a busy machine does not change the way it changes elapsed time.
import { Session } from 'node:inspector/promises';

// The CPU time in ms that this process spends on a run. It also sees the work inside built-in calls, which workCounter does not.
export function cpuTimeOf(run) {
  const before = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}

let copies = 0;

// Loads a copy of a module and counts how often V8 runs each block of it: the same number on every machine. A built-in call is one step.
export async function workCounter(moduleUrl) {
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  const url = `${moduleUrl}?counted=${++copies}`;
  const counted = await import(url);
  const stepsSinceLast = async () => {
    const { result } = await session.post('Profiler.takePreciseCoverage');
    return result.filter(script => script.url === url).flatMap(script => script.functions).flatMap(f => f.ranges).reduce((sum, range) => sum + range.count, 0);
  };
  return {
    counted,
    async workOf(run) { await stepsSinceLast(); run(); return stepsSinceLast(); },
    stop() { session.disconnect(); },
  };
}
