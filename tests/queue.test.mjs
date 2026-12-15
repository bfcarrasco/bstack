import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collect, lanes, parseArgs, plan, toRef } from '../plugins/bstack/scripts/queue.mjs';

const url = (repo, n) => `https://github.com/${repo}/issues/${n}`;
const t = (n, { repo = 'o/r', state = 'ready', blockedBy = [], labels = [], reason } = {}) => ({
  ref: `${repo}#${n}`, number: n, title: `ticket ${n}`, url: url(repo, n), state, labels,
  blockedBy: blockedBy.map(b => (String(b).includes('#') ? b : `${repo}#${b}`)), reason,
});
const refsOf = lane => lane.tickets.map(x => x.number);

test('tickets whose areas overlap share a lane; a directory overlaps the files under it', () => {
  const tickets = [t(1), t(2), t(3), t(4), t(5)];
  const areas = {
    'o/r#1': ['src/a.js'], '#2': ['src/a.js', 'src/b.js'], 'https://github.com/o/r/issues/3': ['lib'],
    'o/r#4': ['lib/x/y.js'], 'o/r#5': ['src/a.jsx'],
  };
  const out = lanes(tickets, areas).map(l => l.tickets.map(x => x.number));
  assert.deepEqual(out, [[1, 2], [3, 4], [5]]);
});

test('area paths are compared without case, leading ./, trailing slash or backslashes', () => {
  const out = lanes([t(1), t(2)], { 'o/r#1': ['.\\Src\\A\\'], 'o/r#2': ['src/a/file.js'] });
  assert.equal(out.length, 1);
});

test('tickets in different repos never share a lane, even with the same area', () => {
  const out = lanes([t(1), t(1, { repo: 'o/s' })], { 'o/r#1': ['src'], 'o/s#1': ['src'] });
  assert.equal(out.length, 2);
});

test('a ticket without areas gets a lane of its own; a whole-repo area joins everything', () => {
  assert.equal(lanes([t(1), t(2)], {}).length, 2);
  assert.equal(lanes([t(1), t(2), t(3)], { 'o/r#1': ['.'], 'o/r#2': ['a'], 'o/r#3': ['b'] }).length, 1);
});

test('a lane is in blocker order; a cycle keeps queue order', () => {
  const areas = { 'o/r#1': ['a'], 'o/r#2': ['a'], 'o/r#3': ['a'] };
  const ordered = lanes([t(1, { blockedBy: [3] }), t(2), t(3, { blockedBy: [2] })], areas);
  assert.deepEqual(refsOf(ordered[0]), [2, 3, 1]);
  const cycle = lanes([t(1, { blockedBy: [2] }), t(2, { blockedBy: [1] })], { 'o/r#1': ['a'], 'o/r#2': ['a'] });
  assert.deepEqual(refsOf(cycle[0]), [1, 2]);
});

test('a lane runs one ticket at a time and at most three builders run at once', () => {
  const tickets = [1, 2, 3, 4, 5, 6].map(n => t(n));
  const areas = { 'o/r#1': ['a'], 'o/r#2': ['a'] };
  const out = plan(tickets, { areas });
  assert.deepEqual(out.start.map(s => s.number), [1, 3, 4]);
  assert.equal(out.running, 0);
  assert.equal(out.end, null);
});

test('claimed tickets and --running lanes count against the cap and hold their lane', () => {
  const tickets = [t(1, { state: 'running' }), t(2), t(3), t(4), t(5)];
  const opts = { areas: { 'o/r#1': ['a'], 'o/r#2': ['a'] }, running: ['o/r#3'] };
  const out = plan(tickets, opts);
  assert.equal(out.running, 2);
  assert.deepEqual(out.start.map(s => s.number), [4]);
  assert.deepEqual(plan(tickets, { ...opts, builders: 5 }).start.map(s => s.number), [4, 5]);
});

test('when a lane reports merged its ticket is gone and the next ready one in the lane starts', () => {
  const areas = { 'o/r#1': ['a'], 'o/r#2': ['a'] };
  const before = plan([t(1, { state: 'running' }), t(2, { state: 'blocked', blockedBy: [1] })], { areas });
  assert.deepEqual(before.start, []);
  const after = plan([t(2)], { areas });
  assert.deepEqual(after.start.map(s => s.number), [2]);
  assert.equal(after.start[0].lane, 1);
});

