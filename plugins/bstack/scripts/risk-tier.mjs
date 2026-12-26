#!/usr/bin/env node
// Derives the risk tier of a change from its unified diff, so the tier is computed, not chosen.
//   0  docs only                                        -> nothing
//   1  code, config, CI, instructions, weakened checks  -> checks + judge verdict, after the merge in the fast lane
//   2  listed paths, schema, deletion of data or files, auth, and outside internal repos SQL that writes -> + the judge breaks it (its tier 2 result)
// Usage: node risk-tier.mjs [--pr <n>] [--base <ref>]   (prints JSON: { tier, reasons, exposure, steps, fastLane, notFastLane })
// The policy files come from the base: the PR's base branch through gh, or <ref> through git.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathMatcher, policyLines, readBasePolicy } from './lib/base-policy.mjs';
import { repoOfUrl } from './lib/pending.mjs';
import { isMain } from './lib/is-main.mjs';

const DOCS_EXTENSION = /\.(md|rst|adoc)$/i;
const DOCS_NAME = /(^|\/)(LICENSE|NOTICE|CHANGELOG|README)(\.txt)?$/;
const BUILD_TXT = /(^|\/)requirements[^/]*\.txt$/i;
const COMMANDS = /(^|\/)commands\//i;
const NOT_DOCS = /(^|\/)(AGENTS|CLAUDE|GEMINI)(\.[\w-]+)*\.md$|(^|\/)copilot-instructions\.md$|\.(instructions|prompt|chatmode)\.md$|(^|\/)(skills|agents|rules|prompts|output-styles|\.claude|\.cursor|\.clinerules|\.kiro\/steering)\//i;
const CONVENTIONS_FILE = /(^|\/)CONVENTIONS\.md$/;
const CONFIG = /(^|\/)(\.github\/workflows\/|\.claude\/)|(^|\/)(pyproject\.toml|setup\.cfg|ruff\.toml|\.ruff\.toml|pyrightconfig\.json|eslint\.config\.[cm]?js|\.eslintrc[^/]*|Cargo\.toml|clippy\.toml|rustfmt\.toml|package\.json|tsconfig[^/]*\.json|Dockerfile|docker-compose[^/]*\.ya?ml|\.pre-commit-config\.yaml)$/i;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]+\.py$|_test\.(py|rs)$|\.(test|spec)\.[cm]?[jt]sx?$/i;
const CODE = /\.(py|pyi|js|mjs|cjs|ts|tsx|jsx|rs|sql|sh|ps1|html|css)$/i;
export const isDocs = p => (DOCS_EXTENSION.test(p) || DOCS_NAME.test(p)) && !p.includes('\\') && !NOT_DOCS.test(p) && !CONVENTIONS_FILE.test(p) && !COMMANDS.test(p);
const PLAIN_FILE_MODE = '100644';
const MODE = /^(?:old mode|new mode|new file mode|deleted file mode|index [0-9a-f]+\.\.[0-9a-f]+) (\d{6})$/;
const BINARY = /^(Binary files |GIT binary patch)/;
const showsWhatChanged = f => f.added.length > 0 || f.removed.length > 0 || f.created || f.deleted || Boolean(f.oldPath);
const docsChange = f => !f.unparsed && !f.binary && f.modes.every(m => m === PLAIN_FILE_MODE) && showsWhatChanged(f) && [f.path, f.oldPath].filter(Boolean).every(isDocs);
const runnableTest = p => TEST_PATH.test(p) && CODE.test(p);
const RUNNABLE_TEST_FAMILIES = [CODE, /\.kt$/i];
const leavesSuite = (from, to) => TEST_PATH.test(from) && RUNNABLE_TEST_FAMILIES.some(family => family.test(from) && !(TEST_PATH.test(to) && family.test(to)));
const FIXTURE = /(^|\/)(fixtures|__fixtures__|testdata)\//i;
const SCHEMA_FILE = /(^|\/)(migrations?|alembic)\/|(^|\/)schema[^/]*\.sql$|\.sql$/i;
export const isMigration = p => SCHEMA_FILE.test(p);
const STYLESHEET = /\.css$/i;

