import { test } from 'node:test';
import assert from 'node:assert/strict';
import { board, ensureLabels, frontier, parseArgs, LABELS } from '../plugins/bstack/scripts/tracker.mjs';

// A fake gh that answers from a table of issues and records every call.
function fakeGh({ labels = [], issues = {}, parent = null } = {}) {
  const calls = [];
  const gh = args => {
    calls.push(args);
    const [group, action, ref] = args;
    if (group === 'label' && action === 'list') return JSON.stringify(labels.map(name => ({ name })));
    if (group === 'label' && action === 'create') return '';
    if (group === 'issue' && action === 'view' && parent && Number(ref) === parent.number) return JSON.stringify(parent);
    if (group === 'issue' && action === 'view') return JSON.stringify(issues[String(ref).split('/').pop()]);
    if (group === 'issue' && action === 'list') {
      return JSON.stringify(Object.values(issues).filter(i => i.state === 'OPEN' && i.labels.some(l => l.name === 'ready-for-agent')).reverse());
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls };
}

const issue = (number, { state = 'OPEN', labels = [], assignees = [], blockedBy = [], subIssues = 0, createdAt = '2026-11-01T00:00:00Z', body = '' } = {}) => ({
  number, title: `ticket ${number}`, url: `https://github.com/o/r/issues/${number}`, state, createdAt, body,
  labels: labels.map(name => ({ name })), assignees: assignees.map(login => ({ login })),
  blockedBy: { nodes: blockedBy.map(([n, s]) => ({ number: n, state: s })), totalCount: blockedBy.length },
  subIssuesSummary: { total: subIssues, completed: 0 },
});

test('labels creates only the missing ones, case-insensitively, and touches nothing else', () => {
  const { gh, calls } = fakeGh({ labels: ['bug', 'Enhancement', 'wontfix', 'plan:map', 'custom'] });
  const out = ensureLabels(gh, 'o/r');
  const created = calls.filter(c => c[1] === 'create').map(c => c[2]);
  assert.deepEqual(out.created, created);
  assert.equal(created.length, LABELS.length - 4);
  assert.ok(!created.includes('bug') && !created.includes('enhancement') && !created.includes('plan:map'));
  assert.ok(calls.every(c => c[1] === 'list' || c[1] === 'create'), 'never edits or deletes');
  assert.ok(calls.every(c => c.includes('-R') && c.includes('o/r')));
});

test('labels is idempotent', () => {
  const { gh, calls } = fakeGh({ labels: LABELS.map(l => l[0]) });
  assert.deepEqual(ensureLabels(gh).created, []);
  assert.equal(calls.length, 1);
});

test('next under a parent keeps sub-issue order and skips closed, claimed and blocked tickets', () => {
  const issues = {
    11: issue(11, { assignees: ['me'] }),
    12: issue(12, { blockedBy: [[11, 'OPEN']] }),
    13: issue(13, { blockedBy: [[10, 'CLOSED']], labels: ['plan:grill'] }),
    14: issue(14),
  };
  const parent = {
    number: 9, title: 'map', url: 'u', labels: [{ name: 'plan:map' }], subIssuesSummary: { total: 5, completed: 1 },
    subIssues: { nodes: [10, 11, 12, 13, 14].map(n => ({ number: n, state: n === 10 ? 'CLOSED' : 'OPEN', url: `https://github.com/o/r/issues/${n}` })) },
  };
  const { gh, calls } = fakeGh({ issues, parent });
  const out = frontier(gh, { parent: '9' });
  assert.equal(out.next.number, 13);
  assert.deepEqual(out.next.labels, ['plan:grill']);
  assert.deepEqual(out.ready.map(i => i.number), [13, 14]);
  assert.deepEqual(out.blocked.map(i => i.number), [12]);
  assert.deepEqual(out.claimed, [{ number: 11, title: 'ticket 11', url: 'https://github.com/o/r/issues/11', labels: [], assignees: ['me'] }]);
  assert.deepEqual(out.progress, { total: 5, completed: 1 });
  assert.ok(!calls.some(c => String(c[2]).endsWith('/10')), 'closed children are not fetched');
  assert.ok(calls.filter(c => c[1] === 'view' && c[2] !== '9').every(c => c[2].startsWith('https://') && !c.includes('-R')), 'children are read by URL, so another repo works');
});

test('next without a parent takes the oldest unblocked ready-for-agent issue', () => {
  const issues = {
    20: issue(20, { labels: ['ready-for-agent'], createdAt: '2026-11-03T00:00:00Z' }),
    21: issue(21, { labels: ['ready-for-agent'], createdAt: '2026-11-01T00:00:00Z', blockedBy: [[5, 'OPEN']] }),
    22: issue(22, { labels: ['ready-for-agent'], createdAt: '2026-11-02T00:00:00Z' }),
    23: issue(23, { labels: ['needs-triage'], createdAt: '2026-10-01T00:00:00Z' }),
    24: issue(24, { labels: ['ready-for-agent'], createdAt: '2026-10-02T00:00:00Z', subIssues: 3 }),
    25: issue(25, { labels: ['ready-for-agent', 'plan:spec'], createdAt: '2026-10-03T00:00:00Z' }),
    26: issue(26, { labels: ['ready-for-agent'], createdAt: '2026-10-04T00:00:00Z', assignees: ['me'] }),
  };
  const { gh, calls } = fakeGh({ issues });
  const out = frontier(gh, {});
  assert.equal(out.next.number, 22);
  assert.deepEqual(out.claimed.map(i => i.number), [26]);
  assert.ok(![...out.ready, ...out.blocked, ...out.claimed].some(i => i.number === 24 || i.number === 25), 'specs and maps are parents, not work');
  assert.deepEqual(out.skipped.map(i => i.number).sort(), [24, 25], 'and they are reported, not dropped silently');
  assert.equal(calls.length, 1, 'one list call, no call per issue');
  assert.ok(calls[0].includes('sort:created-asc'), 'the limit cuts the newest, not the oldest');
  assert.deepEqual(out.ready.map(i => i.number), [22, 20]);
  assert.deepEqual(out.blocked.map(i => i.number), [21]);
});

test('next leaves out a ticket whose proof surface is missing here, with the reason, and returns the next one', () => {
  const issues = {
    30: issue(30, { labels: ['ready-for-agent'], createdAt: '2026-11-01T00:00:00Z', body: '## What to build\nx\n\nProof surface: cargo, adb\n' }),
    31: issue(31, { labels: ['ready-for-agent'], createdAt: '2026-11-02T00:00:00Z', body: 'Proof surface: node' }),
    32: issue(32, { labels: ['ready-for-agent'], createdAt: '2026-11-03T00:00:00Z', body: 'no line here' }),
    33: issue(33, { labels: ['ready-for-agent'], createdAt: '2026-11-04T00:00:00Z', body: null }),
  };
  const { gh, calls } = fakeGh({ issues });
  const out = frontier(gh, { has: cmd => cmd === 'node' || cmd === 'cargo' });
  assert.equal(out.next.number, 31);
  assert.deepEqual(out.ready.map(i => i.number), [31, 32, 33], 'a ticket without the line is provable');
  assert.deepEqual(out.unprovable.map(i => [i.number, i.reason]), [[30, 'missing on PATH: adb']]);
  assert.ok(calls[0].join(' ').includes('body'));
});

test('a proof surface line ignores parentheses and may sit behind a list or quote marker', () => {
  const surface = body => frontier(fakeGh({ issues: { 40: issue(40, { labels: ['ready-for-agent'], createdAt: '2026-11-01T00:00:00Z', body }) } }).gh, { has: cmd => cmd === 'node' }).unprovable.map(i => i.reason);
  assert.deepEqual(surface('Proof surface: node, adb (cargo, if any)'), ['missing on PATH: adb']);
  assert.deepEqual(surface('- Proof surface: adb'), ['missing on PATH: adb']);
  assert.deepEqual(surface('> Proof surface: adb'), ['missing on PATH: adb']);
  assert.deepEqual(surface('Proof surface: (commands the proof needs, if any)'), [], 'the template copied unedited names no command');
});

test('a proof surface line counts only command-shaped words, so prose there leaves the ticket provable', () => {
  const surface = body => frontier(fakeGh({ issues: { 41: issue(41, { labels: ['ready-for-agent'], createdAt: '2026-11-01T00:00:00Z', body }) } }).gh, { has: cmd => cmd === 'node' || cmd === 'gh' }).unprovable.map(i => i.reason);
  assert.deepEqual(surface('Proof surface: gh and T3 Code on two machines'), []);
  assert.deepEqual(surface('Proof surface: `node --test ...` with the temp folder redirected'), []);
  assert.deepEqual(surface('Proof surface: node, gh, cargo'), ['missing on PATH: cargo'], 'a list of commands still names the missing one');
  assert.deepEqual(surface('Proof surface: `node`, `cargo`'), ['missing on PATH: cargo'], 'a command in backticks is still a command');
  assert.deepEqual(surface('Proof surface: node, a browser with devtools'), [], 'prose beside a command is ignored');
});

test('an empty frontier says so instead of guessing', () => {
  const { gh } = fakeGh({ issues: {} });
  assert.equal(frontier(gh, {}).next, null);
});

test('arguments accept #n and a repo flag in either form, and refuse what they do not understand', () => {
  assert.deepEqual(parseArgs(['next', '#12', '-R', 'o/r']), { cmd: 'next', repos: ['o/r'], parent: '12' });
  assert.deepEqual(parseArgs(['labels', '--repo=o/r']), { cmd: 'labels', repos: ['o/r'], parent: null });
  assert.deepEqual(parseArgs(['board', '-R', 'o/a', '--repo=o/b', '-R', 'p/c']), { cmd: 'board', repos: ['o/a', 'o/b', 'p/c'], parent: null });
  assert.throws(() => parseArgs(['next', '-R']), /needs owner\/repo/);
  assert.throws(() => parseArgs(['next', '-R', '--json']), /needs owner\/repo/);
  assert.throws(() => parseArgs(['next', '--all']), /unknown flag/);
  assert.throws(() => parseArgs(['next', '1', '2']), /one parent/);
  assert.throws(() => parseArgs(['labels', '12']), /takes no issue/);
  assert.throws(() => parseArgs(['board', '12']), /takes no issue/);
  assert.throws(() => parseArgs(['next', '-R', 'o/a', '-R', 'o/b']), /takes one repo/);
});

const sha = c => c.repeat(40);
const judgeStatus = (on, pr, text, createdAt) => ({ sha: on, context: 'bstack/judge', description: `${text} pr=${pr}`, targetUrl: `https://github.com/o/r/pull/${pr}`, createdAt });

// A fake gh for one repo per name: { issues, prs, statuses: { <pr number>: [status] } }, or a string gh fails with.
function boardGh(repos) {
  const calls = [];
  const gh = args => {
    calls.push(args);
    const field = key => args.find(a => a.startsWith(`${key}=`))?.slice(key.length + 1);
    const repo = args.includes('-R') ? args[args.indexOf('-R') + 1] : `${field('owner')}/${field('name')}`;
    const data = repos[repo];
    if (typeof data === 'string') throw Object.assign(new Error('gh failed'), { stderr: data });
    const [group, action] = args;
    if (group === 'issue' && action === 'list' && args.includes('--label')) return JSON.stringify(data.issues.filter(i => i.labels.some(l => l.name === 'ready-for-agent')));
    if (group === 'issue' && action === 'list') return JSON.stringify(data.issues);
    if (group === 'pr' && action === 'list') return JSON.stringify(data.prs);
    if (group === 'api' && args[1] === 'graphql') {
      return (data.statuses[field('number')] ?? []).map(s => JSON.stringify(s)).join('\n');
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls };
}

const green = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const repoR = {
  issues: [
    { ...issue(1, { labels: ['plan:spec'], body: 'SECRET body of the spec' }), subIssuesSummary: { total: 5, completed: 2 } },
    issue(2, { labels: ['plan:research'], assignees: ['someone'] }),
    issue(3, { labels: ['ready-for-agent'], assignees: ['someone'], body: 'SECRET body of a ticket' }),
    issue(4, { labels: ['ready-for-human'] }),
    issue(5, { labels: ['ready-for-agent'] }),
    { ...issue(6, { labels: ['plan:map'] }), subIssuesSummary: { total: 0, completed: 0 } },
  ],
  prs: [
    { number: 10, title: 'pr 10', url: 'https://github.com/o/r/pull/10', isDraft: false, headRefOid: sha('b'), statusCheckRollup: green,
      closingIssuesReferences: [{ number: 3, url: 'https://github.com/o/r/issues/3' }] },
    { number: 11, title: 'pr 11', url: 'https://github.com/o/r/pull/11', isDraft: true, headRefOid: sha('d'), statusCheckRollup: [], closingIssuesReferences: [] },
  ],
  statuses: {
    10: [judgeStatus(sha('a'), 10, 'FAIL tier=1 blocking=2', '2026-12-01T10:00:00Z'), judgeStatus(sha('b'), 10, 'PASS tier=1', '2026-12-01T12:00:00Z')],
    11: [judgeStatus(sha('c'), 11, 'FAIL tier=1 blocking=1', '2026-12-01T10:00:00Z')],
  },
};

test('board shows specs and maps with progress, claimed tickets with their PR, PR gate state, tickets for a person, and next', () => {
  const { gh } = boardGh({ 'o/r': repoR });
  const [r] = board(gh, ['o/r']).repos;
  assert.equal(r.repo, 'o/r');
  assert.deepEqual(r.plans.map(p => [p.number, p.kind, p.progress]), [[1, 'spec', { completed: 2, total: 5 }], [6, 'map', { completed: 0, total: 0 }]]);
  assert.deepEqual(r.claimed.map(c => [c.number, c.prs]), [[2, []], [3, [10]]], 'a decision ticket is work, not a parent');
  assert.deepEqual(r.prs[0], {
    number: 10, title: 'pr 10', url: 'https://github.com/o/r/pull/10', draft: false, head: sha('b'), checks: 'green',
    verdict: { result: 'PASS', sha: sha('b'), onHead: true }, blockingRounds: 1, closes: ['https://github.com/o/r/issues/3'],
  });
  assert.equal(r.prs[1].draft, true);
  assert.match(r.prs[1].checks, /no checks ran/);
  assert.deepEqual(r.prs[1].verdict, { result: 'FAIL', sha: sha('c'), onHead: false }, 'a verdict on an earlier commit says it is not on the head');
  assert.equal(r.prs[1].blockingRounds, 1);
  assert.deepEqual(r.readyForHuman.map(i => i.number), [4]);
  assert.deepEqual(r.next, { number: 5, title: 'ticket 5', url: 'https://github.com/o/r/issues/5' });
});

test('#603: board finds one PR from each ticket it closes', () => {
  const issues = [3, 4, 5].map(n => issue(n, { assignees: ['someone'] }));
  const prs = [{ ...openPr(10), closingIssuesReferences: [3, 4].map(number => ({ number, url: `https://github.com/o/r/issues/${number}` })) }];
  assert.deepEqual(boardOf({ issues, prs }).claimed.map(c => [c.number, c.prs]), [[3, [10]], [4, [10]], [5, []]]);
});

test('board prints numbers, titles, states and links only, and writes nothing', () => {
  const { gh, calls } = boardGh({ 'o/r': repoR });
  const out = JSON.stringify(board(gh, ['o/r']));
  assert.ok(!out.includes('SECRET'), 'no issue bodies');
  assert.ok(!out.includes('someone'), 'no assignee names');
  const boardReads = calls.filter(c => c[1] === 'list' && !c.includes('--label'));
  assert.ok(boardReads.every(c => !/body|comments|files/.test(c[c.indexOf('--json') + 1])), 'the board asks for no bodies, comments or diffs');
  assert.ok(calls.every(c => c[1] === 'list' || c[1] === 'graphql'), 'only reads');
});

test('board reports a repo it cannot read under its name and still prints the others', () => {
  const { gh } = boardGh({ 'o/gone': 'GraphQL: Could not resolve to a Repository\nmore', 'o/r': repoR });
  const out = board(gh, ['o/gone', 'o/r']);
  assert.deepEqual(out.repos[0], { repo: 'o/gone', error: 'GraphQL: Could not resolve to a Repository' });
  assert.equal(out.repos[1].repo, 'o/r');
  assert.equal(out.repos[1].next.number, 5);
});

const many = (count, make) => Array.from({ length: count }, (_, i) => make(i + 1));
const openPr = n => ({ number: n, title: `pr ${n}`, url: `https://github.com/o/r/pull/${n}`, isDraft: false, headRefOid: sha('e'), statusCheckRollup: green, closingIssuesReferences: [] });
const boardOf = ({ issues = [], prs = [] }) => board(boardGh({ 'o/r': { issues, prs, statuses: {} } }).gh, ['o/r']).repos[0];

test('board says the issue list was cut when it comes back at its limit', () => {
  assert.deepEqual(boardOf({ issues: many(500, n => issue(n)) }).truncated, ['issues']);
  assert.ok(!('truncated' in boardOf({ issues: many(499, n => issue(n)) })));
});

test('board says the PR list was cut when it comes back at its limit', () => {
  assert.deepEqual(boardOf({ prs: many(200, openPr) }).truncated, ['PRs']);
  assert.ok(!('truncated' in boardOf({ prs: many(199, openPr) })));
});

test('board says the ready ticket list was cut when it comes back at its limit', () => {
  const ready = n => issue(n, { labels: ['ready-for-agent'] });
  assert.deepEqual(boardOf({ issues: many(200, ready) }).truncated, ['ready tickets']);
  assert.ok(!('truncated' in boardOf({ issues: many(199, ready) })));
});

test('board names every list that was cut', () => {
  const issues = many(500, n => issue(n, { labels: ['ready-for-agent'] }));
  assert.deepEqual(boardOf({ issues, prs: many(200, openPr) }).truncated, ['issues', 'PRs', 'ready tickets']);
});
