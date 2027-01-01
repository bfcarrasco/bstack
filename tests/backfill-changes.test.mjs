import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RECORD_LIMIT, commitBody } from '../plugins/bstack/scripts/lib/change-record.mjs';
import { readReply, whyRefused, writeArgs, writePrompt } from '../plugins/bstack/scripts/backfill-changes.mjs';

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'bstack', 'scripts');
const BACKFILL = '.github/bstack-change-records.jsonl';

const HISTORY = [
  { day: '2026-11-28', subject: 'feat(import): read orders from a CSV file (#3)', body: '* feat(import): read orders\n\n* fix(import): keep the header row' },
  { day: '2026-11-29', subject: 'chore: bump the lockfile', body: 'Two of the new versions fix security faults.' },
  { day: '2026-11-30', subject: 'fix(cart): keep the basket after sign-in (#5)', body: '' },
  { day: '2026-12-01', subject: 'feat(export): send the monthly report by mail (#7)', body: commitBody('Customers get the monthly report by mail.\n\nWhy: they asked for it.\nAudience: user', { closes: ['#6'] }) },
  { day: '2026-12-02', subject: 'refactor(db): read orders through one query (#8)', body: '' },
];
const PULL_REQUESTS = {
  3: { url: 'https://github.com/shop/orders/pull/3', body: '## Request\nShops send their orders as spreadsheets.', closingIssuesReferences: [{ url: 'https://github.com/shop/orders/issues/2', title: 'Import orders from a file' }, { url: 'https://github.com/shop/plans/issues/40', title: 'A ticket in another repo' }] },
  5: { url: 'https://github.com/shop/orders/pull/5', body: 'The basket was emptied at sign-in.', closingIssuesReferences: [] },
  8: { url: 'https://github.com/shop/orders/pull/8', body: 'Two queries disagreed.', closingIssuesReferences: [{ url: 'https://github.com/shop/orders/issues/4', title: 'One query for orders' }] },
};
const PARENTS = { 'https://github.com/shop/orders/issues/2': 'https://github.com/shop/orders/issues/1', 'https://github.com/shop/orders/issues/4': null, 'https://github.com/shop/plans/issues/40': 'https://github.com/shop/plans/issues/39' };

const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, args.join(' ') + '\\n');
if (args[0] === 'pr') {
  const pr = ${JSON.stringify(PULL_REQUESTS)}[args[2]];
  if (!pr || process.env.FAKE_GH_FAILS === args[2]) { console.error('gh: no pull request ' + args[2]); process.exit(1); }
  console.log(JSON.stringify(process.env.FAKE_GH_BODY_BYTES ? { ...pr, body: 'æ'.repeat(Number(process.env.FAKE_GH_BODY_BYTES) / 2) } : pr));
} else console.log(JSON.stringify({ parent: ${JSON.stringify(PARENTS)}[args[2]] ? { url: ${JSON.stringify(PARENTS)}[args[2]] } : null }));
`;
// Stands in for the claude command: writes one record per change id in the prompt, and none for an id in FAKE_SILENT.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const ids = [...prompt.matchAll(/<change id="([^"]+)">/g)].map(m => m[1]);
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ ids, cwd: process.cwd(), files: fs.readdirSync('.') }) + '\\n');
if (process.env.FAKE_CRASH) { console.error('API Error: overloaded'); process.exit(1); }
const silent = (process.env.FAKE_SILENT || '').split(',');
const records = ids.filter(id => !silent.includes(id)).map(id => ({
  id,
  effect: id === process.env.FAKE_LONG ? 'x'.repeat(500) : '  The effect\\nof ' + id + '. ',
  why: 'Why: the reason of ' + id + '.',
  audience: id === process.env.FAKE_ODD ? 'everyone' : id === '#3' ? 'user' : 'internal',
}));
console.log(JSON.stringify({ type: 'result', result: '', structured_output: { records } }));
`;

function fixture() {
  const dir = tempFolder('b-');
  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  const git = (args, day = '2026-11-01') => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `${day}T12:00:00Z`, GIT_COMMITTER_DATE: `${day}T12:00:00Z` },
  });
  git(['init', '-q', '-b', 'main']);
  for (const { day, subject, body } of HISTORY) git(['commit', '-q', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : [])], day);
  const logs = { FAKE_GH_LOG: path.join(dir, 'gh-calls'), FAKE_CLAUDE_LOG: path.join(dir, 'claude-calls') };
  const start = script => (args = [], env = {}) => spawnSync(process.execPath, [path.join(scripts, script), ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...logs, ...env } });
  const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []);
  return {
    repo, git,
    backfill: start('backfill-changes.mjs'),
    changes: start('changes.mjs'),
    asked: () => lines(logs.FAKE_CLAUDE_LOG).map(l => JSON.parse(l)),
    ghCalls: () => lines(logs.FAKE_GH_LOG),
    stored: () => lines(path.join(repo, BACKFILL)).map(l => JSON.parse(l)),
    commit: () => { git(['add', BACKFILL]); git(['commit', '-q', '-m', 'chore(history): backfill (#9)', '-m', commitBody('Old changes list with a record.\n\nWhy: they had none.\nAudience: internal')], '2027-01-03'); },
  };
}

