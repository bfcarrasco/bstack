#!/usr/bin/env node
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { recordBrowserCheck } from './browser-status.mjs';
import { findBrowser } from './find-browser.mjs';

const USAGE = 'usage: node browser-check-run.mjs <origin> <path>... [--widths 375,768,1280] [--browser <exe>] [--timeout 120] [--login <path> --user <name> --password <secret>] [--cookie <name>=<value>]... [--screenshots] [--pr <number> [--base <origin>]]';
const HEIGHT = 900;
const LONGEST_TIMEOUT_SECONDS = 28800;
const DEFAULT_WIDTHS = [375, 768, 1280];
const SCREENSHOT_WIDTHS = [375, 1280];
const [SWEEP_FROM, SWEEP_TO] = [320, 1600];

function parseArgs(argv) {
  const args = { paths: [], widths: undefined, browser: process.env.BROWSER_CHECK_BROWSER, timeoutSeconds: 120, cookies: [] };
  const value = i => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${argv[i]} needs a value\n${USAGE}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--widths') args.widths = value(i++).split(',').map(Number);
    else if (argv[i] === '--browser') args.browser = value(i++);
    else if (argv[i] === '--timeout') args.timeoutSeconds = Number(value(i++));
    else if (argv[i] === '--login') args.login = value(i++);
    else if (argv[i] === '--user') args.user = value(i++);
    else if (argv[i] === '--password') args.password = value(i++);
    else if (argv[i] === '--cookie') args.cookies.push(value(i++));
    else if (argv[i] === '--screenshots') args.screenshots = true;
    else if (argv[i] === '--pr') args.pr = value(i++);
    else if (argv[i] === '--base') args.base = value(i++);
    else if (!args.origin) args.origin = argv[i];
    else args.paths.push(argv[i]);
  }
  if (!URL.canParse(args.origin ?? '') || !/^https?:$/.test(new URL(args.origin).protocol)) throw new Error(USAGE);
  if (args.widths?.some(w => !Number.isInteger(w) || w < 1)) throw new Error(`--widths takes positive integers, such as 375,768,1280\n${USAGE}`);
  if (!(args.timeoutSeconds > 0 && args.timeoutSeconds <= LONGEST_TIMEOUT_SECONDS)) throw new Error(`--timeout takes seconds above 0 and up to ${LONGEST_TIMEOUT_SECONDS}\n${USAGE}`);
  if (args.login && !(args.user && args.password)) throw new Error(`--login needs --user and --password\n${USAGE}`);
  if (args.cookies.some(c => !/^[^=;\s]+=[^;]*$/.test(c))) throw new Error(`--cookie takes one <name>=<value>\n${USAGE}`);
  if (args.pr !== undefined || args.base !== undefined) return recordingArgs(args);
  const { pathname, search } = new URL(args.origin);
  if (!args.paths.length) args.paths.push(pathname + search);
  return args;
}

const LOOPBACK = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/;
const serverOf = url => [LOOPBACK.test(url.hostname) ? 'loopback' : url.hostname, url.port || url.protocol].join();

