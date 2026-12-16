// Which changes get the judge, and which model a judge or a builder starts on. The guard applies it
// when the Agent call starts, model.mjs prints it for a workflow stage, and the merge gate asks no
// verdict for a tier without a judge row. The first row whose fields all hold wins, and a list holds
// when it has the value. `model: null` runs the session's model; `unknown` is a judge whose PR or
// tier the guard could not read; `needed: false` is a change that merges without a judge, though one
// started on it gets this model. The judge rows are the owner's decision on #226; a later change to
// it changes rows here, and nothing else. A lane row without `model` starts on the worker row's model;
// `{ min }` holds for a count at least that high.
export const MODEL_TABLE = {
  judge: [
    { unknown: true, model: 'opus', effort: 'medium' },
    { tier: 2, model: 'opus', effort: 'medium' },
    { riskPath: true, model: 'opus', effort: 'medium' },
    { tier: 1, model: 'sonnet', effort: 'medium' },
    { tier: 0, model: 'sonnet', effort: 'medium', needed: false },
  ],
  worker: [
    { expectedTier: [0, 1], exposure: 'internal', model: 'sonnet' },
    { model: null },
  ],
  lane: [
    { kind: 'mechanical', model: 'haiku', effort: 'low' },
    { kind: 'research', model: 'sonnet', effort: 'medium' },
    { kind: 'build', failedLanes: { min: 2 }, model: 'fable', effort: 'high' },
    { kind: 'build', expectedTier: [0, 1], effort: 'medium' },
    { kind: 'build', effort: 'high' },
  ],
};

// Builder (worker) and judge on another provider, used when the owner names it (#388, #395). No price:
// these run on a flat subscription. Which changes need a judge still comes from MODEL_TABLE.
export const PROVIDER_ROWS = {
  antigravity: {
    worker: { model: 'gemini-4-carbon', options: { thought_level: 'medium' } },
    judge: { model: 'gemini-4-carbon', options: { thought_level: 'high' } },
  },
};

const CHOICES = new Set(['model', 'needed', 'effort']);
const holds = (want, have) => {
  if (Array.isArray(want)) return want.includes(have);
  if (want && typeof want === 'object') return have >= want.min;
  return want === have;
};

export const rowFor = (role, facts) => (MODEL_TABLE[role] ?? [])
  .find(row => Object.entries(row).every(([field, want]) => CHOICES.has(field) || holds(want, facts[field]))) ?? null;

export const roleOf = agentType => (typeof agentType === 'string' ? /^bstack:(judge|worker)$/.exec(agentType)?.[1] ?? null : null);
