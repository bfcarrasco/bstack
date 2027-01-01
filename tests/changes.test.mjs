import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitBody } from '../plugins/bstack/scripts/lib/change-record.mjs';
import { isClosingComment, readRecord } from '../plugins/bstack/scripts/changes.mjs';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'bstack', 'scripts', 'changes.mjs');

const record = (effect, why, audience, refs) => commitBody(`${effect}\n\nWhy: ${why}\nAudience: ${audience}`, refs);
const HISTORY = [
  { day: '2026-11-30', subject: 'feat(import): read orders from a CSV file (#3)', body: '* feat(import): read orders\n\n* fix(import): keep the header row' },
  { day: '2026-12-01', subject: 'feat(export): send the monthly report by mail (#4)', body: record('Customers get the monthly report by mail on the first of the month.', 'they asked for it without signing in.', 'user', { specs: ['#1'], closes: ['#2'] }) },
  { day: '2026-12-10', subject: 'refactor(db): read orders through one query (#5)', body: record('Orders are read through one query.', 'the two old queries disagreed on cancelled orders.', 'internal', { closes: ['#6'] }) },
  { day: '2026-12-15', subject: 'chore: bump the lockfile', body: '' },
  { day: '2026-12-31', subject: 'fix(cart): keep the basket after sign-in (#7)', body: record('The basket is kept when a customer signs in.', 'it was emptied, and customers ordered less.', 'user') },
  { day: '2027-01-02', subject: 'feat(search): find orders by customer name (#8)', body: record('Orders can be found by customer name.', 'support looked them up by hand.', 'user') },
];

// A repo with HISTORY on its default branch, a branch beside it, and a gh that records every call and answers with a PR text.
function fixture() {
  const dir = tempFolder('c-');
  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  const calls = path.join(dir, 'gh-calls');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');\nif (process.env.FAKE_GH_FAILS) { console.error('gh: not signed in'); process.exit(1); }\nif (process.env.FAKE_GH_ANSWER !== undefined) { console.log(process.env.FAKE_GH_ANSWER); process.exit(0); }\nconsole.log('## Proof\\nthe long text of the pull request');\n`, { mode: 0o755 });
  const git = (args, day = '2026-11-01') => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `${day}T12:00:00Z`, GIT_COMMITTER_DATE: `${day}T12:00:00Z` },
  });
  git(['init', '-q', '-b', 'main']);
  for (const { day, subject, body } of HISTORY) git(['commit', '-q', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : [])], day);
  const run = (args, env = {}) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...env } });
  return { repo, git, run, ghCalls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []) };
}