function recordingArgs(args) {
  const refuse = problem => { throw new Error(`${problem}\n${USAGE}`); };
  if (!/^[1-9]\d*$/.test(args.pr ?? '')) refuse('--pr takes the PR number, and --base needs --pr');
  if (args.widths) refuse(`--pr checks at ${DEFAULT_WIDTHS.join(', ')} px, so leave --widths out`);
  if (!args.paths.length) refuse('--pr needs the paths to check');
  const head = new URL(args.origin);
  const pages = args.paths.map(p => URL.canParse(p, head) ? new URL(p, head) : refuse(`${p} is no path`));
  const elsewhere = pages.find(page => page.origin !== head.origin);
  if (elsewhere) refuse(`--pr checks pages on ${head.origin}, and ${elsewhere.href} is not`);
  if (args.base !== undefined) {
    if (!URL.canParse(args.base) || !/^https?:\/\/[^/?#]+\/?$/.test(args.base)) refuse('--base takes an origin, such as http://localhost:4001');
    if (serverOf(new URL(args.base)) === serverOf(head)) refuse('--base is the same server as the one under test');
  }
  return { ...args, keys: true, paths: [...new Set(pages.map(pathOf))].map(p => addressOf(head) + p) };
}

const hasCredentials = url => url.username !== '' || url.password !== '';
const addressOf = url => `${url.protocol}//${hasCredentials(url) ? `${url.username}:${url.password}@` : ''}${url.host}`;

const pathOf = url => url.pathname + url.search + url.hash;

function onBase(args) {
  const head = new URL(args.origin);
  const base = new URL(args.base);
  if (!hasCredentials(base)) Object.assign(base, { username: head.username, password: head.password });
  const origin = addressOf(base);
  const moved = address => {
    const url = new URL(address, head);
    return url.origin === head.origin ? origin + pathOf(url) : url.href;
  };
  return { ...args, origin, paths: args.paths.map(moved), login: args.login && moved(args.login), screenshots: false, skipMissing: true };
}

const WITHOUT_EXTENSIONS = ['--disable-extensions', '--disable-component-extensions-with-background-pages'];

function launch(exe, profile) {
  const child = spawn(exe, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', ...WITHOUT_EXTENSIONS, '--ignore-certificate-errors', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMP: profile, TEMP: profile, TMPDIR: profile } });
  const endpoint = new Promise((resolve, reject) => {
    let log = '';
    child.stderr.on('data', chunk => {
      log += chunk;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (m) resolve(m[1]);
    });
    child.on('error', error => reject(new Error(`cannot start ${exe}: ${error.message}`)));
    child.on('exit', code => reject(new Error(`browser exited (${code}) before DevTools was ready:\n${log}`)));
  });
  return { child, endpoint };
}

function connect(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  const eventWaiters = new Set();
  let next = 0;
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.method) {
      for (const waiter of eventWaiters) waiter(msg);
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message));
    else waiter.resolve(msg.result);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const nextEvent = (method, sessionId, wanted = () => true) => new Promise(resolve => {
    const waiter = msg => {
      if (msg.method !== method || msg.sessionId !== sessionId || !wanted(msg.params)) return;
      eventWaiters.delete(waiter);
      resolve(msg.params);
    };
    eventWaiters.add(waiter);
  });
  const on = (method, handler) => {
    const waiter = msg => msg.method === method && handler(msg);
    eventWaiters.add(waiter);
    return () => eventWaiters.delete(waiter);
  };
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve({ send, nextEvent, on, close: () => ws.close() }));
    ws.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)));
  });
}

async function evaluate(cdp, sessionId, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (exceptionDetails) throw new Error(failureOf(exceptionDetails));
  return result.value;
}

function failureOf({ exception, text }) {
  const description = exception?.description ?? text;
  const deliberate = exception?.className === 'Error';
  return deliberate ? description.split('\n')[0].replace(/^Error: /, '') : description;
}

const RESIZE_BINDING = '__browserCheckResize';
const RESIZED = '__browserCheckResized';
const RESIZE_IN_PAGE = `width => new Promise(done => { globalThis.${RESIZED} = done; globalThis.${RESIZE_BINDING}(String(width)); })`;

const REST_LIMIT_MS = 2000;
const QUIET_MS = 50;
const LOOK_EVERY_MS = 10;
const IDLE_WAIT_MS = 200;
const DRAWS_WHEN_ANSWERED = ['Fetch', 'XHR', 'Script'];
const STREAMS = ['EventSource', 'WebSocket', 'Ping'];
const TIMERS_DUE = '__browserCheckTimersDue';

const RECORD_TIMERS = `(() => {
  const due = new Map();
  const { setTimeout, requestAnimationFrame, requestIdleCallback } = globalThis;
  const idle = () => new Promise(done => {
    setTimeout(done, ${IDLE_WAIT_MS});
    requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(done)));
  });
  for (const name of ['setTimeout', 'setInterval']) {
    const start = globalThis[name];
    globalThis[name] = function (...args) {
      const id = Reflect.apply(start, this, args);
      due.set(id, performance.now() + (Number(args[1]) || 0));
      return id;
    };
  }
  for (const name of ['clearTimeout', 'clearInterval']) {
    const clear = globalThis[name];
    globalThis[name] = function (...args) {
      due.delete(args[0]);
      return Reflect.apply(clear, this, args);
    };
  }
  Object.defineProperty(globalThis, '${TIMERS_DUE}', { value: async within => {
    await idle();
    const now = performance.now();
    for (const [id, at] of due) if (at <= now) due.delete(id);
    return [...due.values()].some(at => at <= now + within);
  } });
})()`;

async function watchRest(cdp, sessionId) {
  const requests = new Map();
  let quietFrom = 0;
  const settleAgain = () => { quietFrom = Date.now() + QUIET_MS; };
  const here = handler => msg => msg.sessionId === sessionId && handler(msg.params);
  cdp.on('Network.requestWillBeSent', here(({ requestId, type }) => STREAMS.includes(type) || requests.set(requestId, type)));
  for (const end of ['Network.loadingFinished', 'Network.loadingFailed']) cdp.on(end, here(({ requestId }) => {
    if (DRAWS_WHEN_ANSWERED.includes(requests.get(requestId))) settleAgain();
    requests.delete(requestId);
  }));
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD_TIMERS }, sessionId);
  const isBusy = within => evaluate(cdp, sessionId, `document.readyState !== 'complete' || globalThis.${TIMERS_DUE}(${within})`).catch(() => true);
  return {
    newPage() {
      requests.clear();
      quietFrom = 0;
    },
    async atRest(run) {
      const limit = Date.now() + REST_LIMIT_MS;
      run.extend(REST_LIMIT_MS);
      while (!run.ended.aborted && Date.now() < limit) {
        const busy = requests.size > 0 || await isBusy(limit - Date.now());
        if (busy) settleAgain();
        else if (!requests.size && Date.now() >= quietFrom) break;
        await new Promise(resolve => setTimeout(resolve, LOOK_EVERY_MS));
      }
      run.extend(-Math.max(0, limit - Date.now()));
    },
  };
}

