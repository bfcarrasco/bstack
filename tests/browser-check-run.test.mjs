import { tempFolder } from './temp.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser } from '../plugins/bstack/skills/verify/find-browser.mjs';

// No prefix: Chrome's socket path inside the profile stops at 107 characters on Linux.
const shortTemp = () => tempFolder('');
const runner = fileURLToPath(new URL('../plugins/bstack/skills/verify/browser-check-run.mjs', import.meta.url));

test('browser check runner without an origin prints usage and exits 2 before starting a browser', () => {
  const run = spawnSync(process.execPath, [runner], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /usage: node browser-check-run\.mjs <origin>/);
});

test('browser check runner rejects a flag without a value, bad widths, a bad timeout and a non-http origin with usage', () => {
  for (const args of [['http://127.0.0.1:9', '--widths'], ['http://127.0.0.1:9', '--widths', '375,wide'], ['http://127.0.0.1:9', '--timeout', '0'], ['http://127.0.0.1:9', '--timeout', 'soon'], ['not a url'], ['file:///tmp/page.html']]) {
    const run = spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, args.join(' '));
    assert.match(run.stderr, /usage: node browser-check-run\.mjs/, args.join(' '));
  }
});

const macBrowsers = process.platform === 'darwin' && 'macOS candidates are fixed /Applications paths that PATH cannot hide';

const without = (nowhere, tmp) => ({ PATH: nowhere, HOME: nowhere, USERPROFILE: nowhere, PROGRAMFILES: nowhere, 'PROGRAMFILES(X86)': nowhere, LOCALAPPDATA: nowhere, TMPDIR: tmp, TEMP: tmp, TMP: tmp, SystemRoot: process.env.SystemRoot ?? '' });

test('browser check runner without any browser exits 2 and leaves no temp profile', { skip: macBrowsers }, () => {
  const tmp = shortTemp();
  const nowhere = path.join(tmp, 'nowhere');
  const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9'], { encoding: 'utf8', env: without(nowhere, tmp) });
  const left = fs.readdirSync(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^no browser found: /);
  assert.deepEqual(left, []);
});

test('#578: on Linux, the runner starts Chromium from Playwright\'s cache without --browser', { skip: process.platform !== 'linux' && 'the fake browser is a shell script in the Linux layout' }, () => {
  const tmp = shortTemp();
  const home = path.join(tmp, 'home');
  const chrome = path.join(home, '.cache', 'ms-playwright', 'chromium-1140', 'chrome-linux', 'chrome');
  const started = path.join(tmp, 'started');
  fs.mkdirSync(path.dirname(chrome), { recursive: true });
  fs.writeFileSync(chrome, `#!/bin/sh\necho "$@" > '${started}'\nexit 3\n`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9'], { encoding: 'utf8', env: { ...without(path.join(tmp, 'nowhere'), tmp), HOME: home } });
  const args = fs.existsSync(started) && fs.readFileSync(started, 'utf8');
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /browser exited \(3\) before DevTools was ready/);
  assert.match(args, /--headless=new .*--remote-debugging-port=0/);
});

test('browser check runner removes the profiles of dead runs and keeps those of live runs', () => {
  const tmp = shortTemp();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const pidReused = `browser-check-${process.pid}-old456`;
  const stale = [`browser-check-${deadPid}-abc123`, 'browser-check-old123', pidReused];
  const live = [`browser-check-${process.pid}-abc123`, 'browser-check-new123'];
  const foreign = ['browser-check-2024-results', 'browser-check-reports', 'browser-check-nomark'];
  for (const name of [...stale, ...live, ...foreign]) {
    fs.mkdirSync(path.join(tmp, name));
    fs.writeFileSync(path.join(tmp, name, name === 'browser-check-nomark' ? 'notes.txt' : 'Local State'), '{}');
  }
  const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
  for (const name of ['browser-check-old123', pidReused, ...foreign]) fs.utimesSync(path.join(tmp, name), twoDaysAgo, twoDaysAgo);
  const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', '--browser', 'no-such-browser-exe'], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  const left = fs.readdirSync(tmp).sort();
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(left, [...live, ...foreign].sort());
});

test('browser check runner with an unknown browser path exits 2 and names the problem', () => {
  const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', '--browser', 'no-such-browser-exe'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /no-such-browser-exe|ENOENT/);
});

test('browser check runner waits for the browser to open DevTools for 30 s even under a shorter --timeout, names that as the cause and removes its profile (#346, #722)', () => {
  const tmp = shortTemp();
  const browser = path.join(tmp, 'silent-browser');
  fs.writeFileSync(browser, `#!${process.execPath}\nsetTimeout(() => {}, 60000);\n`, { mode: 0o755 });
  const profiles = path.join(tmp, 'profiles');
  fs.mkdirSync(profiles);
  const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', '--browser', browser, '--timeout', '1'], { encoding: 'utf8', env: { ...process.env, TMPDIR: profiles, TEMP: profiles, TMP: profiles } });
  const left = fs.readdirSync(profiles);
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /the browser did not open DevTools within 30 s/);
  assert.deepEqual(left, []);
});

const longTemp = () => {
  const base = shortTemp();
  const dir = path.join(base, 'l'.repeat(Math.max(1, 150 - base.length - 1)));
  fs.mkdirSync(dir);
  return dir;
};
const SOCKET_IN_PROFILE = '/org.chromium.Chromium.XXXXXX/SingletonSocket';

test('#641: under a 150-character TMPDIR the runner gives the browser a profile whose socket path stays under 100 bytes, and removes it', () => {
  const tmp = longTemp();
  const seen = path.join(path.dirname(tmp), 'seen');
  const browser = path.join(path.dirname(tmp), 'fake-browser');
  fs.writeFileSync(browser, `#!/bin/sh\nprintf '%s' "$TMPDIR" > '${seen}'\nexit 3\n`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', '--browser', browser], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  const profile = fs.readFileSync(seen, 'utf8');
  const left = fs.readdirSync(tmp);
  const profileLeft = fs.existsSync(profile);
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  assert.equal(tmp.length, 150);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /browser exited \(3\) before DevTools was ready/);
  assert.ok(Buffer.byteLength(profile + SOCKET_IN_PROFILE) < 100, profile);
  assert.equal(profileLeft, false);
  assert.deepEqual(left, []);
});

