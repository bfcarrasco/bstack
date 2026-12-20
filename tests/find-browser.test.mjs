import { tempFolder } from './temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findBrowser, NO_BROWSER } from '../plugins/bstack/skills/verify/find-browser.mjs';

function place(root, ...parts) {
  const file = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

const macHost = process.platform === 'darwin';

function machine() {
  const root = tempFolder('fb-');
  const nowhere = path.join(root, 'nowhere');
  return { root, home: path.join(root, 'home'), env: { PATH: nowhere, PROGRAMFILES: nowhere, 'PROGRAMFILES(X86)': nowhere, LOCALAPPDATA: nowhere } };
}

test('#578: on Linux, Chromium in Playwright\'s cache is found in the old and the new layout', () => {
  for (const layout of ['chrome-linux', 'chrome-linux64']) {
    const { home, env } = machine();
    const chrome = place(home, '.cache', 'ms-playwright', 'chromium-1140', layout, 'chrome');
    assert.equal(findBrowser({ platform: 'linux', env, home }), chrome);
  }
});

test('#578: on Linux, XDG_CACHE_HOME and PLAYWRIGHT_BROWSERS_PATH move the cache', () => {
  const { root, home, env } = machine();
  const xdg = place(root, 'xdg', 'ms-playwright', 'chromium-1', 'chrome-linux', 'chrome');
  assert.equal(findBrowser({ platform: 'linux', env: { ...env, XDG_CACHE_HOME: path.join(root, 'xdg') }, home }), xdg);
  const chosen = place(root, 'browsers', 'chromium-2', 'chrome-linux', 'chrome');
  assert.equal(findBrowser({ platform: 'linux', env: { ...env, PLAYWRIGHT_BROWSERS_PATH: path.join(root, 'browsers') }, home }), chosen);
});

test('#578: on Windows, Chromium in Playwright\'s cache under LOCALAPPDATA is found', () => {
  for (const layout of ['chrome-win', 'chrome-win64']) {
    const { root, home, env } = machine();
    const local = path.join(root, 'local');
    const chrome = place(local, 'ms-playwright', 'chromium-1140', layout, 'chrome.exe');
    assert.equal(findBrowser({ platform: 'win32', env: { ...env, LOCALAPPDATA: local }, home }), chrome);
  }
});

test('#578: on macOS, Chromium in Playwright\'s cache under Library/Caches is found', { skip: macHost && 'a Mac\'s own /Applications browsers come first' }, () => {
  for (const app of [['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'], ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing']]) {
    const { home, env } = machine();
    const chrome = place(home, 'Library', 'Caches', 'ms-playwright', 'chromium-1140', ...app);
    assert.equal(findBrowser({ platform: 'darwin', env, home }), chrome);
  }
});

test('#578: chromium on PATH is found on every platform, before Playwright\'s cache', () => {
  for (const [platform, name] of [['linux', 'chromium'], ['darwin', 'chromium'], ['win32', 'chromium.exe']].filter(([platform]) => !(macHost && platform === 'darwin'))) {
    const { root, home, env } = machine();
    const bin = path.join(root, 'bin');
    const chromium = place(bin, name);
    place(home, '.cache', 'ms-playwright', 'chromium-1', 'chrome-linux', 'chrome');
    assert.equal(findBrowser({ platform, env: { ...env, PATH: `${env.PATH}${path.delimiter}${bin}` }, home }), chromium, platform);
  }
});

test('#578: the newest Chromium revision in the cache wins, and the headless shell is no browser', () => {
  const { home, env } = machine();
  const cache = path.join(home, '.cache', 'ms-playwright');
  place(cache, 'chromium-999', 'chrome-linux', 'chrome');
  const newest = place(cache, 'chromium-1200', 'chrome-linux64', 'chrome');
  place(cache, 'chromium_headless_shell-1300', 'chrome-linux', 'headless_shell');
  assert.equal(findBrowser({ platform: 'linux', env, home }), newest);
  fs.rmSync(path.join(cache, 'chromium-999'), { recursive: true });
  fs.rmSync(path.join(cache, 'chromium-1200'), { recursive: true });
  assert.throws(() => findBrowser({ platform: 'linux', env, home }), error => error.summary === NO_BROWSER);
});

test('#578: with no browser anywhere, the error says no browser was found, where it looked, and --browser', () => {
  const { home, env } = machine();
  assert.throws(() => findBrowser({ platform: 'linux', env, home }), error => {
    assert.equal(error.summary, NO_BROWSER);
    assert.match(error.message, /^no browser found: .*Playwright's cache at .*ms-playwright; pass --browser <exe>$/);
    return true;
  });
});

test('#578: a Playwright cache that is a file or cannot be read counts as empty, so a browser on PATH still runs', () => {
  const { root, home, env } = machine();
  const bin = path.join(root, 'bin');
  const chromium = place(bin, 'chromium');
  const notFolder = place(root, 'browsers');
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked, { mode: 0o000 });
  try {
    for (const cache of [notFolder, locked]) {
      assert.equal(findBrowser({ platform: 'linux', env: { ...env, PATH: bin, PLAYWRIGHT_BROWSERS_PATH: cache }, home }), chromium, cache);
      assert.throws(() => findBrowser({ platform: 'linux', env: { ...env, PLAYWRIGHT_BROWSERS_PATH: cache }, home }), error => error.summary === NO_BROWSER, cache);
    }
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});