test('a lane skips a ticket that waits for the owner and starts the next ready one', () => {
  const areas = { 'o/r#1': ['a'], 'o/r#2': ['a'] };
  const out = plan([t(1, { labels: ['ready-for-human'] }), t(2)], { areas });
  assert.deepEqual(out.start.map(s => s.number), [2]);
});

test('the run ends for the owner when nothing runs or can start, with what each ticket waits for', () => {
  const tickets = [
    t(1, { labels: ['ready-for-human'] }), t(2, { labels: ['plan:grill'] }),
    t(3, { state: 'owner', reason: 'missing on PATH: psql' }), t(4, { state: 'blocked', blockedBy: [1, 'x/y#9'] }),
  ];
  const out = plan(tickets);
  assert.equal(out.end, 'owner');
  assert.deepEqual(out.waiting.map(w => [w.ref, w.for]), [
    ['o/r#1', 'needs a person (ready-for-human)'],
    ['o/r#2', 'a decision to settle with the owner (plan:grill)'],
    ['o/r#3', 'cannot be proven here: missing on PATH: psql'],
    ['o/r#4', 'blocked by o/r#1, x/y#9 (outside the queue)'],
  ]);
});

test('the run is done when no ticket is open, and goes on while a lane runs', () => {
  assert.equal(plan([]).end, 'done');
  assert.equal(plan([t(1, { state: 'running' }), t(2, { labels: ['ready-for-human'] })]).end, null);
});

test('refs read as owner/repo#n, URLs, or #n with a repo', () => {
  assert.equal(toRef('https://github.com/O/R/issues/7'), 'o/r#7');
  assert.equal(toRef('O/R#7'), 'o/r#7');
  assert.equal(toRef('#7', 'o/r'), 'o/r#7');
  assert.equal(toRef('7', 'o/r'), 'o/r#7');
  assert.throws(() => toRef('7'), /without -R/);
});

test('parseArgs reads refs, areas, running and builders, and refuses what it cannot use', () => {
  assert.deepEqual(parseArgs(['318', '-R', 'o/r', '--areas', 'a.json', '--running', '#4,o/s#5', '--builders', '2']),
    { refs: ['o/r#318'], repo: 'o/r', areas: 'a.json', running: ['o/r#4', 'o/s#5'], builders: 2 });
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(['1', '-R', 'o/r', '--builders', '0']), /whole number/);
  assert.throws(() => parseArgs(['1', '--areas']), /needs a value/);
  assert.throws(() => parseArgs(['1', '--force']), /unknown flag/);
});

test('#450: parseArgs refuses a repeated single-use flag by name, and --running still adds up', () => {
  const repeats = [
    ['-R', ['-R', 'o/a', '-R', 'o/b']],
    ['--repo', ['--repo', 'o/a', '--repo', 'o/b']],
    ['--repo', ['-R', 'o/a', '--repo', 'o/b']],
    ['--areas', ['-R', 'o/a', '--areas', 'a.json', '--areas', 'b.json']],
    ['--builders', ['-R', 'o/a', '--builders', '1', '--builders', '3']],
  ];
  for (const [flag, argv] of repeats) {
    assert.throws(() => parseArgs(['1', ...argv]), e => e.message.startsWith(`${flag} is repeated\nusage: queue.mjs `), argv.join(' '));
  }
  assert.deepEqual(parseArgs(['1', '--repo', 'o/r', '--running', '#4', '--running', '#5']).running, ['o/r#4', 'o/r#5']);
});

function fakeGh(issues, parents = {}) {
  const calls = [];
  const gh = args => {
    calls.push(args);
    const [, , ref] = args;
    const n = Number(String(ref).split('/').pop());
    const repo = /github\.com\/([^/]+\/[^/]+)\//.exec(ref)?.[1] ?? 'o/r';
    const key = `${repo}#${n}`;
    if (parents[key]) return JSON.stringify(parents[key]);
    if (issues[key]) return JSON.stringify(issues[key]);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls };
}

const issue = (repo, n, { state = 'OPEN', labels = [], assignees = [], blockedBy = [] } = {}) => ({
  number: n, title: `ticket ${n}`, url: url(repo, n), state, body: '', labels: labels.map(name => ({ name })),
  assignees: assignees.map(login => ({ login })), subIssuesSummary: { total: 0, completed: 0 },
  blockedBy: { nodes: blockedBy.map(([b, s]) => ({ number: Number(b.split('#')[1]), state: s, url: url(b.split('#')[0], Number(b.split('#')[1])) })) },
});

