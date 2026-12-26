// Which changes get the judge, and which model it starts on. The guard applies it when the Agent call
// starts, model.mjs prints it for a workflow stage, and the merge gate asks no verdict for a tier
// without a judge row. The first row whose fields all hold wins. `unknown` is a judge whose PR or
// tier the guard could not read; `needed: false` is a change that merges without a judge, though one
// started on it gets this model. The judge rows are the owner's decision on #226; a later change to
// it changes rows here, and nothing else.
export const MODEL_TABLE = {
  judge: [
    { unknown: true, model: 'opus', effort: 'medium' },
    { tier: 2, model: 'opus', effort: 'medium' },
    { riskPath: true, model: 'opus', effort: 'medium' },
    { tier: 1, model: 'sonnet', effort: 'medium' },
    { tier: 0, model: 'sonnet', effort: 'medium', needed: false },
  ],
};

const CHOICES = new Set(['model', 'needed', 'effort']);

export const rowFor = (role, facts) => (MODEL_TABLE[role] ?? [])
  .find(row => Object.entries(row).every(([field, want]) => CHOICES.has(field) || want === facts[field])) ?? null;