async function openTab(cdp, paths, { stop }) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const { targetId } = targetInfos.find(target => target.type === 'page') ?? await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  cdp.on('Inspector.targetCrashed', msg => msg.sessionId === sessionId && stop(new Error(`the page crashed while checking ${paths.join(', ')}`)));
  await cdp.send('Inspector.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  cdp.on('Page.javascriptDialogOpening', msg => cdp.send('Page.handleJavaScriptDialog', { accept: true }, msg.sessionId).catch(() => {}));
  await cdp.send('Runtime.addBinding', { name: RESIZE_BINDING }, sessionId);
  cdp.on('Runtime.bindingCalled', ({ sessionId: from, params }) => {
    if (from !== sessionId || params.name !== RESIZE_BINDING) return;
    setWidth(cdp, sessionId, Number(params.payload))
      .then(() => cdp.send('Runtime.evaluate', { expression: `globalThis.${RESIZED}()`, contextId: params.executionContextId }, sessionId))
      .catch(stop);
  });
  return sessionId;
}

const setWidth = (cdp, sessionId, width) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height: HEIGHT, deviceScaleFactor: 1, mobile: false }, sessionId);

function withoutCredentials(url) {
  const bare = new URL(url);
  bare.username = bare.password = '';
  return bare;
}

async function answerLoginPrompts(cdp, sessionId, urls) {
  const logins = new Map(urls.filter(hasCredentials).map(url => [url.origin, { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }]));
  if (!logins.size) return;
  const answered = new Set();
  const here = handler => msg => msg.sessionId === sessionId && handler(msg.params).catch(() => {});
  cdp.on('Fetch.requestPaused', here(({ requestId }) => cdp.send('Fetch.continueRequest', { requestId }, sessionId)));
  cdp.on('Fetch.authRequired', here(({ requestId, authChallenge }) => {
    const login = !answered.has(requestId) && logins.get(authChallenge.origin);
    answered.add(requestId);
    const authChallengeResponse = login ? { response: 'ProvideCredentials', ...login } : { response: 'CancelAuth' };
    return cdp.send('Fetch.continueWithAuth', { requestId, authChallengeResponse }, sessionId);
  }));
  await cdp.send('Fetch.enable', { handleAuthRequests: true, patterns: [...logins.keys()].map(origin => ({ urlPattern: `${origin}/*` })) }, sessionId);
}

const hasFragment = url => url.href.includes('#');

async function leavePage(cdp, sessionId) {
  const left = cdp.nextEvent('Page.loadEventFired', sessionId);
  await cdp.send('Page.navigate', { url: 'about:blank' }, sessionId);
  await left;
}

async function visit(cdp, sessionId, url, shownPath, run, onRedirect = () => {}) {
  const { targetInfo: { targetId: mainFrame } } = await cdp.send('Target.getTargetInfo', {}, sessionId);
  run.unanswered = withoutCredentials(url).href;
  run.startBrowserTurn();
  if (hasFragment(url)) await leavePage(cdp, sessionId);
  const loaded = cdp.nextEvent('Page.loadEventFired', sessionId);
  const sent = documentSent(cdp, sessionId);
  const answered = cdp.nextEvent('Network.responseReceived', sessionId, ({ type, frameId }) => type === 'Document' && frameId === mainFrame);
  const previousPageLeft = cdp.nextEvent('Page.frameNavigated', sessionId, ({ frame }) => frame.id === mainFrame);
  const hops = [];
  const stopFollowing = cdp.on('Network.requestWillBeSent', ({ sessionId: from, params }) => {
    if (from !== sessionId || !params.redirectResponse || params.type !== 'Document' || params.frameId !== mainFrame) return;
    const to = new URL(params.request.url);
    hops.push({ requestId: params.requestId, to });
    onRedirect(to);
  });
  const navigated = cdp.send('Page.navigate', { url: run.unanswered }, sessionId);
  await Promise.race([sent, answered, navigated]);
  run.startPageTurn();
  await Promise.race([answered, navigated]);
  run.startBrowserTurn();
  const { errorText, loaderId } = await navigated;
  stopFollowing();
  const redirectedTo = hops.findLast(hop => hop.requestId === loaderId)?.to;
  if (loaderId && !errorText) await previousPageLeft;
  run.startPageTurn();
  if (errorText && redirectedTo) throw new Error(`${shownPath} redirected to ${shownFrom(url.origin, redirectedTo)}, which gave no page to check (${errorText})`);
  if (errorText) throw await navigationError(url, shownPath, errorText, run.ended);
  run.unanswered = undefined;
  await loaded;
  await landedOn(cdp, sessionId, url);
  return redirectedTo && { to: redirectedTo, status: (await answered).response.status };
}