export const DIFF_PREFIXES = ['--src-prefix=a/', '--dst-prefix=b/'];
export const RISK_PATHS = '.github/risk-paths.txt';
export const EXPOSURE = '.github/bstack-exposure.txt';
const CHECKS = '.github/bstack-checks.txt';
const POLICY_FILES = [RISK_PATHS, EXPOSURE];
// bstack's own files that say which change is a policy change and when a judge is needed, and that ask for, find, post, save,
// read, carry and act on the judge's answer whether it loosens a check (#881). A change to one always counts as looser, whatever the judge says.
export const DECIDES_LOOSER = ['agents/judge.md', 'scripts/judge-packet.mjs', 'scripts/risk-tier.mjs', 'scripts/transcripts.mjs', 'scripts/verdict.mjs',
  'scripts/lib/base-policy.mjs', 'scripts/lib/carry.mjs', 'scripts/lib/merge-gate.mjs', 'scripts/lib/models.mjs', 'scripts/lib/pending.mjs', 'scripts/lib/verdicts.mjs'].map(p => `plugins/bstack/${p}`);
const OTHER_REASONS_SHOWN = 12;
export const WEAKENED = 'weakened check: ';
const AUTH = 'auth or secrets code';
const isAuthReason = why => why.startsWith(`${AUTH}: `);
const AUTH_WORDS = 'auth|login|session|permission|password|secret|crypt|oauth|token';
const ENV_FILE = /(^|\/)\.env(\.[^/]*)?$/i;
const NAMES_AUTH = new RegExp(`${AUTH_WORDS}|credential`, 'i');
const isAuthPath = p => ENV_FILE.test(p) || (NAMES_AUTH.test(p) && !STYLESHEET.test(p) && !runnableTest(p) && !isProse(p));
const isPolicyFile = p => POLICY_FILES.includes(p);
const PATH_RULES = [
  [isPolicyFile, 'risk policy file'],
  [isMigration, 'schema or migration file'],
  [isAuthPath, AUTH],
];

const COMMENT_OR_DECORATOR = /^\s*(#|\/\/|\*|@)/;
const isComment = l => COMMENT_OR_DECORATOR.test(l ?? '');
const ESCAPED = String.raw`\\.`;
const REGEX_LITERAL = String.raw`(?<=(?:[(,=:[!&|?{;]|\breturn)\s?)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n]){0,200}\]|[^/\\[\n]){1,200}\/`;
const oneLineStrings = ["'", '"', '`'].map(q => String.raw`${q}(?:\\.|[^${q}\\\n]){0,1000}${q}`).join('|');

const SCHEMA_STATEMENT = /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|VIEW|TRIGGER|COLUMN)\b/i;

const PYTHON = /\.pyi?$/i;
const PAGE = /\.(html|jsx|tsx)$|(^|\/)(static|public|templates)\//i;
const OWN_TOOLING = /(^|\/)\.claude\//;

