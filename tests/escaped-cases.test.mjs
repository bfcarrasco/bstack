import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { caseOf, knownPattern, main, options, requestOf, sanitize } from '../plugins/bstack/scripts/escaped-cases.mjs';
import { SHIPPED_CASES, judgePrompt, pattern, readCases } from '../plugins/bstack/scripts/judge-bench.mjs';
import { prRefs } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const REPO = 'someone/shop';
const sha = c => c.repeat(40);
let dir;

const HISTORY = [
  ['2026-11-18T10:00:00Z', 'feat(cart): add the cart total (#1)'],
  ['2026-11-19T10:00:00Z', 'feat(cart): round prices (#2)'],
  ['2026-11-22T10:00:00Z', 'fix(cart): totals ignore the discount (#4)', 'Introduced-by: #1'],
  ['2026-11-24T10:00:00Z', 'Revert "feat(cart): round prices (#2)" (#6)', 'This reverts #2.'],
];

const PRS = {
  1: { state: 'MERGED', headRefOid: sha('a'), mergeCommit: { oid: sha('m') }, body: `## Request\nTicket #9. See ${REPO}#7, other/private#3 and https://github.com/${REPO}/pull/1.\nPR 5 in ${REPO} by @alice, logs in /home/alice/x.log and C:\\Users\\alice\\y.\n\n## What changed\nnot part of it` },
  2: { state: 'MERGED', headRefOid: sha('b'), mergeCommit: { oid: sha('n') }, body: 'Round every price.' },
};

