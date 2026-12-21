// What a lane looks like from outside: its thread in T3's list, and the placement line on its ticket.
export const HOLDS_A_PROCESS = new Set(['running', 'starting', 'preparing', 'queued']);
const FINISHED = new Set(['idle', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back']);
const LANE_TITLE = /^([\w.-]+\/[\w.-]+)#(\d+(?:\+\d+)*)\b/;

export const runningOf = status => (HOLDS_A_PROCESS.has(status) ? true : FINISHED.has(status) ? false : null);

export function laneOf(thread) {
  const m = LANE_TITLE.exec(thread.title ?? '');
  if (!m) return m;
  const tickets = m[2].split('+').map(Number);
  return { repo: m[1], ticket: tickets[0], ...(tickets.length > 1 ? { tickets } : {}), running: runningOf(thread.status) };
}

// The ref of a lane that builds several tickets in one PR (#603) is owner/repo#1+2+3, in its title and in --running.
const numberIn = ref => ref.slice(ref.lastIndexOf('#') + 1);
export const laneRef = refs => [refs[0], ...refs.slice(1).map(numberIn)].join('+');
export function ticketsIn(ref) {
  const [first, ...more] = ref.split('+');
  return [first, ...more.map(n => `${first.slice(0, first.lastIndexOf('#'))}#${n}`)];
}

// Lanes that build into one shared target dir (CARGO_TARGET_DIR) wait on one lock and on each other's fresh base, so a
// machine takes one of them unless a person or the orchestrator names --builders, which then raises both caps.
export const BUILDERS = 3;
export const SHARED_BUILDERS = 1;
export const capsOf = builders => ({ all: builders ?? BUILDERS, shared: builders ?? SHARED_BUILDERS });
export const repoOfRef = ref => ref.slice(0, ref.lastIndexOf('#')).toLowerCase();
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const MACHINE_ID_CHARS = 8;
export const machineName = environmentId => `machine ${environmentId.slice(0, MACHINE_ID_CHARS)}`;

// Only comments of the account gh is logged in as count (docs/adr/0001): anyone can comment on a public ticket.
export function placedOn(comments, environmentIds) {
  const last = comments.filter(c => c.viewerDidAuthor && /^Placement:/.test(c.body)).at(-1);
  const name = /^Placement: (machine [^\s,]+),/.exec(last?.body ?? '')?.[1];
  return environmentIds.find(id => machineName(id) === name) ?? null;
}
