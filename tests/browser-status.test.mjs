import { tempFolder } from './temp.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newFindings, recordBrowserCheck } from '../plugins/bstack/skills/verify/browser-status.mjs';
import { findBrowser } from '../plugins/bstack/skills/verify/find-browser.mjs';

const STATUS = fileURLToPath(new URL('../plugins/bstack/skills/verify/browser-status.mjs', import.meta.url));
const RUNNER = fileURLToPath(new URL('../plugins/bstack/skills/verify/browser-check-run.mjs', import.meta.url));
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const PR = { number: 12, url: 'https://github.com/acme/widgets/pull/12', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN' };
const COMMENT = `${PR.url}#issuecomment-77`;
const found = (...keys) => ({ check: 'href-hash', path: '/', keys });
const overflow = (width, scrollWidth, path = '/') => ({ check: 'overflow', path, width, scrollWidth, clientWidth: width, elements: [] });
const report = (...findings) => async () => ({ findings, breakpoints: [] });
const hangs = async () => { throw new Error('no result within 120 s'); };

async function record({ pages = ['/', '/orders'], head = report(), base, states = [{}], ghError } = {}) {
  const [before, then = before] = states.map(s => ({ head: HEAD, tree: '', pr: PR, ...s }));
  let now = before;
  const seen = { writes: [], warned: [], printed: [], inspected: 0 };
  const inspectHead = async () => {
    seen.inspected++;
    now = then;
    return head();
  };
  seen.code = await recordBrowserCheck({ pr: '12', pages, inspectHead, inspectBase: base }, {
    git: args => (args[0] === 'status' ? now.tree : now.head),
    gh: args => {
      if (args[1] === 'view') {
        if (!now.pr) throw new Error('no pull requests found');
        return JSON.stringify(now.pr);
      }
      if (ghError) throw new Error(ghError);
      seen.writes.push(args);
      return args[1] === 'comment' ? `${COMMENT}\n` : '{}';
    },
    print: value => seen.printed.push(value),
    warn: line => seen.warned.push(line),
  });
  const status = seen.writes.find(a => a[0] === 'api');
  const fields = status && Object.fromEntries(status.filter(a => /^\w+=/.test(a)).map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  return { ...seen, endpoint: status?.[1], status: fields };
}

test('#531: a run without new findings posts success on the head, with the pages and the count', async () => {
  const run = await record({ head: report(found('x')), base: report(found('x')) });
  assert.equal(run.code, 0);
  assert.equal(run.endpoint, `repos/acme/widgets/statuses/${HEAD}`);
  assert.deepEqual(run.status, { state: 'success', context: 'bstack/browser', description: '2 pages checked, 0 new findings: / /orders', target_url: PR.url });
  assert.deepEqual(run.printed[0].findings, [{ check: 'href-hash', path: '/' }]);
});

test('#531: a finding the base lacks posts failure, and without a base every finding is new', async () => {
  const added = await record({ pages: ['/'], head: report(found('x'), found('y')), base: report(found('x')) });
  assert.equal(added.code, 1);
  assert.equal(added.status.state, 'failure');
  assert.equal(added.status.description, '1 page checked, 1 new finding: /');
  const noBase = await record({ head: report(found('x'), found('y')) });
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

test('#531: nothing is posted, and nothing checked, unless the tree is clean and its commit is the pushed head of an open PR', async () => {
  for (const [state, why] of [
    [{ tree: ' M app.css\n' }, /uncommitted or untracked changes/],
    [{ tree: '?? new.css\n' }, /uncommitted or untracked changes/],
    [{ head: OTHER }, /head bbbbbbb differs from the PR head aaaaaaa/],
    [{ pr: { ...PR, state: 'MERGED' } }, /no open PR/],
    [{ pr: null }, /no PR \(no pull requests found\)/],
  ]) {
    const run = await record({ states: [state] });
    assert.equal(run.code, 2);
    assert.deepEqual(run.writes, []);
    assert.equal(run.inspected, 0);
    assert.match(run.warned.join('\n'), why);
  }
});

test('#531: nothing is posted when the tree or the head changed during the run', async () => {
  for (const then of [{ tree: ' M app.css\n' }, { pr: { ...PR, headRefOid: OTHER } }, { head: OTHER, pr: { ...PR, headRefOid: OTHER } }]) {
    const run = await record({ states: [{}, then] });
    assert.equal(run.code, 2);
    assert.deepEqual(run.writes, []);
    assert.match(run.warned.at(-1), /not posted: /);
  }
});

test('#531: a run that ends without a result on the head or the base posts failure and exits 2', async () => {
  for (const run of [await record({ head: hangs }), await record({ base: hangs })]) {
    assert.equal(run.code, 2);
    assert.equal(run.status.state, 'failure');
    assert.match(run.status.description, /^no result: .*: \/ \/orders$/);
    assert.match(run.warned[0], /no result within 120 s/);
  }
});

test('#578: a run that finds no browser posts failure saying so, and exits 2', async () => {
  const nowhere = path.join(tempFolder('nb-'), 'nowhere');
  const run = await record({ head: async () => findBrowser({ env: {}, home: nowhere }) });
  assert.equal(run.code, 2);
  assert.equal(run.status.state, 'failure');
  assert.equal(run.status.description, 'no browser found: / /orders');
  assert.match(run.warned[0], /^no browser found: /);
});

test('#531: pages that do not fit the status are listed whole in a comment it links', async () => {
  const pages = Array.from({ length: 40 }, (_, i) => `/section/page-${i}`);
  const run = await record({ pages });
  const comment = run.writes[0].at(-1);
  assert.equal(run.status.description, '40 pages checked, 0 new findings, listed in the linked comment');
  assert.equal(run.status.target_url, COMMENT);
  for (const page of pages) assert.ok(comment.split('\n').includes(page), page);
  const huge = await record({ pages: Array.from({ length: 9000 }, (_, i) => `/section/page-${i}`) });
  assert.ok(huge.writes[0].at(-1).length < 65536);
});

test('#531: a status GitHub refuses is said, with exit 2', async () => {
  const run = await record({ ghError: 'HTTP 403' });
  assert.equal(run.code, 2);
  assert.match(run.warned.at(-1), /not posted: HTTP 403/);
});

test('#531: the runner refuses a PR run that could not prove the change', () => {
  const origin = 'http://127.0.0.1:9';
  for (const [args, why] of [
    [[origin, '--pr', '12'], /--pr needs the paths/],
    [[origin, '/', '--pr', 'abc'], /--pr takes the PR number/],
    [[origin, '/', '--base', 'http://127.0.0.1:10'], /--base needs --pr/],
    [[origin, '/', '--pr', '12', '--base', origin], /same server/],
    [[origin, '/', '--pr', '12', '--base', 'http://localhost:9'], /same server/],
    [[origin, '/', '--pr', '12', '--base', 'http://0.0.0.0:9'], /same server/],
    [[origin, '/', '--pr', '12', '--base', 'http://127.0.0.1:10/app'], /takes an origin/],
    [[origin, '/', '--pr', '12', '--widths', '1280'], /leave --widths out/],
    [[origin, '//elsewhere.test/', '--pr', '12'], /elsewhere\.test/],
  ]) {
    const run = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, args.join(' '));
    assert.match(run.stderr, why, args.join(' '));
  }
});

const page = body => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Page</title><style>body { margin: 0 } .btn { display: inline-block; padding: 8px } .wide { inline-size: 2000px; block-size: 9px }</style><body>${body}</body></html>`;
const LINK = '<a href="#">Save</a>';
const sites = {
  base: { '/moved': page(`<main>${LINK}<input name="mail"><p>{{ title }}</p><div class="wide"></div></main>`), '/twice': page(LINK), '/swapped': page('<input name="mail">'), '/ids': page('<i id="a">1</i><i id="a">2</i>') },
  head: { '/moved': page(`<h1>New</h1><section><p><input name="mail" class="field"></p><h2>{{ title }}</h2><div><div class="wide"></div></div><a class="button" href="#">Save</a></section>`), '/twice': page(LINK + LINK), '/swapped': page('<input name="phone">'), '/ids': page('<i id="a">1</i><i id="a">2</i><i id="a">3</i>'), '/added': page(LINK), '/clean': page('<h1>Clean</h1>'), '/never': null },
};
const long = letter => letter.repeat(400);
const box = width => `<div style="inline-size: ${width}px">Box</div>`;
const IMAGE = '<img alt="Sofa" src="{origin}/x.png" style="display: block; inline-size: 2000px; block-size: 9px">';
const TIP = '<style>.tip { position: relative } .tip::after { content: "Delivered on weekdays"; position: absolute; left: 100%; inline-size: 2000px }</style><span class="tip">Delivery</span>';
const RTL = '<script>document.documentElement.dir = "rtl"</script>';
const TABLE = rows => `<main style="min-inline-size: 2000px"><table style="inline-size: 100%">${'<tr><td>Name</td><td align="right">Price</td></tr>'.repeat(rows)}</table></main>`;
const ALL = [375, 768, 1280];
const OVERFLOWS = {
  'a box on a page that had none': ['', box(2000), ALL],
  'a text on a page that had none': ['', `<p>${long('a')}</p>`, ALL],
  'a pseudo-element on a page that had none': ['', TIP, ALL],
  'a wider box beside the old one': [box(2000), box(2000) + box(2100), ALL],
  'a narrower box beside the old one (accepted limit)': [box(2000), box(2000) + box(1900), []],
  'the old box moved further out (accepted limit)': [box(2000), `<section style="padding: 0 24px">${box(2000)}</section>`, ALL],
  'the old box made narrower': [box(2000), box(1900), []],
  'a box the base has at one width only': ['<style>@media (width > 400px) { div { max-inline-size: 100% } }</style>' + box(2000), box(2000), [768, 1280]],
  'another box of the same size': [box(2000), '<h2 class="new" style="inline-size: 2000px">Other</h2>', []],
  'the same text in a flex wrapper': [`<p>${long('a')}</p>`, `<div style="display: flex"><p>${long('a')}</p></div>`, []],
  'the same text in a grid wrapper': [`<p>${long('a')}</p>`, `<div style="display: grid"><p>${long('a')}</p></div>`, []],
  'the same image with an absolute address': [IMAGE, IMAGE, []],
  'one more row in an old wide table': [TABLE(1), TABLE(2), []],
  'a wider box, right to left': [RTL + box(2000), RTL + box(2100), ALL],
  'the same box, right to left': [RTL + box(2000), RTL + box(2000), []],
};
for (const [i, [base, head]] of Object.values(OVERFLOWS).entries()) {
  sites.base[`/overflow-${i}`] = page(base);
  sites.head[`/overflow-${i}`] = page(head);
}
const INDENTED = indent => page(`<p>{{ a${indent}}}</p><a href="#" title="Save${indent}it">Save${indent}it</a><input placeholder="Your${indent}mail">`);
sites.base['/indented'] = INDENTED('\n  ');
sites.head['/indented'] = INDENTED('\n      ');
const withIds = (input, link) => page(`<input id="${input}"><a id="${link}" href="#">Save</a>`);
const IDS = {
  'a generated id': [withIds(':r1:', 'menu-:r1:'), withIds(':r2:', 'menu-:r2:'), 0],
  'a generated id without a digit': [withIds('_R_9dm_', 'a'), withIds('_R_bdm_', 'b'), 0],
  'another word': [withIds('mail', 'save'), withIds('phone', 'send'), 0],
  'another name and text': [withIds('a', 'b'), page('<input id="a" name="mail"><a id="b" href="#">Send</a>'), 2],
  'one more of each': [withIds(':r1:', ':r2:'), page('<input id=":r1:"><input id=":r2:"><a id=":r3:" href="#">Save</a><a id=":r4:" href="#">Save</a>'), 2],
};
for (const [i, [base, head]] of Object.values(IDS).entries()) {
  sites.base[`/ids-${i}`] = base;
  sites.head[`/ids-${i}`] = head;
}
const LATE = `document.body.insertAdjacentHTML('beforeend', '<a href="#">Late</a><div style="inline-size: 3000px">Late</div>')`;
sites.head['/late'] = page(`<h1>Late</h1><script>addEventListener('load', () => setTimeout(() => { ${LATE} }, 600))</script>`);
sites.head['/late-fetch'] = page(`<h1>Late</h1><script>setTimeout(async () => { await fetch('/slow'); ${LATE} }, 300)</script>`);
sites.head['/late-data'] = page(`<h1>Late</h1><script>setTimeout(async () => { const answer = await fetch('/locked/slow'); if (answer.ok) { ${LATE} } }, 300)</script>`);
sites.head['/late-idle'] = page(`<h1>Late</h1><script>addEventListener('load', () => requestAnimationFrame(() => requestAnimationFrame(() => { ${LATE} })))</script>`);
sites.head['/too-late'] = page(`<h1>Late</h1><script>setTimeout(() => { ${LATE} }, 5000)</script>`);
sites.head['/busy'] = page('<h1>Busy</h1><script>const again = () => setTimeout(again, 20); again(); fetch("/never")</script>');
for (const n of [1, 2]) sites.head[`/polls-${n}`] = page('<h1>Polls</h1><script>setInterval(() => fetch("/slow"), 1800)</script>');
sites.head['/stuck'] = page('<h1>Stuck</h1><script>addEventListener("load", () => setTimeout(() => { for (;;); }, 100))</script>');
sites.head['/leaves'] = page('<h1>Leaves</h1><script>setTimeout(() => { location.href = "/clean"; }, 300)</script>');
sites.head['/slow'] = page('slow');
const REDIRECTS = { '/admin': '/clean' };
const servers = {};
for (const [name, routes] of Object.entries(sites)) {
  const server = http.createServer(async (req, res) => {
    const url = req.url.replace(/^\/locked/, '') || '/';
    if (url !== req.url && req.headers.authorization !== `Basic ${btoa('user:p@ss')}`) return res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end();
    if (REDIRECTS[url]) return res.writeHead(302, { location: REDIRECTS[url] }).end();
    const body = routes[url];
    if (body === null) return;
    if (url === '/slow') await new Promise(resolve => setTimeout(resolve, 400));
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body?.replaceAll('{origin}', `http://${req.headers.host}`) ?? 'not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers[name] = server;
}
const originOf = name => `http://127.0.0.1:${servers[name].address().port}`;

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
  for (const server of Object.values(servers)) {
    server.closeAllConnections();
    server.close();
  }
  for (const dir of [repo, bin]) fs.rmSync(dir, { recursive: true, force: true });
});

