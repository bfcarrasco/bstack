import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchable, collect, lanes, parseArgs, placements, plan, sharedBuilds, toRef } from '../plugins/bstack/scripts/queue.mjs';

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
    t(4, { state: 'blocked', blockedBy: [1, 'x/y#9'] }),
  ];
  const out = plan(tickets);
  assert.equal(out.end, 'owner');
  assert.deepEqual(out.waiting.map(w => [w.ref, w.for]), [
    ['o/r#1', 'needs a person (ready-for-human)'],
    ['o/r#2', 'not a build ticket (plan:grill)'],
    ['o/r#4', 'blocked by o/r#1, x/y#9 (outside the queue)'],
  ]);
});

test('#908: a question in a spec is not started, and the build tickets beside it are', () => {
  const nodes = [1, 2, 3].map(n => ({ number: n, state: 'OPEN', url: url('o/r', n) }));
  const spec = { number: 9, url: url('o/r', 9), labels: [{ name: 'plan:spec' }], subIssuesSummary: { total: 3, completed: 0 }, subIssues: { nodes } };
  const issues = { 'o/r#1': issue('o/r', 1, { labels: ['plan:research'] }), 'o/r#2': issue('o/r', 2, { labels: ['plan:task'] }), 'o/r#3': issue('o/r', 3) };
  const out = plan(collect(fakeGh(issues, { 'o/r#9': spec }).gh, ['o/r#9']));
  assert.deepEqual(out.start.map(s => s.ref), ['o/r#3']);
  assert.deepEqual(out.waiting.map(w => [w.ref, w.for]), [
    ['o/r#1', 'not a build ticket (plan:research)'], ['o/r#2', 'not a build ticket (plan:task)'],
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
    { refs: ['o/r#318'], repo: 'o/r', areas: 'a.json', running: ['o/r#4', 'o/s#5'], machines: [], off: [], on: {}, builders: 2 });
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
    ['--machines', ['-R', 'o/a', '--machines', 'm1', '--machines', 'm2']],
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
  const tickets = collect(gh, ['o/r#9', 'o/s#3']);
  assert.deepEqual(tickets.map(x => [x.ref, x.state]), [
    ['o/r#13', 'ready'], ['o/r#12', 'blocked'], ['o/r#11', 'running'], ['o/r#14', 'ready'], ['o/s#3', 'ready'],
  ]);
  assert.deepEqual(tickets[1].blockedBy, ['o/r#11']);
  const out = plan(tickets, { areas: { 'o/r#13': ['x'], 'o/r#11': ['x'] } });
  assert.deepEqual(out.start.map(s => s.ref), ['o/s#3']);
  assert.deepEqual(out.waiting.map(w => w.ref), ['o/r#12', 'o/r#14']);
});

test('#899: a ready ticket whose proof surface names a program that is not installed starts', () => {
  const lone = { ...issue('o/r', 5), body: 'Proof surface: nosuchtool' };
  const tickets = collect(fakeGh({ 'o/r#5': lone }).gh, ['o/r#5']);
  assert.deepEqual(plan(tickets).start.map(s => s.ref), ['o/r#5']);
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

const TWO = { machines: ['m1', 'm2'] };
const numbers = out => out.start.map(s => s.number);
const range = n => Array.from({ length: n }, (_, i) => t(i + 1));
const areasFrom = lists => Object.fromEntries(Object.entries(lists).map(([n, list]) => [`o/r#${n}`, list]));

test('#536: one known machine gives the output of a run without machines', () => {
  const tickets = [t(1, { state: 'running' }), t(2), t(3), t(4), t(5), t(6, { state: 'blocked', blockedBy: [2] })];
  const opts = { areas: areasFrom({ 1: ['a', 'b'], 2: ['b', 'c'], 3: ['c', 'd'], 4: ['.'] }), running: ['o/r#5'] };
  for (const areas of [opts.areas, areasFrom({ 1: ['a', 'b'], 2: ['b', 'c'] })]) {
    const today = plan(tickets, { ...opts, areas });
    assert.deepEqual(plan(tickets, { ...opts, areas, machines: ['m1'] }), today);
    assert.deepEqual(plan(tickets, { ...opts, areas, machines: ['m1'], on: { 'o/r#1': 'm1', 'o/r#5': 'm1' } }), today);
    assert.deepEqual(Object.keys(today), ['lanes', 'running', 'start', 'waiting', 'end']);
    assert.ok(today.start.every(s => !('notOn' in s)));
  }
});

test('#536: two machines start six unrelated tickets, three each, and a machine at its cap gets none', () => {
  const out = plan(range(8), TWO);
  assert.deepEqual(numbers(out), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(out.machines, [{ machine: 'm1', running: 0, free: 3 }, { machine: 'm2', running: 0, free: 3 }]);
  assert.ok(out.start.every(s => !s.overlaps.length && !s.notOn.length && !s.notWith.length));
  const full = plan(range(8), { ...TWO, running: ['o/r#1', 'o/r#2', 'o/r#3'], on: { 'o/r#1': 'm1', 'o/r#2': 'm1', 'o/r#3': 'm1' } });
  assert.deepEqual(numbers(full), [4, 5, 6]);
  assert.ok(full.start.every(s => s.notOn.join() === 'm1'));
  assert.deepEqual(full.machines[0], { machine: 'm1', running: 3, free: 0 });
});

test('#536: a running ticket on an unknown machine counts on each, one on an unreachable machine on none', () => {
  const running = ['o/r#1', 'o/r#2', 'x/y#9'];
  assert.deepEqual(numbers(plan(range(8), { ...TWO, running })), []);
  assert.equal(plan(range(8), { ...TWO, running }).end, null);
  const off = { 'o/r#1': 'm2', 'o/r#2': 'm2', 'x/y#9': 'm2' };
  assert.deepEqual(numbers(plan(range(8), { machines: ['m1'], running, on: off })), [3, 4, 5]);
});

test('#536: tickets that overlap in part both start, each kept off the machine of the other', () => {
  const areas = areasFrom({ 1: ['page.html', 'a'], 2: ['page.html', 'b'] });
  const out = plan(range(2), { ...TWO, areas });
  assert.deepEqual(out.start.map(s => [s.number, s.overlaps, s.notWith, s.notOn]), [[1, ['o/r#2'], ['o/r#2'], []], [2, ['o/r#1'], ['o/r#1'], []]]);
  assert.notEqual(out.start[0].lane, out.start[1].lane);
  const later = plan(range(2), { ...TWO, areas, running: ['o/r#1'], on: { 'o/r#1': 'm1' } });
  assert.deepEqual(later.start.map(s => [s.number, s.overlaps, s.notOn]), [[2, ['o/r#1'], ['m1']]]);
  assert.deepEqual(numbers(plan(range(2), { ...TWO, areas, running: ['o/r#1'] })), [], 'the machine of the running ticket is unknown');
});

test('#536: equal areas, areas inside the other and the whole repo stay in one lane', () => {
  for (const [one, two] of [[['a', 'b'], ['b', 'a']], [['a'], ['a', 'b']], [['src'], ['src/x.js', 'src/y.js']], [['src'], ['src/x.js', 'lib']], [['a'], ['.']]]) {
    const areas = areasFrom({ 1: one, 2: two });
    const out = plan(range(2), { ...TWO, areas });
    assert.deepEqual(numbers(out), [1], JSON.stringify([one, two]));
    assert.equal(out.lanes.length, 1);
    assert.deepEqual(numbers(plan(range(2), { ...TWO, areas, running: ['o/r#1'], on: { 'o/r#1': 'm1' } })), []);
  }
  const ordered = plan([t(1, { state: 'blocked', blockedBy: [2] }), t(2)], { ...TWO, areas: areasFrom({ 1: ['a'], 2: ['a'] }) });
  assert.deepEqual(refsOf(ordered.lanes[0]), [2, 1]);
  assert.deepEqual(numbers(ordered), [2]);
});

test('#536: a whole-repo ticket starts only when nothing else in its repo runs or is ready', () => {
  const areas = areasFrom({ 1: ['.'], 2: ['a'], 3: ['b'] });
  assert.deepEqual(numbers(plan(range(4), { ...TWO, areas })), [2, 3, 4], 'ticket 4 has no areas and goes first too');
  assert.deepEqual(numbers(plan([t(1), t(4, { state: 'running' })], { ...TWO, areas })), []);
  const alone = [t(1), t(2, { state: 'blocked', blockedBy: [1] }), t(3, { labels: ['ready-for-human'] }), t(1, { repo: 'o/s' })];
  assert.deepEqual(plan(alone, { ...TWO, areas }).start.map(s => s.ref), ['o/s#1', 'o/r#1']);
  assert.deepEqual(numbers(plan(range(2), { ...TWO, areas: areasFrom({ 1: ['.'], 2: ['.'] }) })), [1], 'two whole-repo tickets do not wait for each other');
});

test('#536: overlap does not pass through a third ticket', () => {
  const inPart = areasFrom({ 1: ['a', 'x'], 2: ['x', 'y'], 3: ['y', 'c'] });
  const out = plan([t(1), t(2, { state: 'blocked', blockedBy: [9] }), t(3)], { ...TWO, areas: inPart });
  assert.deepEqual(out.start.map(s => [s.number, s.overlaps, s.notWith]), [[1, [], []], [3, [], []]]);
  const three = plan(range(3), { machines: ['m1', 'm2', 'm3'], areas: inPart });
  assert.deepEqual(three.start.map(s => [s.number, s.overlaps]), [[1, ['o/r#2']], [2, ['o/r#1', 'o/r#3']], [3, ['o/r#2']]]);
  const inside = plan(range(3), { ...TWO, areas: areasFrom({ 1: ['a'], 2: ['a', 'b'], 3: ['b'] }) });
  assert.deepEqual(numbers(inside), [1, 3]);
});

test('#536: a blocker never starts beside the ticket it blocks', () => {
  const tickets = [t(1), t(2, { state: 'blocked', blockedBy: [1] })];
  assert.deepEqual(numbers(plan(tickets, TWO)), [1]);
  assert.deepEqual(numbers(plan(tickets, { ...TWO, running: ['o/r#2'], on: { 'o/r#2': 'm1' } })), []);
  const issues = { 'o/r#1': issue('o/r', 1), 'o/r#2': issue('o/r', 2, { assignees: ['me'], blockedBy: [['o/r#1', 'OPEN']] }) };
  const collected = collect(fakeGh(issues).gh, ['o/r#1', 'o/r#2']);
  assert.deepEqual(numbers(plan(collected, TWO)), []);
  assert.deepEqual(numbers(plan(collected)), [1], 'one machine: as before');
});

test('#536: a machine takes one overlapping lane at a time, also counting running ones', () => {
  const areas = areasFrom({ 1: ['p', 'a'], 2: ['p', 'b'], 3: ['q', 'c'], 4: ['q', 'd'] });
  const fresh = plan(range(5), { ...TWO, areas });
  assert.deepEqual(fresh.start.map(s => [s.number, s.overlaps.length]), [[1, 1], [2, 1], [3, 0], [5, 0]]);
  const on = { 'o/r#1': 'm1', 'o/r#2': 'm2', 'o/r#3': 'm1' };
  assert.deepEqual(numbers(plan(range(5), { ...TWO, areas, running: Object.keys(on), on })), [5]);
  const third = plan(range(5), { machines: ['m1', 'm2', 'm3'], areas, running: Object.keys(on), on });
  assert.deepEqual(third.start.map(s => [s.number, s.notOn]), [[4, ['m1', 'm2']], [5, []]]);
});

test('#536: a broken base holds back everything but its fix on all machines', () => {
  const out = plan(range(4), { ...TWO, broken: { 'o/r': ['o/r#2'] } });
  assert.deepEqual(numbers(out), [2]);
  assert.deepEqual(out.waiting.map(w => w.ref), ['o/r#1', 'o/r#3', 'o/r#4']);
});

test('#536: parseArgs reads machines and where running tickets are, and refuses half of it', () => {
  const read = parseArgs(['1', '-R', 'o/r', '--running', '#4@m1,o/s#5', '--running', 'https://github.com/o/r/issues/6@m 2', '--machines', 'm1, m 2,m1']);
  assert.deepEqual([read.running, read.on, read.machines], [['o/r#4', 'o/s#5', 'o/r#6'], { 'o/r#4': 'm1', 'o/r#6': 'm 2' }, ['m1', 'm 2']]);
  const refuses = (argv, message) => assert.throws(() => parseArgs(['1', '-R', 'o/r', ...argv]), message);
  refuses(['--running', '#4@m1'], /--machines is needed/);
  refuses(['--machines', 'm1', '--running', '#4@'], /names no machine/);
  refuses(['--machines', 'm1,m2', '--running', '#4@m1,#4@m2'], /on two machines/);
  refuses(['--machines', ','], /at least one machine/);
  refuses(['--off', 'm2'], /--off needs --machines/);
  refuses(['--machines', 'm1,m2', '--off', 'm2'], /m2 is in --machines and --off/);
});

const OFF = { machines: ['m1'], off: ['m2'] };
const NO_ROOM = 'no machine has room: each is at its builder cap or already has a lane for an overlapping ticket';

test('#537: a ticket on a machine that is off is named, not started, and takes no room on the others', () => {
  const tickets = [t(1, { state: 'running' }), t(2), t(3), t(4), t(5), t(6)];
  const out = plan(tickets, { ...OFF, placed: { 'o/r#1': 'm2', 'o/r#2': 'm2' } });
  assert.deepEqual(numbers(out), [3, 4, 5]);
  const off = 'its lane is on machine m2, which is off: state unknown, so it is not started again';
  assert.deepEqual(out.waiting.map(w => [w.ref, w.for]), [['o/r#1', off], ['o/r#2', off], ['o/r#6', NO_ROOM]]);
  assert.deepEqual(out.lanes.slice(0, 3).map(l => [l.tickets[0].state, l.tickets[0].machine]), [['unknown', 'm2'], ['unknown', 'm2'], ['ready', undefined]]);
});

test('#537: with only unknown lanes left the owner hears what they hold back', () => {
  const areas = areasFrom({ 1: ['a'], 2: ['a'] });
  const out = plan([t(1, { state: 'running' }), t(2)], { ...OFF, areas, placed: { 'o/r#1': 'm2' } });
  assert.deepEqual([out.running, out.start, out.end], [0, [], 'owner']);
  assert.equal(out.waiting[1].for, 'goes after o/r#1: they share files or one blocks the other');
  const back = plan([t(1, { state: 'running' }), t(2)], { ...TWO, areas, running: ['o/r#1'], on: { 'o/r#1': 'm2' } });
  assert.deepEqual([back.running, back.end], [1, null]);
});

test('#537: a live lane, a new placement or an owner question outweighs an old line on a machine that is off', () => {
  const placed = { 'o/r#1': 'm2' };
  assert.equal(plan([t(1)], { ...OFF, placed, running: ['o/r#1'], on: { 'o/r#1': 'm1' } }).end, null);
  assert.equal(plan([t(1, { labels: ['ready-for-human'] })], { ...OFF, placed }).waiting[0].for, 'needs a person (ready-for-human)');
  assert.deepEqual(numbers(plan([t(1)], { ...TWO, placed })), [1], 'its lane ended: it starts again');
});

test('#537: a claimed ticket without a live thread counts on the machine its placement names', () => {
  const tickets = [1, 2, 3].map(n => t(n, { state: 'running' })).concat([4, 5, 6, 7].map(n => t(n)));
  const out = plan(tickets, { ...TWO, placed: { 'o/r#1': 'm1', 'o/r#2': 'm1', 'o/r#3': 'm1' } });
  assert.deepEqual(numbers(out), [4, 5, 6]);
  assert.ok(out.start.every(s => s.notOn.join() === 'm1'));
});

test('#537: placements read the last line this account posted, only where it can matter', () => {
  const comment = (body, viewerDidAuthor = true) => ({ body, viewerDidAuthor });
  const line = id => comment(`Placement: machine ${id}, account 1. Reason: fewest running lanes (0).`);
  const on = {
    1: [line('aaaaaaaa'), line('bbbbbbbb'), comment('done')],
    2: [line('aaaaaaaa'), { ...line('bbbbbbbb'), viewerDidAuthor: false }],
    3: [line('aaaaaaaa'), comment('Placement: the other machine.')],
    4: [comment('quoted: Placement: machine aaaaaaaa, account 1')],
  };
  const read = [];
  const gh = args => { const n = args[2].split('/').pop(); read.push(n); return JSON.stringify({ comments: on[n] }); };
  const ids = { machines: ['aaaaaaaa-1111'], off: ['bbbbbbbb-2222'] };
  const tickets = [1, 2, 3, 4, 5].map(n => t(n));
  assert.deepEqual(placements(gh, tickets, { ...ids, on: { 'o/r#5': 'aaaaaaaa-1111' } }), { 'o/r#1': 'bbbbbbbb-2222', 'o/r#2': 'aaaaaaaa-1111' });
  assert.deepEqual(read, ['1', '2', '3', '4']);
  read.length = 0;
  placements(gh, [t(1, { state: 'running' }), t(2)], { machines: ids.machines });
  assert.deepEqual(read, ['1'], 'with every machine up only claimed tickets are looked up');
});

test('#537: lanes outside the queue take room, but do not keep a finished queue waiting for them', () => {
  const outside = ['x/y#7', 'x/y#8', 'x/y#9'];
  const on = Object.fromEntries(outside.map((ref, i) => [ref, i ? 'm1' : 'm2']));
  assert.equal(plan([t(1, { labels: ['ready-for-human'] })], { ...TWO, running: outside, on }).end, 'owner');
  const full = plan([t(1)], { ...TWO, builders: 1, running: outside, on });
  assert.deepEqual([full.start, full.end, full.waiting[0].for], [[], 'owner', NO_ROOM]);
});

test('#537: a ready ticket that does not start is named with what holds it', () => {
  const areas = areasFrom({ 1: ['a'], 2: ['a', 'b'], 3: ['.'] });
  const why = opts => Object.fromEntries(plan(range(5), { areas, ...opts }).waiting.map(w => [w.ref, w.for]));
  assert.deepEqual(why({ ...TWO, builders: 1 }), {
    'o/r#2': 'goes after o/r#1: they share files or one blocks the other', 'o/r#3': 'goes after o/r#1: they share files or one blocks the other', 'o/r#5': NO_ROOM,
  });
  assert.deepEqual(Object.keys(why({ ...OFF, builders: 1 })), ['o/r#2', 'o/r#3', 'o/r#4', 'o/r#5']);
  assert.deepEqual(plan([t(3), t(4)], { ...TWO, areas }).waiting.map(w => w.for), ['changes the whole repo, so it goes last']);
  assert.deepEqual(plan(range(5), { areas, builders: 1 }).waiting, [], 'one machine: as before');
});

// #589: tickets of a repo that builds into a shared target dir start one per machine, across repos.
const CARGO = { 'o/r': 'a Cargo.toml on its default branch', 'o/c': 'a cargo command in .github/bstack-checks.txt: cargo test' };
const plain = n => t(n, { repo: 'o/s' });
const cargo2 = n => t(n, { repo: 'o/c' });
const refs = out => out.start.map(s => s.ref);
const cargoLanes = n => Array.from({ length: n }, (_, i) => t(i + 1));
const HELD = 'its repo builds into a shared target dir (a Cargo.toml on its default branch)';

test('#589: one machine starts one cargo ticket, also across cargo repos, and the others wait by name', () => {
  const out = plan(cargoLanes(3), { shared: CARGO });
  assert.deepEqual(refs(out), ['o/r#1']);
  assert.deepEqual(out.waiting.map(w => [w.ref, w.for]), [
    ['o/r#2', `${HELD}: this machine holds 1 such builder at a time, now o/r#1`],
    ['o/r#3', `${HELD}: this machine holds 1 such builder at a time, now o/r#1`],
  ]);
  assert.deepEqual(refs(plan([t(1), cargo2(2)], { shared: CARGO })), ['o/r#1']);
  assert.deepEqual(refs(plan([t(1, { state: 'running' }), cargo2(2)], { shared: CARGO })), []);
  assert.deepEqual(refs(plan([cargo2(2)], { shared: CARGO, running: ['o/r#1'] })), [], 'a lane outside the queue counts');
  assert.deepEqual(refs(plan([cargo2(2)], { shared: CARGO, running: ['o/r#1'], machines: ['m1'], on: { 'o/r#1': 'm1' } })), []);
  assert.match(plan([cargo2(2)], { shared: CARGO, running: ['o/r#1'], machines: ['aaaaaaaa-1'] }).waiting[0].for, /: machine aaaaaaaa holds 1 such builder at a time, now o\/r#1$/);
});

test('#589: a repo without a shared build keeps three lanes, also beside a cargo lane', () => {
  const tickets = [1, 2, 3, 4].map(plain);
  assert.deepEqual(refs(plan(tickets, { shared: CARGO })), ['o/s#1', 'o/s#2', 'o/s#3']);
  assert.deepEqual(plan(tickets, { shared: CARGO }).waiting, []);
  assert.deepEqual(refs(plan([t(1), ...tickets], { shared: CARGO })), ['o/r#1', 'o/s#1', 'o/s#2']);
  assert.deepEqual(refs(plan([...tickets, t(5, { state: 'running' })], { shared: CARGO })), ['o/s#1', 'o/s#2']);
  assert.deepEqual(refs(plan([t(1), ...tickets.slice(0, 2)], { shared: CARGO, running: ['o/s#7'] })), ['o/r#1', 'o/s#1', 'o/s#2']);
});

test('#589: --builders raises the cap of cargo lanes too', () => {
  assert.equal(plan(cargoLanes(3), { shared: CARGO, builders: 2 }).start.length, 2);
  assert.equal(plan(cargoLanes(3), { shared: CARGO, builders: 1 }).start.length, 1);
  assert.equal(plan(cargoLanes(4), { shared: CARGO, builders: 5 }).start.length, 4);
});

test('#589: two machines start one cargo ticket on each, and a third waits by name', () => {
  const out = plan(cargoLanes(3), { ...TWO, shared: CARGO });
  assert.deepEqual(refs(out), ['o/r#1', 'o/r#2']);
  assert.deepEqual(out.waiting.map(w => w.for), [`${HELD}: every machine holds 1 such builder at a time, now o/r#1, o/r#2`]);
  const taken = plan([t(2), t(3)], { ...TWO, shared: CARGO, running: ['o/r#1'], on: { 'o/r#1': 'm1' } });
  assert.deepEqual(refs(taken), ['o/r#2']);
  assert.deepEqual(taken.start[0].notOn, ['m1']);
  assert.deepEqual(refs(plan([t(2)], { ...TWO, shared: CARGO, running: ['o/r#1'] })), [], 'a lane on an unknown machine counts on each');
  const beside = plan([...cargoLanes(3), ...[4, 5, 6, 7].map(plain)], { ...TWO, shared: CARGO });
  assert.deepEqual(refs(beside), ['o/r#1', 'o/r#2', 'o/s#4', 'o/s#5', 'o/s#6', 'o/s#7']);
});

test('#589: sharedBuilds reads each repo once: a cargo command in the checks, a Cargo.toml, or neither', () => {
  const files = {
    'o/a': { '.github/bstack-checks.txt': '# format\nnpm test\nnode "x/cargo-lock.mjs" cargo clippy\n' },
    'o/b': { 'Cargo.toml': '[package]' },
    'o/c': { '.github/bstack-checks.txt': 'npm test\nnode scripts/cargo-lock.mjs --help\n' },
    'o/d': { '.github/bstack-checks.txt': '# cargo test\n' },
  };
  const calls = [];
  const gh = args => {
    const [repo, file] = args.at(-1).replace('repos/', '').split('/contents/');
    calls.push(args.at(-1));
    if (files[repo]?.[file] !== undefined) return files[repo][file];
    throw Object.assign(new Error('failed'), { stderr: 'gh: Not Found (HTTP 404)' });
  };
  assert.deepEqual(sharedBuilds(gh, ['o/a', 'O/B', 'o/c', 'o/d', 'o/a']), {
    'o/a': 'a cargo command in .github/bstack-checks.txt: node "x/cargo-lock.mjs" cargo clippy',
    'o/b': 'a Cargo.toml on its default branch',
  });
  assert.equal(calls.filter(c => c === 'repos/o/a/contents/.github/bstack-checks.txt').length, 1);
});

test('#589: a repo that cannot be read counts as shared, and the reason says so', () => {
  const down = () => { throw Object.assign(new Error('failed'), { stderr: 'error connecting to api.github.com\nmore' }); };
  const shared = sharedBuilds(down, ['o/r']);
  assert.deepEqual(shared, { 'o/r': 'it could not be read (error connecting to api.github.com), so it counts as shared' });
  assert.deepEqual(refs(plan(cargoLanes(2), { shared })), ['o/r#1']);
});

test('#589: parseArgs leaves the cap open without --builders, so cargo lanes get their own', () => {
  assert.equal(parseArgs(['1', '-R', 'o/r']).builders, null);
});

// #603: in an internal repo one lane may build up to four overlapping tickets of one spec in one PR.
const SPEC = 90;
const ticketIssue = (n, { repo = 'o/r', spec = SPEC, tier = 1, ...more } = {}) => ({
  ...issue(repo, n, more), parent: spec && { url: url(repo, spec) }, body: `Expected tier: ${tier}\n`,
});
const shareOne = (...ns) => Object.fromEntries(ns.map(n => [`o/r#${n}`, ['src/a.js', `src/${n}.js`]]));

function queueOf(list, { areas = shareOne(...list.map(i => i.number)), exposure = 'internal', specLabels = ['plan:spec'], ...opts } = {}) {
  const byUrl = new Map(list.map(i => [i.url, i]));
  const calls = [];
  const gh = args => {
    calls.push(args.join(' '));
    if (args[0] === 'api') {
      if (args.at(-1).endsWith('/contents/.github/bstack-exposure.txt') && exposure) return exposure;
      throw Object.assign(new Error('failed'), { stderr: 'gh: Not Found (HTTP 404)' });
    }
    return JSON.stringify(byUrl.get(args[2]) ?? { labels: specLabels.map(name => ({ name })) });
  };
  const tickets = collect(gh, list.map(i => toRef(i.url)));
  return { ...plan(tickets, { ...opts, areas, specs: batchable(gh, tickets, { areas }) }), calls };
}
const batches = out => out.start.map(s => s.batch?.map(ref => Number(ref.split('#')[1])) ?? s.number);
const ready = (...ns) => ns.map(n => ticketIssue(n));

test('#603: two overlapping tickets of one spec start as one batch, also on several machines', () => {
  const out = queueOf(ready(1, 2));
  assert.deepEqual(batches(out), [[1, 2]]);
  assert.deepEqual([out.start[0].ref, out.start[0].batch], ['o/r#1', ['o/r#1', 'o/r#2']]);
  const two = queueOf(ready(1, 2), TWO);
  assert.deepEqual(two.start.map(s => [s.batch, s.overlaps, s.notWith, s.notOn]), [[['o/r#1', 'o/r#2'], [], [], []]]);
  assert.deepEqual(two.waiting, []);
});

test('#603: a batch has at most four tickets, and a fifth overlapping one waits for it', () => {
  assert.deepEqual(batches(queueOf(ready(1, 2, 3, 4))), [[1, 2, 3, 4]]);
  assert.deepEqual(batches(queueOf(ready(1, 2, 3, 4, 5))), [[1, 2, 3, 4]]);
  const areas = areasFrom(Object.fromEntries([1, 2, 3, 4, 5].map(n => [n, ['a']])));
  const two = queueOf(ready(1, 2, 3, 4, 5), { ...TWO, areas });
  assert.deepEqual(batches(two), [[1, 2, 3, 4]]);
  assert.deepEqual(two.waiting.map(w => [w.ref, w.for]), [['o/r#5', 'goes after o/r#1, o/r#2, o/r#3, o/r#4: they share files or one blocks the other']]);
});

test('#603: a ticket of expected tier 2, or without a tier, stays out of the batch', () => {
  assert.deepEqual(batches(queueOf([ticketIssue(1), ticketIssue(2, { tier: 2 }), ticketIssue(3, { tier: 0 })])), [[1, 3]]);
  assert.deepEqual(batches(queueOf([ticketIssue(1, { tier: 2 }), ticketIssue(2), ticketIssue(3)])), [1]);
  for (const tier of ['0|1|2', '', '10']) assert.deepEqual(batches(queueOf([ticketIssue(1), ticketIssue(2, { tier })])), [1], tier);
});

test('#603: a repo that is not marked internal starts one ticket, and none of its tickets is read again', () => {
  for (const exposure of [null, 'external', 'internal\nexternal']) {
    const out = queueOf(ready(1, 2), { exposure });
    assert.deepEqual(batches(out), [1], String(exposure));
    assert.ok(out.calls.every(call => !call.includes('parent')), String(exposure));
  }
});

test('#603: tickets of two specs, of none, or of a parent that is no spec never share a batch', () => {
  assert.deepEqual(batches(queueOf([ticketIssue(1), ticketIssue(2, { spec: 91 }), ticketIssue(3)])), [[1, 3]]);
  assert.deepEqual(batches(queueOf([ticketIssue(1, { spec: null }), ticketIssue(2, { spec: null })])), [1]);
  assert.deepEqual(batches(queueOf(ready(1, 2), { specLabels: ['enhancement'] })), [1]);
});

test('#603: every pair in a batch shares an area, so tickets apart start in lanes of their own', () => {
  const chain = areasFrom({ 1: ['a', 'x'], 2: ['x', 'y'], 3: ['y', 'b'] });
  assert.deepEqual(batches(queueOf(ready(1, 2, 3), { areas: chain })), [[1, 2]]);
  assert.deepEqual(batches(queueOf(ready(1, 2), { areas: areasFrom({ 1: ['a'], 2: ['b'] }) })), [1, 2]);
  assert.deepEqual(batches(queueOf(ready(1, 2), { areas: areasFrom({ 1: ['a'], 2: ['.'] }) })), [1], 'the whole repo goes alone');
});

test('#603: a ticket blocked only from inside the batch joins after its blocker, one blocked from outside does not', () => {
  const blocked = (n, by) => ticketIssue(n, { blockedBy: by.map(b => [`o/r#${b}`, 'OPEN']) });
  for (const opts of [{}, TWO]) {
    assert.deepEqual(batches(queueOf([blocked(1, [2]), ticketIssue(2), blocked(3, [1])], opts)), [[2, 1, 3]]);
    const out = queueOf([ticketIssue(1), blocked(2, [1, 70]), blocked(3, [2])], opts);
    assert.deepEqual([batches(out), out.waiting.map(w => w.ref)], [[1], ['o/r#2', 'o/r#3']]);
  }
});

test('#603: a ticket for a person, a broken base and a claimed ticket stay out of a batch', () => {
  assert.deepEqual(batches(queueOf([ticketIssue(1), ticketIssue(2, { labels: ['ready-for-human'] }), ticketIssue(3)])), [[1, 3]]);
  const fix = [ticketIssue(1, { labels: ['broken-base'] }), ticketIssue(2)];
  assert.deepEqual(batches(queueOf(fix, { broken: { 'o/r': ['o/r#1'] } })), [1]);
  assert.deepEqual(batches(queueOf([ticketIssue(1, { assignees: ['me'] }), ticketIssue(2), ticketIssue(3)])), []);
});

test('#603: a running batch is one builder, claimed or named in --running, and holds back what overlaps', () => {
  const claimed = [1, 2, 3].map(n => ticketIssue(n, { assignees: ['me'] }));
  const areas = { ...shareOne(1, 2, 3), 'o/r#4': ['src/a.js'] };
  const one = queueOf([...claimed, ...ready(4, 5, 6, 7)], { areas });
  assert.deepEqual([one.running, batches(one)], [1, [5, 6]]);
  const named = parseArgs(['1', '-R', 'o/r', '--running', '#1+2+3@m1', '--machines', 'm1,m2']);
  assert.deepEqual([named.running, named.on], [['o/r#1+2+3'], { 'o/r#1': 'm1', 'o/r#2': 'm1', 'o/r#3': 'm1' }]);
  const opts = { areas, machines: named.machines, running: named.running, on: named.on };
  for (const list of [claimed, ready(1, 2, 3)]) {
    const out = queueOf([...list, ...ready(4, 5)], opts);
    assert.deepEqual([out.running, batches(out), out.machines[0]], [1, [5], { machine: 'm1', running: 1, free: 2 }]);
  }
  assert.equal(plan([t(8)], { running: ['x/y#1+2+3'], machines: ['m1', 'm2'], on: { 'x/y#1': 'm1', 'x/y#2': 'm1', 'x/y#3': 'm1' } }).machines[0].running, 1, 'also from outside the queue');
  assert.throws(() => parseArgs(['1', '-R', 'o/r', '--running', 'o/r#1+o/s#2']), /two repos in one lane/);
  assert.throws(() => parseArgs(['1', '-R', 'o/r', '--running', '#1+x']), /cannot read ticket ref x/);
});
