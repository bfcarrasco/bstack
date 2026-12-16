import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../plugins/bstack/skills/verify/browser-check.js', import.meta.url), 'utf8');

test('browser check is one expression, so an agent can inject the file followed by its arguments', async () => {
  assert.equal(typeof vm.runInNewContext(source), 'function');
  const result = await vm.runInNewContext(`${source.trimEnd()}({ paths: [] })`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { findings: [], breakpoints: [] });
});

test('browser check fixtures exist', () => {
  for (const name of ['defects.html', 'clean.html']) {
    assert.ok(fs.existsSync(new URL(`fixtures/browser-check/${name}`, import.meta.url)), name);
  }
});

test('browser check rejects with the path and the cause when a page refuses framing', async () => {
  const frame = {
    style: {},
    contentDocument: null,
    setAttribute() {},
    addEventListener(_, onLoad) { this.onLoad = onLoad; },
    remove() {},
  };
  const document = { createElement: () => frame, body: { append: f => setTimeout(() => f.onLoad()) } };
  const check = vm.runInNewContext(source, { document, fetch: async () => ({ ok: true, status: 200, type: 'basic' }) });
  await assert.rejects(check({ paths: ['/denied'] }), error => {
    assert.equal(error.constructor.name, 'Error');
    assert.match(error.message, /^\/denied refuses framing \(X-Frame-Options or CSP frame-ancestors\)/);
    return true;
  });
});

test('browser check rejects a page that redirects, answers 401 or 404, instead of passing it', async () => {
  const answers = { '/login-wall': { type: 'opaqueredirect', status: 0, ok: false }, '/private': { type: 'basic', status: 401, ok: false }, '/missing': { type: 'basic', status: 404, ok: false } };
  const document = { createElement() { throw new Error('framed a page that did not load'); } };
  const check = vm.runInNewContext(source, { document, fetch: async path => answers[path] });
  await assert.rejects(check({ paths: ['/login-wall'] }), /^Error: \/login-wall redirects .* without a page to check/);
  await assert.rejects(check({ paths: ['/private'] }), /^Error: \/private answered 401 without a page to check/);
  await assert.rejects(check({ paths: ['/missing'] }), /^Error: \/missing answered 404 without a page to check/);
});