const runner = (...args) => runnerAt(originOf('head'), ...args);

function runnerAt(...args) {
  return runnerWith({ ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, ...args);
}

function runnerWith(env, ...args) {
  fs.rmSync(calls, { force: true });
  const child = spawn(process.execPath, [RUNNER, ...args], { cwd: repo, env });
  const out = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => { out[stream] += chunk; });
  return new Promise(resolve => child.on('close', code => {
    const posts = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    resolve({ ...out, code, posts, post: posts.flat().join(' ') });
  }));
}

const hasNoBrowser = async () => /^no browser found/.test((await runner('/clean')).stderr);
const skip = await hasNoBrowser() && 'no browser on this machine; set BROWSER_CHECK_BROWSER to run the browser tests';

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

test('#578: the runner on a machine without a browser posts failure with no browser found, and exits 2', { skip: process.platform === 'darwin' && 'macOS candidates are fixed /Applications paths' }, async () => {
  const tools = path.join(bin, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  const git = process.env.PATH.split(path.delimiter).map(dir => path.join(dir, 'git')).find(file => fs.existsSync(file));
  fs.symlinkSync(git, path.join(tools, 'git'));
  const run = await runnerWith({ PATH: [bin, tools].join(path.delimiter), HOME: path.join(bin, 'nowhere'), TMPDIR: process.env.TMPDIR }, originOf('head'), '/clean', '--pr', '12');
  assert.equal(run.code, 2, run.stderr);
  assert.match(run.stderr, /^no browser found: /m);
  assert.match(run.post, /state=failure .*description=no browser found: \/clean/);
});

test('#531: in a browser, findings that only moved or were restyled are the base\'s own', { skip }, async () => {
  const run = await runner('/moved', '--pr', '12', '--base', originOf('base'));
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.match(run.post, /state=success .*description=1 page checked, 0 new findings: \/moved/);
  assert.ok(JSON.parse(run.stdout).findings.length >= 4);
});

test('#531: in a browser, findings whose line breaks were only indented further are the base\'s own', { skip }, async () => {
  const run = await runner('/indented', '--pr', '12', '--base', originOf('base'));
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.equal(JSON.parse(run.stdout).findings.length, 3);
});

test('#531: in a browser, a second equal finding, another input, a third duplicate id and a page the base lacks are new', { skip }, async () => {
  const run = await runner('/twice', '/swapped', '/ids', '/added', '--pr', '12', '--base', originOf('base'));
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.post, /state=failure .*4 pages checked, 4 new findings/);
  assert.deepEqual(JSON.parse(run.stdout).newFindings.map(f => f.path), ['/twice', '/swapped', '/ids', '/added']);
});

