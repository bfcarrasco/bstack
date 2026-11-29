import fs from 'node:fs';
const edit = (f, pairs) => {
  let s = fs.readFileSync(f, 'utf8');
  for (const [a, b] of pairs) {
    if (s.split(a).length !== 2) throw new Error(`${f}: expected once: ${a.slice(0, 70)}`);
    s = s.replace(a, () => b);
  }
  fs.writeFileSync(f, s);
};
const S = 'plugins/bstack/scripts/';
const RECEIVERS = String.raw`\b(requests|httpx|session|client|reqwest|axios)\s*\.\s*`;

edit(`${S}risk-tier.mjs`, [
  [String.raw`(\.[a-z]+)?$|\.(md|rst|txt|adoc)$/i;`, String.raw`(\.[a-z]+)?$|\.(md|rst|adoc)$/i;`],
  [String.raw`const NOT_DOCS = /(^|\/)(AGENTS|CLAUDE)\.md$|(^|\/)\.github\/[^/]+\.txt$|(^|\/)(skills|agents|rules)\//i;`, String.raw`const NOT_DOCS = /(^|\/)(AGENTS|CLAUDE)\.md$|(^|\/)(skills|agents|rules)\//i;`],
  [`export const isDocs = p => DOCS.test(p) && !NOT_DOCS.test(p) && !BUILD_TXT.test(p) && !COMMANDS.test(p);`, `export const isDocs = p => DOCS.test(p) && !NOT_DOCS.test(p) && !COMMANDS.test(p);`],
  [`const INTERNAL_TIER_2 = new Set(['risk policy file', 'schema or migration file', 'SQL schema statement', 'SQL that deletes data', 'code that removes files']);`,
    `const INTERNAL_TIER_2 = new Set(['risk policy file', 'schema or migration file', 'SQL schema statement', 'SQL that deletes data', 'code that removes files', 'call that deletes']);
const OTHER_REASONS_SHOWN = 12;`],
  [`  [/${RECEIVERS}(post|put|patch|delete)\\s*\\(|Method::(POST|PUT|PATCH|DELETE)/i, 'outbound call with side effects'],
  [/method\\s*[:=]\\s*['"](POST|PUT|PATCH|DELETE)['"]/i, 'outbound call with side effects', withoutAppWrites],`,
  `  [/${RECEIVERS}delete\\s*\\(|Method::DELETE/i, 'call that deletes'],
  [/method\\s*[:=]\\s*['"]DELETE['"]/i, 'call that deletes', withoutAppWrites],
  [/${RECEIVERS}(post|put|patch)\\s*\\(|Method::(POST|PUT|PATCH)/i, 'outbound call with side effects'],
  [/method\\s*[:=]\\s*['"](POST|PUT|PATCH)['"]/i, 'outbound call with side effects', withoutAppWrites],`],
  [`    if (!isDocs(p)) raise(1, CONFIG.test(p) ? \`config or CI: \${p}\` : null);
    if (extra(p)) raise(2, \`listed in .github/risk-paths.txt: \${p}\`);
    const paths = f.oldPath ? [p, f.oldPath.replace(/\\\\/g, '/')] : [p];`,
  `    const paths = f.oldPath ? [p, f.oldPath.replace(/\\\\/g, '/')] : [p];
    if (!paths.every(isDocs)) raise(1, CONFIG.test(p) ? \`config or CI: \${p}\` : null);
    if (extra(p)) raise(2, \`listed in .github/risk-paths.txt: \${p}\`);`],
  [`  return { tier, reasons: [...reasons].slice(0, 12) };`, `  let others = 0;
  return { tier, reasons: [...reasons].filter(why => why.startsWith(WEAKENED) || others++ < OTHER_REASONS_SHOWN) };`],
]);

edit(`${S}lib/carry.mjs`, [
  [`  const docs = isDocs(file.path);`, `  const docs = [file.path, file.oldPath].filter(Boolean).every(isDocs);`],
]);

edit(`${S}guard.mjs`, [
  [`import { EXPOSURE, RISK_PATHS, exposureOf, gatePlan, ghFileReader, riskTier, tierZeroDocs } from './risk-tier.mjs';`, `import { EXPOSURE, RISK_PATHS, exposureOf, gatePlan, ghFileReader, parseDiff, riskTier, tierZeroDocs } from './risk-tier.mjs';`],
  [`  const prRepo = repoOfUrl(pr.url) ?? repo;
  const readPolicy`, `  if (!parseDiff(diff).length) return \`The PR diff bstack read for \${short} names no file, so it could not be read or the PR changes nothing. Retry the merge; the gate fails closed.\`;
  const prRepo = repoOfUrl(pr.url) ?? repo;
  const readPolicy`],
  [`\${ci.detail}. Watch it with gh pr checks \${pr.url} --watch. Flaky: rerun once.`, `\${ci.detail}. node "\${CHECKS_SCRIPT}" posts the status for the pushed head; a workflow is watched with gh pr checks \${pr.url} --watch. Flaky: rerun once.`],
  [`const isCargoLock = `, `const CHECKS_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'checks.mjs').replace(/\\\\/g, '/');
const isCargoLock = `],
]);
