import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileReport, parseArgs, readReport, scheduleFor, waiting } from '../plugins/bstack/scripts/fast-lane-batch.mjs';
import { findingIssues } from '../plugins/bstack/scripts/lib/lane-share.mjs';
import { frontier } from '../plugins/bstack/scripts/tracker.mjs';

const TIP = 'a'.repeat(40);
const merged = (number, day, labels = ['fast-lane']) => ({
  number, title: `style: ${number}`, url: `https://github.com/o/r/pull/${number}`, mergedAt: `2026-12-${day}T10:00:00Z`,
  labels: labels.map(name => ({ name })), mergeCommit: { oid: String(number).padStart(40, '0') },
});

// A fake GitHub that keeps what is written to it; failOn stops a run at a chosen call.
function fakeGh({ prs = [], issues = [], exposure = 'internal\n', failOn = () => false } = {}) {
  const state = { prs, issues: [...issues], writes: [], failOn };
  const gh = (args, input) => {
    if (state.failOn(args)) throw new Error('gh stopped');
    const line = args.join(' ');
    if (line.startsWith('repo view')) return JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } });
    if (line.startsWith('api graphql')) return state.prs.map(p => JSON.stringify(p)).join('\n');
    if (line.startsWith('label list')) return '[]';
    if (line.startsWith('label create')) return '';
    if (line.startsWith('api --paginate')) return state.issues.map(i => JSON.stringify(i)).join('\n');
    if (line.includes('contents/.github/bstack-exposure.txt')) return exposure;
    if (line.startsWith('issue create')) {
      const number = 100 + state.issues.length;
      const labels = args.flatMap((a, i) => (a === '--label' ? [args[i + 1]] : []));
      state.issues.push({ number, title: args[args.indexOf('--title') + 1], url: `https://github.com/o/r/issues/${number}`, body: input, labels });
      state.writes.push(`issue ${number}`);
      return `https://github.com/o/r/issues/${number}\n`;
    }
    const labelled = /^api -X POST repos\/o\/r\/issues\/(\d+)\/labels -f labels\[\]=(\S+)$/.exec(line);
    if (labelled) {
      state.prs.find(p => p.number === Number(labelled[1])).labels.push({ name: labelled[2] });
      state.writes.push(`label ${labelled[1]}`);
      return '';
    }
    throw new Error(`unexpected gh ${line}`);
  };
  return { gh, state };
}

const finding = (pr, over = {}) => ({
  id: 'F1', pr, title: `menu is cut off by ${pr}`, harm: 'Anyone on a phone cannot reach the last menu item.', reproduction: 'node check.mjs',
  base: 'pass', merge: 'fail', head: 'fail', blocks: 'regression', files: ['style.css'], ...over,
});
const report = (findings, lines) => ['# Report', 'Prose.', '```json bstack-findings', JSON.stringify(findings), '```', ...lines].join('\n');
const judged = (...prs) => prs.map(n => `bstack-batch: JUDGED pr=${n} sha=${TIP}`);
const problemsOf = (findings, prs = [{ number: 1, filed: [] }], lines = judged(1)) => readReport(report(findings, lines), prs).problems.join(' ');

test('waiting lists unjudged fast-lane PRs with their merge commits, oldest merge first', () => {
  const { gh } = fakeGh({ prs: [merged(3, 12), merged(1, 14), merged(2, 10), merged(4, 11, ['fast-lane', 'fast-lane-judged'])] });
  const out = waiting(gh);
  assert.deepEqual(out.prs.map(p => p.number), [2, 3, 1]);
  assert.equal(out.prs[0].mergeCommit, '2'.padStart(40, '0'));
  assert.deepEqual([out.repo, out.branch], ['o/r', 'main']);
});

test('waiting with nothing to judge answers an empty list', () => {
  assert.deepEqual(waiting(fakeGh().gh).prs, []);
});

