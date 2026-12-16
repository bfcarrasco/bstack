import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newFindings, recordBrowserCheck } from '../plugins/bstack/skills/verify/browser-status.mjs';

const RUNNER = fileURLToPath(new URL('../plugins/bstack/skills/verify/browser-check-run.mjs', import.meta.url));
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const PR = { number: 12, url: 'https://github.com/acme/widgets/pull/12', headRefOid: HEAD, baseRefName: 'main', state: 'OPEN' };
const COMMENT = `${PR.url}#issuecomment-77`;
const found = (...keys) => ({ check: 'href-hash', path: '/', keys: keys.map(key => [key].flat()) });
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
  assert.equal(newFindings([found(['moved', 'b']), found(['a', 'b'])], [found(['a', 'b'])]).length, 1);
  assert.equal(newFindings([found(['edited', 'b'])], [found(['a', 'b'])]).length, 0);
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

const page = body => `<!doctype html><html lang="en"><title>Page</title><style>body { margin: 0 } .btn { display: inline-block; padding: 8px } .wide { inline-size: 2000px; block-size: 9px }</style><body>${body}</body></html>`;
const LINK = '<a href="#">Save</a>';
const sites = {
  base: { '/moved': page(`<main>${LINK}<input name="mail"><p>{{ title }}</p><div class="wide"></div></main>`), '/twice': page(LINK), '/swapped': page('<input name="mail">'), '/ids': page('<i id="a">1</i><i id="a">2</i>') },
  head: { '/moved': page(`<h1>New</h1><section><p><input name="mail" class="field"></p><h2>{{ title }}</h2><div><div class="wide"></div></div><a class="button" href="#">Save</a></section>`), '/twice': page(LINK + LINK), '/swapped': page('<input name="phone">'), '/ids': page('<i id="a">1</i><i id="a">2</i><i id="a">3</i>'), '/added': page(LINK), '/clean': page('<h1>Clean</h1>'), '/never': null },
};
const long = letter => letter.repeat(400);
const form = (name, field) => `<form class="${name}" style="inline-size: 2000px"><input type="hidden" name="${field}"><b>Go</b><script>document.querySelector('[name=id]').self = document.querySelector('[name=id]')</script></form>`;
const IMAGE = alt => `<img class="wide" alt="${alt}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E">`;
const PSEUDO = '<style>h1::after { content: ""; display: block; inline-size: 9000px; block-size: 1px }</style><h1>T</h1>';
const RTL = '<script>document.documentElement.dir = "rtl"</script>';
const TABLE = heading => `<table style="inline-size: 2000px"><tr><td>${heading}</td><td>Price</td><td>Stock</td></tr></table>`;
const OVERFLOWS = {
  'another text': [`<p>${long('a')}</p>`, `<h2>${long('b')}</h2>`, 3],
  'a text beside the old one': [`<p>${long('a')}</p>`, `<p>${long('a')}</p><h2>${long('b')}</h2>`, 3],
  'a text in an inline link': [`<p><a class="x" href="/">${long('a')}</a></p>`, `<p><a class="x" href="/">${long('b')}</a></p>`, 3],
  'a text out of an old wide box': ['<main class="wide"></main>', `<main class="wide"><p>${long('b')}</p></main>`, 3],
  'another bare box': ['<div style="inline-size: 2000px">a<i></i></div>', '<div style="inline-size: 2500px">b<i></i></div>', 3],
  'a pseudo-element': [`<p>${long('a')}</p>`, `${PSEUDO}<p>${long('a')}</p>`, 3],
  'another form with a field named id': [form('search', 'id'), form('checkout', 'id'), 3],
  'the same form with a field named id': [form('search', 'id'), `<section>${form('search', 'id')}</section>`, 0],
  'the same text, moved': [`<p>${long('a')}</p>`, `<h1>New</h1><section><div>${long('a')}</div></section>`, 0],
  'a longer text in a scroller': [`<p>${long('a')}</p><div style="overflow-x: auto"><b>${long('c')}</b></div>`, `<p>${long('a')}</p><div style="overflow-x: auto"><b>${long('d')}</b></div>`, 0],
  'another icon button': ['<a class="btn" href="/x"><b>+</b> ' + long('a') + '</a>', '<a class="btn" href="/y"><b>+</b> ' + long('b') + '</a>', 3],
  'another image of one class': [IMAGE('Sofa'), IMAGE('Chair'), 3],
  'a text with side padding, moved': [`<p><code style="padding: 2px 6px">${long('a')}</code></p>`, `<section style="padding: 0 24px"><div><code style="padding: 2px 6px">${long('a')}</code></div></section>`, 0],
  'a closed fixed menu': [`<p>${long('a')}</p>`, `<p>${long('a')}</p><aside style="position: fixed; top: 0; right: 0; inline-size: 300px; transform: translateX(100%)">Menu</aside>`, 0],
  'a wide table, moved': [TABLE('Name'), `<section style="padding: 0 24px">${TABLE('Name')}</section>`, 0],
  'a wide table with an edit on screen': [TABLE('Name'), TABLE('Title'), 0],
  'words edited before the old long one': [`<p>Order ${long('a')}</p>`, `<p>Your order ${long('a')}</p>`, 0],
  'a moved pseudo-element': [PSEUDO, `<section style="padding: 0 24px">${PSEUDO}</section>`, 0],
  'another text, right to left': [`${RTL}<p>${long('a')}</p>`, `${RTL}<p>${long('a')}</p><h2>${long('b')}</h2>`, 3],
  'the same text, right to left, moved': [`${RTL}<p>${long('a')}</p>`, `${RTL}<section style="padding: 0 24px"><p>${long('a')}</p></section>`, 0],
  'the same pseudo-element': [PSEUDO, `<p>New</p>${PSEUDO}`, 0],
};
for (const [i, [base, head]] of Object.values(OVERFLOWS).entries()) {
  sites.base[`/overflow-${i}`] = page(base);
  sites.head[`/overflow-${i}`] = page(head);
}
const servers = {};
for (const [name, routes] of Object.entries(sites)) {
  const server = http.createServer((req, res) => {
    const body = routes[req.url];
    if (body === null) return;
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body ?? 'not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers[name] = server;
}
const originOf = name => `http://127.0.0.1:${servers[name].address().port}`;

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-status-'));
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

function runner(...args) {
  fs.rmSync(calls, { force: true });
  const child = spawn(process.execPath, [RUNNER, originOf('head'), ...args], { cwd: repo, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const out = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => { out[stream] += chunk; });
  return new Promise(resolve => child.on('close', code => {
    const posts = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    resolve({ ...out, code, posts, post: posts.flat().join(' ') });
  }));
}

const probe = await runner('/clean');
const skip = (process.platform === 'win32' && 'Windows cannot run the fake gh, a shebang script, without a shell')
  || (/no Chrome or Edge found/.test(probe.stderr) && 'no Chrome or Edge on this machine; set BROWSER_CHECK_BROWSER to run the browser tests');

test('#531: in a browser, findings that only moved or were restyled are the base\'s own', { skip }, async () => {
  const run = await runner('/moved', '--pr', '12', '--base', originOf('base'));
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.match(run.post, /state=success .*description=1 page checked, 0 new findings: \/moved/);
  assert.ok(JSON.parse(run.stdout).findings.length >= 4);
});

test('#531: in a browser, a second equal finding, another input, a third duplicate id and a page the base lacks are new', { skip }, async () => {
  const run = await runner('/twice', '/swapped', '/ids', '/added', '--pr', '12', '--base', originOf('base'));
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.post, /state=failure .*4 pages checked, 4 new findings/);
  assert.deepEqual(JSON.parse(run.stdout).newFindings.map(f => f.path), ['/twice', '/swapped', '/ids', '/added']);
});

test('#531: in a browser, sideways overflow is new unless the base has the same cause of it', { skip }, async () => {
  const run = await runner(...Object.keys(OVERFLOWS).map((_, i) => `/overflow-${i}`), '--pr', '12', '--base', originOf('base'));
  assert.equal(run.code, 1, run.stderr);
  const { newFindings: added, findings } = JSON.parse(run.stdout);
  const count = (list, i) => list.filter(f => f.path === `/overflow-${i}`).length;
  for (const [i, [name, [, , expected]]] of Object.entries(OVERFLOWS).entries()) {
    assert.equal(count(findings, i), 3, name);
    assert.equal(count(added, i), expected, name);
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