const DELETES_DATA = [
  /\bDELETE\s+FROM\b/i,
  /(?<![\w.$])TRUNCATE(?:\s+(?![(=,;:)}\]]|FROM\b|AS\b)|\s*$)/i,
  /\bDROP\s+(?:TABLE|DATABASE|SCHEMA|COLUMN)\b/i,
];
const ALTER_TABLE = /\bALTER\s+TABLE\b/i;
const altersTableToDrop = line => line.split(';').some(statement => {
  const at = statement.search(ALTER_TABLE);
  return at >= 0 && /\bDROP\b/i.test(statement.slice(at));
});
const deletesData = line => DELETES_DATA.some(re => re.test(line)) || altersTableToDrop(line);
const REMOVES_FILES = /\b(os\.remove|os\.unlink|shutil\.rmtree|\.unlink\(|\.rmdir\(|fs\.(rm|rmSync|unlink|unlinkSync|rmdir)\(|remove_file|remove_dir_all)\b|\bfs\.promises\.(rm|rmdir|unlink)\s*\(/;
const CALL_DELETES = [
  /\b(requests|httpx|session|client|reqwest|axios)\s*\.\s*delete\s*\(|Method::DELETE/i,
  /(?:(?<![\w$])[Rr]epo(?:sitory)?|[a-z0-9]Repository|_repository)(?:\([^()]*\))?\s*\??\.\s*delete\s*\(/,
  /\.\s*deleteMany\s*\(/,
];
const QUERYSET_DELETES = /(?:\)|^|\b(?:\w+_)?(?:qs|queryset))\s*\.\s*a?delete\s*\(\s*\)/;
const DELETE_METHOD = /method\s*[:=]\s*['"]DELETE['"]/i;
const callDeletes = (line, p) => CALL_DELETES.some(re => re.test(line)) || (PYTHON.test(p) && QUERYSET_DELETES.test(line)) || (DELETE_METHOD.test(line) && !(PAGE.test(p) && !line.includes('://')));
const WRITES_DATA = /\bUPDATE\s+[\w."]+\s+SET\b|\bINSERT\s+(OR\s+\w+\s+)?INTO\b|\bON\s+CONFLICT\b/i;

const LINE_RULES = [
  { why: 'SQL schema statement', matches: line => SCHEMA_STATEMENT.test(line) },
  { why: 'SQL that deletes data', matches: deletesData, addedOnly: true },
  { why: 'SQL that writes data', matches: line => WRITES_DATA.test(line), externalOnly: true },
  { why: 'code that removes files', matches: (line, p) => !OWN_TOOLING.test(p) && REMOVES_FILES.test(line) },
  { why: 'call that deletes', matches: callDeletes },
];

const ONE_LINE_COMMENT = String.raw`\/\*.*?(?:\*\/|$)|\/\/.*`;
const STRING_OR_KEPT_TOKEN = new RegExp(String.raw`(${REGEX_LITERAL}|${ESCAPED}|${ONE_LINE_COMMENT})|${oneLineStrings}|(['"\x60])`, 'g');
const blankInside = token => `${token[0]}${' '.repeat(token.length - 2)}${token.at(-1)}`;
const outsideStrings = l => {
  let unclosed = false;
  const read = l.replace(STRING_OR_KEPT_TOKEN, (token, kept, lone) => {
    unclosed ||= Boolean(lone);
    return kept ?? lone ?? blankInside(token);
  });
  return unclosed ? l : read;
};
const WEAKENING_ADDED = [
  [/pytest\.mark\.(skip|xfail)|pytest\.(skip|xfail)\s*\(|@unittest\.skip|\.skipTest\s*\(|\braise\s+(\w+\.)?SkipTest\b|#\[\s*ignore\b|\b(it|test|describe)\.skip\s*\(|\bx(it|describe)\s*\(/, 'test skipped', outsideStrings],
  [/continue-on-error:\s*true|\|\|\s*true\b/, 'CI step allowed to fail'],
];
const EMPTY_RETURN = /\breturn(?:\s+(?:None|null|undefined|Ok\(\(\)\)))?\s*(?:[;}#]|\/[/*]|$)/;
const FLAKY = /\bflak(?:y|iness|es?)\b/i;
const CI_FLAG = /\b(?:(?:is|in|on)_?(?:CI|ci)|(?:IS|IN|ON)_CI)\b/;
const CI_VARIABLE = /\b(?:(?:\w+_)?CI|CIRCLECI|GITHUB_ACTIONS)\b/;
const guardsOnCi = l => /\b(?:el)?if\b/.test(l) && (CI_FLAG.test(l) || (/env/i.test(l) && CI_VARIABLE.test(l)));
const indent = l => l.search(/\S|$/);

function guardedBody(block, guard) {
  const body = [];
  let depth = null;
  for (let i = guard + 1; i < block.length; i++) {
    if (!block[i].trim()) continue;
    const at = indent(block[i]);
    depth ??= at;
    if (at < depth || depth <= indent(block[guard])) break;
    if (at === depth) body.push(block[i]);
  }
  return body;
}

const returnsEmpty = l => !isComment(l) && EMPTY_RETURN.test(l);
const markedFlaky = (l, above) => returnsEmpty(l) && (FLAKY.test(l.slice(l.search(EMPTY_RETURN))) || (isComment(above) && FLAKY.test(above)));
const leavesOnCi = (block, i) => !isComment(block[i]) && guardsOnCi(block[i]) && [block[i], ...guardedBody(block, i)].some(returnsEmpty);
const exitsEarly = block => block.some((l, i) => markedFlaky(l, block[i - 1]) || leavesOnCi(block, i));

const MONKEYPATCHED = /\.setattr\s*\(\s*(?:([^,'"]{1,200}),\s*)?(['"])([\w.]{1,200})\2\s*,/g;
const CHECK_VERB = 'requires?|verify|check|validate|ensure|is|has|can';
const AUTH_SUBJECTS_BY_VERB = [
  ['requires?', 'auth|authentication|authorization|login|admin|superuser|staff|owner|user|roles?|permissions?|scopes?|access|session|token|jwt|credentials'],
  ['verify|check', 'auth|login|admin|roles?|permissions?|access|session|token|jwt|password|credentials'],
  ['validate', 'auth|login|permissions?|session|token|jwt|credentials'],
  ['ensure', 'auth|authenticated|authorized|login|logged_in|permissions?|access'],
  ['is', 'authenticated|authorized|logged_in|admin|superuser|staff'],
  ['has', 'roles?|permissions?|access'],
  ['can', 'access'],
];
const AUTH_QUALIFIER = 'access|active|admin|api|auth|bearer|current|session|staff|user';
const AUTH_CHECK_SHAPES = [
  ...AUTH_SUBJECTS_BY_VERB.map(([verb, subject]) => new RegExp(`^(?:${verb})_(?:(?:${AUTH_QUALIFIER})_){0,2}(?:${subject})$`)),
  /^(?:auth|login|admin|superuser|staff|role|permission|session|token|jwt)_required$/,
  /^(?:authenticate|authorize)(?:_(?:user|admin|request|session|token))?$/,
  /^(?:get_)?current_(?:active_)?(?:user|admin)$/,
];
const CHECK_IN_AUTH_MODULE = new RegExp(`^(?:${CHECK_VERB})(?:_|$)`);
const AUTH_MODULE = /(?:^|[._])(?:auth|authn|authz|authentication|authorization|permissions?|security)(?:[._]|$)/i;
const CONSTANT = /^[A-Z_\d]+$/;
const snakeCase = name => name.replace(/^_+/, '').replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
const replacesAuth = block => [...block.filter(l => !isComment(l)).join('\n').matchAll(MONKEYPATCHED)].some(([, object, , dotted]) => {
  const at = dotted.lastIndexOf('.');
  const attribute = dotted.slice(at + 1);
  const name = snakeCase(attribute);
  const owner = (object ?? dotted.slice(0, Math.max(at, 0))).trim();
  return !CONSTANT.test(attribute) && (AUTH_CHECK_SHAPES.some(re => re.test(name)) || (AUTH_MODULE.test(owner) && CHECK_IN_AUTH_MODULE.test(name)));
});
const WEAKENING_IN_TESTS = [
  [exitsEarly, 'test exits early on CI or as flaky'],
  [replacesAuth, 'auth check replaced in a test'],
];

const JS = /\.[cm]?[jt]sx?$/i;
const STATEMENT = String.raw`(?:^|[;{}]|=>|\b(?:await|return)\b)[ \t]*`;
const STATEMENT_OR_VALUE = String.raw`(?:^|[=;{}(,:?]|=>|\b(?:await|return)\b)[ \t]*`;
const TEST_TITLE = ["'", '"', '`'].map(q => String.raw`${q}(?:[^${q}\\\n]|\\.){0,300}${q}`).join('|');
const JS_SKIPS = [
  String.raw`${STATEMENT}xtest(?:\.each)?\s*[(\x60]`,
  String.raw`${STATEMENT_OR_VALUE}(?:it|test|describe|suite)(?:\.(?:describe|concurrent|sequential|serial|parallel)){0,2}\.(?:only|skipIf)(?:\.each)?\s*[(\x60]`,
  String.raw`${STATEMENT_OR_VALUE}(?:t\.)?(?:it|test|describe|suite)\s*\(\s*(?:${TEST_TITLE}|[\w$.]{1,200})\s*,\s*\{[^{}]{0,500}?\bskip\s*:\s*(?:true\b|['"\x60][^'"\x60])`,
].map(source => new RegExp(source, 'm'));
const skipsJsTest = f => f.addedBlocks.some(block => {
  const text = block.filter(l => !isComment(l)).map(outsideStrings).join('\n');
  return JS_SKIPS.some(re => re.test(text));
});

const PYTEST_COLLECTS = /(^|\/)(test[^/]*|[^/]*_test)\.py$/i;
const COLLECT_IGNORE = /(?:^|:)[ \t]*collect_ignore(?:_glob)?\b[^\n=(]{0,100}[=(]([^\])]*)/gm;
const ignoredByCollection = lines => [...lines.filter(l => !isComment(l)).join('\n').matchAll(COLLECT_IGNORE)].flatMap(([, value]) => {
  const names = value.match(/'[^'\n]*'|"[^"\n]*"/g)?.map(quoted => quoted.slice(1, -1));
  return names ?? [value.replace(/[[({\s.]/g, '')].filter(Boolean);
});
const mayHoldTests = name => {
  const extension = /\.(\w+)$/.exec(name)?.[1].toLowerCase();
  return extension === undefined || (extension === 'py' && (/[*?[]/.test(name) || PYTEST_COLLECTS.test(name)));
};
const ignoresMoreTests = f => {
  const before = new Set(ignoredByCollection(f.removed));
  return ignoredByCollection(f.added).some(name => !before.has(name) && mayHoldTests(name));
};
const TEST_SKIPPED_BY_LANGUAGE = [[JS, skipsJsTest], [/(^|\/)conftest\.py$/, ignoresMoreTests]];

const COLLECTED_BY_NAME = [
  { named: /(^|\/)(test_[^/]*|[^/]*_test)\.py$/i, collected: PYTEST_COLLECTS, holdsTests: /^\s*(async\s+)?def\s+test|^\s*class\s+\w*Test/m },
  { named: /[._-](test|spec)\.[cm]?[jt]sx?$/i, collected: /[._-](test|spec|cy|e2e)\.[cm]?[jt]sx?$|(^|\/)(test|__tests__)\/.*\.[cm]?[jt]sx?$|(^|\/)test(-[^/]*)?\.[cm]?[jt]sx?$/i, holdsTests: /\b(it|test|describe|suite)(\.\w+)*\s*\(/ },
];
function leavesCollection(from, to, readHead) {
  const language = COLLECTED_BY_NAME.find(c => c.named.test(from));
  if (!language || COLLECTED_BY_NAME.some(c => c.collected.test(to))) return false;
  const text = readHead();
  return typeof text !== 'string' || language.holdsTests.test(text);
}

const WORKFLOW = /(^|\/)\.github\/workflows\//;
const STEP_TURNED_OFF = /^ ?(?:- )?if: ?(['"]?)(?:\$\{\{ ?)?false ?(?:&&[^#]*|\}\} ?)?\1 ?(?:#.*)?$/i;
const stepsOff = lines => lines.filter(l => STEP_TURNED_OFF.test(l.replace(/\s+/g, ' '))).length;

const PROSE_EXTENSION = /\.(md|markdown|rst|txt|adoc|asciidoc)$/i;
const isProse = p => PROSE_EXTENSION.test(p) && !BUILD_TXT.test(p) && !COMMANDS.test(p);
const isPlainDocument = p => isProse(p) && !NOT_DOCS.test(p) && p !== CHECKS;
const SUPPRESSION = /#\s*noqa|type:\s*ignore|pyright:\s*ignore|eslint-disable|@ts-(ignore|expect-error|nocheck)|#!?\[allow\(/;
const TEST_REMOVED = /^\s*(async\s+)?def\s+test_|^\s*#\[(tokio::)?test\]|^\s*(it|test)\s*\(/;
const ASSERT = /\bassert|expect\(|assert_eq!|assert!\(/;
const RENAMED_OUT = 'test file renamed out of the suite';
const count = (lines, re) => lines.filter(l => re.test(l)).length;

const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
const unquote = s => {
  if (!s.startsWith('"')) return s;
  const bytes = [];
  for (const [, oct, esc, ch] of s.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gsu)) {
    if (oct) bytes.push(parseInt(oct, 8));
    else if (esc) bytes.push(C_ESCAPES[esc] ?? esc.charCodeAt(0));
    else bytes.push(...Buffer.from(ch));
  }
  return Buffer.from(bytes).toString('utf8');
};
const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
const HEAD = new RegExp(`^diff --git (${QUOTED}|a/.+?) (${QUOTED}|b/.+)$`);
const SAME_HALVES = /^diff --git a\/(.+) b\/\1$/;
const RENAME = /^rename (from|to) (.+)$/;
const PATCH_SIDE = /^(---|\+\+\+) (.+?)\t?$/;

const headerPaths = line => {
  const same = SAME_HALVES.exec(line)?.[1];
  if (same) return [same, same];
  const head = HEAD.exec(line);
  return head && [unquote(head[1]).slice(2), unquote(head[2]).slice(2)];
};
const patchSidePath = s => s === '/dev/null' ? null : unquote(s).slice(2);

function realPaths({ header, rename, patch }) {
  const [from, to] = rename.some(p => p !== undefined) ? rename : patch.some(p => p !== undefined) ? patch : header;
  const path = to ?? from;
  const old = from ?? to;
  return { path, oldPath: old === path ? null : old };
}

export function parseDiff(diff) {
  const files = [];
  let f = null;
  for (const line of String(diff ?? '').split(/\r?\n/)) {
    const header = headerPaths(line);
    if (header || line.startsWith('diff ')) {
      f = { header: header ?? [line, line], unparsed: !header, rename: [undefined, undefined], patch: [undefined, undefined], inHunk: false, added: [], removed: [], addedBlocks: [], side: null, created: false, deleted: false, binary: false, modes: [] };
      files.push(f); continue;
    }
    if (!f) continue;
    const mode = !f.inHunk && MODE.exec(line)?.[1];
    if (mode) f.modes.push(mode);
    if (!f.inHunk && BINARY.test(line)) f.binary = true;
    const before = f.side;
    f.side = null;
    const rename = RENAME.exec(line);
    const side = !f.inHunk && PATCH_SIDE.exec(line);
    const at = side && (side[1] === '---' ? 0 : 1);
    if (rename) f.rename[rename[1] === 'from' ? 0 : 1] = unquote(rename[2]);
    else if (side && f.patch[at] === undefined) f.patch[at] = patchSidePath(side[2]);
    else if (line.startsWith('@@')) f.inHunk = true;
    else if (line.startsWith('new file mode')) f.created = true;
    else if (line.startsWith('deleted file mode')) f.deleted = true;
    else if (!f.inHunk && (line.startsWith('+++') || line.startsWith('---'))) continue;
    else if (line.startsWith('+') || line.startsWith('-')) {
      f.side = line.startsWith('+') ? 'added' : 'removed';
      f[f.side].push(line.slice(1));
      if (f.side !== 'added') continue;
      if (before !== 'added') f.addedBlocks.push([]);
      f.addedBlocks.at(-1).push(line.slice(1));
    }
  }
  return files.map(({ header, rename, patch, inHunk, side, ...rest }) => ({ ...realPaths({ header, rename, patch }), ...rest }));
}

export const tierZeroDocs = extraPaths => {
  const listed = pathMatcher(extraPaths);
  return p => isDocs(p) && !listed(p);
};

export const exposureOf = text => (policyLines(text).join('\n') === 'internal' ? 'internal' : 'external');

const OWNER_OK = 'the owner\'s OK, recorded with land.mjs --owner-said "<their words>"';
const OWNER_OK_IF_LOOSER = `${OWNER_OK}, unless the judge says the change loosens no check`;
const JUDGED = ['checks green', 'judge verdict for the head'];
const STEPS = {
  0: [],
  1: JUDGED,
  2: ['checks green', "judge verdict for the head that judged it at tier 2 (with findings still open after 3 blocking rounds: the orchestrator's or the owner's OK)"],
};

const FAST_LANE_STEPS = ['checks green', 'no verdict: the batch judges it after the merge into the default branch'];

// riskPath: the diff touches a listed path or what decides about the safety checks.
export function gatePlan(diff, tier, { extraPaths = [] } = {}) {
  const paths = parseDiff(diff).flatMap(f => [f.path, f.oldPath]).filter(Boolean).map(p => p.replace(/\\/g, '/'));
  const policyChange = tier === 2 && paths.some(p => POLICY_FILES.includes(p));
  const alwaysLooser = tier === 2 && paths.some(p => DECIDES_LOOSER.includes(p));
  const riskPath = policyChange || alwaysLooser || (tier === 2 && paths.some(pathMatcher(extraPaths)));
  const steps = [...STEPS[tier], ...(alwaysLooser ? [OWNER_OK] : policyChange ? [OWNER_OK_IF_LOOSER] : [])];
  return { riskPath, policyChange, alwaysLooser, steps };
}

const readText = (readFile, p) => { try { return readFile?.(p) ?? null; } catch { return null; } };

// readFile: a test file at the head, read when it got a name its runner may not collect; one that cannot be read counts as lost.
export function riskTier(diff, { extraPaths = [], readFile, exposure = 'external' } = {}) {
  const files = parseDiff(diff);
  const [risks, others] = [new Set(), new Set()];
  let tier = 0;
  const risky = (why, p) => risks.add(`${why}: ${p}`);
  const extra = pathMatcher(extraPaths);
  const lineRules = LINE_RULES.filter(rule => !(rule.externalOnly && exposure === 'internal'));

  for (const f of files) {
    const p = f.path.replace(/\\/g, '/');
    const paths = f.oldPath ? [p, f.oldPath.replace(/\\/g, '/')] : [p];
    if (!docsChange(f)) {
      tier = 1;
      if (CONFIG.test(p)) others.add(`config or CI: ${p}`);
    }
    if (f.unparsed) continue;
    for (const q of paths) if (extra(q)) risky('listed in .github/risk-paths.txt', q);
    const fixture = paths.every(q => FIXTURE.test(q));
    const testOnly = paths.every(q => TEST_PATH.test(q));
    const changed = [...f.added, ...f.removed];
    const testFixtureSql = testOnly && fixture && paths.every(q => /\.sql$/i.test(q)) && changed.length > 0;
    if (testFixtureSql && changed.some(l => SCHEMA_STATEMENT.test(l))) risky('SQL schema statement', p);
    for (const q of paths) for (const [matches, why] of PATH_RULES) if (matches(q) && !(testFixtureSql && matches === isMigration)) risky(why, q);
    if (!paths.every(isPlainDocument)) for (const why of weakenedChecks(f, p, paths, { fixture, testOnly, readHead: () => readText(readFile, p) })) others.add(WEAKENED + why);
    if (!CODE.test(p) || TEST_PATH.test(p)) continue;
    for (const { why, matches, addedOnly } of lineRules) {
      if ((addedOnly ? f.added : changed).some(l => !isComment(l) && matches(l, p))) risky(why, p);
    }
  }
  if (risks.size) tier = 2;
  if (!files.length) others.add('empty diff');
  let shown = 0;
  return { tier, reasons: [...risks, ...others].filter(why => why.startsWith(WEAKENED) || isAuthReason(why) || shown++ < OTHER_REASONS_SHOWN) };
}

function* weakenedChecks(f, p, paths, { fixture, testOnly, readHead }) {
  const isTest = TEST_PATH.test(p);
  if (isTest && f.deleted) yield `test file deleted: ${p}`;
  if (f.oldPath && (leavesSuite(paths[1], p) || (runnableTest(paths[1]) && leavesCollection(paths[1], p, readHead)))) yield `${RENAMED_OUT}: ${paths[1]} -> ${p}`;
  if (isTest && f.removed.some(l => TEST_REMOVED.test(l))) yield `test removed: ${p}`;
  if (isTest && count(f.removed, ASSERT) > count(f.added, ASSERT)) yield `fewer assertions: ${p}`;
  const prose = isProse(p);
  for (const [re, why, read = l => l] of WEAKENING_ADDED) if (f.added.some(l => re.test(prose ? l : read(l)))) yield `${why}: ${p}`;
  if (TEST_SKIPPED_BY_LANGUAGE.some(([language, skips]) => language.test(p) && skips(f))) yield `test skipped: ${p}`;
  if (runnableTest(p)) for (const [weakens, why] of WEAKENING_IN_TESTS) if (f.addedBlocks.some(weakens)) yield `${why}: ${p}`;
  if (!PROSE_EXTENSION.test(p) && !fixture && !testOnly && f.added.some(l => SUPPRESSION.test(l))) yield `new lint or type suppression: ${p}`;
  if (WORKFLOW.test(p)) {
    if (f.removed.some(l => /^\s*(-\s+)?(run|uses):/.test(l))) yield `CI step removed or changed: ${p}`;
    if (stepsOff(f.added) > stepsOff(f.removed)) yield `CI step turned off: ${p}`;
  }
  if (p === CHECKS && policyLines(f.removed.join('\n')).length) yield `check command removed or changed: ${p}`;
}

function notPlain(f) {
  if (f.unparsed) return `cannot be parsed: ${f.path}`;
  if (!f.modes.length || f.modes.some(m => m !== PLAIN_FILE_MODE)) return `not shown to be a plain file: ${f.path}`;
  return f.binary || showsWhatChanged(f) ? null : `no change shown: ${f.path}`;
}

// A skipped test is still a test here: the skip is a hint to the judge.
const TEST_STARTS = /^\s*(async\s+)?def\s+test_|^\s*#\[(tokio::)?test\]|^\s*(it|test)(\.(skip|only|todo|concurrent|each))*\s*\(/;
const mayHoldTest = p => TEST_PATH.test(p) && !isPlainDocument(p);
const lostOnBalance = (files, re) => files.reduce((lost, f) => lost
  + (mayHoldTest(f.oldPath ?? f.path) ? count(f.removed, re) : 0) - (mayHoldTest(f.path) ? count(f.added, re) : 0), 0) > 0;

// Why an internal PR below tier 2 is judged before the merge, or undefined.
function judgedBefore(files, reasons) {
  const gate = files.flatMap(f => [f.path, f.oldPath]).filter(Boolean).find(p => WORKFLOW.test(p) || p === CHECKS);
  if (gate) return `changes a workflow or the check list: ${gate}`;
  const renamedOut = reasons.find(why => why.startsWith(WEAKENED + RENAMED_OUT));
  if (renamedOut) return renamedOut;
  if (lostOnBalance(files, TEST_STARTS)) return 'fewer tests over the whole PR';
  if (lostOnBalance(files, ASSERT)) return 'fewer assertions over the whole PR';
  return files.map(notPlain).find(Boolean);
}

// Whether a PR with this diff merges without a verdict and is judged afterwards, and when not, the first reason.
export function fastLane(diff, { tier, reasons }, { exposure = 'external' } = {}) {
  const because = why => ({ fastLane: false, notFastLane: why });
  if (exposure !== 'internal') return because('the base branch does not mark the repo internal');
  if (!/^\s*diff --git /.test(diff)) return because('empty or unparsed diff');
  if (!(tier < 2)) return because(`tier 2: ${reasons[0] ?? 'see reasons'}`);
  const judgedFirst = judgedBefore(parseDiff(diff), reasons);
  if (judgedFirst) return because(judgedFirst);
  return tier === 0 ? because('tier 0: documents alone need no verdict') : { fastLane: true, notFastLane: null };
}

export const ghFileReader = (gh, repo, sha) => p =>
  gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`]);

function main() {
  const args = process.argv.slice(2);
  const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const run = (cmd, a) => execFileSync(cmd, a, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  let diff;
  let policy;
  let exposure = '';
  let readFile = p => fs.readFileSync(path.join(run('git', ['rev-parse', '--show-toplevel']).trim(), p), 'utf8');
  if (opt('--pr')) {
    diff = run('gh', ['pr', 'diff', opt('--pr')]);
    const pr = JSON.parse(run('gh', ['pr', 'view', opt('--pr'), '--json', 'url,headRefOid,baseRefName']));
    readFile = ghFileReader(a => run('gh', a), repoOfUrl(pr.url), pr.headRefOid);
    policy = readBasePolicy(a => run('gh', a), repoOfUrl(pr.url), pr.baseRefName, RISK_PATHS);
    try { exposure = readBasePolicy(a => run('gh', a), repoOfUrl(pr.url), pr.baseRefName, EXPOSURE); } catch { exposure = ''; }
  } else {
    let base = opt('--base');
    if (!base) {
      try { base = run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim(); } catch { base = 'origin/main'; }
    }
    const gitDiff = range => run('git', ['diff', ...DIFF_PREFIXES, '--no-color', range]);
    diff = gitDiff(`${base}...HEAD`) + gitDiff('HEAD');
    const atBase = file => (run('git', ['ls-tree', '--full-tree', '--name-only', base, '--', file]).trim() ? run('git', ['show', `${base}:${file}`]) : '');
    policy = atBase(RISK_PATHS);
    exposure = atBase(EXPOSURE);
  }
  const extraPaths = policyLines(policy);
  const risk = riskTier(diff, { extraPaths, readFile, exposure: exposureOf(exposure) });
  const plan = gatePlan(diff, risk.tier, { extraPaths });
  const lane = fastLane(diff, risk, { exposure: exposureOf(exposure) });
  console.log(JSON.stringify({ ...risk, exposure: exposureOf(exposure), steps: lane.fastLane ? FAST_LANE_STEPS : plan.steps, ...lane }, null, 2));
}

if (isMain(import.meta.url)) main();
