import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { knownPattern, main, requestOf, sanitize } from '../plugins/bstack/scripts/escaped-cases.mjs';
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
  assert.deepEqual(c.known, ['/\\b(?:total|ignore|discount)/i']);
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

test('the known pattern takes the content words of the fix subject', () => {
  const known = pattern(knownPattern('fix(verdict): wait for the hand-back to reach the transcript (#18)'));
  assert.ok(known.test('The hand back payload is never read'));
  assert.ok(known.test('the transcripts are not found'));
  assert.ok(!known.test('the risk tier is wrong'));
  assert.equal(knownPattern('fix: the one (#3)'), null);
});

test('every shipped escaped-defect case keeps its prompt free of pull request references', () => {
  const escaped = readCases(SHIPPED_CASES, { local: false }).filter(c => c.id.includes('-escaped-'));
  assert.ok(escaped.length >= 7, String(escaped.length));
  for (const c of escaped) {
    assert.deepEqual(prRefs(judgePrompt(c)), [], c.id);
    assert.doesNotMatch(c.request, /#\d|\bPR\s*#?\d|(?:^|\s)(?:~\/|\/home\/|[A-Z]:\\)/, c.id);
  }
});
