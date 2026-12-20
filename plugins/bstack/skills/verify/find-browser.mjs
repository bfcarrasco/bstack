import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NO_BROWSER = 'no browser found';

const PLATFORMS = {
  win32: {
    installed: env => [
      `${env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${env.PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
      `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    ],
    onPath: ['chrome.exe', 'msedge.exe', 'chromium.exe'],
    cache: (env, home) => path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ms-playwright'),
    playwright: [['chrome-win64', 'chrome.exe'], ['chrome-win', 'chrome.exe']],
  },
  darwin: {
    installed: () => [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ],
    onPath: ['google-chrome', 'chromium', 'chromium-browser'],
    cache: (env, home) => path.join(home, 'Library', 'Caches', 'ms-playwright'),
    playwright: [
      ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
      ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
      ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
    ],
  },
  linux: {
    installed: () => [],
    onPath: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'],
    cache: (env, home) => path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'ms-playwright'),
    playwright: [['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome']],
  },
};

const PLAYWRIGHT_CHROMIUM = /^chromium-(\d+)$/;

function playwrightCacheOf(platform, env, home) {
  const chosen = env.PLAYWRIGHT_BROWSERS_PATH;
  return chosen && chosen !== '0' ? chosen : platform.cache(env, home);
}

function namesIn(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function inPlaywrightCache(dir, layouts) {
  const revisions = namesIn(dir)
    .map(name => PLAYWRIGHT_CHROMIUM.exec(name))
    .filter(Boolean)
    .sort((a, b) => b[1] - a[1]);
  return revisions.flatMap(([name]) => layouts.map(parts => path.join(dir, name, ...parts)));
}

export function findBrowser({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const shape = PLATFORMS[platform] ?? PLATFORMS.linux;
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const cache = playwrightCacheOf(shape, env, home);
  const candidates = [
    ...shape.installed(env),
    ...shape.onPath.flatMap(name => dirs.map(dir => path.join(dir, name))),
    ...inPlaywrightCache(cache, shape.playwright),
  ];
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (found) return found;
  throw Object.assign(new Error(`${NO_BROWSER}: no Chrome, Edge or Chromium installed, on PATH or in Playwright's cache at ${cache}; pass --browser <exe>`), { summary: NO_BROWSER });
}
