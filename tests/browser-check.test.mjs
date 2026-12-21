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

const location = { href: 'http://app.test/start' };

const pageDocument = () => ({
  readyState: 'complete',
  createElement: () => ({}),
  head: { append() {} },
  documentElement: { scrollWidth: 375, clientWidth: 375 },
});

const framed = ({ landedAt, status, leavesAfterMs }) => {
  const frame = {
    style: {},
    contentDocument: pageDocument(),
    contentWindow: { location: { href: landedAt }, performance: { getEntriesByType: () => [{ responseStatus: status }] } },
    setAttribute() {},
    addEventListener(_, onLoad) { this.onLoad = onLoad; },
    remove() {},
  };
  const leave = f => {
    f.contentWindow.location.href = 'http://app.test/login';
    f.contentDocument = pageDocument();
  };
  const loadThenMaybeLeave = f => {
    f.onLoad();
    if (leavesAfterMs !== undefined) setTimeout(() => leave(f), leavesAfterMs);
  };
  const document = { createElement: () => frame, body: { append: f => setTimeout(() => loadThenMaybeLeave(f)) } };
  return vm.runInNewContext(source, { document, location, URL, setTimeout });
};

const OVERFLOW_ONLY = { paths: ['/page'], widths: [375], statics: false, sweep: false };

test('browser check reads a framed page that stays put, with no findings', async () => {
  const result = await framed({ landedAt: 'http://app.test/page', status: 200 })(OVERFLOW_ONLY);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { findings: [], breakpoints: [] });
});

test('browser check rejects a framed page that redirects 600 ms after it loaded, after the check read it (#570)', async () => {
  await assert.rejects(
    framed({ landedAt: 'http://app.test/page', status: 200, leavesAfterMs: 600 })(OVERFLOW_ONLY),
    /^Error: \/page redirected to \/login after it was read; pass the page it lands on/,
  );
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
  test(`browser check rejects a page that ends in ${way}, never an empty result`, async () => {
    await assert.rejects(framed(page)({ paths: ['/page'] }), message);
  });
}