const fakeGh = ({ gone = [] } = {}) => (_cwd, args) => {
  if (args[0] === 'pr') return JSON.stringify(PRS[args[2]]);
  const endpoint = args[1];
  if (/\/commits\//.test(endpoint)) return sha('p');
  const head = /\.\.\.(\w+)$/.exec(endpoint)[1];
  if (gone.includes(head)) throw Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' });
  return sha('c');
};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escaped-cases-'));
  const git = (args, env = {}) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: { ...process.env, ...env } });
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', `https://github.com/${REPO}.git`]);
  for (const [date, subject, body] of HISTORY) {
    git(['commit', '-q', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : [])], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

function cli(args, gh = fakeGh()) {
  const out = [];
  const err = [];
  const code = main(['--repo', dir, ...args], { gh, log: l => out.push(l), warn: l => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const fixOf = subject => execFileSync('git', ['-C', dir, 'log', '--format=%H', '--grep', subject, '-F']).toString().trim();

test('a fixing commit prints one case with the introducing PR base, head, request and a known pattern from the fix', () => {
  const { code, out } = cli(['--fix', fixOf('totals ignore the discount')]);
  assert.equal(code, 0);
  const [c] = JSON.parse(out);
  assert.equal(c.id, 'pr1-escaped-4');
  assert.equal(c.repo, REPO);
  assert.equal(c.base, sha('c'), 'merge base of the head and main before the squash commit');
  assert.equal(c.head, sha('a'));
  assert.equal(c.known.length, 1);
  assert.ok(pattern(c.known[0]).test('The total keeps the discount out.'));
  assert.ok(!pattern(c.known[0]).test('The total is printed twice.'));
  assert.match(c.request, /^Ticket 9\./);
  assert.doesNotMatch(c.request, /What changed/);
});

test('--days prints every escaped defect of the period, reverts included', () => {
  const { out } = cli(['--days', String(Math.ceil((Date.now() - Date.parse('2026-11-20')) / 86400000))]);
  assert.deepEqual(JSON.parse(out).map(c => c.id), ['pr1-escaped-4', 'pr2-escaped-6']);
});

test('a defect whose introducing head is gone from the remote is skipped with the reason', () => {
  const { code, out, err } = cli(['--days', '3650'], fakeGh({ gone: [sha('a')] }));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out).map(c => c.id), ['pr2-escaped-6']);
  assert.match(err, /skipped pr1-escaped-4: the head aaaaaaa of PR 1 is gone from the remote: gh: Not Found \(HTTP 404\)/);
});

test('a commit that fixes no earlier PR is refused', () => {
  const { code, err } = cli(['--fix', fixOf('add the cart total')]);
  assert.equal(code, 2);
  assert.match(err, /is not a revert or fix naming an earlier PR/);
});

test('#450: a repeated flag is refused by name, and a single use of each still parses', () => {
  const single = { '--repo': ['/a', '/b'], '--fix': ['abc', 'def'], '--days': ['1', '2'], '--add': ['a.json', 'b.json'] };
  for (const [flag, [first, second]] of Object.entries(single)) {
    assert.throws(() => options([flag, first, flag, second]), e => e.message.startsWith(`${flag} is repeated\nusage: escaped-cases.mjs `), flag);
  }
  const { code, out, err } = cli(['--days', '1', '--days', '3650']);
  assert.equal(code, 2);
  assert.equal(out, '');
  assert.match(err, /^--days is repeated\n/);
  assert.deepEqual(options(['--repo', '/a', '--days', '7', '--add', 'a.json']), { dir: '/a', days: 7, add: 'a.json' });
  assert.deepEqual(options(['--repo', '/a', '--fix', 'abc']), { dir: '/a', fix: 'abc' });
});

test('running it twice adds no duplicate case', () => {
  const file = path.join(dir, '..', `${path.basename(dir)}-cases.json`);
  try {
    assert.match(cli(['--days', '3650', '--add', file]).out, /added 2, already there 0, skipped 0/);
    assert.match(cli(['--days', '3650', '--add', file]).out, /added 0, already there 2, skipped 0/);
    assert.equal(readCases(file, { local: true }).length, 2);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('the request names no other repo, person, path outside the repo or pull request', () => {
  const text = sanitize(requestOf(PRS[1].body), { repo: REPO, pr: 1 });
  assert.equal(text, 'Ticket 9. See issue 7, an issue in another repo and this change.\nissue 5 by someone, logs in <a path outside the repo> and <a path outside the repo>');
  assert.deepEqual(prRefs(text), []);
});

test('a request section on one line ends at the next heading', () => {
  assert.equal(requestOf('## Request Closes #3. > - criterion  ## What changed more'), 'Closes #3. > - criterion');
  assert.equal(requestOf('no headings'), 'no headings');
});

const sanitized = text => sanitize(text, { repo: REPO, pr: 1 });
const PATH = '<a path outside the repo>';
const EMAIL = '<an email address>';

test('#427: a file URL, a relative ../ path, an absolute path and an email address leave the request', () => {
  assert.equal(sanitized('see file:///home/u/x and ../../etc/passwd and /srv/app/data and a.b@example.com'), `see ${PATH} and ${PATH} and ${PATH} and ${EMAIL}`);
  for (const [text, expected] of [
    ['FILE:///C:/Users/u/x.txt', PATH],
    ['[log](../logs/x.txt)', `[log](${PATH})`],
    ['..\\..\\secret\\x', PATH],
    ['plugins/../../other/x', PATH],
    ['$HOME/../other/x', PATH],
    ['path:/srv/app/data', `path:${PATH}`],
    ['host:/srv/app', `host:${PATH}`],
    ['--out=/srv/app', `--out=${PATH}`],
    ['[/srv/app/data, "/data/x"]', `[${PATH} "${PATH}"]`],
    ['cat </srv/app/data', `cat <${PATH}`],
    ['echo x >/srv/app/data', `echo x >${PATH}`],
    ['<code>/srv/app/data', `<code>${PATH}`],
    ['**/srv/app/data**', `**${PATH}`],
    ['_/srv/app/data_', `_${PATH}`],
    ['/srv/.env', PATH],
    ['mail <first.last+tag@mail.example.co.uk>, please', `mail <${EMAIL}>, please`],
    ['[x](mailto:a@example.com)', `[x](mailto:${EMAIL})`],
  ]) assert.equal(sanitized(text), expected, text);
});

test('#427: prose with slashes, repo-relative paths, URLs and placeholders stay in the request', () => {
  for (const text of [
    'a/b in prose, and/or, 1/2/3, blå/grøn/rød',
    'plugins/bstack/scripts/guard.mjs and ./plugins/bstack/x.mjs and .github/risk-paths.txt',
    '.../scripts/x.mjs and \u2026/scripts/x.mjs',
    'https://example.com/a/b and http://localhost:3000/a/b',
    'the /settings page and /bstack:setup',
    'a write to `statuses/<sha>/x/y` or repos/{owner}/{repo}/pulls',
    '**/fixtures/*.json and **/fixtures/**',
    '</td></tr> and `#/definitions/x`',
    'a `../` path and main...HEAD',
    'actions/checkout@v4.1.2 and pkg@1.2.3',
  ]) assert.equal(sanitized(text), text);
});

test('#427: a request with one very long token is sanitized in linear time', () => {
  const n = 50000;
  const longs = ['x'.repeat(n) + '.@' + 'x'.repeat(n) + '.', 'a.'.repeat(n), 'a@'.repeat(n), `a@${'b.'.repeat(n)}`, 'a/'.repeat(n), 'a/../'.repeat(n), '*/'.repeat(n), '*a'.repeat(n), '/a'.repeat(n), '<a>'.repeat(n)];
  for (const text of longs) {
    const started = Date.now();
    sanitized(text);
    assert.ok(Date.now() - started < 1000, `${text.slice(0, 8)} took ${Date.now() - started} ms`);
  }
});
test('the known pattern takes the content words of the fix subject', () => {
  const known = pattern(knownPattern('fix(verdict): wait for the hand-back to reach the transcript (#18)'));
  for (const one of ['The hand back payload is never read, and the handback is hand-back', 'the transcripts are not in the transcript', 'the risk tier is wrong']) assert.ok(!known.test(one), one);
  for (const two of ['the hand-back never reaches the hook', 'the transcript\nis read before the handback lands', 'Waits for the TRANSCRIPT']) assert.ok(known.test(two), two);
});

test('#427: a word inside another word of the subject is not a second word', () => {
  for (const [subject, one] of [
    ['fix: lockfile takes the lock too late', 'the lockfile'],
    ['fix: platform and cross-platform paths', 'cross-platform'],
    ['fix: handback and hand-back', 'handback hand-back'],
  ]) assert.ok(!new RegExp(pattern(knownPattern(`${subject} with a gap in the rounding`))).test(one), subject);
  assert.equal(knownPattern('fix: handback and hand-back'), null);
});

test('#427: a subject with fewer than two usable words gives no pattern, and its case is skipped with the reason', () => {
  assert.equal(knownPattern('fix: the one (#3)'), null);
  assert.equal(knownPattern('fix: round the rounds (#3)'), null);
  const defect = { introduced: 1, fix: { pr: 4, hash: 'abc1234', subject: 'fix(cart): totals (#4)' } };
  assert.deepEqual(caseOf(defect, { dir, repo: REPO, gh: fakeGh() }), {
    skipped: { id: 'pr1-escaped-4', reason: 'the fix subject has fewer than two words to match: fix(cart): totals (#4)' },
  });
});

const lettersIn = text => text.match(/[a-z]+/gi) ?? [];
const shortWordsIn = text => new Set(lettersIn(text).flatMap(run => [...run].flatMap((_, i) => [1, 2, 3, 4].map(n => run.slice(i, i + n)))));

test('#427: no word of four letters or fewer satisfies a pattern of a shipped case', () => {
  for (const c of readCases(SHIPPED_CASES, { local: false })) {
    for (const known of c.known ?? []) {
      const re = pattern(known);
      const loose = [...shortWordsIn(known)].flatMap(w => [w, w.toLowerCase(), w.toUpperCase(), `-${w}`, `${w}?`]).filter(w => re.test(w));
      assert.deepEqual(loose, [], `${c.id}: ${known}`);
    }
  }
});

test('#427: each shipped escaped-defect case has the pattern of its fix subject and a request sanitize leaves as it is', () => {
  const subjects = {
    18: 'fix(verdict): wait for the hand-back to reach the transcript (#18)',
    166: 'fix(risk-tier): close the auth-test and app-form exemption gaps (#166)',
    271: 'fix(guard): the lock hint puts the wrapper right before cargo; an escaped space no longer hides cargo (#271)',
    289: 'fix(gate-catches): sort catches rows by code point, not the machine locale (#289)',
    291: 'fix(rounds): judge notes after #273: omitted findings, quoted paths, judge rounds (#291)',
    310: "fix(verdict): cap judge comments at GitHub's limit and drop saved comments GitHub refuses for good (#310)",
  };
  for (const c of readCases(SHIPPED_CASES, { local: false }).filter(each => each.id.includes('-escaped-'))) {
    const [, pr, fix] = /^pr(\d+)-escaped-(\d+)$/.exec(c.id);
    assert.deepEqual(c.known, [knownPattern(subjects[fix])], c.id);
    assert.equal(sanitize(c.request, { repo: c.repo, pr: Number(pr) }), c.request, c.id);
  }
});
test('every shipped escaped-defect case keeps its prompt free of pull request references', () => {
  const escaped = readCases(SHIPPED_CASES, { local: false }).filter(c => c.id.includes('-escaped-'));
  assert.ok(escaped.length >= 7, String(escaped.length));
  for (const c of escaped) {
    assert.deepEqual(prRefs(judgePrompt(c)), [], c.id);
    assert.doesNotMatch(c.request, /#\d|\bPR\s*#?\d|(?:^|\s)(?:~\/|\/home\/|[A-Z]:\\)/, c.id);
  }
});
