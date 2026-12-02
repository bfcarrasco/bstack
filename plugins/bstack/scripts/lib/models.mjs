// Which changes get the judge, and which model a judge or a builder starts on. The guard applies it
// when the Agent call starts, model.mjs prints it for a workflow stage, and the merge gate asks no
// verdict for a tier without a judge row. The first row whose fields all hold wins, and a list holds
// when it has the value. `model: null` runs the session's model; `unknown` is a judge whose PR or
// tier the guard could not read; `needed: false` is a change that merges without a judge, though one
// started on it gets this model. The judge rows are the owner's decision on #226; a later change to
// it changes rows here, and nothing else.
export const MODEL_TABLE = {
  judge: [
    { unknown: true, model: 'opus' },
    { tier: 2, model: 'opus' },
    { riskPath: true, model: 'opus' },
    { tier: 1, model: 'sonnet' },
    { tier: 0, model: 'sonnet', needed: false },
  ],
  worker: [
    { expectedTier: [0, 1], exposure: 'internal', model: 'sonnet' },
    { model: null },
  ],
};

const CHOICES = new Set(['model', 'needed']);
const holds = (want, have) => (Array.isArray(want) ? want.includes(have) : want === have);

export const rowFor = (role, facts) => (MODEL_TABLE[role] ?? [])
  .find(row => Object.entries(row).every(([field, want]) => CHOICES.has(field) || holds(want, facts[field]))) ?? null;

export const roleOf = agentType => /^bstack:(judge|worker)$/.exec(String(agentType ?? ''))?.[1] ?? null;