async function documentSent(cdp, sessionId) {
  const [documents, headersSent] = [new Set(), new Set()];
  let sent = false;
  const collect = async (method, ids, wanted) => {
    while (!sent) {
      const params = await cdp.nextEvent(method, sessionId);
      if (wanted(params)) ids.add(params.requestId);
      sent = [...documents].some(id => headersSent.has(id));
    }
  };
  await Promise.race([
    collect('Network.requestWillBeSent', documents, params => params.type === 'Document'),
    collect('Network.requestWillBeSentExtraInfo', headersSent, () => true),
  ]);
}

async function landedOn(cdp, sessionId, url) {
  const landed = new URL(await evaluate(cdp, sessionId, 'location.href'));
  if (!/^https?:$/.test(landed.protocol)) throw new Error(`could not open ${url.href}; is the app running?`);
  return landed;
}

const withoutTrailingSlash = url => url.origin + url.pathname.replace(/\/$/, '');
const samePage = (a, b) => withoutTrailingSlash(a) === withoutTrailingSlash(b);
const sameAddress = (a, b) => samePage(a, b) && a.search === b.search;
const shownFrom = (origin, url) => (url.origin === origin ? pathOf(url) : url.href);

async function isVisible(cdp, sessionId, backendNodeId) {
  const { object: { objectId } } = await cdp.send('DOM.resolveNode', { backendNodeId }, sessionId);
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this.checkVisibility({ visibilityProperty: true }); }', returnByValue: true }, sessionId);
  return result.value;
}