test('#641: under a 150-character TMPDIR the runner sweeps a dead run\'s profile from the short folder it uses there', () => {
  const tmp = longTemp();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const stale = path.join('/tmp', `browser-check-${deadPid}-abc641`);
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, 'Local State'), '{}');
  try {
    const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', '--browser', 'no-such-browser-exe'], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(fs.existsSync(stale), false);
  } finally {
    fs.rmSync(stale, { recursive: true, force: true });
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
});

const fixture = name => fs.readFileSync(new URL(`fixtures/browser-check/${name}`, import.meta.url));
let releaseHeld;
const held = new Promise(resolve => { releaseHeld = resolve; });
const html = body => (_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(body);
const routes = {
  '/': html(fixture('defects.html')),
  '/clean': html(fixture('clean.html')),
  '/delay': (req, res) => setTimeout(() => html(fixture('defects.html'))(req, res), Number(new URL(req.url, 'http://x').searchParams.get('ms'))),
  '/anchored': html('<!doctype html><html lang="en"><title>Anchored</title><style>body { margin: 0; } div { inline-size: 480px; text-align: end; }</style><body><div><a id="part" href="/clean">Part</a></div></body></html>'),
  '/hanging-image': html('<!doctype html><html lang="en"><title>Hanging image</title><img src="/never" alt=""></html>'),
  '/never': () => server.emit('never-requested'),
  '/unanswered-after-drop': req => req.headers['user-agent'] && req.socket.destroy(),
  '/endless-download': (_, res) => res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment' }).write('x'.repeat(5000)),
  '/held': async (req, res) => {
    server.emit('held-requested');
    await held;
    html(fixture('clean.html'))(req, res);
  },
  '/below-the-fold': html('<!doctype html><html lang="en"><title>Tall</title><body style="margin: 0"><div style="block-size: 5000px"></div><img loading="lazy" src="/lazy.png" alt="" width="10" height="10"></body></html>'),
  '/settings': (_, res) => res.writeHead(302, { location: '/login' }).end(),
  '/admin': (_, res) => res.writeHead(302, { location: '/admin/' }).end(),
  '/admin/': (_, res) => res.writeHead(302, { location: '/land?from=admin' }).end(),
  '/land': html(fixture('defects.html')),
  '/to-login': (_, res) => res.writeHead(302, { location: '/auth/login' }).end(),
  '/login-slash': (_, res) => res.writeHead(302, { location: '/login-slash/' }).end(),
  '/login-slash/': (req, res) => html(LOGIN_FORM)(req, res),
  '/by-query': (req, res) => (req.url.endsWith('?page=login') ? html(LOGIN_FORM)(req, res) : res.writeHead(302, { location: '/by-query?page=login' }).end()),
  '/to-refused-login': (_, res) => res.writeHead(302, { location: '/refused-login' }).end(),
  '/refused-login': (_, res) => res.writeHead(403, { 'content-type': 'text/html' }).end(LOGIN_FORM),
  '/to-hidden-login': (_, res) => res.writeHead(302, { location: '/hidden-login' }).end(),
  '/hidden-login': (req, res) => html(LOGIN_FORM.replace('<form', '<form hidden'))(req, res),
  '/to-login-in': (req, res) => res.writeHead(302, { location: `/login-in?${new URL(req.url, 'http://x').searchParams}` }).end(),
  '/login-in': (req, res) => html(LOGIN_IN[new URL(req.url, 'http://x').searchParams.get('place')].replace('{other site}', `http://localhost:${server.address().port}`))(req, res),
  '/late-login': html('<!doctype html><html lang="en"><title>Sign in</title><script>setTimeout(() => document.body.append(Object.assign(document.createElement("input"), { type: "password" })), 800)</script></html>'),
  '/to-missing': (_, res) => res.writeHead(302, { location: '/gone' }).end(),
  '/to-error': (_, res) => res.writeHead(302, { location: '/error' }).end(),
  '/error': (_, res) => res.writeHead(500, { 'content-type': 'text/html' }).end(fixture('clean.html')),
  '/loop': (_, res) => res.writeHead(302, { location: '/loop/on' }).end(),
  '/loop/on': (_, res) => res.writeHead(302, { location: '/loop' }).end(),
  '/to-elsewhere': (_, res) => res.writeHead(302, { location: `${secureOrigin}/clean` }).end(),
  '/to-elsewhere-and-back': (_, res) => res.writeHead(302, { location: `${secureOrigin}/back` }).end(),
  '/back': (_, res) => res.writeHead(302, { location: `${origin}/clean` }).end(),
  '/to-silent-elsewhere': (_, res) => res.writeHead(302, { location: `${secureOrigin}/never` }).end(),
  '/to-dead-elsewhere': (_, res) => res.writeHead(302, { location: `http://127.0.0.1:${deadPort}/` }).end(),
  '/no-content': (_, res) => res.writeHead(204).end(),
  '/login': html(fixture('clean.html')),
  '/spa': html(String(fixture('clean.html')).replace('</body>', '<script>history.replaceState(null, "", "/spa?tab=home")</script></body>')),
  '/app/docs/a': html(fixture('clean.html')),
  '/alert': html(String(fixture('clean.html')).replace('</body>', '<script>alert("Welcome")</script></body>')),
  '/csp-blocked-style': (_, res) => res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "style-src 'none'" }).end(String(fixture('clean.html')).replace('</body>', '<style>body::after { content: ""; display: block; inline-size: 3000px; block-size: 1px; }</style></body>')),
  '/csp-connect-none': (_, res) => res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "connect-src 'none'" }).end(fixture('clean.html')),
  '/xfo-deny': (_, res) => res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' }).end(fixture('clean.html')),
  '/csp-frame-ancestors-none': (_, res) => res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "frame-ancestors 'none'" }).end(fixture('clean.html')),
  '/query': (req, res) => html(fixture(req.url.endsWith('?v=bad') ? 'defects.html' : 'clean.html'))(req, res),
  '/sized-on-load': html(sizedPage('')),
  '/sized-on-resize': html(sizedPage("addEventListener('resize', size);")),
  '/spa-login': (req, res) => html(SPA_LOGIN_FORM)(req, res),
  '/api/login': async (req, res) => {
    const form = new URLSearchParams(await bodyOf(req));
    if (form.get('user') !== 'demo' || form.get('password') !== 'secret') return res.writeHead(401).end();
    res.writeHead(200, { 'set-cookie': 'session=ok; HttpOnly; Path=/' }).end('ok');
  },
  '/auth/login': signIn,
  '/auth/silent-login': (req, res) => req.method !== 'POST' && html(LOGIN_FORM)(req, res),
  '/auth/account': (req, res) => {
    if (!/(^|; )session=ok(;|$)/.test(req.headers.cookie ?? '')) return res.writeHead(302, { location: '/auth/login' }).end();
    res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" }).end(fixture('defects.html'));
  },
};
function sizedPage(onResize) {
  const size = "const size = () => { document.getElementById('track').style.width = innerWidth + 'px'; }; size();";
  return `<!doctype html><html lang="en"><title>Sized from innerWidth</title><style>body { margin: 0; }</style><body><div id="track" style="block-size: 10px"></div><script>${size} ${onResize}</script></body></html>`;
}
const SPA_LOGIN_FORM = `<!doctype html><html lang="en"><title>Sign in</title><form id="f"><label>User <input name="user" type="text"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>
<script>document.getElementById('f').addEventListener('submit', async event => {
  event.preventDefault();
  const answer = await fetch('/api/login', { method: 'POST', body: new URLSearchParams(new FormData(event.target)) });
  if (answer.ok) history.pushState({}, '', '/app');
});</script></html>`;
const LOGIN_FORM = '<!doctype html><html lang="en"><title>Sign in</title><form method="post"><label>User <input name="user" type="text"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form></html>';
const loginInShadow = mode => `<!doctype html><html lang="en"><title>Sign in</title><app-login></app-login><script>document.querySelector('app-login').attachShadow({ mode: '${mode}' }).innerHTML = '<form><label>Password <input type="password"></label></form>';</script></html>`;
const loginInFrame = attributes => `<!doctype html><html lang="en"><title>Sign in</title><iframe ${attributes} title="Sign in"></iframe></html>`;
const LOGIN_IN = {
  open: loginInShadow('open'),
  closed: loginInShadow('closed'),
  frame: loginInFrame('src="/auth/login"'),
  sandbox: loginInFrame('src="/auth/login" sandbox="allow-forms"'),
  otherSite: loginInFrame('src="{other site}/auth/login"'),
  nested: loginInFrame('src="{other site}/login-in?place=sandbox"'),
  lateFrame: loginInFrame('src="/late-login"'),
  lateOtherSite: loginInFrame('src="{other site}/late-login"'),
  hidden: loginInShadow('open').replace('<app-login>', '<app-login hidden>'),
  hiddenOtherSite: loginInFrame('src="{other site}/auth/login" hidden'),
};
function rewritesPathTo(path) {
  return String(fixture('clean.html')).replace('</body>', `<script>history.replaceState(null, "", "${path}")</script></body>`);
}
function slowToLeave(event) {
  return (req, res) => html(String(fixture('clean.html')).replace('</body>', `<script>addEventListener('${event}', () => { const end = Date.now() + ${Number(new URL(req.url, 'http://x').searchParams.get('ms'))}; while (Date.now() < end); });</script></body>`))(req, res);
}
function fetchLogin(rejected) {
  return `<!doctype html><html lang="en"><title>Sign in</title><form id="f"><label>User <input name="user" type="text"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>
<script>document.getElementById('f').addEventListener('submit', async event => {
  event.preventDefault();
  const answer = await fetch('/rotating/api?rejected=${rejected}', { method: 'POST', body: new URLSearchParams(new FormData(event.target)) });
  if (await answer.text() === 'ok') setTimeout(() => { event.target.hidden = true; }, 500);
});</script></html>`;
}
const typedLogin = (type, crowded) => `<!doctype html><html lang="en"><title>Sign in</title><form method="post">${crowded ? '<label>Find <input name="q" type="search"></label>' : ''}<label>User <input name="user" type="${type}"></label><label>Password <input name="password" type="password"></label>${crowded ? '<label>Note <input name="note" type="text"></label>' : ''}<button>Sign in</button></form></html>`;
let rotations = 0;
function rotating(answer) {
  return (req, res) => {
    res.setHeader('set-cookie', `rotating=${++rotations}; Path=/`);
    return answer(req, res);
  };
}
async function answerRotating(req, res, accept) {
  if (req.method !== 'POST' || !hasCredentials(await formOf(req))) return html(LOGIN_FORM)(req, res);
  res.setHeader('set-cookie', 'rotating=signed-in; Path=/');
  return accept();
}
const formOf = async req => new URLSearchParams(await bodyOf(req));
const hasCredentials = form => form.get('user') === 'demo' && form.get('password') === 'secret';
const openSession = res => res.writeHead(303, { location: '/auth/account', 'set-cookie': 'session=ok; HttpOnly; Path=/' }).end();
async function bodyOf(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}
async function signIn(req, res) {
  if (req.method !== 'POST') return html(LOGIN_FORM)(req, res);
  const form = new URLSearchParams(await bodyOf(req));
  if (form.get('user') !== 'demo' || form.get('password') !== 'secret') return html(LOGIN_FORM)(req, res);
  res.writeHead(303, { location: '/auth/account', 'set-cookie': 'session=ok; HttpOnly; Path=/' }).end();
}
Object.assign(routes, {
  '/adds-slash': html(rewritesPathTo('/adds-slash/')),
  '/drops-slash/': html(rewritesPathTo('/drops-slash')),
  '/moves-away': html(rewritesPathTo('/elsewhere/')),
  '/busy-connections': html(String(fixture('clean.html')).replace('</body>', "<script>addEventListener('load', () => { for (let i = 0; i < 6; i++) fetch(`/delay?ms=8000&i=${i}`); });</script></body>")),
  '/slow-to-leave': slowToLeave('beforeunload'),
  '/slow-to-hide': slowToLeave('pagehide'),
  '/rotating/login': rotating((req, res) => answerRotating(req, res, () => res.writeHead(303, { location: '/rotating/account' }).end())),
  '/rotating/form': rotating(html(LOGIN_FORM.replace('method="post"', 'method="post" action="/rotating/session"'))),
  '/rotating/session': rotating((req, res) => answerRotating(req, res, () => res.writeHead(303, { location: '/rotating/account' }).end())),
  '/rotating/same-url': rotating((req, res) => answerRotating(req, res, () => html('<!doctype html><html lang="en"><title>Home</title><h1>Home</h1></html>')(req, res))),
  '/rotating/fetch': rotating(html(fetchLogin(401))),
  '/rotating/hidden': rotating((req, res) => (req.method === 'POST' ? routes['/rotating/login'] : html(LOGIN_FORM.replace('<form', '<form hidden')))(req, res)),
  '/static-fetch': html(fetchLogin(401)),
  '/telemetry-fetch': html(fetchLogin(401).replace('event.preventDefault();', "event.preventDefault();\n  await fetch('/missing', { method: 'POST', body: 'clicked' });")),
  '/rotating/fetch-200': rotating(html(fetchLogin(200))),
  '/rotating/api': rotating(async (req, res) => {
    const accepted = hasCredentials(await formOf(req));
    if (accepted) res.setHeader('set-cookie', 'rotating=signed-in; Path=/');
    res.writeHead(accepted ? 200 : Number(new URL(req.url, 'http://x').searchParams.get('rejected'))).end(accepted ? 'ok' : 'wrong');
  }),
  '/rotating/account': (req, res) => {
    if (!/rotating=signed-in/.test(req.headers.cookie ?? '')) return rotating((_, r) => r.writeHead(302, { location: '/rotating/login' }).end())(req, res);
    html(fixture('clean.html'))(req, res);
  },
  '/rotating/error-page': rotating(async (req, res) => (req.method === 'POST' ? html('<!doctype html><html lang="en"><title>Wrong</title><p>Wrong password</p></html>') : html(LOGIN_FORM))(req, res)),
  '/button-login': async (req, res) => {
    if (req.method !== 'POST') return html(LOGIN_FORM.replace('<button>Sign in</button>', '<button type="button" name="action" value="show">Show</button><button name="action" value="login">Sign in</button><button name="action" value="reset">Reset</button>'))(req, res);
    const form = await formOf(req);
    return form.getAll('action').join() === 'login' && hasCredentials(form) ? openSession(res) : html(LOGIN_FORM)(req, res);
  },
  '/typed-login': async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const page = html(typedLogin(url.searchParams.get('type'), url.searchParams.has('crowded')));
    if (req.method !== 'POST') return page(req, res);
    const form = await formOf(req);
    return form.get('user') === '4512345678' && form.get('password') === 'secret' ? openSession(res) : page(req, res);
  },
});
const route = (req, res) => (routes[new URL(req.url, 'http://x').pathname] ?? ((_, r) => r.writeHead(404).end('not found')))(req, res);
const server = http.createServer(route);
const firstRequestAt = new Map();
server.on('request', req => firstRequestAt.has(req.url) || firstRequestAt.set(req.url, Date.now()));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const length = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const sequence = (...parts) => der(0x30, ...parts);
function selfSignedCertificate() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsaWithSha256 = sequence(Buffer.from('06082a8648ce3d040302', 'hex'));
  const commonName = sequence(der(0x31, sequence(Buffer.from('0603550403', 'hex'), der(0x0c, Buffer.from('127.0.0.1')))));
  const utcTime = date => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
  const day = 86400000;
  const validity = sequence(utcTime(new Date(Date.now() - day)), utcTime(new Date(Date.now() + day)));
  const serialOne = Buffer.from('020101', 'hex');
  const tbs = sequence(serialOne, ecdsaWithSha256, commonName, validity, commonName, publicKey.export({ type: 'spki', format: 'der' }));
  const signature = der(0x03, Buffer.from([0]), crypto.sign('sha256', tbs, privateKey));
  const cert = sequence(tbs, ecdsaWithSha256, signature).toString('base64').match(/.{1,64}/g).join('\n');
  return { cert: `-----BEGIN CERTIFICATE-----\n${cert}\n-----END CERTIFICATE-----\n`, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
const secureServer = https.createServer(selfSignedCertificate(), route);
await new Promise(resolve => secureServer.listen(0, '127.0.0.1', resolve));
const secureOrigin = `https://127.0.0.1:${secureServer.address().port}`;

after(() => {
  for (const s of [server, secureServer]) {
    s.closeAllConnections();
    s.close();
  }
});

const GIVE_UP_MS = 60000;
function runAsync(args, env = {}) {
  const started = Date.now();
  const child = spawn(process.execPath, [runner, ...args], { env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const giveUp = setTimeout(() => child.kill('SIGKILL'), GIVE_UP_MS);
  const done = new Promise(resolve => child.on('close', status => {
    clearTimeout(giveUp);
    resolve({ status, stdout, stderr, seconds: (Date.now() - started) / 1000, endedAt: Date.now() });
  }));
  return Object.assign(done, { child });
}

const requestBeforeExit = (page, running) => Promise.race([
  once(server, `${page}-requested`),
  running.then(run => { throw new Error(`the runner ended with exit ${run.status} before it asked for /${page}:\n${run.stderr}`); }),
]);

const closed = http.createServer();
await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
const deadPort = closed.address().port;
await new Promise(resolve => closed.close(resolve));
const deadOrigin = await runAsync([`http://127.0.0.1:${deadPort}`]);
const noBrowser = /^no browser found/.test(deadOrigin.stderr) && 'no browser on this machine; set BROWSER_CHECK_BROWSER to run the browser tests';

function keepBusy(dir) {
  fs.chmodSync(dir, 0o555);
  return () => fs.chmodSync(dir, 0o755);
}

test('browser check runner removes the profile an earlier sweep left half deleted behind a busy folder (#171)', { skip: process.getuid?.() === 0 && 'root deletes from a read-only folder' }, () => {
  const tmp = shortTemp();
  const sweep = () => spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', '--browser', 'no-such-browser-exe'], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const profile = path.join(tmp, `browser-check-${deadPid}-abc123`);
  const busy = path.join(profile, 'zzz');
  const markers = ['Local State', 'DevToolsActivePort'].map(name => path.join(profile, name));
  fs.mkdirSync(busy, { recursive: true });
  for (const file of [...markers, path.join(busy, 'held.txt')]) fs.writeFileSync(file, '{}');
  const release = keepBusy(busy);
  const first = sweep();
  const keptWhileBusy = fs.existsSync(busy);
  for (const marker of markers) fs.rmSync(marker, { force: true });
  release();
  const second = sweep();
  const left = fs.readdirSync(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(first.status, 2, first.stderr);
  assert.equal(second.status, 2, second.stderr);
  assert.equal(keptWhileBusy, true);
  assert.deepEqual(left, []);
});

test('browser check runner starts without waiting for busy profiles of dead runs, and keeps them for a later sweep (#473)', { skip: process.getuid?.() === 0 && 'root deletes from a read-only folder' }, async () => {
  const tmp = shortTemp();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const busy = ['abc123', 'def456'].map(suffix => path.join(tmp, `browser-check-${deadPid}-${suffix}`, 'held'));
  const releases = busy.map(dir => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'held.txt'), '{}');
    return keepBusy(dir);
  });
  const run = await runAsync(['http://127.0.0.1:9', '--browser', 'no-such-browser-exe'], { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  const kept = busy.map(dir => fs.existsSync(dir));
  for (const release of releases) release();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(kept, [true, true]);
  for (const dir of busy) assert.ok(run.stderr.includes(`left the profile of an ended run, ${path.dirname(dir)}, to a later run: it is busy`), run.stderr);
  assert.ok(run.seconds < 10, `took ${run.seconds} s`);
});

test('browser check runner ends with its browser, also when a helper process of the browser lives on with its stderr open (#488)', async () => {
  const tmp = shortTemp();
  const browser = path.join(tmp, 'browser-with-helper');
  const helperPid = path.join(tmp, 'helper.pid');
  fs.writeFileSync(browser, `#!/bin/sh\nsleep 30 &\necho $! > '${helperPid}'\nexit 1\n`, { mode: 0o755 });
  const run = await runAsync(['http://127.0.0.1:9', '--browser', browser]);
  process.kill(Number(fs.readFileSync(helperPid, 'utf8')), 'SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /browser exited \(1\) before DevTools was ready/);
  assert.ok(run.seconds < 10, `took ${run.seconds} s`);
});

test('browser check runner never sweeps a folder without browser files whose pid is alive or whose name is not the runner\'s (#171)', () => {
  const tmp = shortTemp();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const untouched = [`browser-check-${process.pid}-abc123`, `browser-check-${deadPid}-results`, `browser-check-${deadPid}`, `my-browser-check-${deadPid}-abc123`].sort();
  for (const name of untouched) fs.mkdirSync(path.join(tmp, name));
  const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', '--browser', 'no-such-browser-exe'], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  const left = fs.readdirSync(tmp).sort();
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(left, untouched);
});

test('browser check runner exits 2 when nothing listens on the origin', { skip: noBrowser }, () => {
  assert.equal(deadOrigin.status, 2, deadOrigin.stderr);
  assert.match(deadOrigin.stderr, new RegExp(`could not open http://127\\.0\\.0\\.1:${deadPort}/ \\(net::ERR_CONNECTION_REFUSED\\); is the app running\\?`));
});

test('browser check runner exits 2 and names the status when the start page answers 204 without a document', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/no-content']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /\/no-content answered 204/);
  assert.doesNotMatch(run.stderr, /is the app running/);
});

test('browser check runner reports the defects fixture with exit 1 and its breakpoint', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/']);
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.findings.length, 5);
  assert.deepEqual(report.breakpoints.map(({ width }) => width), [640]);
  const [{ narrowestColumnCh }] = report.breakpoints;
  assert.ok(Number.isInteger(narrowestColumnCh) && narrowestColumnCh > 0, `ch depends on the platform font, got ${narrowestColumnCh}`);
});

test('browser check runner passes the clean fixture with exit 0', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/clean']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

test('browser check runner given a page URL with a query and no paths checks that page with its query', { skip: noBrowser }, async () => {
  const run = await runAsync([`${origin}/query?v=bad`]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal(JSON.parse(run.stdout).findings.length, 5);
});

test('browser check runner accepts a start page that rewrites its own query with history.replaceState', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/spa']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

test('#579: browser check runner checks a path with a #fragment like the same path without it, with one width and with the default widths', { skip: noBrowser }, async () => {
  for (const [page, status] of [['/clean', 0], ['/land', 1], ['/anchored', 1]]) {
    for (const widths of [['--widths', '375'], []]) {
      const [plain, ...withFragment] = await Promise.all([page, `${page}#part`, `${page}#`].map(p => runAsync([origin, p, ...widths, '--timeout', '20'])));
      assert.equal(plain.status, status, plain.stderr);
      for (const run of withFragment) {
        assert.equal(run.status, status, `${page} ${widths}: ${run.stderr}`);
        assert.deepEqual(JSON.parse(run.stdout.replaceAll(/#(part)?(?=",\n)/g, '')), JSON.parse(plain.stdout));
      }
    }
  }
});

test('#579: browser check runner checks two paths that differ only in the fragment', { skip: noBrowser }, async () => {
  const pages = ['/land#part', '/land#other'];
  const run = await runAsync([origin, ...pages, '--timeout', '20']);
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.findings.map(f => f.path), pages.flatMap(page => Array(5).fill(page)));
  assert.deepEqual(report.breakpoints.map(b => b.path), pages);
});

test('browser check runner checks a page whose CSP blocks the page from fetching its own origin', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/csp-connect-none']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

test('browser check runner dismisses an alert on the start page and in the checked pages', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/alert', '/clean', '/alert', '--timeout', '20']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

test('browser check runner leaves the page CSP in force, so a style the CSP blocks causes no overflow', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/csp-blocked-style']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

test('browser check runner resolves relative paths once, against an origin with a base path', { skip: noBrowser }, async () => {
  const run = await runAsync([`${origin}/app/`, 'docs/a']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

test('browser check runner exits 2 when a page does not load', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/clean', '/missing']);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /pages did not load: \/missing \(404\)/);
});

test('#644: browser check runner follows a redirect within the origin, checks the page it lands on and names both paths', { skip: noBrowser }, async () => {
  for (const pages of [['/admin'], ['/clean', '/admin']]) {
    const run = await runAsync([origin, ...pages]);
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.findings.length, 5);
    assert.ok(report.findings.every(f => f.path === '/admin'), run.stdout);
    assert.deepEqual(report.redirects, [{ path: '/admin', landed: '/land?from=admin' }]);
  }
  const clean = await runAsync([origin, '/settings', '/clean', '/to-hidden-login', '/login-slash']);
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(JSON.parse(clean.stdout), {
    findings: [],
    breakpoints: [],
    redirects: [{ path: '/settings', landed: '/login' }, { path: '/to-hidden-login', landed: '/hidden-login' }, { path: '/login-slash', landed: '/login-slash/' }],
  });
});

test('browser check runner exits 2 and names where it landed when the start page or another page redirects to login', { skip: noBrowser }, async () => {
  for (const [args, landed] of [[['/to-login'], '/auth/login'], [['/clean', '/to-login'], '/auth/login'], [['/by-query'], '/by-query?page=login'], [['/to-refused-login'], '/refused-login']]) {
    const run = await runAsync([origin, ...args]);
    assert.equal(run.status, 2, `${args.join(' ')}: ${run.stdout}`);
    assert.ok(run.stderr.includes(`${args.at(-1)} redirected to ${landed}; `), run.stderr);
    assert.match(run.stderr, /--login .*--cookie/, args.join(' '));
  }
});

test('#644: browser check runner refuses a landing page that shows its password field in a web component or a frame, and checks one that hides it', { skip: noBrowser }, async () => {
  const places = Object.keys(LOGIN_IN);
  const runs = await Promise.all(places.map(place => runAsync([origin, `/to-login-in?place=${place}`, '--widths', '375'])));
  assert.deepEqual(runs.map((run, i) => [places[i], run.status]), [['open', 2], ['closed', 2], ['frame', 2], ['sandbox', 2], ['otherSite', 2], ['nested', 2], ['lateFrame', 2], ['lateOtherSite', 2], ['hidden', 0], ['hiddenOtherSite', 0]]);
  for (const run of runs.filter(({ status }) => status === 2)) assert.match(run.stderr, /redirected to \/login-in\?place=\w+; .*--login/);
});

test('#644: browser check runner exits 2 and names the path and where it went on a redirect loop and on a redirect to another origin', { skip: noBrowser }, async () => {
  for (const [page, landed] of [
    ['/loop', /\/loop(\/on)?, .*ERR_TOO_MANY_REDIRECTS/],
    ['/to-elsewhere', `${secureOrigin}/clean`],
    ['/to-elsewhere-and-back', `${secureOrigin}/back`],
    ['/to-silent-elsewhere', `${secureOrigin}/never`],
    ['/to-dead-elsewhere', `http://127.0.0.1:${deadPort}/`],
  ]) {
    for (const pages of [[page], ['/clean', page]]) {
      const run = await runAsync([origin, ...pages, '--timeout', '20']);
      assert.equal(run.status, 2, `${pages.join(' ')}: ${run.stdout}`);
      const [before, after] = run.stderr.split(' redirected to ');
      assert.equal(before, page, run.stderr);
      if (typeof landed === 'string') assert.ok(after.startsWith(landed), run.stderr);
      else assert.match(after, landed);
    }
  }
});

test('#644: browser check runner exits 2 when the page a redirect lands on answers 404 or 500', { skip: noBrowser }, async () => {
  for (const [page, answer] of [['/to-missing', '/gone (404)'], ['/to-error', '/error (500)']]) {
    const run = await runAsync([origin, '/clean', page]);
    assert.equal(run.status, 2, run.stdout);
    assert.ok(run.stderr.includes(`${page} redirected to ${answer}`), run.stderr);
  }
});

test('browser check runner checks pages that refuse framing, since it loads each page top-level', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/clean', '/xfo-deny', '/csp-frame-ancestors-none']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

const assertSignedInReport = run => {
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.findings.length, 5);
  assert.ok(report.findings.every(f => f.path === '/auth/account'), run.stdout);
  assert.deepEqual(report.breakpoints.map(({ path: p, width }) => [p, width]), [['/auth/account', 640]]);
};

test('browser check runner signs in through a login form and checks a page that denies framing', { skip: noBrowser }, async () => {
  assertSignedInReport(await runAsync([origin, '/auth/account', '--login', '/auth/login', '--user', 'demo', '--password', 'secret']));
});

test('browser check runner given a session cookie checks a page behind login', { skip: noBrowser }, async () => {
  assertSignedInReport(await runAsync([origin, '/auth/account', '--cookie', 'session=ok']));
});

const pngSize = file => {
  const png = fs.readFileSync(file);
  assert.equal(png.toString('latin1', 1, 4), 'PNG', file);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
};
const repo = fileURLToPath(new URL('..', import.meta.url));

test('#781: --screenshots saves each page behind a sign-in at 375 and 1280 px outside the repo and names the files, whatever --widths says', { skip: noBrowser }, async () => {
  for (const session of [['--cookie', 'session=ok'], ['--login', '/auth/login', '--user', 'demo', '--password', 'secret']]) {
    const run = await runAsync([origin, '/auth/account', '/clean', ...session, '--screenshots', '--widths', '768']);
    assert.equal(run.status, 1, run.stderr);
    const { screenshots } = JSON.parse(run.stdout);
    assert.deepEqual(screenshots.map(s => [s.path, s.width]), [['/auth/account', 375], ['/auth/account', 1280], ['/clean', 375], ['/clean', 1280]]);
    for (const { width, file } of screenshots) {
      assert.equal(pngSize(file).width, width);
      assert.ok(path.isAbsolute(file) && path.relative(repo, file).startsWith('..'), file);
    }
  }
});

test('#781: a screenshot holds the whole page, with an image that loads only once it is scrolled to', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/below-the-fold', '--screenshots']);
  assert.equal(run.status, 0, run.stderr);
  for (const { file } of JSON.parse(run.stdout).screenshots) assert.ok(pngSize(file).height >= 5010, file);
  assert.ok(firstRequestAt.has('/lazy.png'));
});

test('browser check runner without a session reports the redirect to login, not a pass', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/auth/account']);
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.stderr, /\/auth\/account redirected to \/auth\/login; .*--login/);
});

test('browser check runner exits 2 when the sign-in does not leave the login page', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/auth/account', '--login', '/auth/login', '--user', 'demo', '--password', 'wrong']);
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.stderr, /sign-in at \/auth\/login stayed on \/auth\/login/);
});

test('browser check runner signs in through a login form that posts with fetch and changes the URL with pushState', { skip: noBrowser }, async () => {
  assertSignedInReport(await runAsync([origin, '/auth/account', '--login', '/spa-login', '--user', 'demo', '--password', 'secret']));
});

test('browser check runner exits 2 soon, naming the sign-in, when a fetch login changes nothing', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/auth/account', '--login', '/spa-login', '--user', 'demo', '--password', 'wrong', '--timeout', '60']);
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.stderr, /sign-in at \/spa-login changed nothing within 5 s/);
  assert.ok(run.seconds < 30, `took ${run.seconds} s`);
});

const signInAt = (login, password, page, user = 'demo') => runAsync([origin, page, '--login', login, '--user', user, '--password', password]);

test('browser check runner blames --user and --password for a wrong password when every response sets a new cookie (#184)', { skip: noBrowser }, async () => {
  for (const login of ['/rotating/login', '/rotating/form', '/rotating/same-url', '/rotating/hidden', '/rotating/fetch', '/rotating/fetch-200', '/static-fetch', '/telemetry-fetch']) {
    const run = await signInAt(login, 'wrong', '/clean');
    assert.equal(run.status, 2, `${login}: ${run.stdout}`);
    assert.match(run.stderr, /^sign-in at \S+ .*check --user and --password/, login);
  }
});

test('browser check runner signs in with the right password when every response sets a new cookie (#184)', { skip: noBrowser }, async () => {
  for (const login of ['/rotating/login', '/rotating/form', '/rotating/same-url', '/rotating/hidden', '/rotating/fetch', '/rotating/fetch-200', '/static-fetch', '/telemetry-fetch']) {
    const run = await signInAt(login, 'secret', '/rotating/account');
    assert.equal(run.status, 0, `${login}: ${run.stdout}${run.stderr}`);
  }
});

test('browser check runner names --user and --password when a page still redirects after a sign-in that looked accepted (#184)', { skip: noBrowser }, async () => {
  const run = await signInAt('/rotating/error-page', 'wrong', '/rotating/account');
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.stderr, /\/rotating\/account redirected to \/rotating\/login; .*check --user and --password/);
});

test('browser check runner submits the login form with its first submit control, so the server gets the button value (#184)', { skip: noBrowser }, async () => {
  assertSignedInReport(await signInAt('/button-login', 'secret', '/auth/account'));
});

test('browser check runner fills a username input of type tel, number or search, also beside a search box and a later text field (#184)', { skip: noBrowser }, async () => {
  for (const query of ['type=tel', 'type=number', 'type=search', 'type=tel&crowded', 'type=text&crowded']) {
    assertSignedInReport(await signInAt(`/typed-login?${query}`, 'secret', '/auth/account', '4512345678'));
  }
});

test('browser check runner accepts a page that only adds or removes a trailing slash on load, first or later, and still reports another path (#184)', { skip: noBrowser }, async () => {
  for (const pages of [['/adds-slash'], ['/drops-slash/'], ['/clean', '/adds-slash', '/drops-slash/']]) {
    const run = await runAsync([origin, ...pages]);
    assert.equal(run.status, 0, `${pages.join(' ')}: ${run.stdout}${run.stderr}`);
  }
  for (const pages of [['/moves-away'], ['/clean', '/moves-away']]) {
    const run = await runAsync([origin, ...pages]);
    assert.equal(run.status, 2, `${pages.join(' ')}: ${run.stdout}`);
    assert.match(run.stderr, /\/moves-away redirected to \/elsewhere\//);
  }
});

test('browser check runner loads each page at each width, so a layout sized from innerWidth on load or on resize is no overflow', { skip: noBrowser }, async () => {
  for (const args of [['/sized-on-load'], ['/sized-on-resize'], ['/clean', '/sized-on-load', '/sized-on-resize'], ['/sized-on-resize', '/sized-on-resize']]) {
    const run = await runAsync([origin, ...args]);
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stdout}${run.stderr}`);
    assert.deepEqual(JSON.parse(run.stdout).findings, [], args.join(' '));
  }
});

test('browser check runner rejects --login without --user and --password, and a cookie without a name', () => {
  for (const args of [['--login', '/auth/login'], ['--login', '/auth/login', '--user', 'demo'], ['--cookie', 'novalue']]) {
    const run = spawnSync(process.execPath, [runner, 'http://127.0.0.1:9', ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, args.join(' '));
    assert.match(run.stderr, /usage: node browser-check-run\.mjs/, args.join(' '));
  }
});

test('browser check runner checks a local HTTPS origin with a self-signed certificate', { skip: noBrowser }, async () => {
  const run = await runAsync([secureOrigin, '/clean']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
});

test('browser check runner waits for a start page that answers after 1000 ms', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/delay?ms=1000']);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stdout).findings.length, 5);
});

test('browser check runner gives up at --timeout on a page that never finishes loading, with and without a #fragment (#579), and removes its profile', { skip: noBrowser }, async () => {
  for (const page of ['/hanging-image', '/hanging-image#part']) {
    const tmp = shortTemp();
    const run = await runAsync([origin, page, '--timeout', '5'], { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
    const left = fs.readdirSync(tmp);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /no result within 5 s/);
    assert.ok(run.seconds < 15, `took ${run.seconds} s`);
    assert.deepEqual(left, []);
  }
});

function requestOf(page) {
  return new Promise(resolve => server.on('request', function seen(req) {
    if (req.url !== page) return;
    server.off('request', seen);
    resolve();
  }));
}

async function oneBrowserAtATime(runs, env) {
  const started = [];
  for (const [page, ...options] of runs) {
    const requested = requestOf(page);
    const run = runAsync([origin, page, ...options], env);
    started.push(run);
    await Promise.race([requested, run]);
  }
  return Promise.all(started);
}

test('browser check runner exits 2 in time and says the start page did not answer when the server accepts connections and stays silent (#165)', { skip: noBrowser }, async () => {
  const tmp = shortTemp();
  const env = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const [silentPage, droppedPage] = ['/never?run=silent', '/unanswered-after-drop?run=timeout'];
  const [droppedByDefault, silent, dropped] = await oneBrowserAtATime([
    ['/unanswered-after-drop?run=default'],
    [silentPage, '--timeout', '5'],
    [droppedPage, '--timeout', '5'],
  ], env);
  const left = fs.readdirSync(tmp);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  for (const [run, page] of [[silent, silentPage], [dropped, droppedPage]]) {
    assert.equal(run.status, 2, `${page}: ${run.stderr}`);
    assert.ok(run.stderr.includes(`no result within 5 s; ${origin}${page} did not answer`), run.stderr);
    const sinceRequest = (run.endedAt - firstRequestAt.get(page)) / 1000;
    assert.ok(sinceRequest < 10, `${page} ended ${sinceRequest} s after the browser requested it`);
  }
  assert.equal(droppedByDefault.status, 2, droppedByDefault.stderr);
  assert.match(droppedByDefault.stderr, /could not open \S+\/unanswered-after-drop\?run=default \(net::ERR_EMPTY_RESPONSE\); it did not answer a second request within 30 s/);
  assert.ok(droppedByDefault.seconds < 50, `took ${droppedByDefault.seconds} s`);
  assert.deepEqual(left, []);
});

test('browser check runner leaves the browser\'s wait before it requests a page out of --timeout, and names the browser when it does not request the page in time (#722)', { skip: noBrowser }, async () => {
  const late = await runAsync([origin, '/slow-to-leave?ms=6000', '/clean', '--widths', '375', '--timeout', '10']);
  assert.equal(late.status, 0, late.stderr);
  const never = await runAsync([origin, '/slow-to-leave?ms=45000', '--widths', '375', '--timeout', '5']);
  assert.equal(never.status, 2, never.stderr);
  assert.ok(never.stderr.includes(`the browser did not request ${origin}/slow-to-leave?ms=45000 within 30 s (raise --timeout on a slow or busy machine)`), never.stderr);
  assert.doesNotMatch(never.stderr, /did not answer/);
});

test('browser check runner leaves the browser\'s time leaving a page out of --timeout, also when the next page has already answered (#773)', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/slow-to-hide?ms=6000', '/clean', '--widths', '375', '--timeout', '10']);
  assert.equal(run.status, 0, run.stderr);
});

test('browser check runner starts a page\'s --timeout when the browser has sent the request, not while the request waits for one of the six connections the page left holds (#722)', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/busy-connections', '/clean', '--widths', '375', '--timeout', '5']);
  assert.equal(run.status, 0, run.stderr);
});

test('browser check runner exits at --timeout when a later page never answers its status request', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/clean', '/never', '--timeout', '5']);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /no result within 5 s/);
  assert.ok(run.seconds < 15, `took ${run.seconds} s`);
});

test('browser check runner exits at --timeout when the sign-in never gets an answer', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/auth/account', '--login', '/auth/silent-login', '--user', 'demo', '--password', 'secret', '--timeout', '5']);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /no result within 5 s/);
  assert.ok(run.seconds < 15, `took ${run.seconds} s`);
});

test('browser check runner names the status of a start page that answers with a download that never ends', { skip: noBrowser }, async () => {
  const run = await runAsync([origin, '/endless-download', '--timeout', '20']);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /\/endless-download answered 200 without a page to check/);
  assert.ok(run.seconds < 15, `took ${run.seconds} s`);
});

test('browser check runner gives the page the whole --timeout, however long the browser took to start (#488)', { skip: noBrowser || (process.platform !== 'linux' && 'the slow browser is a shell script around a Linux browser command') }, async () => {
  const tmp = shortTemp();
  const browser = path.join(tmp, 'slow-browser');
  const realBrowser = process.env.BROWSER_CHECK_BROWSER || findBrowser();
  fs.writeFileSync(browser, `#!/bin/sh\nsleep 3\nexec '${realBrowser.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o755 });
  const run = await runAsync([origin, '/never', '--browser', browser, '--timeout', '6']);
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(run.status, 2, run.stderr);
  assert.ok(run.stderr.includes(`no result within 6 s; ${origin}/never did not answer`), run.stderr);
  assert.ok(run.seconds >= 9, `took ${run.seconds} s`);
});

const profilesIn = dir => fs.readdirSync(dir).filter(name => name.startsWith('browser-check-'));
const profilesOf = (tmp, ...runs) => [tmp, '/tmp'].flatMap(root => fs.readdirSync(root)
  .filter(name => runs.some(run => name.startsWith(`browser-check-${run.child.pid}-`)))
  .map(name => path.join(root, name)));

test('browser check runner whose reader closes before the report still removes its profile and keeps its exit code', { skip: noBrowser }, async () => {
  const tmp = shortTemp();
  const child = spawn(process.execPath, [runner, origin, '/clean'], { env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  child.stdout.destroy();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [status] = await once(child, 'close');
  const left = profilesIn(tmp);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stderr, /EPIPE/);
  assert.deepEqual(left, []);
});

test('browser check runner killed by its reader after the first line of the report leaves no profile', { skip: noBrowser }, async () => {
  const tmp = shortTemp();
  const child = spawn(process.execPath, [runner, origin, '/'], { env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  child.stdout.once('data', () => child.kill('SIGKILL'));
  await once(child, 'close');
  const left = profilesIn(tmp);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  assert.deepEqual(left, []);
});

test('browser check runner keeps the profile of a concurrent run, and that run completes', { skip: noBrowser }, async () => {
  const tmp = shortTemp();
  const env = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const first = runAsync([origin, '/held'], env);
  await requestBeforeExit('held', first);
  const [profile] = profilesOf(tmp, first);
  const concurrent = runAsync([origin, '/clean'], env);
  const second = await concurrent;
  const kept = fs.existsSync(profile);
  releaseHeld();
  const run = await first;
  const left = profilesOf(tmp, first, concurrent);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  assert.equal(second.status, 0, second.stderr);
  assert.ok(kept, `${profile} was removed while its run was going`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(left, []);
});

async function killRenderers(profile) {
  const [port, browserPath] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${browserPath}`);
  await once(ws, 'open');
  const reply = once(ws, 'message');
  ws.send(JSON.stringify({ id: 1, method: 'SystemInfo.getProcessInfo' }));
  const [{ data }] = await reply;
  const { processInfo } = JSON.parse(data).result;
  for (const { id } of processInfo.filter(p => p.type === 'renderer')) killUnlessEnded(id);
  ws.close();
}

function killUnlessEnded(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

test('browser check runner ends at once when the page renderer crashes, exits 2 and removes its profile', { skip: noBrowser }, async () => {
  const tmp = shortTemp();
  const running = runAsync([origin, '/hanging-image', '--timeout', '30'], { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  await requestBeforeExit('never', running);
  const [profile] = profilesOf(tmp, running);
  await killRenderers(profile);
  const run = await running;
  const left = profilesOf(tmp, running);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /the page crashed while checking \/hanging-image/);
  assert.doesNotMatch(run.stderr, /--timeout/);
  assert.ok(run.seconds < 15, `took ${run.seconds} s`);
  assert.deepEqual(left, []);
});

test('browser check runner stopped by SIGTERM exits 2 and removes its profile', { skip: noBrowser }, async () => {
  const tmp = shortTemp();
  const running = runAsync([origin, '/hanging-image'], { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  await requestBeforeExit('never', running);
  running.child.kill('SIGTERM');
  const run = await running;
  const left = fs.readdirSync(tmp).filter(name => name.startsWith('browser-check-'));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /stopped by SIGTERM/);
  assert.deepEqual(left, []);
});

test('#641: the runner checks a page under a 150-character TMPDIR and leaves no profile behind', { skip: noBrowser }, async () => {
  const tmp = longTemp();
  const running = runAsync([origin, '/clean'], { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  const run = await running;
  const left = fs.readdirSync(tmp);
  const profilesLeft = profilesOf(tmp, running);
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { findings: [], breakpoints: [] });
  assert.deepEqual(left, []);
  assert.deepEqual(profilesLeft, []);
});