test('#531: in a browser, sideways overflow is compared per page and width by its size alone', { skip }, async () => {
  const run = await runner(...Object.keys(OVERFLOWS).map((_, i) => `/overflow-${i}`), '--pr', '12', '--base', originOf('base'));
  assert.equal(run.code, 1, run.stderr);
  const { newFindings: added, findings } = JSON.parse(run.stdout);
  const widths = (list, i) => list.filter(f => f.path === `/overflow-${i}`).map(f => f.width);
  for (const [i, [name, [, , expected]]] of Object.entries(OVERFLOWS).entries()) {
    assert.deepEqual(widths(findings, i), ALL, name);
    assert.deepEqual(widths(added, i), expected, name);
  }
});

test('#531: in a browser, a page that does not load, a page that never answers and a base that is down post failure', { skip }, async () => {
  for (const args of [['/clean', '/gone'], ['/never', '--timeout', '8'], ['/clean', '--base', 'http://127.0.0.1:9']]) {
    const run = await runner(...args, '--pr', '12');
    assert.equal(run.code, 2, args.join(' '));
    assert.match(run.post, /state=failure .*no result/, args.join(' '));
  }
});

test('#531: in a browser, a run without --pr writes nothing to GitHub and prints no comparison', { skip }, async () => {
  const run = await runner('/twice');
  assert.equal(run.code, 1);
  assert.deepEqual(run.posts, []);
  const printed = JSON.parse(run.stdout);
  assert.deepEqual(Object.keys(printed), ['findings', 'breakpoints']);
  assert.deepEqual(Object.keys(printed.findings[0]), ['path', 'check', 'element', 'text']);
});