async function separateFrames(cdp, sessionId) {
  const frames = [];
  const stopCollecting = cdp.on('Target.attachedToTarget', ({ sessionId: from, params }) => {
    if (from === sessionId && params.targetInfo.type === 'iframe') frames.push({ frameId: params.targetInfo.targetId, frameSession: params.sessionId });
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  stopCollecting();
  return frames;
}

async function showsPasswordField(cdp, sessionId) {
  await cdp.send('DOM.enable', {}, sessionId);
  const { nodes } = await cdp.send('DOM.getFlattenedDocument', { depth: -1, pierce: true }, sessionId);
  const isPassword = ({ localName, attributes = [] }) => localName === 'input' && attributes.some((name, i) => i % 2 === 0 && name === 'type' && attributes[i + 1].toLowerCase() === 'password');
  let shown = false;
  for (const { backendNodeId } of nodes.filter(isPassword)) shown ||= await isVisible(cdp, sessionId, backendNodeId);
  for (const { frameId, frameSession } of shown ? [] : await separateFrames(cdp, sessionId)) {
    const { backendNodeId } = await cdp.send('DOM.getFrameOwner', { frameId }, sessionId);
    shown ||= await isVisible(cdp, sessionId, backendNodeId) && await showsPasswordField(cdp, frameSession);
  }
  await cdp.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  await cdp.send('DOM.disable', {}, sessionId);
  return shown;
}

const LOGIN_FORM = `(() => {
  const secret = document.querySelector('input[type="password"]');
  if (!secret?.form) return null;
  const usual = ['text', 'email'];
  const unusual = ['tel', 'number'];
  const typed = [...secret.form.querySelectorAll('input')].filter(input => [...usual, ...unusual, 'search'].includes(input.type));
  const ahead = typed.filter(input => input.compareDocumentPosition(secret) & Node.DOCUMENT_POSITION_FOLLOWING);
  const firstOf = types => ahead.find(input => types.includes(input.type));
  const name = firstOf(usual) ?? firstOf(unusual) ?? ahead[0] ?? typed[0];
  const submitter = [...document.querySelectorAll('button, input')].find(control => control.form === secret.form && ['submit', 'image'].includes(control.type));
  return { form: secret.form, secret, name, submitter };
})()`;

const LOGIN_PAGE_STATE = `(() => {
  const login = ${LOGIN_FORM};
  const passwords = login && [...login.form.querySelectorAll('input[type="password"]')];
  return {
    complete: document.readyState === 'complete',
    href: location.href,
    loginFields: login && [login.name, ...passwords].map(input => input?.name).join(),
    formVisible: login !== null && login.secret.getClientRects().length > 0,
  };
})()`;

const FILL_LOGIN = `(({ user, password }) => {
  const login = ${LOGIN_FORM};
  if (!login) throw new Error('no password field inside a form');
  const set = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (login.name) set(login.name, user);
  set(login.secret, password);
  login.form.requestSubmit(login.submitter);
})`;

async function signIn(cdp, sessionId, args, run) {
  for (const cookie of args.cookies) {
    const [name, ...value] = cookie.split('=');
    await cdp.send('Network.setCookie', { name, value: value.join('='), url: args.origin }, sessionId);
  }
  if (!args.login) return;
  const login = new URL(args.login, args.origin);
  const shown = login.pathname + login.search;
  await visit(cdp, sessionId, login, shown, run);
  const outcome = await afterSubmit(cdp, sessionId, run.ended, args.password, () => evaluate(cdp, sessionId, `${FILL_LOGIN}(${JSON.stringify({ user: args.user, password: args.password })})`).catch(error => {
    throw new Error(`sign-in at ${shown}: ${error.message}`);
  }));
  if (outcome?.signedIn) return;
  const advice = 'check --user and --password';
  if (!outcome) throw new Error(`sign-in at ${shown} changed nothing within ${SIGN_IN_WAIT_MS / 1000} s (no page load, URL change or new session cookie); ${advice}`);
  if (samePage(outcome.landed, login)) throw new Error(`sign-in at ${shown} stayed on ${shown}; ${advice}`);
  throw new Error(`sign-in at ${shown} was refused at ${outcome.landed.pathname}; ${advice}`);
}

const SIGN_IN_WAIT_MS = 5000;

function carries(password, body = '') {
  const inForm = new URLSearchParams({ p: password }).toString().slice(2);
  const inJson = JSON.stringify(password).slice(1, -1);
  return [password, inForm, inJson, encodeURIComponent(password)].some(written => body.includes(written));
}

async function watchSubmit(cdp, sessionId, password) {
  const page = { loading: false, loads: 0, answer: undefined };
  const here = handler => msg => msg.sessionId === sessionId && handler(msg.params);
  cdp.on('Page.frameStartedLoading', here(() => { page.loading = true; }));
  cdp.on('Page.frameStoppedLoading', here(() => { page.loading = false; }));
  cdp.on('Page.loadEventFired', here(() => { page.loads++; }));
  let posted;
  const answered = (requestId, response) => {
    if (requestId === posted && response) page.answer ??= response.status;
  };
  cdp.on('Network.requestWillBeSent', here(({ requestId, request, redirectResponse }) => {
    answered(requestId, redirectResponse);
    if (carries(password, request.postData)) posted ??= requestId;
  }));
  cdp.on('Network.responseReceived', here(({ requestId, response }) => answered(requestId, response)));
  await cdp.send('Network.enable', {}, sessionId);
  return page;
}

function isSignedIn({ answer, loads, moved, loginFormBack, cookies, cookiesBefore }) {
  if (answer >= 400) return false;
  if (loads && loginFormBack) return false;
  if (moved) return true;
  const changed = [...cookies].filter(([name, value]) => cookiesBefore.get(name) !== value);
  return loginFormBack ? changed.some(([name]) => !cookiesBefore.has(name)) : changed.length > 0;
}

async function afterSubmit(cdp, sessionId, ended, password, submit) {
  const page = await watchSubmit(cdp, sessionId, password);
  const look = () => evaluate(cdp, sessionId, LOGIN_PAGE_STATE);
  const before = await look();
  const readCookies = async () => new Map((await cdp.send('Network.getCookies', { urls: [before.href] }, sessionId)).cookies.map(c => [c.name, c.value]));
  const cookiesBefore = await readCookies();
  await submit();
  const deadline = Date.now() + SIGN_IN_WAIT_MS;
  while (!ended.aborted && (page.loading || Date.now() < deadline)) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (page.loading) continue;
    const now = await look().catch(() => null);
    if (!now?.complete) continue;
    const landed = new URL(now.href);
    const signedIn = isSignedIn({
      ...page,
      moved: !samePage(landed, new URL(before.href)),
      loginFormBack: now.loginFields === before.loginFields && (now.formVisible || !before.formVisible),
      cookies: await readCookies(),
      cookiesBefore,
    });
    if (signedIn || page.loads || now.href !== before.href) return { landed, signedIn };
  }
  return null;
}

const PROBE_WAIT_MS = 30000;

async function navigationError(start, startPath, errorText, ended) {
  const probe = new AbortController();
  const timer = setTimeout(() => probe.abort(), PROBE_WAIT_MS);
  ended.addEventListener('abort', () => probe.abort(), { once: true });
  if (ended.aborted) probe.abort();
  const answered = await responseOf(start, '', probe.signal).catch(() => undefined);
  clearTimeout(timer);
  if (answered) return new Error(`${startPath} answered ${answered.status} without a page to check (${errorText})`);
  if (probe.signal.aborted) return new Error(`could not open ${start.href} (${errorText}); it did not answer a second request within ${PROBE_WAIT_MS / 1000} s`);
  return new Error(`could not open ${start.href} (${errorText}); is the app running?`);
}

function redirectError(path, landed, { origin, login }) {
  const signIn = login ? 'check --user and --password' : 'sign in first with --login <path> --user <name> --password <secret> or --cookie <name>=<value>';
  return new Error(`${path} redirected to ${shownFrom(origin, landed)}; pass the path it lands on, or ${signIn}`);
}

function responseOf(url, cookie, signal) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, { headers: { cookie }, rejectUnauthorized: false, signal }, res => {
      res.destroy();
      resolve({ status: res.statusCode });
    });
    request.on('error', reject);
  });
}