test('collect reads a spec through tracker next, plus loose tickets in another repo, in sub-issue order', () => {
  const issues = {
    'o/r#11': issue('o/r', 11, { assignees: ['me'] }),
    'o/r#12': issue('o/r', 12, { blockedBy: [['o/r#11', 'OPEN'], ['o/r#10', 'CLOSED']] }),
    'o/r#13': issue('o/r', 13),
    'o/r#14': issue('o/r', 14, { labels: ['ready-for-human'] }),
    'o/s#3': issue('o/s', 3),
  };
  const spec = {
    number: 9, title: 'spec', url: url('o/r', 9), labels: [{ name: 'plan:spec' }], subIssuesSummary: { total: 5, completed: 1 },
    subIssues: { nodes: [13, 10, 12, 11, 14].map(n => ({ number: n, state: n === 10 ? 'CLOSED' : 'OPEN', url: url('o/r', n) })) },
  };
  const { gh } = fakeGh(issues, { 'o/r#9': spec });
  const tickets = collect(gh, ['o/r#9', 'o/s#3'], { has: () => true });
  assert.deepEqual(tickets.map(x => [x.ref, x.state]), [
    ['o/r#13', 'ready'], ['o/r#12', 'blocked'], ['o/r#11', 'running'], ['o/r#14', 'ready'], ['o/s#3', 'ready'],
  ]);
  assert.deepEqual(tickets[1].blockedBy, ['o/r#11']);
  const out = plan(tickets, { areas: { 'o/r#13': ['x'], 'o/r#11': ['x'] } });
  assert.deepEqual(out.start.map(s => s.ref), ['o/s#3']);
  assert.deepEqual(out.waiting.map(w => w.ref), ['o/r#12', 'o/r#14']);
});

test('collect marks a ticket whose proof surface is missing as waiting for the owner', () => {
  const lone = { ...issue('o/r', 5), body: 'Proof surface: nosuchtool' };
  const { gh } = fakeGh({ 'o/r#5': lone });
  const [ticket] = collect(gh, ['o/r#5'], { has: () => false });
  assert.equal(ticket.state, 'owner');
  assert.equal(plan([ticket]).waiting[0].for, 'cannot be proven here: missing on PATH: nosuchtool');
});

test('#421: in a repo with an open broken-base issue only the fix starts; the rest waits for it, other repos go on', () => {
  const tickets = [t(1), t(2, { labels: ['broken-base'] }), t(3), t(1, { repo: 'o/s' })];
  const out = plan(tickets, { broken: { 'o/r': ['o/r#2'] } });
  assert.deepEqual(out.start.map(s => s.ref), ['o/r#2', 'o/s#1']);
  assert.deepEqual(out.waiting.map(w => [w.ref, w.for]), [
    ['o/r#1', 'the base of o/r is broken: waits for the fix in o/r#2'],
    ['o/r#3', 'the base of o/r is broken: waits for the fix in o/r#2'],
  ]);
  assert.equal(out.end, null);
});

test('#421: a broken base outside the queue holds every ready ticket of its repo, and with nothing running the owner hears it', () => {
  const out = plan([t(1), t(2, { state: 'blocked', blockedBy: [1] })], { broken: { 'o/r': ['o/r#40'] } });
  assert.deepEqual(out.start, []);
  assert.deepEqual(out.waiting.map(w => w.for), ['the base of o/r is broken: waits for the fix in o/r#40', 'blocked by o/r#1']);
  assert.equal(out.end, 'owner');
  assert.deepEqual(plan([t(1)], { broken: { 'o/r': ['o/r#40'] }, running: ['o/r#1'] }).waiting, [], 'a running lane is not held back');
});

test('#421: brokenBases asks each repo once for open broken-base issues', async () => {
  const { brokenBases } = await import('../plugins/bstack/scripts/queue.mjs');
  const calls = [];
  const gh = args => {
    calls.push(args);
    return JSON.stringify(args[3] === 'o/r' ? [{ url: 'https://github.com/o/r/issues/40' }] : []);
  };
  assert.deepEqual(brokenBases(gh, ['o/r', 'o/s', 'o/r']), { 'o/r': ['o/r#40'] });
  assert.deepEqual(calls.map(c => c.join(' ')), [
    'issue list -R o/r --state open --label broken-base --json url',
    'issue list -R o/s --state open --label broken-base --json url',
  ]);
});
