(async ({ paths = [location.pathname + location.search], widths = [375, 768, 1280], height = 900, here = false } = {}) => {
  const IGNORED = '[hidden], [aria-hidden="true"], dialog:not([open]), template';
  const PLACEHOLDER = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\$\{[^}]*\}/g;
  const CONTROLS = 'input:not([type="hidden"], [type="submit"], [type="button"], [type="reset"], [type="image"]), select, textarea';
  const FREEZE = '*, *::before, *::after { animation: none !important; transition: none !important; } html { scrollbar-width: none; }';

  const ignored = el => !!el.closest(IGNORED) || (el.checkVisibility ? !el.checkVisibility() : false);

  const describe = el => {
    const part = e => e.id ? `#${e.id}` : e.tagName.toLowerCase() + [...e.classList].map(c => `.${c}`).join('');
    const chain = [];
    for (let e = el; e && e.nodeType === 1 && chain.length < 3; e = e.parentElement) {
      chain.unshift(part(e));
      if (e.id) break;
    }
    return chain.join(' > ');
  };

  const freeze = doc => {
    const style = doc.createElement('style');
    style.textContent = FREEZE;
    doc.head.append(style);
    return doc.fonts?.ready;
  };

  const statusOf = win => win?.performance?.getEntriesByType('navigation')[0]?.responseStatus;
  const statusRefusal = (status, path) => {
    if (!status) return `${path} did not tell its status to the browser; there is no result for it`;
    if (status >= 400) return `${path} answered ${status} without a page to check`;
  };

  const openAsShown = async path => {
    const refused = statusRefusal(statusOf(window), path);
    if (refused) throw new Error(refused);
    await freeze(document);
    return { doc: document, close() {} };
  };

  const REST_MS = 300;
  const REST_LIMIT_MS = 2000;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const samePage = (a, b) => a.origin + a.pathname.replace(/\/$/, '') === b.origin + b.pathname.replace(/\/$/, '');

  const settle = async frame => {
    let doc = frame.contentDocument;
    let quiet = 0;
    for (let waited = 0; quiet < REST_MS && waited < REST_LIMIT_MS; waited += 50) {
      await pause(50);
      const now = frame.contentDocument;
      if (now !== doc || now?.readyState !== 'complete') {
        doc = now;
        quiet = 0;
      } else quiet += 50;
    }
  };

  const refusal = async (frame, path) => {
    if (!frame.contentDocument) return `${path} refuses framing (X-Frame-Options or CSP frame-ancestors) or is on another origin; open it in a tab of its own size and check it there with { here: true }`;
    await settle(frame);
    const win = frame.contentWindow;
    const landed = win?.location && new URL(win.location.href);
    if (!landed) return `${path} cannot be read in the frame; open it in a tab of its own size and check it there with { here: true }`;
    if (!samePage(landed, new URL(path, location.href))) return `${path} redirected to ${landed.pathname + landed.search}; pass the page it lands on, or sign in first`;
    return statusRefusal(statusOf(win), path);
  };

  const openInFrame = async (path, width) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = `position:fixed;left:-20000px;top:0;width:${width}px;height:${height}px;border:0;opacity:0;pointer-events:none`;
    const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
    frame.src = path;
    document.body.append(frame);
    await loaded;
    const refused = await refusal(frame, path);
    if (refused) {
      frame.remove();
      throw new Error(refused);
    }
    const doc = frame.contentDocument;
    await freeze(doc);
    return { doc, close: () => frame.remove() };
  };

  const open = (path, width) => (here ? openAsShown(path) : openInFrame(path, width));

  const overflow = doc => {
    const root = doc.documentElement;
    if (root.scrollWidth <= root.clientWidth) return null;
    const edge = root.clientWidth + 0.5;
    const culprits = [...doc.body.querySelectorAll('*')]
      .filter(el => !ignored(el) && el.getBoundingClientRect().right > edge && !(el.parentElement.getBoundingClientRect().right > edge))
      .slice(0, 5)
      .map(describe);
    return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, elements: culprits };
  };

  const labelled = el => el.labels?.length > 0
    || !!el.getAttribute('aria-label')?.trim()
    || (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).some(id => id && el.ownerDocument.getElementById(id)?.textContent.trim());

  const staticFindings = doc => {
    const found = [];
    const seen = new Map();
    for (const el of doc.querySelectorAll('[id]')) {
      if (ignored(el)) continue;
      seen.set(el.id, [...(seen.get(el.id) ?? []), el]);
    }
    for (const [id, els] of seen) if (els.length > 1) found.push({ check: 'duplicate-id', id, count: els.length });
    for (const el of doc.querySelectorAll(CONTROLS)) if (!ignored(el) && !labelled(el)) found.push({ check: 'unlabeled-input', element: describe(el) });
    for (const el of doc.querySelectorAll('a[href="#"]')) if (!ignored(el)) found.push({ check: 'href-hash', element: describe(el), text: el.textContent.trim() });
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('script, style, noscript') || ignored(parent)) continue;
      for (const match of node.textContent.matchAll(PLACEHOLDER)) found.push({ check: 'template-placeholder', element: describe(parent), text: match[0] });
    }
    return found;
  };

  if (here) {
    paths = [location.pathname + location.search];
    widths = [innerWidth];
  }
  const findings = [];
  for (const path of paths) {
    for (const [n, width] of widths.entries()) {
      const view = await open(path, width);
      const over = overflow(view.doc);
      if (over) findings.push({ check: 'overflow', path, width, ...over });
      if (n === 0) findings.push(...staticFindings(view.doc).map(f => ({ path, ...f })));
      view.close();
    }
  }
  return findings;
})