async function pageStatuses(cdp, sessionId, pages, paths, ended) {
  return Promise.all(pages.map(async (url, i) => {
    const { cookies } = await cdp.send('Network.getCookies', { urls: [url.href] }, sessionId);
    const { status } = await responseOf(url, cookies.map(c => `${c.name}=${c.value}`).join('; '), ended);
    return { path: paths[i], status };
  }));
}

async function runCheck(cdp, args, check, run) {
  let pages = args.paths.map(p => new URL(p, args.origin));
  const [start] = pages;
  const site = { origin: start.origin, login: args.login };
  const sameOriginPath = url => shownFrom(start.origin, url);
  let paths = pages.map(sameOriginPath);
  const sessionId = await openTab(cdp, paths, run);
  run.startPhase('checking');
  await answerLoginPrompts(cdp, sessionId, [...pages, new URL(args.login ?? '', args.origin)]);
  await signIn(cdp, sessionId, args, run);
  if (args.skipMissing) {
    pages = await withoutMissing(cdp, sessionId, pages, paths, run.ended);
    paths = pages.map(sameOriginPath);
  }
  const rest = await watchRest(cdp, sessionId);
  const landings = new Map();
  const landedOnLogin = async firstTime => {
    const framesDrawFor = firstTime && await evaluate(cdp, sessionId, 'window.length') ? REST_LIMIT_MS : 0;
    const limit = Date.now() + framesDrawFor;
    run.extend(framesDrawFor);
    let shown = await showsPasswordField(cdp, sessionId);
    while (!shown && !run.ended.aborted && Date.now() < limit) {
      await new Promise(resolve => setTimeout(resolve, IDLE_WAIT_MS));
      shown = await showsPasswordField(cdp, sessionId);
    }
    return shown;
  };
  const load = async (i, width) => {
    await setWidth(cdp, sessionId, width);
    rest.newPage();
    const refuse = landed => redirectError(paths[i], landed, site);
    const redirect = await visit(cdp, sessionId, pages[i], paths[i], run, to => to.origin === pages[i].origin || run.stop(refuse(to)));
    await rest.atRest(run);
    if (hasFragment(pages[i])) await evaluate(cdp, sessionId, "scrollTo({ top: 0, left: 0, behavior: 'instant' })");
    const landed = await landedOn(cdp, sessionId, pages[i]);
    if (!samePage(landed, redirect?.to ?? pages[i])) throw refuse(landed);
    if (!redirect) return;
    if (!sameAddress(redirect.to, pages[i]) && await landedOnLogin(!landings.has(paths[i]))) throw refuse(redirect.to);
    if (redirect.status >= 400) throw new Error(`pages did not load: ${paths[i]} redirected to ${sameOriginPath(redirect.to)} (${redirect.status})`);
    landings.set(paths[i], sameOriginPath(redirect.to));
  };
  const checkLoaded = options => evaluate(cdp, sessionId, `(${check})({ ...${JSON.stringify(args.keys ? { ...options, keys: true } : options)}, resize: ${RESIZE_IN_PAGE} })`);
  const report = { findings: [], breakpoints: [] };
  for (const [i, path] of paths.entries()) {
    for (const [n, width] of (args.widths ?? DEFAULT_WIDTHS).entries()) {
      await load(i, width);
      if (i === 0 && n === 0) await checkStatuses(cdp, sessionId, pages, paths, run.ended);
      report.findings.push(...(await checkLoaded({ paths: [path], widths: [width], statics: n === 0, sweep: false })).findings);
    }
    await load(i, SWEEP_FROM);
    report.breakpoints.push(...(await checkLoaded({ paths: [path], widths: [], range: [SWEEP_FROM, SWEEP_TO] })).breakpoints);
  }
  if (args.screenshots) report.screenshots = await takeScreenshots(cdp, sessionId, { pages, paths, load, settle: () => rest.atRest(run) });
  if (landings.size) report.redirects = [...landings].map(([path, landed]) => ({ path, landed }));
  return report;
}

