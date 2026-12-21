import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePatterns, run } from '../tools/check-public-text.mjs';

const REPO = 'someone/public';
const api = {
  [`repos/${REPO}/issues?state=all&per_page=100`]: [
    { number: 1, title: 'Port the Zorblax importer', body: null },
    { number: 2, title: 'Clean', body: 'mentions quux-internal once', pull_request: {} },
    { number: 3, title: 'Clean too', body: 'nothing here' },
  ],
  [`repos/${REPO}/issues/comments?per_page=100`]: [
    { id: 901, issue_url: `https://api.github.com/repos/${REPO}/issues/3`, body: 'as seen in ZORBLAX' },
    { id: 902, issue_url: `https://api.github.com/repos/${REPO}/issues/3`, body: 'fine' },
  ],
  [`repos/${REPO}/pulls/comments?per_page=100`]: [
    { id: 903, pull_request_url: `https://api.github.com/repos/${REPO}/pulls/2`, body: 'zorblax again' },
  ],
  [`repos/${REPO}/pulls/2/reviews?per_page=100`]: [{ id: 904, body: '' }, { id: 905, body: 'Quux-Internal' }],
};
const read = endpoint => {
  if (!(endpoint in api)) throw new Error(`unexpected read ${endpoint}`);
  return api[endpoint];
};
const names = 'zorblax\n\n# a comment line\nquux-?internal\n';
const missing = path.join(os.tmpdir(), 'bstack-no-such-names-file');

function scan(options) {
  const lines = [];
  const code = run({ read, defaultFile: missing, env: {}, log: l => lines.push(l), ...options, args: ['--repo', REPO, ...(options.args ?? [])] });
  return { code, out: lines.join('\n') };
}

test('every title, body, comment, review comment and review is scanned; a hit names place and pattern index', () => {
  const { code, out } = scan({ env: { BSTACK_PRIVATE_NAMES: names } });
  assert.equal(code, 1);
  assert.deepEqual(out.split('\n').slice(0, -1), [
    '#1 issue title: pattern 0',
    '#2 pr body: pattern 1',
    '#3 issue comment 901: pattern 0',
    '#2 pr review comment 903: pattern 0',
    '#2 pr review 905: pattern 1',
  ]);
  assert.match(out, /5 hits in 3 issues and PRs of someone\/public: #1 #2 #3$/);
});

test('the output never contains the matched text or the pattern', () => {
  const { out } = scan({ env: { BSTACK_PRIVATE_NAMES: names } });
  assert.doesNotMatch(out, /zorblax|quux/i);
});

test('no list: exit 0 and say nothing was checked, without reading the API', () => {
  const { code, out } = scan({ read: () => assert.fail('read without a list') });
  assert.equal(code, 0);
  assert.match(out, /nothing was checked/);
});

test('--require-list: no list is exit 2 with a message, a list that holds no pattern too, a real list is unaffected', () => {
  const none = scan({ args: ['--require-list'], read: () => assert.fail('read without a list') });
  assert.equal(none.code, 2);
  assert.match(none.out, /no private-name list/i);
  assert.equal(scan({ args: ['--require-list'], env: { BSTACK_PRIVATE_NAMES: '# only a comment' }, read: () => assert.fail('read') }).code, 2);
  assert.equal(scan({ args: ['--require-list'], env: { BSTACK_PRIVATE_NAMES: names } }).code, 1);
});

test('--names wins over the env variable, which wins over the default file', () => {
  const dir = tempFolder('public-text-');
  const file = path.join(dir, 'names.txt');
  fs.writeFileSync(file, 'nomatchanywhere\n');
  const defaultFile = path.join(dir, 'default.txt');
  fs.writeFileSync(defaultFile, 'zorblax\n');
  assert.equal(scan({ args: ['--names', file], env: { BSTACK_PRIVATE_NAMES: names } }).code, 0);
  assert.equal(scan({ env: { BSTACK_PRIVATE_NAMES: 'nomatchanywhere' }, defaultFile }).code, 0);
  assert.equal(scan({ defaultFile }).code, 1);
  assert.deepEqual(scan({ args: ['--names', path.join(dir, 'absent.txt')] }), { code: 2, out: 'cannot read the private-name list: ENOENT' });
});

test('a clean repo exits 0 and says how much it read', () => {
  const { code, out } = scan({ env: { BSTACK_PRIVATE_NAMES: 'nomatchanywhere' } });
  assert.equal(code, 0);
  assert.match(out, /^No private name in 11 texts of someone\/public \(1 patterns\)\.$/);
});

test('an invalid pattern exits 2 and names its index, not its text', () => {
  const { code, out } = scan({ env: { BSTACK_PRIVATE_NAMES: 'zorblax\nsecret(unclosed' } });
  assert.equal(code, 2);
  assert.match(out, /pattern 1 is not a valid regular expression/);
  assert.doesNotMatch(out, /secret/);
  assert.equal(parsePatterns('  \n# only a comment\n').length, 0);
});
