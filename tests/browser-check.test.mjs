import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../plugins/bstack/skills/verify/browser-check.js', import.meta.url), 'utf8');

test('browser check is one expression, so an agent can inject the file followed by its arguments', async () => {
  assert.equal(typeof vm.runInNewContext(source), 'function');
  const result = await vm.runInNewContext(`${source.trimEnd()}({ paths: [] })`, { location: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { pages: [], widths: [375, 768, 1280], statics: true, findings: [], breakpoints: [] });
});

test('browser check fixtures exist', () => {
  for (const name of ['defects.html', 'clean.html']) {
    assert.ok(fs.existsSync(new URL(`fixtures/browser-check/${name}`, import.meta.url)), name);
  }
});

const location = { href: 'http://app.test/start' };

const framed = ({ landedAt, status }) => {
  const frame = {
    style: {},
    contentDocument: { readyState: 'complete' },
    contentWindow: { location: { href: landedAt }, performance: { getEntriesByType: () => [{ responseStatus: status }] } },
    setAttribute() {},
    addEventListener(_, onLoad) { this.onLoad = onLoad; },
    remove() {},
  };
  const document = { createElement: () => frame, body: { append: f => setTimeout(() => f.onLoad()) } };
  return vm.runInNewContext(source, { document, location, URL, setTimeout });
};

test('browser check rejects with the path and the cause when a page refuses framing', async () => {
  const frame = {
    style: {},
    contentDocument: null,
    setAttribute() {},
    addEventListener(_, onLoad) { this.onLoad = onLoad; },
    remove() {},
  };
  const document = { createElement: () => frame, body: { append: f => setTimeout(() => f.onLoad()) } };
  const check = vm.runInNewContext(source, { document, location, URL, setTimeout });
  await assert.rejects(check({ paths: ['/denied'] }), error => {
    assert.equal(error.constructor.name, 'Error');
    assert.match(error.message, /^\/denied refuses framing \(X-Frame-Options or CSP frame-ancestors\)/);
    return true;
  });
});


const ways = {
  'a redirect by script, meta refresh or client route to a login': [{ landedAt: 'http://app.test/login', status: 200 }, /^Error: \/page redirected to \/login; pass the page it lands on/],
  'a redirect to another path with a query': [{ landedAt: 'http://app.test/other?next=%2Fpage', status: 200 }, /^Error: \/page redirected to \/other\?next=%2Fpage/],
  '401': [{ landedAt: 'http://app.test/page', status: 401 }, /^Error: \/page answered 401 without a page to check/],
  '404': [{ landedAt: 'http://app.test/page', status: 404 }, /^Error: \/page answered 404 without a page to check/],
  '500': [{ landedAt: 'http://app.test/page', status: 500 }, /^Error: \/page answered 500 without a page to check/],
  'a status the browser does not tell': [{ landedAt: 'http://app.test/page', status: 0 }, /^Error: \/page did not tell its status to the browser/],
};

for (const [way, [page, message]] of Object.entries(ways)) {
  test(`browser check rejects a page that ends in , never an empty result`, async () => {
    await assert.rejects(framed(page)({ paths: ['/page'] }), message);
  });
}

const shown = status => {
  const root = { scrollWidth: 500, clientWidth: 375 };
  const document = {
    documentElement: root,
    head: { append() {} },
    body: { querySelectorAll: () => [] },
    createElement: () => ({}),
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => null }),
  };
  const window = { performance: { getEntriesByType: () => [{ responseStatus: status }] } };
  return vm.runInNewContext(source, { document, window, innerWidth: 375, NodeFilter: {}, location: { origin: 'http://app.test', pathname: '/orders', search: '?q=1' } });
};

test('browser check with { here: true } measures the page as it stands, under its own address and width', async () => {
  const result = await shown(200)({ here: true, paths: ['/claimed'], widths: [1280] });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    origin: 'http://app.test',
    pages: ['/orders?q=1'],
    widths: [375],
    statics: true,
    findings: [{ check: 'overflow', path: '/orders?q=1', width: 375, scrollWidth: 500, clientWidth: 375, elements: [] }],
    breakpoints: [],
  });
});

test('browser check with { here: true } rejects an error page and a page without a status', async () => {
  await assert.rejects(shown(404)({ here: true }), /^Error: \/orders\?q=1 answered 404/);
  await assert.rejects(shown(0)({ here: true }), /did not tell its status/);
});
