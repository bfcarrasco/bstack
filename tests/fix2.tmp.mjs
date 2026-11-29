import fs from 'node:fs';
const edit = (f, pairs) => {
  let s = fs.readFileSync(f, 'utf8');
  for (const [a, b] of pairs) {
    if (s.split(a).length !== 2) throw new Error(`${f}: expected once: ${a.slice(0, 70)}`);
    s = s.replace(a, () => b);
  }
  fs.writeFileSync(f, s);
};

edit('plugins/bstack/scripts/risk-tier.mjs', [
  [String.raw`const DOCS = /(^|\/)(LICENSE|NOTICE|CHANGELOG|README)(\.[a-z]+)?$|\.(md|rst|adoc)$/i;`,
    String.raw`const DOCS_EXTENSION = /\.(md|rst|adoc)$/i;
const DOCS_NAME = /(^|\/)(LICENSE|NOTICE|CHANGELOG|README)(\.txt)?$/;`],
  [String.raw`const NOT_DOCS = /(^|\/)(AGENTS|CLAUDE)\.md$|(^|\/)(skills|agents|rules)\//i;`,
    String.raw`const NOT_DOCS = /(^|\/)(AGENTS|CLAUDE|GEMINI)(\.[\w-]+)*\.md$|(^|\/)copilot-instructions\.md$|\.(instructions|prompt)\.md$|(^|\/)(skills|agents|rules|\.claude|\.cursor)\//i;`],
  [`export const isDocs = p => DOCS.test(p) && !NOT_DOCS.test(p) && !COMMANDS.test(p);`,
    `export const isDocs = p => (DOCS_EXTENSION.test(p) || DOCS_NAME.test(p)) && !p.includes('\\\\') && !NOT_DOCS.test(p) && !COMMANDS.test(p);
const PLAIN_FILE_MODE = '100644';
const MODE = /^(?:old mode|new mode|new file mode|deleted file mode|index [0-9a-f]+\\.\\.[0-9a-f]+) (\\d{6})$/;
const BINARY = /^(Binary files |GIT binary patch)/;
const showsWhatChanged = f => f.added.length > 0 || f.removed.length > 0 || f.created || f.deleted || Boolean(f.oldPath);
const docsChange = f => !f.unparsed && !f.binary && f.modes.every(m => m === PLAIN_FILE_MODE) && showsWhatChanged(f) && [f.path, f.oldPath].filter(Boolean).every(isDocs);`],
  [`    const header = headerPaths(line);
    if (header) {
      f = { header, rename: [undefined, undefined], patch: [undefined, undefined], inHunk: false, added: [], removed: [], blocks: [], side: null, created: false, deleted: false };
      files.push(f); continue;
    }
    if (!f) continue;`,
  `    const header = headerPaths(line);
    if (header || line.startsWith('diff ')) {
      f = { header: header ?? [line, line], unparsed: !header, rename: [undefined, undefined], patch: [undefined, undefined], inHunk: false, added: [], removed: [], blocks: [], side: null, created: false, deleted: false, binary: false, modes: [] };
      files.push(f); continue;
    }
    if (!f) continue;
    const mode = !f.inHunk && MODE.exec(line)?.[1];
    if (mode) f.modes.push(mode);
    if (!f.inHunk && BINARY.test(line)) f.binary = true;`],
  [`    if (!paths.every(isDocs)) raise(1, CONFIG.test(p) ? \`config or CI: \${p}\` : null);
    if (extra(p)) raise(2, \`listed in .github/risk-paths.txt: \${p}\`);`,
  `    if (!docsChange(f)) raise(1, CONFIG.test(p) ? \`config or CI: \${p}\` : null);
    if (f.unparsed) continue;
    for (const q of paths) if (extra(q)) raise(2, \`listed in .github/risk-paths.txt: \${q}\`);`],
]);