test('one command writes a record for every change that has none, and the read command then lists them all with one', () => {
  const f = fixture();
  const sha = subject => f.git(['log', '--format=%H', '--fixed-strings', `--grep=${subject}`]).trim();
  const ran = f.backfill();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim().split('\n').pop(), `5 changes on the default branch: 1 had a record, 4 written now into ${BACKFILL}, 0 left.`);
  const lockfile = sha('chore: bump the lockfile');
  assert.deepEqual(f.stored(), [
    { commit: sha('refactor(db)'), number: 8, effect: 'The effect of #8.', why: 'the reason of #8.', audience: 'internal', closes: '#4' },
    { commit: sha('fix(cart)'), number: 5, effect: 'The effect of #5.', why: 'the reason of #5.', audience: 'internal' },
    { commit: lockfile, effect: `The effect of ${lockfile.slice(0, 7)}.`, why: `the reason of ${lockfile.slice(0, 7)}.`, audience: 'internal' },
    { commit: sha('feat(import)'), number: 3, effect: 'The effect of #3.', why: 'the reason of #3.', audience: 'user', spec: '#1, shop/plans#39', closes: '#2, shop/plans#40' },
  ]);
  f.commit();
  const listed = f.changes(['list', '--until', '2026-12-31']);
  assert.equal(listed.stdout.split('\n')[0], '5 changes until 2026-12-31: 2 for users, 3 internal, 0 with no record.');
  assert.match(listed.stdout, /\n#3 2026-11-28 feat\(import\): read orders from a CSV file\nThe effect of #3\.\nWhy: the reason of #3\.\nAudience: user\nSpec: #1, shop\/plans#39\nCloses: #2, shop\/plans#40\n/);
  assert.match(f.changes(['show', '7']).stdout, /^#7 .*\nCustomers get the monthly report by mail\.\n/);
});

test('the agent reads the pull request text, or the commit when there is none, in a folder with nothing in it, with no tools', () => {
  const f = fixture();
  f.backfill(['--batch', '1', '-j', '1']);
  assert.deepEqual(f.asked().map(a => a.files), [[], [], [], []]);
  assert.ok(f.asked().every(a => a.cwd !== f.repo));
  assert.deepEqual(f.ghCalls().filter(c => c.startsWith('pr ')), ['pr view 8 --json url,body,closingIssuesReferences', 'pr view 5 --json url,body,closingIssuesReferences', 'pr view 3 --json url,body,closingIssuesReferences']);
  const source = { id: '#3', title: 'feat(import): read orders from a CSV file', tickets: ['Import orders from a file'], text: `## Request\n${'long '.repeat(2000)}` };
  const prompt = writePrompt([source, { id: 'abc1234', title: 'chore: bump the lockfile', tickets: [], text: 'Two of the new versions fix security faults.\n\n package-lock.json | 4 ++--' }]);
  assert.match(prompt, /<change id="#3">\nTitle: feat\(import\): read orders from a CSV file\nCloses: Import orders from a file\n\n## Request\nlong /);
  assert.match(prompt, /\n\(cut here\)\n<\/change>/);
  assert.ok(prompt.length < 8000);
  assert.match(prompt, /<change id="abc1234">\nTitle: chore: bump the lockfile\n\nTwo of the new versions fix security faults\./);
  assert.ok(prompt.includes(`may not pass ${RECORD_LIMIT} characters`));
  const args = writeArgs({ model: 'sonnet' });
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
});

test('a run that stopped half-way goes on where it was: what is written is not asked about again', () => {
  const f = fixture();
  const first = f.backfill(['--batch', '2', '-j', '1', '--limit', '2']);
  assert.equal(first.status, 1);
  assert.equal(first.stdout.trim().split('\n').slice(-2).join('\n'), `5 changes on the default branch: 1 had a record, 2 written now into ${BACKFILL}, 2 left.\nRun it again for the ones left.`);
  const before = f.stored();
  assert.deepEqual(before.map(r => r.number), [8, 5]);
  const crashed = f.backfill([], { FAKE_CRASH: '1' });
  assert.equal(crashed.status, 1);
  assert.match(crashed.stdout, /#3: the agent wrote no record \(API Error: overloaded\)/);
  assert.deepEqual(f.stored(), before);
  const second = f.backfill();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim().split('\n').pop(), `5 changes on the default branch: 3 had a record, 2 written now into ${BACKFILL}, 0 left.`);
  assert.deepEqual(f.asked().at(-1).ids.length, 2);
  assert.ok(!f.asked().at(-1).ids.includes('#8') && !f.asked().at(-1).ids.includes('#5'));
  assert.deepEqual(f.stored().slice(0, 2), before);
  assert.equal(f.stored().length, 4);
  const third = f.backfill();
  assert.equal(third.stdout, `5 changes on the default branch: 5 had a record, 0 written now into ${BACKFILL}, 0 left.\n`);
  assert.equal(f.asked().length, 3);
  f.commit();
  assert.equal(f.backfill().stdout, `6 changes on the default branch: 6 had a record, 0 written now into ${BACKFILL}, 0 left.\n`);
  assert.equal(f.asked().length, 3);
});

test('a record over the limit, with an unknown audience or not written at all is not stored, and the run says which', () => {
  const f = fixture();
  const ran = f.backfill([], { FAKE_LONG: '#8', FAKE_ODD: '#5', FAKE_SILENT: '#3' });
  assert.equal(ran.status, 1);
  assert.match(ran.stdout, /\n#8: it is 5\d\d characters and the limit is 400\n/);
  assert.match(ran.stdout, /\n#5: its audience is not one of user, internal\n/);
  assert.match(ran.stdout, /\n#3: the agent wrote no record\n/);
  assert.equal(f.stored().length, 1);
  assert.equal(f.stored()[0].number, undefined);
  assert.equal(whyRefused({ effect: '', why: 'x', audience: 'user' }), 'it has no effect or no reason');
  assert.equal(whyRefused({ effect: 'e'.repeat(RECORD_LIMIT - 23), why: 'x', audience: 'user' }), null);
  assert.match(whyRefused({ effect: 'e'.repeat(RECORD_LIMIT - 22), why: 'x', audience: 'user' }), /^it is 401 characters/);
});

test('a pull request that GitHub does not give is left for the next run, and the others are written', () => {
  const f = fixture();
  const ran = f.backfill([], { FAKE_GH_FAILS: '5' });
  assert.equal(ran.status, 1);
  assert.match(ran.stdout, /\n#5: it could not be read: gh: no pull request 5\n/);
  assert.deepEqual(f.stored().map(r => r.number), [8, undefined, 3]);
});

test('a reply is read from the structured output or from JSON in the text, and anything else gives no record', () => {
  const records = [{ id: '#1', effect: 'e', why: 'w', audience: 'user' }];
  assert.deepEqual(readReply(JSON.stringify({ structured_output: { records } })), records);
  assert.deepEqual(readReply(JSON.stringify({ result: `Here: ${JSON.stringify({ records })}` })), records);
  for (const stdout of ['', 'no json', JSON.stringify({ result: 'nothing' }), JSON.stringify({ structured_output: { records: 'none' } }), JSON.stringify({ structured_output: { records: [null, 'x'] } })]) assert.deepEqual(readReply(stdout), []);
});

test('wrong flags are refused with the usage, and nothing is asked', () => {
  const f = fixture();
  for (const [args, message] of [[['--fast', '1'], /^unknown argument --fast\nusage: backfill-changes\.mjs/], [['--limit'], /^--limit needs a value/], [['--batch', '0'], /^--batch needs a whole number of 1 or more/], [['-j', 'many'], /^-j needs a whole number/]]) {
    const ran = f.backfill(args);
    assert.equal(ran.status, 2);
    assert.match(ran.stderr, message);
  }
  assert.deepEqual(f.asked(), []);
  assert.equal(f.stored().length, 0);
});

test('a shallow clone is refused, and the records already in its file stay', () => {
  const f = fixture();
  assert.equal(f.backfill().status, 0);
  f.commit();
  const shallow = path.join(path.dirname(f.repo), 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '2', `file://${f.repo}`, shallow], { stdio: 'ignore' });
  const before = fs.readFileSync(path.join(shallow, BACKFILL), 'utf8');
  assert.equal(before.trim().split('\n').length, 4);
  const ran = spawnSync(process.execPath, [path.join(scripts, 'backfill-changes.mjs')], { cwd: shallow, encoding: 'utf8', env: { ...process.env, PATH: `${path.join(path.dirname(f.repo), 'bin')}${path.delimiter}${process.env.PATH}`, FAKE_GH_LOG: path.join(shallow, '..', 'gh-2'), FAKE_CLAUDE_LOG: path.join(shallow, '..', 'claude-2') } });
  assert.equal(ran.status, 2);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /^this clone is shallow, so older changes are missing: run `git fetch --unshallow` first/);
  assert.equal(fs.readFileSync(path.join(shallow, BACKFILL), 'utf8'), before);
});

test('a line of the file whose commit is not on the default branch is kept', () => {
  const f = fixture();
  const foreign = JSON.stringify({ commit: 'f'.repeat(40), effect: 'A change of another branch.', why: 'it was written there.', audience: 'user' });
  fs.mkdirSync(path.join(f.repo, '.github'));
  fs.writeFileSync(path.join(f.repo, BACKFILL), `${foreign}\n`);
  assert.equal(f.backfill().status, 0);
  assert.equal(f.stored().length, 5);
  assert.deepEqual(f.stored().at(-1), JSON.parse(foreign));
});

test('the pull request texts reach the agent on its input, so a long batch is no too long command line', () => {
  const f = fixture();
  const ran = f.backfill(['--batch', '4'], { FAKE_GH_BODY_BYTES: '900000' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(f.stored().length, 4);
  assert.ok(!writeArgs({ model: 'sonnet' }).some(arg => arg.length > 2000));
});
