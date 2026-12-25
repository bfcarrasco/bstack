import { tempFolder } from './temp.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newFindings, recordBrowserCheck } from '../plugins/bstack/skills/verify/browser-status.mjs';

const STATUS = fileURLToPath(new URL('../plugins/bstack/skills/verify/browser-status.mjs', import.meta.url));
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const PR = { number: 12, url: 'https://github.com/acme/widgets/pull/12', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN' };
const COMMENT = `${PR.url}#issuecomment-77`;
const found = (...keys) => ({ check: 'href-hash', path: '/', keys });
const overflow = (width, scrollWidth, path = '/') => ({ check: 'overflow', path, width, scrollWidth, clientWidth: width, elements: [] });
const report = (...findings) => ({ findings, breakpoints: [] });

function record({ pages = ['/', '/orders'], head = report(), base, state = {}, ghError } = {}) {
  const now = { head: HEAD, tree: '', pr: PR, ...state };
  const seen = { writes: [], warned: [], printed: [] };
  seen.code = recordBrowserCheck({ pr: '12', sha: HEAD, head: { ...head, pages }, base }, {
    git: args => (args[0] === 'status' ? now.tree : now.head),
    gh: args => {
      if (args[1] === 'view') {
        if (!now.pr) throw new Error('no pull requests found');
        return JSON.stringify(now.pr);
      }
      if (ghError) throw new Error(ghError);
      seen.writes.push(args);
      return args[1] === 'comment' ? `${COMMENT}\n` : '';
    },
    print: printed => seen.printed.push(printed),
    warn: line => seen.warned.push(line),
  });
  const status = seen.writes.find(a => a[0] === 'api');
  const fields = status && Object.fromEntries(status.filter(a => /^\w+=/.test(a)).map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  return { ...seen, endpoint: status?.[1], status: fields };
}

test('#531: a run without new findings posts success on the head, with the pages and the count', () => {
  const run = record({ head: report(found('x')), base: report(found('x')) });
  assert.equal(run.code, 0);
  assert.equal(run.endpoint, `repos/acme/widgets/statuses/${HEAD}`);
  assert.deepEqual(run.status, { state: 'success', context: 'bstack/browser', description: '2 pages checked, 0 new findings: / /orders', target_url: PR.url });
  assert.deepEqual(run.printed[0].findings, [{ check: 'href-hash', path: '/' }]);
});

test('#531: a finding the base lacks posts failure, and without a base every finding is new', () => {
  const added = record({ pages: ['/'], head: report(found('x'), found('y')), base: report(found('x')) });
  assert.equal(added.code, 1);
  assert.equal(added.status.state, 'failure');
  assert.equal(added.status.description, '1 page checked, 1 new finding: /');
  const noBase = record({ head: report(found('x'), found('y')) });
  assert.equal(noBase.status.state, 'failure');
  assert.match(noBase.status.description, /2 new findings/);
});

test('#531: two equal findings where the base has one are one new, and a finding with more places than the base has is new', () => {
  assert.equal(newFindings([found('x'), found('x')], [found('x')]).length, 1);
  assert.equal(newFindings([found('x')], [found('x'), found('x')]).length, 0);
  assert.equal(newFindings([found('x', 'x')], [found('x')]).length, 1);
  assert.equal(newFindings([found('x', 'y')], [found('y', 'x', 'z')]).length, 0);
});

test('#531: overflow is new only where the base page does not overflow at that width, or overflows less', () => {
  const base = [overflow(375, 500), overflow(768, 900, '/other')];
  assert.deepEqual(newFindings([overflow(375, 500)], base), []);
  assert.deepEqual(newFindings([overflow(375, 400)], base), []);
  for (const added of [overflow(375, 501), overflow(768, 800), overflow(375, 400, '/other')]) assert.deepEqual(newFindings([added], base), [added]);
  assert.equal(newFindings([overflow(375, 376)], []).length, 1);
});

test('#531: nothing is posted unless the tree is clean and its commit is the pushed head of an open PR', () => {
  for (const [state, why] of [
    [{ tree: ' M app.css\n' }, /uncommitted or untracked changes/],
    [{ tree: '?? new.css\n' }, /uncommitted or untracked changes/],
    [{ head: OTHER }, /the pages were measured at a{40}, and HEAD is b{40}/],
    [{ pr: { ...PR, headRefOid: OTHER } }, /head aaaaaaa differs from the PR head bbbbbbb/],
    [{ pr: { ...PR, state: 'MERGED' } }, /no open PR/],
    [{ pr: null }, /no PR \(no pull requests found\)/],
  ]) {
    const run = record({ state });
    assert.equal(run.code, 2);
    assert.deepEqual(run.writes, []);
    assert.deepEqual(run.printed, []);
    assert.match(run.warned.join('\n'), why);
  }
});

test('#531: pages that do not fit the status are listed whole in a comment it links', () => {
  const pages = Array.from({ length: 40 }, (_, i) => `/section/page-${i}`);
  const run = record({ pages });
  const comment = run.writes[0].at(-1);
  assert.equal(run.status.description, '40 pages checked, 0 new findings, listed in the linked comment');
  assert.equal(run.status.target_url, COMMENT);
  for (const page of pages) assert.ok(comment.split('\n').includes(page), page);
  const huge = record({ pages: Array.from({ length: 9000 }, (_, i) => `/section/page-${i}`) });
  assert.ok(huge.writes[0].at(-1).length < 65536);
});

test('#531: a status GitHub refuses is said, with exit 2', () => {
  const run = record({ ghError: 'HTTP 403' });
  assert.equal(run.code, 2);
  assert.match(run.warned.at(-1), /not posted: HTTP 403/);
});

const repo = tempFolder('browser-status-');
const bin = path.join(repo, '..', `${path.basename(repo)}-bin`);
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim();
git('init', '-q');
git('commit', '-q', '--allow-empty', '-m', 'start');
const commit = git('rev-parse', 'HEAD');
fs.mkdirSync(bin);
const calls = path.join(bin, 'calls');
fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[1] === 'view') console.log(${JSON.stringify(JSON.stringify({ ...PR, headRefOid: commit }))});
else require('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
`, { mode: 0o755 });

after(() => {
  for (const dir of [repo, bin]) fs.rmSync(dir, { recursive: true, force: true });
});

function postResults(head, { base, sha = commit, pr = '12' } = {}) {
  const dir = tempFolder('results-');
  const save = (name, results) => results.flatMap((result, i) => {
    const file = path.join(dir, `${name}-${i}.json`);
    fs.writeFileSync(file, typeof result === 'string' ? result : JSON.stringify(result));
    return [`--${name}`, file];
  });
  fs.rmSync(calls, { force: true });
  const run = spawnSync(process.execPath, [STATUS, '--pr', pr, '--sha', sha, ...save('head', head), ...save('base', base ?? [])], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  return { ...run, post: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '' };
}
const measured = (pages, ...findings) => ({ origin: 'http://head.localhost:4000', pages, widths: [375, 768, 1280], statics: true, findings });
const onBase = result => ({ ...result, origin: 'http://base.localhost:4001' });
const inPlace = (width, ...findings) => ({ ...measured(['/'], ...findings), widths: [width], statics: width === 375 });

test('#867: measured results post success without new findings and failure with one, and results of several files count together', () => {
  const old = measured(['/'], found('x'), overflow(375, 500));
  const same = postResults([old], { base: [onBase(old)] });
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.post, /state=success.*description=1 page checked, 0 new findings: \//);
  const more = postResults([old, measured(['/orders'], overflow(1280, 1300, '/orders'))], { base: [onBase(old)] });
  assert.equal(more.status, 1, more.stderr);
  assert.match(more.post, /state=failure.*description=2 pages checked, 1 new finding: \/ \/orders/);
  assert.match(postResults([old]).post, /2 new findings/);
});

test('#867: a result that is missing, malformed or measured at another commit posts nothing and exits 2', () => {
  const clean = measured(['/']);
  for (const [head, options, why] of [
    [['not json'], {}, /is no result of browser-check\.js/],
    [['null'], {}, /names no page/],
    [[''], {}, /is no result/],
    [[{ findings: [] }], {}, /names no page/],
    [[{ ...clean, origin: undefined }], {}, /`origin` is missing/],
    [[{ ...clean, widths: [] }], {}, /`widths` names no width/],
    [[{ ...clean, statics: undefined }], {}, /`statics` is missing/],
    [[measured([])], {}, /names no page/],
    [[measured(['orders'])], {}, /names no page/],
    [[{ ...clean, findings: undefined }], {}, /`findings` is missing/],
    [[measured(['/'], null)], {}, /a finding lacks/],
    [[measured(['/'], { check: 'href-hash', path: '/' })], {}, /keys: true/],
    [[measured(['/'], { ...overflow(375, 500), scrollWidth: '500' })], {}, /a finding lacks/],
    [[measured(['/'], overflow(375, 500, '/other'))], {}, /a finding lacks/],
    [[clean], { base: ['{}'] }, /names no page/],
    [[clean], { sha: OTHER }, /not posted: the pages were measured at bbbb/],
    [[clean], { sha: 'main' }, /usage/],
    [[clean], { pr: 'abc' }, /usage/],
    [[], {}, /usage/],
  ]) {
    const run = postResults(head, options);
    assert.equal(run.status, 2, String(why));
    assert.match(run.stderr, why);
    assert.equal(run.post, '', String(why));
  }
});

test('#867: one result per width counts as a whole, and a width, a side or the static checks left out post nothing', () => {
  const all = [inPlace(375, overflow(375, 592)), inPlace(768), inPlace(1280)];
  const clean = [inPlace(375), inPlace(768), inPlace(1280)];
  const whole = postResults(all, { base: clean.map(onBase) });
  assert.equal(whole.status, 1, whole.stderr);
  assert.match(whole.post, /state=failure.*1 page checked, 1 new finding/);
  for (const [head, base, why] of [
    [all.slice(1), clean.map(onBase), /\/ was not measured at 375 px/],
    [all.slice(2), undefined, /\/ was not measured at 375, 768 px/],
    [clean, clean.slice(0, 2).map(onBase), /\/ was not measured at 1280 px/],
    [all, all, /same server/],
    [all, all.map(r => ({ ...r, origin: 'http://127.0.0.1:4000' })), /same server/],
    [[all[0], onBase(all[1]), all[2]], undefined, /several servers/],
    [all.map(r => ({ ...r, statics: false })), undefined, /exactly one result with \{ statics: true \}/],
    [all.map(r => ({ ...r, statics: true })), undefined, /exactly one result/],
  ]) {
    const run = postResults(head, { base });
    assert.equal(run.status, 2, String(why));
    assert.match(run.stderr, why);
    assert.equal(run.post, '', String(why));
  }
});