const SCROLL_THROUGH = `(async () => {
  const drawn = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  const end = document.documentElement.scrollHeight;
  for (let top = 0; top < end; top += innerHeight) {
    scrollTo({ top, behavior: 'instant' });
    await drawn();
  }
  scrollTo({ top: 0, behavior: 'instant' });
})()`;

const FINISH_ANIMATIONS = `for (const animation of document.getAnimations()) {
  if (Number.isFinite(animation.effect?.getComputedTiming().endTime) && animation.playbackRate > 0) animation.finish();
}`;

async function takeScreenshots(cdp, sessionId, { pages, paths, load, settle }) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-screenshots-'));
  const taken = [];
  try {
    await cdp.send('Emulation.setScrollbarsHidden', { hidden: true }, sessionId);
    for (const [i, page] of pages.entries()) {
      const name = page.pathname.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'root';
      for (const width of SCREENSHOT_WIDTHS) {
        await load(i, width);
        await evaluate(cdp, sessionId, SCROLL_THROUGH);
        await settle();
        await evaluate(cdp, sessionId, FINISH_ANIMATIONS);
        const { cssContentSize } = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
        const clip = { x: 0, y: 0, width, height: cssContentSize.height, scale: 1 };
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip }, sessionId);
        const file = path.join(folder, `${i + 1}-${name}-${width}.png`);
        fs.writeFileSync(file, data, 'base64');
        taken.push({ path: paths[i], width, file });
      }
    }
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
  return taken;
}

const GONE = [404, 410];

async function withoutMissing(cdp, sessionId, pages, paths, ended) {
  const statuses = await pageStatuses(cdp, sessionId, pages, paths, ended).catch(error => {
    throw new Error(`could not open ${pages[0].origin} (${error.code ?? error.message}); is the base running?`);
  });
  return pages.filter((_, i) => !GONE.includes(statuses[i].status));
}

async function checkStatuses(cdp, sessionId, pages, paths, ended) {
  const statuses = await pageStatuses(cdp, sessionId, pages, paths, ended);
  const missing = statuses.filter(s => s.status >= 400);
  if (missing.length) throw new Error(`pages did not load: ${missing.map(s => `${s.path} (${s.status})`).join(', ')}`);
}

const LEAST_BROWSER_WAIT_SECONDS = 30;

function startRun(seconds) {
  const ending = new AbortController();
  const run = { unanswered: undefined, ended: ending.signal };
  const browserSeconds = Math.max(seconds, LEAST_BROWSER_WAIT_SECONDS);
  const browserDidNot = act => `the browser did not ${act} within ${browserSeconds} s (raise --timeout on a slow or busy machine)`;
  const timedOut = {
    openingDevTools: () => browserDidNot('open DevTools'),
    openingTab: () => browserDidNot('open a tab'),
    requesting: () => browserDidNot(`request ${run.unanswered}`),
    checking: () => `no result within ${seconds} s; ${run.unanswered ? `${run.unanswered} did not answer` : 'a page or one of its resources may never finish loading'} (raise --timeout for a slow app)`,
  };
  let timer;
  let phase;
  let endsAt;
  let pageLeft;
  const stopAt = at => {
    endsAt = at;
    clearTimeout(timer);
    if (!run.ended.aborted) timer = setTimeout(() => run.stop(new Error(timedOut[phase]())), endsAt - Date.now());
  };
  run.stopped = new Promise((_, reject) => {
    run.stop = reject;
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => reject(new Error(`stopped by ${signal}`)));
  });
  run.startPhase = next => {
    phase = next;
    stopAt(Date.now() + (next === 'checking' ? seconds : browserSeconds) * 1000);
  };
  run.extend = ms => stopAt(endsAt + ms);
  run.startBrowserTurn = () => {
    pageLeft = endsAt - Date.now();
    run.startPhase('requesting');
  };
  run.startPageTurn = () => {
    phase = 'checking';
    stopAt(Date.now() + pageLeft);
  };
  run.end = () => {
    clearTimeout(timer);
    ending.abort();
  };
  return run;
}

const PROFILE_PREFIX = 'browser-check-';
const SINGLETON_SOCKET = {
  linux: { sunPathBytes: 108, longestInProfile: '/org.chromium.Chromium.XXXXXX/SingletonSocket' },
  darwin: { sunPathBytes: 104, longestInProfile: '/com.microsoft.edgemac.Canary.XXXXXX/SingletonSocket' },
};
const SHORT_PROFILE_ROOT = '/tmp';