test('a blocking finding becomes one issue that tracker next offers and the reports count, and the PRs are labelled', () => {
  const { gh, state } = fakeGh({ prs: [merged(1, 10), merged(2, 11)] });
  const out = fileReport(gh, report([finding(2)], judged(1, 2)));
  assert.equal(state.issues.length, 1);
  const [issue] = state.issues;
  for (const part of ['cannot reach the last menu item', 'node check.mjs', '- [ ] The reproduction above passes.', 'before #2']) assert.ok(issue.body.includes(part), part);
  assert.deepEqual([...findingIssues([issue]).keys()], [2], 'one line of its own names the PR');
  assert.deepEqual(out.judged, [1, 2]);
  assert.deepEqual(state.writes, ['label 1', 'issue 100', 'label 2'], 'a PR is labelled after its issues');
  const offered = { ...issue, state: 'OPEN', createdAt: '2026-12-12T00:00:00Z', assignees: [], labels: issue.labels.map(name => ({ name })) };
  assert.equal(frontier(args => (args.includes('ready-for-agent') ? JSON.stringify([offered]) : '[]'), {}).next.number, 100);
});

test('notes and defects a later merge fixed are not filed', () => {
  const { gh, state } = fakeGh({ prs: [merged(1, 10)] });
  const note = finding(1, { base: 'fail', blocks: 'no' });
  const fixed = finding(1, { id: 'F2', head: 'pass', blocks: 'criterion', criterion: 'The menu fits.' });
  const out = fileReport(gh, report([note, fixed], judged(1)));
  assert.deepEqual([state.issues, out.issues, out.judged], [[], [], [1]]);
});

test('a regression called a note is filed all the same', () => {
  const { gh, state } = fakeGh({ prs: [merged(1, 10)] });
  fileReport(gh, report([finding(1, { blocks: 'no' })], judged(1)));
  assert.equal(state.issues.length, 1);
});

test('a finding must name the PR its reproduction first fails on', () => {
  assert.match(problemsOf([finding(1, { merge: 'pass' })]), /another PR introduced it/);
  assert.match(problemsOf([finding(1, { merge: undefined })]), /merge must be one of/);
  assert.match(problemsOf([finding(1, { merge: 'not run' })]), /run the reproduction before the merge commit/);
  assert.match(problemsOf([finding(1, { base: 'not run', blocks: 'criterion', criterion: 'c' })]), /run the reproduction before the merge commit/);
  assert.match(problemsOf([finding(1, { harm: ' ' })]), /harm must say/);
  assert.match(problemsOf([finding(9)]), /pr must be the number of a PR with a result line/);
  assert.equal(problemsOf([finding(1)]), '');
});

test('a report without a readable block or result line is refused, and nothing is written', () => {
  const { gh, state } = fakeGh({ prs: [merged(1, 10)] });
  for (const [text, message] of [
    ['All fine.', /no result line.*\n.*no `json bstack-findings` block/],
    [report([], [...judged(1), ...judged(1)]), /more than one result line/],
    [report([], [`bstack-batch: UNPROVEN pr=1 sha=${TIP}`]), /UNPROVEN needs missing/],
    [report([], [...judged(1), `bstack-batch: JUDGED pr=2 sha=${'b'.repeat(40)}`]), /more than one tip/],
  ]) assert.throws(() => fileReport(gh, text), message);
  assert.deepEqual(state.writes, []);
});

test('a run that stopped, run again with the same report, files nothing twice and judges what is left', () => {
  const text = report([finding(1), finding(1, { id: 'F2', title: 'second' }), finding(2, { id: 'F3' })], judged(1, 2));
  const { gh, state } = fakeGh({ prs: [merged(1, 10), merged(2, 11)] });
  let creates = 0;
  state.failOn = args => args[0] === 'issue' && ++creates === 2;
  assert.throws(() => fileReport(gh, text), /gh stopped/);
  assert.deepEqual(state.writes, ['issue 100'], 'the PR with an unfiled finding is not labelled');
  state.failOn = () => false;
  const out = fileReport(gh, text);
  assert.deepEqual(state.issues.map(i => i.title), ['menu is cut off by 1', 'second', 'menu is cut off by 2']);
  assert.equal(out.issues[0].already, true);
  assert.deepEqual(out.judged, [1, 2]);
  assert.deepEqual(fileReport(gh, text), { repo: 'o/r', tip: TIP, issues: [], judged: [], unproven: [], notWaiting: [1, 2], left: [] });
  assert.equal(state.issues.length, 3);
});

