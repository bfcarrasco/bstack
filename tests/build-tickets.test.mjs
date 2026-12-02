import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const SCRIPT = fs.readFileSync(new URL('../plugins/bstack/workflows/build-tickets.js', import.meta.url), 'utf8');
const AsyncFunction = (async () => {}).constructor;
const GLOBALS = ['agent', 'pipeline', 'parallel', 'phase', 'log', 'args', 'budget', 'Date', 'Math'];
const body = SCRIPT.replace(/^export const meta =/m, 'const meta =');
const replayUnsafe = name => () => { throw new Error(`${name} breaks workflow resume`); };
const NO_CLOCK = class { static now() { return replayUnsafe('Date.now')(); } };
const NO_RANDOM = Object.assign(Object.create(Math), { random: replayUnsafe('Math.random') });
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

const pipeline = (items, ...stages) => Promise.all(items.map(async (item, i) => {
  let value = item;
  for (const stage of stages) {
    try { value = await stage(value, item, i); } catch { return null; }
  }
  return value;
}));
const parallel = thunks => Promise.all(thunks.map(t => t().catch(() => null)));

const ticket = (number, files, blockedBy = []) => ({ number, files, blockedBy });

function run(world, args) {
  const calls = [];
  const events = [];
  let merging = 0;
  const judgeRounds = new Map();
  const answer = async (prompt, opts) => {
    const label = opts.label;
    const n = Number(/#(\d+)/.exec(label)?.[1]);
    const t = world.tickets.find(x => x.number === n);
    if (label === 'queue') return { tickets: world.tickets.map(x => ({ number: x.number, blockedBy: x.blockedBy })) };
    if (label.startsWith('scout')) return { files: t.files, model: t.workerModel ?? 'sonnet' };
    if (label.startsWith('build')) {
      await tick(t.buildMs ?? 1);
      return t.build ?? { state: 'pr', pr: 1000 + n };
    }
    if (label.startsWith('judge model')) return { model: t.judgeModel ?? 'opus' };
    if (label.startsWith('judge')) {
      const round = (judgeRounds.get(n) ?? 0) + 1;
      judgeRounds.set(n, round);
      const verdict = (t.verdicts ?? ['PASS'])[round - 1] ?? 'PASS';
      return `report\nbstack-judge: ${verdict} pr=${1000 + n} sha=${'a'.repeat(40)}`;
    }
    if (label.startsWith('fix')) return { state: 'pr', pr: 1000 + n };
    if (label.startsWith('merge')) {
      merging++;
      assert.equal(merging, 1, 'merges run one at a time');
      await tick(2);
      merging--;
      return t.merge ?? { state: 'merged' };
    }
    if (label === 'check main') return { state: world.main ?? 'green', failing: 'npm test' };
    throw new Error(`unexpected agent ${label}`);
  };
  const agent = async (prompt, opts = {}) => {
    calls.push({ prompt, ...opts });
    events.push(`start ${opts.label}`);
    const out = await answer(prompt, opts);
    events.push(`end ${opts.label}`);
    return out;
  };
  const fn = new AsyncFunction(...GLOBALS, body);
  const result = fn(agent, pipeline, parallel, () => {}, () => {}, args, { total: null }, NO_CLOCK, NO_RANDOM);
  return result.then(value => ({ value, calls, events }));
}

const SIX = [
  ticket(1, ['src/a.js']),
  ticket(2, ['src/b.js']),
  ticket(3, ['src/a.js', 'src/c.js']),
  ticket(4, ['src/d.js'], [6]),
  ticket(5, ['src/c.js']),
  ticket(6, ['src/e.js']),
];

test('a dry run groups tickets that share a file or a blocker into one lane, in blocker order, and builds nothing', async () => {
  const { value, calls } = await run({ tickets: SIX }, { repo: 'o/r', spec: 9, lanes: 3, dryRun: true });
  assert.deepEqual(value, { lanes: [[1, 3, 5], [6, 4], [2]], leftOut: [] });
  assert.deepEqual(calls.map(c => c.label), ['queue', 'scout #1', 'scout #2', 'scout #3', 'scout #4', 'scout #5', 'scout #6']);
  assert.ok(calls.every(c => c.model === 'haiku' && c.effort === 'low'));
});

test('more file groups than lanes are packed, a group is never split', async () => {
  const { value } = await run({ tickets: SIX }, { repo: 'o/r', tickets: [1, 2, 3, 4, 5, 6], lanes: 2, dryRun: true });
  assert.deepEqual(value.lanes, [[1, 3, 5], [6, 4, 2]]);
});

test('a blocker cycle keeps queue order instead of hanging', async () => {
  const tickets = [ticket(1, ['x'], [2]), ticket(2, ['y'], [1])];
  const { value } = await run({ tickets }, { repo: 'o/r', tickets: [1, 2], dryRun: true });
  assert.deepEqual(value.lanes, [[1, 2]]);
});

test('a ticket blocked by an issue outside the queue is left out, and so are its dependents at run time', async () => {
  const tickets = [ticket(1, ['a'], [77]), ticket(2, ['b'], [1]), ticket(3, ['c'])];
  const { value } = await run({ tickets }, { repo: 'o/r', tickets: [1, 2, 3] });
  assert.deepEqual(value.tickets.map(t => [t.ticket, t.state]), [[1, 'blocked'], [2, 'blocked'], [3, 'merged']]);
});

test('a full run: fix rounds, the round cap, questions, a tier 0 change and one check of main', async () => {
  const tickets = [
    ticket(1, ['a']),
    ticket(2, ['b']),
    ticket(3, ['a'], [1]),
    ticket(4, ['c']),
    ticket(5, ['d']),
    ticket(6, ['e']),
  ];
  Object.assign(tickets[0], { verdicts: ['FAIL', 'PASS'], workerModel: 'session' });
  Object.assign(tickets[1], { build: { state: 'question', pr: 0, question: 'Delete the old rows?' } });
  Object.assign(tickets[3], { verdicts: ['FAIL', 'FAIL', 'FAIL'] });
  Object.assign(tickets[4], { verdicts: ['UNPROVEN'] });
  Object.assign(tickets[5], { judgeModel: 'none' });
  const { value, calls } = await run({ tickets }, { repo: 'o/r', tickets: [1, 2, 3, 4, 5, 6], lanes: 3 });

  assert.deepEqual(value.tickets, [
    { ticket: 1, pr: 1001, state: 'merged', rounds: 2 },
    { ticket: 2, pr: null, state: 'question', rounds: 0 },
    { ticket: 3, pr: 1003, state: 'merged', rounds: 1 },
    { ticket: 4, pr: 1004, state: 'fail-cap', rounds: 3 },
    { ticket: 5, pr: 1005, state: 'unproven', rounds: 1 },
    { ticket: 6, pr: 1006, state: 'merged', rounds: 0 },
  ]);
  assert.deepEqual(value.questions.map(q => q.ticket).sort(), [2, 4, 5]);
  assert.equal(value.questions.find(q => q.ticket === 2).question, 'Delete the old rows?');
  assert.equal(value.main, 'green');

  const labels = calls.map(c => c.label);
  assert.deepEqual(labels.filter(l => l.startsWith('fix')), ['fix #1 r1', 'fix #4 r1', 'fix #4 r2']);
  assert.ok(!labels.includes('judge #6 r1'), 'no judge where the table needs none');
  assert.equal(labels.filter(l => l === 'check main').length, 1);
  assert.ok(labels.indexOf('build #3') > labels.indexOf('merge #1'), 'a lane builds its next ticket after the previous merge');

  const build1 = calls.find(c => c.label === 'build #1');
  assert.equal('model' in build1, false, 'session means the agent inherits the session model');
  assert.equal(build1.agentType, 'bstack:worker');
  assert.equal(build1.isolation, 'worktree');
  assert.equal(calls.find(c => c.label === 'build #4').model, 'sonnet');
  const judge1 = calls.find(c => c.label === 'judge #1 r1');
  assert.deepEqual([judge1.agentType, judge1.model, judge1.schema], ['bstack:judge', 'opus', undefined]);
  assert.equal(judge1.prompt, 'PR 1001 in o/r');
});

test('a lane goes from its build straight to its judge while another lane is still building', async () => {
  const tickets = [Object.assign(ticket(1, ['a']), { buildMs: 40 }), ticket(2, ['b'])];
  const { events } = await run({ tickets }, { repo: 'o/r', tickets: [1, 2] });
  assert.ok(events.indexOf('start judge #2 r1') < events.indexOf('end build #1'));
});

test('a refused merge becomes a question and the default branch is not checked without a merge', async () => {
  const tickets = [Object.assign(ticket(1, ['a']), { merge: { state: 'refused', reason: 'bstack guard: CI is not green' } })];
  const { value, calls } = await run({ tickets }, { repo: 'o/r', tickets: [1] });
  assert.deepEqual(value.tickets, [{ ticket: 1, pr: 1001, state: 'refused', rounds: 1 }]);
  assert.deepEqual(value.questions, [{ ticket: 1, question: 'PR 1001: merge refused: bstack guard: CI is not green' }]);
  assert.equal(value.main, 'not run');
  assert.ok(!calls.some(c => c.label === 'check main'));
});

test('a red default branch after the queue is returned as a question', async () => {
  const { value } = await run({ tickets: [ticket(1, ['a'])], main: 'red' }, { repo: 'o/r', tickets: [1] });
  assert.equal(value.main, 'red');
  assert.deepEqual(value.questions, [{ ticket: null, question: 'the default branch after the queue: npm test' }]);
});

test('bad args stop the run before any agent starts', async () => {
  await assert.rejects(run({ tickets: [] }, { spec: 9 }), /args.repo/);
  await assert.rejects(run({ tickets: [] }, { repo: 'o/r' }), /spec .* or tickets/);
});

test('the script holds numbers and states: no agent report is returned', async () => {
  const { value } = await run({ tickets: SIX }, { repo: 'o/r', spec: 9 });
  assert.ok(!JSON.stringify(value).includes('report'));
});