test('#559: in a browser, an input or a dead link is new by what it is and how many there are, not by its id', { skip }, async () => {
  const run = await runner(...Object.keys(IDS).map((_, i) => `/ids-${i}`), '--pr', '12', '--base', originOf('base'));
  const { newFindings: added } = JSON.parse(run.stdout);
  for (const [i, [name, [, , expected]]] of Object.entries(IDS).entries()) assert.equal(added.filter(f => f.path === `/ids-${i}`).length, expected, name);
});

test('#559: in a browser, what a page adds shortly after loading is found at every width and posts failure', { skip }, async () => {
  for (const path of ['/late', '/late-fetch', '/late-idle']) {
    const run = await runner(path, '--pr', '12');
    assert.equal(run.code, 1, path + run.stderr);
    assert.match(run.post, /state=failure .*4 new findings/);
    const { findings } = JSON.parse(run.stdout);
    assert.deepEqual(findings.filter(f => f.check === 'overflow').map(f => f.width), ALL);
    assert.equal(findings.filter(f => f.check === 'href-hash').length, 1);
  }
});

test('#559: in a browser, a page that never rests or adds content too late is still checked', { skip }, async () => {
  const run = await runner('/busy', '/too-late', '--pr', '12');
  assert.equal(run.code, 0, run.stdout + run.stderr);
});