function profileRoot() {
  const tmp = os.tmpdir();
  if (process.platform === 'win32') return tmp;
  const { sunPathBytes, longestInProfile } = SINGLETON_SOCKET[process.platform] ?? SINGLETON_SOCKET.darwin;
  const socket = path.join(tmp, `${PROFILE_PREFIX}${process.pid}-XXXXXX`) + longestInProfile;
  return Buffer.byteLength(socket) < sunPathBytes ? tmp : SHORT_PROFILE_ROOT;
}
const PHASES = 3;
const LONGEST_RUN_MS = PHASES * LONGEST_TIMEOUT_SECONDS * 1000 + 60000;

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const RUNNER_PROFILE = /^browser-check-(?:(\d+)-)?[A-Za-z0-9]{6}$/;
const BROWSER_MARKERS = ['Local State', 'DevToolsActivePort'];

function isStale(dir, name) {
  const match = RUNNER_PROFILE.exec(name);
  if (!match) return false;
  const ownerPid = match[1];
  if (ownerPid && !isRunning(Number(ownerPid))) return true;
  if (!BROWSER_MARKERS.some(marker => fs.existsSync(path.join(dir, marker)))) return false;
  return Date.now() - fs.statSync(dir).mtimeMs > LONGEST_RUN_MS;
}

const removeOwnProfile = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
const removeUnlessBusy = dir => fs.rmSync(dir, { recursive: true, force: true });

function removeStaleProfiles() {
  for (const root of new Set([os.tmpdir(), profileRoot()])) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      let stale = false;
      try {
        stale = isStale(dir, entry.name);
      } catch {}
      if (!stale) continue;
      try {
        removeUnlessBusy(dir);
      } catch (error) {
        console.error(`left the profile of an ended run, ${dir}, to a later run: it is busy (${error.code})`);
      }
    }
  }
}

async function main() {
  if (typeof WebSocket === 'undefined') throw new Error('needs Node 22 or later (global WebSocket)');
  const args = parseArgs(process.argv.slice(2));
  removeStaleProfiles();
  process.stdout.on('error', error => {
    if (error.code !== 'EPIPE') throw error;
  });
  if (args.pr) {
    process.exitCode = await recordBrowserCheck({
      pr: args.pr,
      pages: args.paths.map(p => pathOf(new URL(p))),
      inspectHead: () => inspect(args),
      inspectBase: args.base && (() => inspect(onBase(args))),
    }, { git: capture('git'), gh: capture('gh'), print, warn: line => console.error(line) });
    return;
  }
  const report = await inspect(args);
  process.exitCode = report.findings.length ? 1 : 0;
  print(report);
}

const print = report => console.log(JSON.stringify(report, null, 2));
const capture = command => args => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function inspect(args) {
  const check = fs.readFileSync(new URL('./browser-check.js', import.meta.url), 'utf8').trim();
  const browser = args.browser || findBrowser();
  const profile = fs.mkdtempSync(path.join(profileRoot(), `${PROFILE_PREFIX}${process.pid}-`));
  const { child, endpoint } = launch(browser, profile);
  const run = startRun(args.timeoutSeconds);
  let cdp;
  let report;
  try {
    run.startPhase('openingDevTools');
    const work = endpoint.then(url => {
      run.startPhase('openingTab');
      return connect(url);
    }).then(connected => runCheck(cdp = connected, args, check, run));
    report = await Promise.race([work, run.stopped]);
  } finally {
    run.end();
    await closeBrowser(child, cdp);
    stopWaitingForHelpers(child);
    removeOwnProfile(profile);
  }
  return report;
}

const KILLED_BROWSER_FREES_PROFILE = process.platform === 'win32';

async function closeBrowser(child, cdp) {
  const isOpen = () => child.pid && child.exitCode === null && child.signalCode === null;
  const exited = new Promise(resolve => child.once('exit', resolve));
  const within = ms => Promise.race([exited, new Promise(resolve => setTimeout(resolve, ms).unref())]);
  if (isOpen() && cdp && !KILLED_BROWSER_FREES_PROFILE) {
    cdp.send('Browser.close').catch(() => {});
    await within(5000);
  }
  cdp?.close();
  if (isOpen()) {
    await killWithHelpers(child);
    await within(5000);
  }
}

const TASKKILL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');

function killWithHelpers(browser) {
  if (process.platform !== 'win32') return browser.kill();
  return new Promise(resolve => execFile(TASKKILL, ['/PID', String(browser.pid), '/T', '/F'], { windowsHide: true }, error => {
    if (error && browser.exitCode === null) browser.kill();
    resolve();
  }));
}

const stopWaitingForHelpers = browser => browser.stderr.destroy();

main().catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