test('listing a period with audience user prints only those changes, from git alone', () => {
  const { run, ghCalls } = fixture();
  const listed = run(['list', '--since', '2026-12-01', '--until', '2026-12-31', '--audience', 'user']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, [
    '4 changes from 2026-12-01 to 2026-12-31: 2 for users, 1 internal, 1 with no record. A change with no record has no stored audience: list without --audience for the titles.',
    '',
    '#7 2026-12-31 fix(cart): keep the basket after sign-in',
    'The basket is kept when a customer signs in.',
    'Why: it was emptied, and customers ordered less.',
    '',
    '#4 2026-12-01 feat(export): send the monthly report by mail',
    'Customers get the monthly report by mail on the first of the month.',
    'Why: they asked for it without signing in.',
    'Spec: #1',
    'Closes: #2',
    '',
  ].join('\n'));
  assert.deepEqual(ghCalls(), []);
  const internal = run(['list', '--since', '2026-12-01', '--until', '2026-12-31', '--audience', 'internal']);
  assert.match(internal.stdout, /\n\n#5 2026-12-10 refactor\(db\): read orders through one query\n/);
  assert.doesNotMatch(internal.stdout, /#4|#7|#8/);
});

test('a commit with no record is listed by its title and marked, also one pushed without a pull request', () => {
  const { run, git, ghCalls } = fixture();
  const sha = git(['rev-parse', '--short', 'HEAD~2']).trim();
  const listed = run(['list', '--until', '2026-12-20']);
  assert.equal(listed.stdout, [
    '4 changes until 2026-12-20: 1 for users, 1 internal, 2 with no record.',
    '',
    `${sha} 2026-12-15 chore: bump the lockfile (no record)`,
    '',
    '#5 2026-12-10 refactor(db): read orders through one query',
    'Orders are read through one query.',
    'Why: the two old queries disagreed on cancelled orders.',
    'Audience: internal',
    'Closes: #6',
    '',
    '#4 2026-12-01 feat(export): send the monthly report by mail',
    'Customers get the monthly report by mail on the first of the month.',
    'Why: they asked for it without signing in.',
    'Audience: user',
    'Spec: #1',
    'Closes: #2',
    '',
    '#3 2026-11-30 feat(import): read orders from a CSV file (no record)',
    '',
  ].join('\n'));
  assert.equal(run(['list']).stdout.split('\n').filter(line => /^(#\d+|[0-9a-f]{7,}) \d{4}-/.test(line)).length, HISTORY.length);
  assert.match(run(['list']).stdout, /^6 changes: 3 for users, 1 internal, 2 with no record\.\n/);
  assert.equal(run(['list', '--since', '2027-02-01']).stdout, '0 changes since 2027-02-01: 0 for users, 0 internal, 0 with no record.\n');
  assert.equal(run(['list', '--since', '2027-01-02', '--audience', 'user']).stdout.split('\n')[0], '1 change since 2027-01-02: 1 for users, 0 internal, 0 with no record.');
  assert.deepEqual(ghCalls(), []);
});

test('asking about one change prints its record, and the pull request text only with --full', () => {
  const { run, ghCalls } = fixture();
  const shown = run(['show', '4']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, [
    '#4 2026-12-01 feat(export): send the monthly report by mail',
    'Customers get the monthly report by mail on the first of the month.',
    'Why: they asked for it without signing in.',
    'Audience: user',
    'Spec: #1',
    'Closes: #2',
    '',
  ].join('\n'));
  assert.equal(run(['show', '#3']).stdout, '#3 2026-11-30 feat(import): read orders from a CSV file (no record)\n');
  assert.deepEqual(ghCalls(), []);
  const full = run(['show', '4', '--full']);
  assert.equal(full.stdout, `${shown.stdout}\nPull request text:\n## Proof\nthe long text of the pull request\n`);
  assert.deepEqual(ghCalls(), ['pr view 4 --json body --jq .body']);
  const failed = run(['show', '4', '--full'], { FAKE_GH_FAILS: '1' });
  assert.equal(failed.status, 2);
  assert.equal(failed.stderr, 'the pull request text could not be read: gh: not signed in\n');
});

test('the history is the default branch, not the branch that is checked out', () => {
  const { run, git, repo } = fixture();
  const origin = path.join(path.dirname(repo), 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', repo, origin]);
  git(['remote', 'add', 'origin', origin]);
  git(['fetch', '-q', 'origin']);
  git(['remote', 'set-head', 'origin', 'main']);
  git(['checkout', '-q', '-b', 'work']);
  git(['commit', '-q', '--allow-empty', '-m', 'wip: not merged yet'], '2027-01-03');
  assert.doesNotMatch(run(['list']).stdout, /wip/);
  assert.match(run(['list']).stdout, /^6 changes: .*\n\n#8 2027-01-02 /);
});

test('a wrong day, audience, number or command is refused with what to write, and nothing runs', () => {
  const { run, ghCalls } = fixture();
  const refused = {
    'list --since 2026-13-01': '--since 2026-13-01 is no day: write YYYY-MM-DD',
    'list --until yesterday': '--until yesterday is no day: write YYYY-MM-DD',
    'list --audience admin': '--audience is one of user, internal',
    'list --audience': '--audience needs a value',
    'list --since=2026-12-01': 'unknown argument --since=2026-12-01',
    'show 999': 'no commit on the default branch has pull request #999 in its title',
    'show --output=/tmp/x': 'usage: changes.mjs list',
    'show 4 5': 'usage: changes.mjs list',
    'show': 'usage: changes.mjs list',
    'log': 'usage: changes.mjs list',
    'specs --audience user': 'unknown argument --audience',
    'specs --since 2026-13-01': '--since 2026-13-01 is no day: write YYYY-MM-DD',
    '': 'usage: changes.mjs list',
  };
  for (const [args, message] of Object.entries(refused)) {
    const run1 = run(args ? args.split(' ') : []);
    assert.equal(run1.status, 2, args);
    assert.ok(run1.stderr.startsWith(message), `${args}: ${run1.stderr}`);
    assert.equal(run1.stdout, '', args);
  }
  assert.deepEqual(ghCalls(), []);
  const outside = spawnSync(process.execPath, [script, 'list'], { cwd: tempFolder('n-'), encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(tempFolder('x-')) } });
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /^git log failed: /);
});

test('a commit body is a record only with an effect, a reason and a known audience', () => {
  assert.deepEqual(readRecord('Two lines\nof effect.\n\nWhy: a reason.\nAudience: user\nSpec: #1\nCloses: #2, #3'), { effect: 'Two lines of effect.', why: 'a reason.', audience: 'user', spec: '#1', closes: '#2, #3' });
  assert.equal(readRecord('* feat: one\n\n* fix: two'), null);
  assert.equal(readRecord('Effect.\n\nWhy: a reason.\nAudience: everyone'), null);
  assert.equal(readRecord('Effect.\n\nAudience: user'), null);
  assert.equal(readRecord('Why: a reason.\nAudience: user'), null);
  assert.equal(readRecord(''), null);
  assert.equal(readRecord('Effect.\n\nWhy: a reason.\nAudience: internal\n\nCo-authored-by: A <a@example.invalid>').effect, 'Effect.');
});

test('a list longer than a pipe holds reaches a reader whole', () => {
  const { run, git, repo } = fixture();
  const message = path.join(path.dirname(repo), 'message');
  fs.writeFileSync(message, `feat(cart): a long record (#9)\n\n${record('The basket is kept. '.repeat(20000).trim(), 'a pipe holds 64 KB.', 'user')}\n`);
  git(['commit', '-q', '--allow-empty', '-F', message], '2027-01-05');
  const listed = run(['list', '--since', '2027-01-05']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.length > 400000, String(listed.stdout.length));
  assert.ok(listed.stdout.endsWith('Why: a pipe holds 64 KB.\nAudience: user\n'), listed.stdout.slice(-80));
});

test('a shallow clone is refused, since its list would miss changes', () => {
  const { repo } = fixture();
  const shallow = path.join(tempFolder('s-'), 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow], { stdio: 'ignore' });
  const listed = spawnSync(process.execPath, [script, 'list'], { cwd: shallow, encoding: 'utf8' });
  assert.equal(listed.status, 2);
  assert.equal(listed.stdout, '');
  assert.match(listed.stderr, /^this clone is shallow, so older changes are missing/);
});

test('a change merged on the origin since the last fetch is listed, and a fetch that fails is said in the answer', () => {
  const { run, git, repo } = fixture();
  const origin = path.join(path.dirname(repo), 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', repo, origin]);
  git(['remote', 'add', 'origin', origin]);
  git(['fetch', '-q', 'origin']);
  git(['remote', 'set-head', 'origin', 'main']);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit-tree', '-p', 'main', '-m', 'feat(cart): pay by card (#9)', '-m', record('Customers can pay by card.', 'half of them carry no cash.', 'user'), 'main^{tree}'], { cwd: origin, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2027-01-05T12:00:00Z' } })
    .trim().split('\n').forEach(sha => execFileSync('git', ['update-ref', 'refs/heads/main', sha], { cwd: origin }));
  assert.match(run(['list', '--since', '2027-01-05']).stdout, /^1 change since 2027-01-05: 1 for users, 0 internal, 0 with no record\.\n\n#9 2027-01-05 feat\(cart\): pay by card\n/);
  assert.match(run(['show', '9']).stdout, /^#9 2027-01-05 /);
  git(['remote', 'set-url', 'origin', path.join(path.dirname(repo), 'gone.git')]);
  const stale = 'The fetch of origin failed, so changes merged since the last fetch are missing.';
  assert.equal(run(['list', '--since', '2027-01-05', '--audience', 'internal']).stdout, `1 change since 2027-01-05: 1 for users, 0 internal, 0 with no record. ${stale}\n`);
  assert.equal(run(['show', '10']).stderr, `no commit on the default branch has pull request #10 in its title. ${stale}\n`);
});

test('a fetch that fails once, as when two reads fetch at the same moment, is run once more', () => {
  const { run, git, repo } = fixture();
  const origin = path.join(path.dirname(repo), 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', repo, origin]);
  git(['remote', 'add', 'origin', origin]);
  git(['fetch', '-q', 'origin']);
  git(['remote', 'set-head', 'origin', 'main']);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const failedOnce = path.join(path.dirname(repo), 'failed-once');
  fs.writeFileSync(path.join(path.dirname(repo), 'bin', 'git'), `#!/bin/sh\nif [ "$1" = fetch ] && [ ! -e "${failedOnce}" ]; then : > "${failedOnce}"; exit 1; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const listed = run(['list', '--since', '2027-01-02']);
  assert.ok(fs.existsSync(failedOnce));
  assert.equal(listed.stdout.split('\n')[0], '1 change since 2027-01-02: 1 for users, 0 internal, 0 with no record.');
});

const comment = (body, authorAssociation = 'OWNER') => ({ body, authorAssociation });
const CLOSING = 'Built: customers get the monthly report by mail, and support can find an order by customer name.\nThe import reads orders from a CSV file.\nLeft out: the report as a PDF.';
const SPECS = [
  { number: 1, title: 'Spec: reports without signing in', closedAt: '2026-12-31T23:30:00Z', stateReason: 'COMPLETED', comments: [comment('Areas each ticket touches.'), comment('Built: a first try.\nLeft out: nothing.'), comment(`${CLOSING}\n`), comment('Thanks!', 'NONE')] },
  { number: 9, title: 'Spec: pay by card', closedAt: '2026-12-10T08:00:00Z', stateReason: 'COMPLETED', comments: [comment('All tickets are merged.'), comment('Built: everything, says a stranger.\nLeft out: nothing.', 'NONE')] },
  { number: 12, title: 'Spec: orders by fax', closedAt: '2026-12-31T09:00:00Z', stateReason: 'NOT_PLANNED', comments: [] },
  { number: 14, title: 'Spec: a faster basket', closedAt: '2027-01-01T00:10:00Z', stateReason: 'COMPLETED', comments: [comment('Built: the basket opens in one request.\nLeft out: nothing.', 'COLLABORATOR')] },
];

test('the specs closed in a period are listed with their closing comment, and one without by its title, marked', () => {
  const { run, ghCalls } = fixture();
  const answer = { FAKE_GH_ANSWER: JSON.stringify(SPECS) };
  const listed = run(['specs', '--since', '2026-12-01', '--until', '2026-12-31'], answer);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, [
    '3 specs closed from 2026-12-01 to 2026-12-31: 1 with a closing comment, 2 without.',
    '',
    '#12 2026-12-31 Spec: orders by fax (closed as not planned) (no closing comment)',
    '',
    '#1 2026-12-31 Spec: reports without signing in',
    CLOSING,
    '',
    '#9 2026-12-10 Spec: pay by card (no closing comment)',
    '',
  ].join('\n'));
  assert.deepEqual(ghCalls(), ['issue list --state closed --label plan:spec --limit 1000 --json number,title,closedAt,stateReason,comments']);
  assert.match(run(['specs'], answer).stdout, /^4 specs closed: 2 with a closing comment, 2 without\.\n\n#14 2027-01-01 Spec: a faster basket\nBuilt: the basket opens in one request\.\nLeft out: nothing\.\n\n#12 /);
  assert.equal(run(['specs', '--since', '2027-01-01'], answer).stdout.split('\n')[0], '1 spec closed since 2027-01-01: 1 with a closing comment, 0 without.');
  assert.equal(run(['specs', '--until', '2026-11-30'], answer).stdout, '0 specs closed until 2026-11-30: 0 with a closing comment, 0 without.\n');
});

test('closed specs that GitHub does not give are refused, not listed as none', () => {
  const { run } = fixture();
  const failed = run(['specs'], { FAKE_GH_FAILS: '1' });
  assert.equal(failed.status, 2);
  assert.equal(failed.stdout, '');
  assert.equal(failed.stderr, 'the closed specs could not be read: gh: not signed in\n');
  for (const answer of ['', 'not json', '{"message":"Bad credentials"}', '[{"number":1}]']) {
    const garbled = run(['specs'], { FAKE_GH_ANSWER: answer });
    assert.equal(garbled.status, 2, answer);
    assert.equal(garbled.stderr, 'the closed specs could not be read: gh gave no list of issues\n', answer);
  }
});

test('a closing comment opens with Built: and has a line Left out:', () => {
  assert.ok(isClosingComment('Built: the report by mail.\nLeft out: nothing.'));
  assert.ok(isClosingComment('\nBuilt: the report by mail,\nfor customers.\n\nLeft out: the PDF.\n'));
  assert.ok(!isClosingComment('All tickets are merged.\nBuilt: the report.\nLeft out: nothing.'));
  assert.ok(!isClosingComment('Built: the report by mail.'));
  assert.ok(!isClosingComment('Built: the report by mail. Left out: nothing.'));
});

const BACKFILL = '.github/bstack-change-records.jsonl';
// Commits the backfill file on the default branch: one line per given HISTORY subject, as backfill-changes.mjs writes it.
function withBackfill({ repo, git }, records, extraLines = []) {
  const commitOf = subject => git(['log', '--format=%H', '--fixed-strings', `--grep=${subject}`, 'main']).trim();
  fs.mkdirSync(path.join(repo, '.github'), { recursive: true });
  fs.writeFileSync(path.join(repo, BACKFILL), [...records.map(({ subject, ...r }) => JSON.stringify({ commit: commitOf(subject), ...r })), ...extraLines, ''].join('\n'));
  git(['add', BACKFILL]);
  git(['commit', '-q', '-m', 'chore(history): backfill change records (#9)', '-m', record('Changes merged before the change record list with one.', 'they had none.', 'internal')], '2027-01-03');
}

test('a commit from before the change record lists with the record the backfill file gives it, like any other', () => {
  const f = fixture();
  withBackfill(f, [
    { subject: 'feat(import): read orders from a CSV file (#3)', number: 3, effect: 'Orders can be read from a CSV file.', why: 'shops sent them as spreadsheets.', audience: 'user', spec: '#1', closes: '#2' },
    { subject: 'chore: bump the lockfile', effect: 'The lockfile names the newest versions.', why: 'two of them fixed security faults.', audience: 'internal' },
  ]);
  const sha = f.git(['log', '--format=%h', '--fixed-strings', '--grep=chore: bump the lockfile', 'main']).trim();
  const listed = f.run(['list', '--until', '2026-12-20']);
  assert.equal(listed.stdout, [
    '4 changes until 2026-12-20: 2 for users, 2 internal, 0 with no record.',
    '',
    `${sha} 2026-12-15 chore: bump the lockfile`,
    'The lockfile names the newest versions.',
    'Why: two of them fixed security faults.',
    'Audience: internal',
    '',
    '#5 2026-12-10 refactor(db): read orders through one query',
    'Orders are read through one query.',
    'Why: the two old queries disagreed on cancelled orders.',
    'Audience: internal',
    'Closes: #6',
    '',
    '#4 2026-12-01 feat(export): send the monthly report by mail',
    'Customers get the monthly report by mail on the first of the month.',
    'Why: they asked for it without signing in.',
    'Audience: user',
    'Spec: #1',
    'Closes: #2',
    '',
    '#3 2026-11-30 feat(import): read orders from a CSV file',
    'Orders can be read from a CSV file.',
    'Why: shops sent them as spreadsheets.',
    'Audience: user',
    'Spec: #1',
    'Closes: #2',
    '',
  ].join('\n'));
  assert.equal(f.run(['list', '--until', '2026-11-30', '--audience', 'user']).stdout, '1 change until 2026-11-30: 1 for users, 0 internal, 0 with no record.\n\n#3 2026-11-30 feat(import): read orders from a CSV file\nOrders can be read from a CSV file.\nWhy: shops sent them as spreadsheets.\nSpec: #1\nCloses: #2\n');
  assert.match(f.run(['show', '3']).stdout, /^#3 2026-11-30 feat\(import\): read orders from a CSV file\nOrders can be read from a CSV file\.\n/);
  assert.deepEqual(f.ghCalls(), []);
});

test('the record in a commit wins over the backfill file, and a line that is no record leaves its commit marked', () => {
  const f = fixture();
  withBackfill(f, [
    { subject: 'feat(export): send the monthly report by mail (#4)', number: 4, effect: 'Another text.', why: 'another reason.', audience: 'internal' },
    { subject: 'feat(import): read orders from a CSV file (#3)', number: 3, effect: 'Orders can be read from a CSV file.', why: 'shops sent them as spreadsheets.', audience: 'everyone' },
  ], ['not json', '{"commit":"abc","effect":"No such commit.","why":"x","audience":"user"}', '[]', 'null']);
  const listed = f.run(['list', '--until', '2026-12-01']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, [
    '2 changes until 2026-12-01: 1 for users, 0 internal, 1 with no record.',
    '',
    '#4 2026-12-01 feat(export): send the monthly report by mail',
    'Customers get the monthly report by mail on the first of the month.',
    'Why: they asked for it without signing in.',
    'Audience: user',
    'Spec: #1',
    'Closes: #2',
    '',
    '#3 2026-11-30 feat(import): read orders from a CSV file (no record)',
    '',
  ].join('\n'));
});

test('the backfill file is read from the default branch, not from the checkout', () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.repo, '.github'));
  fs.writeFileSync(path.join(f.repo, BACKFILL), `${JSON.stringify({ commit: f.git(['rev-parse', 'HEAD~2']).trim(), effect: 'Not merged yet.', why: 'it is only in the checkout.', audience: 'user' })}\n`);
  assert.match(f.run(['list', '--until', '2026-12-20']).stdout, /chore: bump the lockfile \(no record\)/);
});
