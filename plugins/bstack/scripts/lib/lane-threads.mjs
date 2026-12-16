// What a lane looks like from outside: its thread in T3's list, and the placement line on its ticket.
export const HOLDS_A_PROCESS = new Set(['running', 'starting', 'preparing', 'queued']);
const FINISHED = new Set(['idle', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back']);
const LANE_TITLE = /^([\w.-]+\/[\w.-]+)#(\d+)\b/;

export const runningOf = status => (HOLDS_A_PROCESS.has(status) ? true : FINISHED.has(status) ? false : null);

export function laneOf(thread) {
  const m = LANE_TITLE.exec(thread.title ?? '');
  return m && { repo: m[1], ticket: Number(m[2]), running: runningOf(thread.status) };
}

const MACHINE_ID_CHARS = 8;
export const machineName = environmentId => `machine ${environmentId.slice(0, MACHINE_ID_CHARS)}`;

// Only comments of the account gh is logged in as count (docs/adr/0001): anyone can comment on a public ticket.
export function placedOn(comments, environmentIds) {
  const last = comments.filter(c => c.viewerDidAuthor && /^Placement:/.test(c.body)).at(-1);
  const name = /^Placement: (machine [^\s,]+),/.exec(last?.body ?? '')?.[1];
  return environmentIds.find(id => machineName(id) === name) ?? null;
}