test('#559: in a browser, the wait for pages that keep polling does not use up --timeout, and a page that hangs in it still does', { skip }, async () => {
  const polls = await runner('/polls-1', '/polls-2', '--timeout', '10', '--pr', '12');
  assert.equal(polls.code, 0, polls.stdout + polls.stderr);
  const stuck = await runner('/stuck', '--timeout', '5', '--pr', '12');
  assert.equal(stuck.code, 2, stuck.stdout);
  assert.match(stuck.stderr, /no result within 5 s/);
});

test('#559: in a browser, a page that leaves for another one shortly after loading is no success', { skip }, async () => {
  const run = await runner('/leaves', '--pr', '12');
  assert.equal(run.code, 2, run.stdout);
  assert.match(run.stderr, /\/leaves redirected to \/clean/);
});

test('#644: in a browser, a page that redirects within its origin posts success and names both paths', { skip }, async () => {
  const run = await runner('/admin', '/clean', '--pr', '12');
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.post, /state=success .*description=2 pages checked, 0 new findings: \/admin \(lands on \/clean\) \/clean/);
  assert.deepEqual(JSON.parse(run.stdout).redirects, [{ path: '/admin', landed: '/clean' }]);
});

test('#559: in a browser, a basic-auth login in the address opens the head and the base, and is not posted', { skip }, async () => {
  const withLogin = name => originOf(name).replace('//', '//user:p%40ss@');
  for (const base of [originOf('base'), withLogin('base')]) {
    const run = await runnerAt(withLogin('head'), '/locked/moved', '--pr', '12', '--base', base);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.match(run.post, /state=success .*0 new findings: \/locked\/moved/);
    assert.doesNotMatch(run.post, /user|p%40ss|p@ss/);
  }
  const drawn = await runnerAt(withLogin('head'), '/locked/late-data', '--pr', '12');
  assert.match(drawn.post, /state=failure .*4 new findings/, drawn.stdout + drawn.stderr);
  for (const origin of [originOf('head'), originOf('head').replace('//', '//user:wrong@')]) {
    const refused = await runnerAt(origin, '/locked/moved', '--pr', '12');
    assert.equal(refused.code, 2, refused.stdout);
    assert.match(refused.stderr, /401/);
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