test('a fresh judge after a stopped run must say which filed issue its finding is', () => {
  const filed = { number: 50, title: 'old words', url: 'https://github.com/o/r/issues/50', body: 'x\n\nIntroduced-by: #1\n' };
  const { gh, state } = fakeGh({ prs: [merged(1, 10)], issues: [filed] });
  assert.deepEqual(waiting(gh).prs[0].filed.map(i => i.number), [50]);
  assert.throws(() => fileReport(gh, report([finding(1)], judged(1))), /already has #50: set issue/);
  assert.throws(() => fileReport(gh, report([finding(1, { issue: 51 })], judged(1))), /issue 51 is not filed against #1/);
  const out = fileReport(gh, report([finding(1, { issue: 50 }), finding(1, { id: 'F2', title: 'new', issue: null })], judged(1)));
  assert.deepEqual(state.issues.map(i => i.title), ['old words', 'new']);
  assert.deepEqual(out.issues.map(i => Boolean(i.already)), [true, false]);
});

test('a PR whose proof could not run stays unlabelled and is named, and a PR merged meanwhile is left', () => {
  const { gh, state } = fakeGh({ prs: [merged(1, 10), merged(2, 11), merged(3, 12)] });
  const out = fileReport(gh, report([], [...judged(1), `bstack-batch: UNPROVEN pr=2 sha=${TIP} missing=a browser`]));
  assert.deepEqual(out.unproven, [{ pr: 2, missing: 'a browser' }]);
  assert.deepEqual(out.left, [3]);
  assert.deepEqual(state.writes, ['label 1']);
});

test('--dry-run checks and writes nothing', () => {
  const { gh, state } = fakeGh({ prs: [merged(1, 10)] });
  const out = fileReport(gh, report([finding(1)], judged(1)), { dryRun: true });
  assert.deepEqual(out.issues, [{ pr: 1, id: 'F1', title: 'menu is cut off by 1' }]);
  assert.deepEqual([state.writes, state.issues], [[], []]);
});

test('an issue holds no machine path, and a reproduction with a fence stays inside its own', () => {
  const { gh, state } = fakeGh({ prs: [merged(1, 10)] });
  fileReport(gh, report([finding(1, { reproduction: `cat <<X\n\`\`\`\nX\nnode ${path.join(os.homedir(), 'x', 'check.mjs')}` })], judged(1)));
  assert.ok(!state.issues[0].body.includes(os.homedir()));
  assert.match(state.issues[0].body, /\n````\ncat/);
});

test('schedule gives a weekday run at 11:30 in a fresh session for an internal repo only', () => {
  const { create, task } = scheduleFor(fakeGh().gh);
  assert.equal(create, true);
  assert.deepEqual(task.schedule, { type: 'fixed_time', timeOfDay: '11:30', weekdays: [1, 2, 3, 4, 5] });
  assert.deepEqual([task.freshSession, task.bindToCurrentThread, task.title], [true, false, 'Fast lane batch: o/r']);
  assert.match(task.prompt, /fast-lane-batch playbook for o\/r/);
  assert.equal(scheduleFor(fakeGh({ exposure: 'external\n' }).gh).create, false);
});

test('arguments', () => {
  assert.deepEqual(parseArgs(['file', 'r.md', '-R', 'o/r', '--dry-run']), { command: 'file', repo: 'o/r', dryRun: true, report: 'r.md' });
  for (const bad of [[], ['file'], ['waiting', 'x'], ['waiting', '--dry-run'], ['schedule', '-R'], ['nope']]) assert.throws(() => parseArgs(bad));
});
