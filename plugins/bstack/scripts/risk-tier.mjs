#!/usr/bin/env node
// Derives the risk tier of a change from its unified diff, so the tier is computed, not chosen.
//   0  docs only                                        -> nothing
//   1  code, config, CI, instructions, weakened checks  -> checks + judge verdict
//   2  data, schema, side effects, auth, concurrency, importers -> + the judge breaks it (its tier 2 result)
// Usage: node risk-tier.mjs [--pr <n>] [--base <ref>]   (prints JSON: { tier, reasons, exposure, flow, steps,
//   presentationOnly, notPresentation }; the last is the first reason the diff is not presentation only, else null)
// The policy files come from the base: the PR's base branch through gh, or <ref> through git.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathMatcher, policyLines, readBasePolicy } from './lib/base-policy.mjs';
import { repoOfUrl } from './lib/pending.mjs';
import { isMain } from './lib/is-main.mjs';
import { ASSIGNMENT, scriptCommands } from './lib/shell.mjs';

const DOCS_EXTENSION = /\.(md|rst|adoc)$/i;
const DOCS_NAME = /(^|\/)(LICENSE|NOTICE|CHANGELOG|README)(\.txt)?$/;
const BUILD_TXT = /(^|\/)(CMakeLists|requirements[^/]*)\.txt$/i;
const COMMANDS = /(^|\/)commands\//i;
const NOT_DOCS = /(^|\/)(AGENTS|CLAUDE|GEMINI)(\.[\w-]+)*\.md$|(^|\/)copilot-instructions\.md$|\.(instructions|prompt|chatmode)\.md$|(^|\/)(skills|agents|rules|prompts|output-styles|\.claude|\.cursor|\.clinerules|\.kiro\/steering)\//i;
const CONVENTIONS_FILE = /(^|\/)CONVENTIONS\.md$/;
const CONFIG = /(^|\/)(\.github\/workflows\/|\.claude\/)|(^|\/)(pyproject\.toml|setup\.cfg|ruff\.toml|\.ruff\.toml|pyrightconfig\.json|eslint\.config\.[cm]?js|\.eslintrc[^/]*|Cargo\.toml|clippy\.toml|rustfmt\.toml|package\.json|tsconfig[^/]*\.json|Dockerfile|docker-compose[^/]*\.ya?ml|\.pre-commit-config\.yaml)$/i;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go|rs)$|\.(test|spec)\.[cm]?[jt]sx?$/i;
const CODE = /\.(py|pyi|js|mjs|cjs|ts|tsx|jsx|rs|go|sql|sh|ps1|html|css|vue|svelte)$/i;
export const isDocs = p => (DOCS_EXTENSION.test(p) || DOCS_NAME.test(p)) && !p.includes('\\') && !NOT_DOCS.test(p) && !CONVENTIONS_FILE.test(p) && !COMMANDS.test(p);
const PLAIN_FILE_MODE = '100644';
const MODE = /^(?:old mode|new mode|new file mode|deleted file mode|index [0-9a-f]+\.\.[0-9a-f]+) (\d{6})$/;
const BINARY = /^(Binary files |GIT binary patch)/;
const showsWhatChanged = f => f.added.length > 0 || f.removed.length > 0 || f.created || f.deleted || Boolean(f.oldPath);
const docsChange = f => !f.unparsed && !f.binary && f.modes.every(m => m === PLAIN_FILE_MODE) && showsWhatChanged(f) && [f.path, f.oldPath].filter(Boolean).every(isDocs);
const runnableTest = p => TEST_PATH.test(p) && CODE.test(p);
const RUNNABLE_TEST_FAMILIES = [CODE, /\.(java|kt|cs|rb|php)$/i];
const leavesSuite = (from, to) => TEST_PATH.test(from) && RUNNABLE_TEST_FAMILIES.some(family => family.test(from) && !(TEST_PATH.test(to) && family.test(to)));
const FIXTURE = /(^|\/)(fixtures|__fixtures__|testdata)\//i;
const SCHEMA_FILE = /(^|\/)(migrations?|alembic)\/|(^|\/)schema[^/]*\.sql$|\.sql$/i;
const STYLESHEET = /\.(css|scss|sass|less)$/i;

export const DIFF_PREFIXES = ['--src-prefix=a/', '--dst-prefix=b/'];
export const RISK_PATHS = '.github/risk-paths.txt';
export const EXPOSURE = '.github/bstack-exposure.txt';
const CHECKS = '.github/bstack-checks.txt';
const POLICY_FILES = [RISK_PATHS, EXPOSURE];
export const INTERNAL_TIER_2 = new Set(['risk policy file', 'schema or migration file', 'SQL schema statement', 'SQL that deletes data', 'code that removes files', 'call that deletes']);
const OTHER_REASONS_SHOWN = 12;
const WEAKENED = 'weakened check: ';
const PATH_RULES = [
  [/^\.github\/(risk-paths|bstack-exposure)\.txt$/, 'risk policy file'],
  [SCHEMA_FILE, 'schema or migration file'],
  [/(^|\/)n8n\//i, 'n8n flow code (external consumer)'],
  [/(auth|login|session|permission|password|secret|crypt|oauth|token)[^/]*$/i, 'auth or secrets code', q => STYLESHEET.test(q) || runnableTest(q)],
  [/(import|sync|upsert|ingest|backfill)[^/]*\.(py|rs|js|mjs|ts)$/i, 'importer or sync code', runnableTest],
];

const APP_BASE_EXPRESSIONS = ['base', 'crate::b()'];
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const APP_BASE = String.raw`\{\{\s*(?:${APP_BASE_EXPRESSIONS.map(escapeRegex).join('|')})\s*\}\}`;
const TEMPLATE_VAR = String.raw`\{\{[^{}"'<>]*\}\}`;
const PLAIN_VALUE = String.raw`(?:[^"'{}<>\\]|${TEMPLATE_VAR})*`;
const APP_PATH = String.raw`(?:${APP_BASE})?\/(?![/\\\s])${PLAIN_VALUE}`;
const URL_ATTR = String.raw`(?:action|formaction|(?:data-)?hx-(?:get|post|put|patch|delete))\b`;
const FORM_ATTR = [
  String.raw`\s+(?!${URL_ATTR}|on)[a-z][\w.]*(?:-(?!on)[\w.]+)*(?:\s*=\s*(?:"${PLAIN_VALUE}"|'${PLAIN_VALUE}'|[\w.-]+))?`,
  String.raw`\s+(?!formaction)${URL_ATTR}\s*=\s*(?:"${APP_PATH}"|'${APP_PATH}')`,
  String.raw`\s*\{%[^{}<>]*%\}`,
].join('|');
const APP_FORM = new RegExp(String.raw`<form(?:${FORM_ATTR})*\s*>`, 'gi');
const anyCase = word => [...word].map(c => `[${c}${c.toUpperCase()}]`).join('');
const fetchOptionToken = forbidden => {
  const allowed = `(?!${forbidden})`;
  const quoted = (q, live = '') => String.raw`${q}(?:(?!${forbidden}${live})(?:[^${q}\\\n]|\\.)){0,1000}${q}`;
  return String.raw`(?:${allowed}[^{};'"\`]|${quoted("'")}|${quoted('"')}|${quoted('`', String.raw`|\$\{`)})`;
};
const TOP_LEVEL_OPTION = fetchOptionToken(String.raw`base|:\/\/`);
const NESTED_OPTION = fetchOptionToken(String.raw`base|:\/\/|${anyCase('method')}`);
const FETCH_OPTIONS = String.raw`\{(?:${TOP_LEVEL_OPTION}|\{${NESTED_OPTION}{0,1000}\}){0,1000}\}`;
const APP_FETCH_START = String.raw`(?<![.\w$])fetch\s*\(\s*(['"\`])\.?\/(?![/\\\s]|\$\{)[^'"\`\n]{0,1000}\1\s*,`;
const APP_FETCH = new RegExp(String.raw`${APP_FETCH_START}\s*${FETCH_OPTIONS}\s*\)`, 'g');
const ANY_FORMACTION_BUT_APP_PATH = new RegExp(String.raw`formaction(?!\s*=\s*(?:"${APP_PATH}"|'${APP_PATH}'))`, 'i');
const COMMENT_OR_DECORATOR = /^\s*(#|\/\/|\*|@)/;
const blankKeepingLines = text => text.replace(/[^\n]/g, '');

const ESCAPED = String.raw`\\.`;
const REGEX_LITERAL = String.raw`(?<=(?:[(,=:[!&|?{;]|\breturn)\s?)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n]){0,200}\]|[^/\\[\n]){1,200}\/`;
const oneLineStrings = (notWithin = '') => ["'", '"', '`'].map(q => String.raw`${q}(?:\\.|${notWithin}[^${q}\\\n]){0,1000}${q}`).join('|');
const AFTER_SPACE_OR_BRACKET = String.raw`(?<![^\s{}()[\],;>])`;
const JINJA_COMMENT_TAG = String.raw`\{%-?\s{0,9}comment\b`;
const BLOCK_COMMENTS = [
  { opening: '<!--', openingInString: '<!--', closing: '-->', mayCloseBelowHunk: true },
  { opening: String.raw`\{#`, openingInString: String.raw`\{#`, closing: '#}' },
  { opening: JINJA_COMMENT_TAG, openingInString: JINJA_COMMENT_TAG, closing: 'endcomment' },
  { opening: String.raw`${AFTER_SPACE_OR_BRACKET}\/\*`, openingInString: String.raw`(?<=\{)\/\*`, closing: '*/', closingOpenedAboveHunk: String.raw`(?<!\S)\*\/(?!\w)`, mayCloseBelowHunk: true },
].map(comment => ({ ...comment, openedAboveHunk: new RegExp(String.raw`^(?:(?!${comment.opening})[\s\S])*?${comment.closingOpenedAboveHunk ?? escapeRegex(comment.closing)}`) }));
const LINE_COMMENTS = [
  { files: /./, comment: String.raw`${AFTER_SPACE_OR_BRACKET}\/\/.*` },
  { files: /\.(pyi?|sh|ps1)$/i, comment: String.raw`(?<![^\s)\]},;])#.*` },
];
const STRING_WITHOUT_COMMENT = oneLineStrings(`(?!${BLOCK_COMMENTS.map(c => c.openingInString).join('|')})`);

function withoutComments(source, p) {
  const text = BLOCK_COMMENTS.reduce((rest, { openedAboveHunk }) => rest.replace(openedAboveHunk, blankKeepingLines), source);
  const lineComment = LINE_COMMENTS.filter(({ files }) => files.test(p)).map(({ comment }) => comment).join('|');
  const token = new RegExp(String.raw`${BLOCK_COMMENTS.map(c => `(${c.opening})`).join('|')}|(${lineComment})|${ESCAPED}|'''|"""|${STRING_WITHOUT_COMMENT}|${REGEX_LITERAL}`, 'g');
  const unclosed = new Set();
  let code = '';
  let from = 0;
  for (let m; (m = token.exec(text));) {
    const matched = m.slice(1).findIndex(group => group !== undefined);
    if (matched < 0) continue;
    const block = BLOCK_COMMENTS[matched];
    let end = token.lastIndex;
    if (block) {
      const at = unclosed.has(block) ? -1 : text.indexOf(block.closing, end);
      if (at < 0) unclosed.add(block);
      if (at < 0 && !block.mayCloseBelowHunk) continue;
      end = at < 0 ? text.length : at + block.closing.length;
    }
    code += text.slice(from, m.index) + blankKeepingLines(text.slice(m.index, end));
    from = token.lastIndex = end;
  }
  return code + text.slice(from);
}

const BRACKET_PAIRS = { '(': ')', '[': ']', '{': '}' };
const CALL_TOKEN = new RegExp(String.raw`${APP_FETCH_START}|${ESCAPED}|'''|"""|${oneLineStrings()}|${REGEX_LITERAL}|[()[\]{}\n]`, 'g');

function linesInAppFetch(code) {
  const opens = new Array(code.length + 1).fill(0);
  const stack = [];
  let line = 0;
  for (const [token, isAppFetch] of code.join('\n').matchAll(CALL_TOKEN)) {
    if (token === '\n') line++;
    else if (isAppFetch) {
      stack.push({ closing: ')', fetchLine: COMMENT_OR_DECORATOR.test(code[line]) ? null : line });
      line += token.split('\n').length - 1;
    } else if (BRACKET_PAIRS[token]) stack.push({ closing: BRACKET_PAIRS[token], fetchLine: null });
    else if (token.length === 1) {
      const { closing, fetchLine = null } = stack.pop() ?? {};
      if (closing !== token) stack.length = 0;
      else if (fetchLine !== null) {
        opens[fetchLine]++;
        opens[line + 1]--;
      }
    }
  }
  let depth = 0;
  return code.map((_, i) => (depth += opens[i]) > 0);
}

const WHOLE_APP_PATH = new RegExp(`^${APP_PATH}$`);
const REMOTE_OR_COMPUTED = /^\s*(?:[a-z][a-z\d+.-]*:|[/\\]\s*(?:[/\\]|\$\{)|\$?\{|<%|%[sd(]|[&"'`])/i;
const isRemoteUrl = url => !WHOLE_APP_PATH.test(url) && REMOTE_OR_COMPUTED.test(url);
const LITERAL_OPERAND = /(^|[^=\s])\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\]*)`)/g;
const namesRemoteUrl = expression => [...expression.matchAll(LITERAL_OPERAND)].some(([, , single, double, template]) => isRemoteUrl(single ?? double ?? template));
const FORMACTION = /(:|\[(?:attr\.)?)?formaction(\\*["'`]?\]?)\s*([=:,])\s*/gi;
const LOCAL_LITERAL = /^\s*(["'`])\/(?![/\\\s$])[^"'`]*\1\s*$/;
const QUOTED_VALUE = /^(\\*["'`])([\s\S]*?)\1/;
const TEMPLATE_VALUE = /^(?:\{\{[^{}]*\}\}|\{%[^{}]*%\}|\{[^{}]*\}(?=\/[^>]))(?:\{\{[^{}]*\}\}|[^\s>"'`])*/;
const BRACED_EXPRESSION = /^\{((?:'[^'\n]*'|"[^"\n]*"|`[^`]*`|\{[^{}]*\}|[^'"`{}])*)/;
const BARE_URL = /^(?:[/\\.?#]|[a-z][a-z\d+.-]*:\/\/|(?:javascript|data):)[^\s>"'`]*/i;
const STATEMENT_REST = /^(?:'[^'\n]*'|"[^"\n]*"|`[^`]*`|[^'"`;,>\n]|\n[^\S\n]*(?=[?:+|&]))*/;
const LONGEST_FORMACTION_VALUE = 500;

function setsRemoteFormaction(value, [, prefix, suffix, separator]) {
  const isSelector = prefix?.startsWith('[') && (suffix !== ']' || separator !== '=');
  if (isSelector) return false;
  const quoted = QUOTED_VALUE.exec(value)?.[2];
  if (quoted !== undefined) return prefix ? !LOCAL_LITERAL.test(quoted) : isRemoteUrl(quoted);
  const url = (TEMPLATE_VALUE.exec(value) ?? BARE_URL.exec(value))?.[0];
  if (url !== undefined) return isRemoteUrl(url);
  return namesRemoteUrl(BRACED_EXPRESSION.exec(value)?.[1] ?? STATEMENT_REST.exec(value)[0]);
}

const DOC_LINE = /^\s*[#*]/;
const hasRemoteFormaction = code => {
  const text = code.map(l => (DOC_LINE.test(l) ? '' : l)).join('\n');
  return [...text.matchAll(FORMACTION)].some(m => setsRemoteFormaction(text.slice(m.index + m[0].length, m.index + m[0].length + LONGEST_FORMACTION_VALUE), m));
};

function codeOfSide(hunk, sign, p) {
  const code = withoutComments(hunk.map(([s, text]) => (s === sign || s === ' ' ? text : '')).join('\n'), p).split('\n');
  const inAppFetch = linesInAppFetch(code);
  return hunk.map(([s], i) => (s === sign ? { code: code[i], inAppFetch: inAppFetch[i] } : { code: '', inAppFetch: false }));
}

const blankAppWrites = (lines, shape) => lines.join('\n').replace(shape, blankKeepingLines).split('\n');
function readingsWithoutAppWrites(block, codeOnMarkedLines, remoteFormactionInFile) {
  const unmarked = block.map(l => (COMMENT_OR_DECORATOR.test(l) ? '' : l));
  if (ANY_FORMACTION_BUT_APP_PATH.test(unmarked.join('\n'))) return [block];
  const lines = remoteFormactionInFile ? unmarked : blankAppWrites(unmarked, APP_FORM);
  const withMarkedCode = lines.map((l, i) => codeOnMarkedLines[i] || l);
  return (codeOnMarkedLines.some(Boolean) ? [lines, withMarkedCode] : [lines]).map(reading => blankAppWrites(reading, APP_FETCH));
}
const SCHEMA_STATEMENT = /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|VIEW|TRIGGER|COLUMN)\b/i;

const PYTHON = /\.pyi?$/i;

const EXCEPT_APP_WRITES = true;
const ADDED_OR_REMOVED = [
  [SCHEMA_STATEMENT, 'SQL schema statement'],
  [/\bDELETE\s+FROM\b|\bTRUNCATE\b/i, 'SQL that deletes data'],
  [/\bUPDATE\s+[\w."]+\s+SET\b|\bINSERT\s+(OR\s+\w+\s+)?INTO\b|\bON\s+CONFLICT\b/i, 'SQL that writes data'],
  [/\b(os\.remove|os\.unlink|shutil\.rmtree|\.unlink\(|\.rmdir\(|fs\.(rm|rmSync|unlink|unlinkSync|rmdir)\(|remove_file|remove_dir_all)\b/, 'code that removes files'],
  [/\bfs\.promises\.(rm|rmdir|unlink)\s*\(/, 'code that removes files'],
  [/\b(requests|httpx|session|client|reqwest|axios)\s*\.\s*delete\s*\(|Method::DELETE/i, 'call that deletes'],
  [/(?:(?<![\w$])[Rr]epo(?:sitory)?|[a-z0-9]Repository|_repository)(?:\([^()]*\))?\s*\??\.\s*delete\s*\(/, 'call that deletes'],
  [/\.\s*deleteMany\s*\(/, 'call that deletes'],
  [/(?:\)|^|\b(?:\w+_)?(?:qs|queryset))\s*\.\s*a?delete\s*\(\s*\)/, 'call that deletes', null, PYTHON],
  [/method\s*[:=]\s*['"]DELETE['"]/i, 'call that deletes', EXCEPT_APP_WRITES],
  [/\b(requests|httpx|session|client|reqwest|axios)\s*\.\s*(post|put|patch)\s*\(|Method::(POST|PUT|PATCH)/i, 'outbound call with side effects'],
  [/method\s*[:=]\s*['"](POST|PUT|PATCH)['"]/i, 'outbound call with side effects', EXCEPT_APP_WRITES],
  [/\b(smtplib|sendmail|send_mail|lettre|nodemailer|webhook)\b/i, 'mail or webhook'],
  [/\b(threading|multiprocessing|asyncio\.(Lock|gather|create_task)|tokio::spawn|Mutex|RwLock|BEGIN\s+(IMMEDIATE|EXCLUSIVE))\b/, 'concurrency'],
];

const WEAKENING_ADDED = [
  [/pytest\.mark\.(skip|xfail)|pytest\.(skip|xfail)\s*\(|@unittest\.skip|\.skipTest\s*\(|\braise\s+(\w+\.)?SkipTest\b|#\[\s*ignore\b|(\bt|\.T\(\))\.Skip(Now|f)?\s*\(|\b(it|test|describe)\.skip\s*\(|\bx(it|describe)\s*\(/, 'test skipped'],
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

const isComment = l => COMMENT_OR_DECORATOR.test(l ?? '');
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
  const text = block.filter(l => !isComment(l)).join('\n');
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

const GO_TEST_FILE = /_test\.go$/;
const GO_TEST = /^func\s+(?:\([^)]*\)\s*(Test(?![a-z])\w*)\s*\(\s*\)\s*\{|(Test(?![a-z])\w*)\s*\(\s*\w+\s+\*testing\.T\s*\))/;
const goTests = lines => lines.map(l => GO_TEST.exec(l)).filter(Boolean).map(([, method, func]) => method ?? func);
const goTestsRenamedInPlace = f => f.hunks.flatMap(lines => lines.flatMap(([sign, text], i) => {
  if (sign !== '-' || lines[i + 1]?.[0] !== '+' || !GO_TEST.test(text)) return [];
  let end = i + 1;
  while (lines[end]?.[0] === '+') end++;
  const replacement = lines.slice(i + 1, end).map(([, l]) => l);
  return goTests(replacement).length ? goTests([text]) : [];
}));
const losesGoTest = f => {
  const still = new Set([...goTests(f.added), ...goTestsRenamedInPlace(f)]);
  return goTests(f.removed).some(name => !still.has(name));
};

const COLLECTED_BY_NAME = [
  { named: /(^|\/)(test_[^/]*|[^/]*_test)\.py$/i, collected: PYTEST_COLLECTS, holdsTests: /^\s*(async\s+)?def\s+test|^\s*class\s+\w*Test/m },
  { named: /[._-](test|spec)\.[cm]?[jt]sx?$/i, collected: /[._-](test|spec|cy|e2e)\.[cm]?[jt]sx?$|(^|\/)(test|__tests__)\/.*\.[cm]?[jt]sx?$|(^|\/)test(-[^/]*)?\.[cm]?[jt]sx?$/i, holdsTests: /\b(it|test|describe|suite)(\.\w+)*\s*\(/ },
  { named: GO_TEST_FILE, collected: GO_TEST_FILE, holdsTests: /^func\s+(\([^)]*\)\s*)?Test/m },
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

function baseOf(f, headLines) {
  const base = [];
  let at = 0;
  for (const [i, hunk] of f.hunks.entries()) {
    const start = f.hunkStarts[i] - (hunk.some(([sign]) => sign !== '-') ? 1 : 0);
    if (!(start >= at)) return null;
    base.push(...headLines.slice(at, start));
    at = start;
    for (const [sign, text] of hunk) {
      if (sign !== '-' && headLines[at++] !== text) return null;
      if (sign !== '+') base.push(text);
    }
  }
  return [...base, ...headLines.slice(at)];
}

const YAML_PREFIX = /^ *(?:- +)*/;
const YAML_KEY = /^(["']?)([\w-]+)\1\s*:(?:\s+([^]*))?$/;
const YAML_PROPERTIES = /^(?:[&!]\S*(?:\s+|$))+/;
const YAML_COMMENT = /^\s*#/;
const YAML_BLOCK = /^([|>])[-+\d]*\s*(?:#[^]*)?$/;
const GITHUB_EXPRESSION = /\$\{\{((?:(?!\$\{\{|\}\})[^])*)\}\}/g;
const asWord = (_, expression) => `GITHUB_${expression.trim().replace(/\W/g, c => `_${c.charCodeAt(0)}`)}`;

function yamlLine(line) {
  const prefix = YAML_PREFIX.exec(line)[0];
  const [, , key, value = ''] = YAML_KEY.exec(line.slice(prefix.length)) ?? [];
  return { column: prefix.length, item: prefix.includes('-'), key, value: value.replace(YAML_PROPERTIES, '').replace(/^#[^]*/, '') };
}

const nestedUnder = (lines, at, column) => {
  let end = at + 1;
  while (end < lines.length && (!lines[end].trim() || indent(lines[end]) > column)) end++;
  return lines.slice(at + 1, end);
};
const dedented = lines => {
  const by = indent(lines.find(l => l.trim()) ?? '');
  return lines.map(l => l.slice(Math.min(by, indent(l))));
};
const folded = lines => lines.reduce((text, l, i) => text + (i && l.trim() && !/^\s/.test(l) && lines[i - 1].trim() && !/^\s/.test(lines[i - 1]) ? ' ' : '\n') + l, '');

function yamlScalar(value) {
  const text = value.trim();
  if (/^'[^]*'$/.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  if (!/^"[^]*"$/.test(text)) return text;
  try { return JSON.parse(text); } catch { return text.slice(1, -1); }
}

// Every script a workflow's run: keys hold. A part of a file may start inside a script: the lines above its first key are read as one.
function runScripts(lines, whole) {
  const scripts = [];
  const mappings = [];
  const firstKey = whole ? 0 : lines.findIndex(l => { const { key, item } = yamlLine(l); return key || item; });
  const above = firstKey < 0 ? lines.length : firstKey;
  const add = (text, step) => scripts.push({ text: text.replace(GITHUB_EXPRESSION, asWord), isBash: runsInBash(step, whole) });
  if (above) add(dedented(lines.slice(0, above)).join('\n'), {});
  const found = [];
  for (let i = above; i < lines.length; i++) {
    const { column, item, key, value } = yamlLine(lines[i]);
    const block = YAML_BLOCK.exec(key ? value : lines[i].slice(column))?.[1];
    if (!key && !(item && block)) continue;
    while (mappings.length && (mappings.at(-1).column > column || (item && mappings.at(-1).column === column))) mappings.pop();
    if (mappings.at(-1)?.column !== column) mappings.push({ column, parent: mappings.at(-1), under: mappings.at(-1)?.lastKey });
    const step = mappings.at(-1);
    step.lastKey = key;
    if (key === 'shell') step.shell = yamlScalar(value.replace(/\s#[^]*/, ''));
    if (key === 'runs-on') step.runner = [value, ...nestedUnder(lines, i, column)].map(l => l.replace(/(?:^|\s)#[^]*/, '')).join(' ');
    const defaultShell = (key === 'defaults' || (key === 'run' && step.under === 'defaults')) && /^\{[^]*?\bshell:\s*["']?([\w-]+)/.exec(value)?.[1];
    if (defaultShell) { (key === 'run' ? step.parent : step).defaultShell = defaultShell; continue; }
    if (key === 'shell' && step.under === 'run' && step.parent.under === 'defaults') step.parent.parent.defaultShell = step.shell;
    if (key !== 'run' && !block) continue;
    const body = nestedUnder(lines, i, key ? column : lines[i].lastIndexOf('-', column));
    const first = !value && body.find(l => l.trim() && !YAML_COMMENT.test(l));
    if (first && (yamlLine(first).key || yamlLine(first).item)) continue;
    i += body.length;
    if (key !== 'run') continue;
    found.push({ step, text: block === '|' ? dedented(body).join('\n') : block ? folded(dedented(body)) : yamlScalar([value, ...body.map(l => l.trim())].join(' ')) });
  }
  for (const { text, step } of found) add(text, step);
  return scripts;
}

const BASH_LIKE = new Set(['bash', 'sh', 'zsh']);
const programOfShell = shell => shell.trim().split(/\s/)[0].split('/').pop();

// Whether a step is known to run in bash, sh or zsh: by its own shell:, else the nearest default, else the runner. Part of a file that
// shows neither is read as bash, so a removed command is not missed.
function runsInBash(step, whole) {
  let runner;
  for (let at = step; at; at = at.parent) {
    const shell = at === step ? at.shell ?? at.defaultShell : at.defaultShell;
    if (shell) return BASH_LIKE.has(programOfShell(shell));
    runner ??= at.runner;
  }
  if (runner === undefined) return !whole;
  const named = runner.replace(GITHUB_EXPRESSION, '');
  return /ubuntu|macos|linux/i.test(named) && !/windows/i.test(named);
}

const DECLARES = new Set(['local', 'declare', 'typeset', 'export', 'readonly']);
const onlyAssigns = ({ cmd, args }) => !cmd || (DECLARES.has(cmd) && args.every(a => a.startsWith('-') || ASSIGNMENT.test(a)));
const commandsOf = ({ text }) => scriptCommands(text).filter(c => !onlyAssigns(c));

const commandKey = ({ cmd, args }) => JSON.stringify([cmd, ...args]);

function notIn(items, others, keyOf = commandKey) {
  const left = new Map();
  for (const key of others.map(keyOf)) left.set(key, (left.get(key) ?? 0) + 1);
  return items.filter(item => {
    const count = left.get(keyOf(item)) ?? 0;
    left.set(keyOf(item), count - 1);
    return count <= 0;
  });
}

const MOST_READ_PER_CHANGE = 200000;

function nullWhenUnreadable(read) {
  try { return read(); } catch (e) { if (!(e instanceof RangeError)) throw e; return null; }
}

// What compare says of the scripts before and after the change: those of the whole file when the head can be read and fits the diff,
// else of each hunk. null when they cannot be read: more text than the change has left, or a bracket that never closes.
function compareScripts(f, readHead, left, scriptsIn, compare) {
  const head = f.deleted ? '' : readHead();
  const after = typeof head !== 'string' ? null : f.deleted ? [] : head.split(/\r?\n/);
  const before = after && baseOf(f, after);
  const ofHunks = skipped => f.hunks.map(hunk => hunk.filter(([sign]) => sign !== skipped).map(([, text]) => text));
  const sides = before ? [[before], [after]] : [ofHunks('+'), ofHunks('-')];
  left.characters -= sides.flat(2).reduce((sum, line) => sum + line.length + 1, 0);
  if (left.characters < 0) return null;
  const [old, now] = sides.map(texts => texts.flatMap(lines => scriptsIn(lines, Boolean(before))));
  return nullWhenUnreadable(() => compare(old, now));
}

// A command is kept when an equal one is left, or when a new one runs the same program with all its words and more. A step in another
// shell is never reported itself, but what is new in it counts as kept, as when a job gets a runner matrix.
function losesCommand(old, now) {
  const scriptKey = ({ text, isBash }) => JSON.stringify([isBash, text]);
  const [gone, come] = [notIn(old, now, scriptKey), notIn(now, old, scriptKey)];
  const elsewhere = scripts => scripts.filter(s => !s.isBash).flatMap(s => nullWhenUnreadable(() => commandsOf(s)) ?? []);
  const before = gone.filter(s => s.isBash).flatMap(commandsOf);
  const after = [...come.filter(s => s.isBash).flatMap(commandsOf), ...notIn(elsewhere(come), elsewhere(gone))];
  const added = notIn(after, before).map(({ cmd, args }) => ({ cmd, words: new Set(args) }));
  return notIn(before, after).some(({ cmd, args }) => !added.some(a => a.cmd === cmd && args.every(word => a.words.has(word))));
}

const losesRunCommand = (f, readHead, left) => f.hunks.length > 0 && (compareScripts(f, readHead, left, runScripts, losesCommand) ?? f.removed.some(l => l.trim()));

const SHELL_SCRIPT = /\.(?:ba)?sh$/i;
const TEMP_WORD = /^te?mp(?:dir|path|folder)?s?\d*$/i;
const ONE_VARIABLE = /^\$(?:(\w+)|\{(\w+)(?::?\?[^{}]*|:?-)?\})$/;
const MAKES_TEMP_DIR = /^\$\(mktemp\)$/;
const SETS_VARIABLES = new Set(['read', 'mapfile', 'readarray', 'getopts', 'printf']);
const NAMES_RM_WITHOUT_RUNNING_IT = new Set(['echo', 'printf', 'git', 'hg', 'svn', 'npm', 'pnpm', 'yarn', 'bun', 'cargo', 'brew']);
const ADDS_PATHS = new Set(['xargs', 'parallel']);
const namedTemp = name => name.split(/_|(?<=[a-z\d])(?=[A-Z])/).some(part => TEMP_WORD.test(part));

const namesSetBy = ({ cmd, args }) => (cmd === 'for' || cmd === 'select' ? args.slice(0, 1) : SETS_VARIABLES.has(cmd) ? args : []);

function variablesFromMktemp(commands) {
  const assigned = commands.flatMap(({ cmd, args, env }) => [...Object.entries(env), ...(DECLARES.has(cmd) ? args.map(a => ASSIGNMENT.exec(a)?.slice(1)).filter(Boolean) : [])]);
  const other = new Set([...assigned.filter(([, value]) => value && !MAKES_TEMP_DIR.test(value)).map(([name]) => name), ...commands.flatMap(namesSetBy)]);
  return new Set(assigned.filter(([name, value]) => value && !other.has(name)).map(([name]) => name));
}

function codeInArguments({ cmd, args }) {
  if (cmd === 'eval') return scriptCommands(args.join(' '));
  return cmd === 'trap' ? scriptCommands(args.find(a => !a.startsWith('-')) ?? '') : [];
}

function rmArguments({ cmd, args }) {
  if (cmd === 'rm') return args;
  const at = NAMES_RM_WITHOUT_RUNNING_IT.has(cmd) ? -1 : args.findIndex(a => /^(?:\S*\/)?rm$/.test(a));
  return at < 0 ? null : args.slice(at + 1);
}

const RM_WORD = /\brm\b/;
function recursiveRemovals({ text }) {
  const commands = scriptCommands(text);
  const fromMktemp = variablesFromMktemp(commands);
  const isTempDir = p => {
    const [, plain, braced] = ONE_VARIABLE.exec(p) ?? [];
    const name = plain ?? braced;
    return name !== undefined && (namedTemp(name) || fromMktemp.has(name));
  };
  return commands.flatMap(c => [c, ...codeInArguments(c)]).filter(c => {
    const args = rmArguments(c);
    if (!args) return false;
    const end = args.includes('--') ? args.indexOf('--') : args.length;
    const isOption = (a, i) => i < end && /^-./.test(a);
    if (!args.some((a, i) => isOption(a, i) && /^(?:--recursive$|-[a-z]*r)/i.test(a))) return false;
    const paths = args.filter((a, i) => i !== end && !isOption(a, i));
    return ADDS_PATHS.has(c.cmd) || !paths.length || !paths.every(isTempDir);
  });
}

const addsRemoval = (old, now) => notIn(now.flatMap(recursiveRemovals), old.flatMap(recursiveRemovals)).length > 0;
const asScript = lines => [{ text: lines.join('\n') }];
function addsRecursiveRemoval(f, readHead, left) {
  if (!f.added.length || ![readHead() ?? '', ...f.added].some(text => RM_WORD.test(text))) return false;
  return compareScripts(f, readHead, left, asScript, addsRemoval) ?? f.added.some(l => RM_WORD.test(l));
}

const PROSE_EXTENSION = /\.(md|markdown|rst|txt|adoc|asciidoc)$/i;
const isProse = p => PROSE_EXTENSION.test(p) && !BUILD_TXT.test(p) && !COMMANDS.test(p);
const CLAUDE_CODE_FRONTMATTER = /^﻿?---\s*\n([\s\S]*?)---\s*\n?/d;
const CLAUDE_CODE_EXECUTED_FENCE = /```!\s*\n?([\s\S]*?)\n?```/dg;
const INLINE_MARKER_THROUGH_ANY_PLACEHOLDER = '!(?:\\$[^\\n`]*)?`';
const LINE_WITH_INLINE_COMMAND = new RegExp(`^(.*${INLINE_MARKER_THROUGH_ANY_PLACEHOLDER}.*)$`, 'dgm');
const INLINE_COMMAND_UP_TO_NEXT_BACKTICK = new RegExp(`${INLINE_MARKER_THROUGH_ANY_PLACEHOLDER}(?=([^\`]*))`, 'dg');
const ARGUMENT_PLACEHOLDER_SPELLINGS = [/\$(?:\{[^}\n]*\}|\w*)/g, /\$(?:\{[^}\n]*\}|[^\s`$]*)/g];

function withoutPlaceholders(text, placeholder) {
  const kept = [];
  let next = 0;
  for (const m of text.matchAll(placeholder)) {
    for (let i = next; i < m.index; i++) kept.push(i);
    next = m.index + m[0].length;
  }
  for (let i = next; i < text.length; i++) kept.push(i);
  const rawStart = i => kept[i] ?? text.length;
  const rawEnd = (start, end) => (end > start ? kept[end - 1] + 1 : rawStart(start));
  return { text: kept.map(i => text[i]).join(''), toRaw: ([start, end]) => [rawStart(start), rawEnd(start, end)] };
}

function regionsIn(text) {
  const frontmatter = text.match(CLAUDE_CODE_FRONTMATTER);
  const bodyStart = frontmatter ? frontmatter[0].length : 0;
  const fences = [...text.slice(bodyStart).matchAll(CLAUDE_CODE_EXECUTED_FENCE)].map(m => m.indices[1].map(i => i + bodyStart));
  const inline = [LINE_WITH_INLINE_COMMAND, INLINE_COMMAND_UP_TO_NEXT_BACKTICK].flatMap(re => [...text.matchAll(re)].map(m => m.indices[1]));
  return [...(frontmatter ? [frontmatter.indices[1]] : []), ...fences, ...inline];
}

function executedRegions(text) {
  const substituted = ARGUMENT_PLACEHOLDER_SPELLINGS.map(placeholder => withoutPlaceholders(text, placeholder));
  return [...regionsIn(text), ...substituted.flatMap(s => regionsIn(s.text).map(s.toRaw))];
}

function executedMatch(head, line, re) {
  if (typeof head !== 'string') return true;
  const text = head.replace(/\r\n/g, '\n');
  const executed = executedRegions(text);
  let found = false;
  let start = 0;
  for (const l of text.split('\n')) {
    const end = start + l.length;
    if (l === line) {
      found = true;
      if (executed.some(([s, e]) => Math.max(s, start) < Math.min(e, end) && re.test(text.slice(Math.max(s, start), Math.min(e, end))))) return true;
    }
    start = end + 1;
  }
  return !found;
}
const SUPPRESSION = /#\s*noqa|type:\s*ignore|pyright:\s*ignore|eslint-disable|@ts-(ignore|expect-error|nocheck)|#!?\[allow\(/;
const TEST_REMOVED = /^\s*(async\s+)?def\s+test_|^\s*#\[(tokio::)?test\]|^\s*(it|test)\s*\(/;
const ASSERT = /\bassert|expect\(|assert_eq!|assert!\(/;
const GO_ASSERT = /^(?!\s*\/\/).*(?:\b[Rr]equire(?:\(\))?\.\w+\(|\bExpect\(|(?:\bt|\.T\(\))\.(?:(?:Error|Fatal)f?|Fail(?:Now)?)\s*\()/;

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
const HUNK_START = /^@@ -[\d,]+ \+(\d+)/;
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
      f = { header: header ?? [line, line], unparsed: !header, rename: [undefined, undefined], patch: [undefined, undefined], inHunk: false, added: [], removed: [], hunks: [], hunkStarts: [], blocks: [], blockStarts: [], addedBlocks: [], side: null, created: false, deleted: false, binary: false, modes: [] };
      files.push(f); continue;
    }
    if (!f) continue;
    const mode = !f.inHunk && MODE.exec(line)?.[1];
    if (mode) f.modes.push(mode);
    if (!f.inHunk && BINARY.test(line)) f.binary = true;
    if (f.inHunk && line.startsWith(' ')) f.hunks.at(-1).push([' ', line.slice(1)]);
    const before = f.side;
    f.side = null;
    const rename = RENAME.exec(line);
    const side = !f.inHunk && PATCH_SIDE.exec(line);
    const at = side && (side[1] === '---' ? 0 : 1);
    if (rename) f.rename[rename[1] === 'from' ? 0 : 1] = unquote(rename[2]);
    else if (side && f.patch[at] === undefined) f.patch[at] = patchSidePath(side[2]);
    else if (line.startsWith('@@')) {
      f.inHunk = true;
      f.hunks.push([]);
      f.hunkStarts.push(Number(HUNK_START.exec(line)?.[1]));
    }
    else if (line.startsWith('new file mode')) f.created = true;
    else if (line.startsWith('deleted file mode')) f.deleted = true;
    else if (!f.inHunk && (line.startsWith('+++') || line.startsWith('---'))) continue;
    else if (line.startsWith('+') || line.startsWith('-')) {
      f.side = line.startsWith('+') ? 'added' : 'removed';
      f[f.side].push(line.slice(1));
      if (!f.hunks.length) f.hunks.push([]);
      if (f.side !== before) {
        f.blocks.push([]);
        f.blockStarts.push({ hunk: f.hunks.length - 1, line: f.hunks.at(-1).length, sign: line[0] });
        if (f.side === 'added') f.addedBlocks.push(f.blocks.at(-1));
      }
      f.hunks.at(-1).push([line[0], line.slice(1)]);
      f.blocks.at(-1).push(line.slice(1));
    }
  }
  return files.map(({ header, rename, patch, inHunk, side, ...rest }) => ({ ...realPaths({ header, rename, patch }), ...rest }));
}

export const tierZeroDocs = extraPaths => {
  const listed = pathMatcher(extraPaths);
  return p => isDocs(p) && !listed(p);
};

export const exposureOf = text => (policyLines(text).join('\n') === 'internal' ? 'internal' : 'external');

const OWNER_OK = 'the owner comments bstack-user-ok sha=<head>';
const JUDGED = ['checks green', 'judge verdict for the head'];
const STEPS = {
  0: [],
  1: JUDGED,
  once: [...JUDGED, 'one tier 2 judge result on a commit of this PR; a blocking finding needs a later commit and a newer verdict'],
  rounds: [...JUDGED, 'tier 2 judge result for the head without blocking findings (after 3 blocking rounds: the orchestrator\'s or the owner\'s OK)'],
};

// flow is null below tier 2: the judge verdict is the whole gate.
export function gatePlan(diff, tier, { extraPaths = [] } = {}) {
  const paths = parseDiff(diff).flatMap(f => [f.path, f.oldPath]).filter(Boolean).map(p => p.replace(/\\/g, '/'));
  const policyChange = tier === 2 && paths.some(p => POLICY_FILES.includes(p));
  const flow = tier !== 2 ? null : policyChange || paths.some(pathMatcher(extraPaths)) ? 'rounds' : 'once';
  const steps = tier === 2 ? [...STEPS[flow], ...(policyChange ? [OWNER_OK] : [])] : STEPS[tier];
  return { flow, policyChange, steps };
}

const readText = (readFile, p, onFailedRead) => { try { return readFile?.(p) ?? null; } catch (e) { return onFailedRead(e); } };

// A file that cannot be read counts as executed, which raises the tier; onFailedRead throws where a tier too high opens the gate.
export function riskTier(diff, { extraPaths = [], readFile, onFailedRead = () => null, exposure = 'external' } = {}) {
  const files = parseDiff(diff);
  const reasons = new Set();
  let tier = 0;
  const raise = (t, why) => { if (t > tier) tier = t; if (t >= 1 && why) reasons.add(why); };
  const risky = (why, p) => raise(exposure === 'internal' && !INTERNAL_TIER_2.has(why) ? 1 : 2, `${why}: ${p}`);
  const weakened = why => raise(1, WEAKENED + why);
  const extra = pathMatcher(extraPaths);
  const left = { characters: MOST_READ_PER_CHANGE };

  for (const f of files) {
    const p = f.path.replace(/\\/g, '/');
    const paths = f.oldPath ? [p, f.oldPath.replace(/\\/g, '/')] : [p];
    if (!docsChange(f)) raise(1, CONFIG.test(p) ? `config or CI: ${p}` : null);
    if (f.unparsed) continue;
    for (const q of paths) if (extra(q)) raise(2, `listed in .github/risk-paths.txt: ${q}`);
    const fixture = paths.every(q => FIXTURE.test(q));
    const isTest = TEST_PATH.test(p);
    const testOnly = paths.every(q => TEST_PATH.test(q));
    const sqlLines = [...f.added, ...f.removed];
    const testFixtureSql = testOnly && fixture && paths.every(q => /\.sql$/i.test(q)) && sqlLines.length > 0;
    if (testFixtureSql && sqlLines.some(l => SCHEMA_STATEMENT.test(l))) risky('SQL schema statement', p);
    for (const q of paths) for (const [re, why, exempt] of PATH_RULES) if (re.test(q) && !exempt?.(q) && !(testFixtureSql && re === SCHEMA_FILE)) risky(why, q);

    let read;
    const readHead = () => (read ??= { text: readText(readFile, p, onFailedRead) }).text;
    if (isTest && f.deleted) weakened(`test file deleted: ${p}`);
    if (f.oldPath && (leavesSuite(paths[1], p) || (runnableTest(paths[1]) && leavesCollection(paths[1], p, readHead)))) weakened(`test file renamed out of the suite: ${paths[1]} -> ${p}`);
    const go = GO_TEST_FILE.test(p);
    if (isTest && (f.removed.some(l => TEST_REMOVED.test(l)) || (go && losesGoTest(f)))) weakened(`test removed: ${p}`);
    if (isTest) {
      const loses = asserts => f.removed.filter(asserts).length > f.added.filter(asserts).length;
      if (loses(l => ASSERT.test(l)) || (go && loses(l => ASSERT.test(l) || GO_ASSERT.test(l)))) weakened(`fewer assertions: ${p}`);
    }
    const prose = isProse(p);
    const executes = (l, re) => !prose || executedMatch(readHead(), l, re);
    for (const l of f.added) for (const [re, why] of WEAKENING_ADDED) if (re.test(l) && executes(l, re)) weakened(`${why}: ${p}`);
    if (TEST_SKIPPED_BY_LANGUAGE.some(([language, skips]) => language.test(p) && skips(f))) weakened(`test skipped: ${p}`);
    if (runnableTest(p)) for (const [weakens, why] of WEAKENING_IN_TESTS) if (f.addedBlocks.some(weakens)) weakened(`${why}: ${p}`);
    if (!PROSE_EXTENSION.test(p) && !fixture && !testOnly && f.added.some(l => SUPPRESSION.test(l))) weakened(`new lint or type suppression: ${p}`);
    if (WORKFLOW.test(p)) {
      if (f.removed.some(l => /^\s*(-\s+)?(run|uses):/.test(l)) || losesRunCommand(f, readHead, left)) weakened(`CI step removed or changed: ${p}`);
      if (stepsOff(f.added) > stepsOff(f.removed)) weakened(`CI step turned off: ${p}`);
    }
    if (p === CHECKS && policyLines(f.removed.join('\n')).length) weakened(`check command removed or changed: ${p}`);

    if (SHELL_SCRIPT.test(p) && addsRecursiveRemoval(f, readHead, left)) risky('code that removes files', p);
    if (CODE.test(p) && !isTest) {
      const sides = f.hunks.map(hunk => ({ '+': codeOfSide(hunk, '+', p), '-': codeOfSide(hunk, '-', p) }));
      const remoteFormactionInFile = sides.some(side => hasRemoteFormaction(side['+'].map(({ code }) => code)));
      f.blocks.forEach((block, b) => {
        const { hunk, line, sign } = f.blockStarts[b];
        const read = sides[hunk][sign].slice(line, line + block.length);
        const codeOnMarkedLines = block.map((l, i) => (COMMENT_OR_DECORATOR.test(l) ? read[i].code : ''));
        let readings;
        block.forEach((l, i) => {
          const graded = !COMMENT_OR_DECORATOR.test(l) ? l : read[i].inAppFetch ? codeOnMarkedLines[i] : null;
          if (!graded) return;
          for (const [re, why, exceptAppWrites, onlyIn] of ADDED_OR_REMOVED) {
            if (onlyIn && !onlyIn.test(p) || !re.test(graded)) continue;
            if (!exceptAppWrites || (readings ??= readingsWithoutAppWrites(block, codeOnMarkedLines, remoteFormactionInFile)).some(reading => re.test(reading[i]))) risky(why, p);
          }
        });
      });
    }
  }
  if (!files.length) reasons.add('empty diff');
  let others = 0;
  return { tier, reasons: [...reasons].filter(why => why.startsWith(WEAKENED) || others++ < OTHER_REASONS_SHOWN) };
}

// Presentation only: an allow-list over the whole file before and after the change. What a changed line touches must be recognised, and
// everything else must read the same on both sides, so a change cannot give an unchanged line another meaning.
const IMAGE_OR_FONT = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot)$/i;
const CSS_FILE = /\.css$/i;
const MARKUP_FILE = /\.html?(\.(jinja2?|j2))?$/i;
const SVG_FILE = /\.svg$/i;
const LONGEST_FILE = 1000000;
const MOST_LINES = 50000;
const DEEPEST_NESTING = 500;
const LONGEST_TEMPLATE_CODE = 20000;

const words = text => new Set(text.split(/\s+/));
const SHAPING_ELEMENTS = words('body div span p h1 h2 h3 h4 h5 h6 hgroup section article header footer main nav aside address blockquote figure figcaption ul ol li dl dt dd table caption colgroup col thead tbody tfoot tr th td strong em b i small u s sub sup mark abbr cite code pre kbd samp br wbr hr');
const VOID_ELEMENTS = words('area base br col embed hr img input link meta source track wbr');
const RAW_ELEMENTS = words('script style textarea title xmp iframe noembed noframes noscript plaintext');
const MAY_HOLD_SHAPE = new Set([...SHAPING_ELEMENTS, ...words('html form fieldset legend label button a details summary dialog template')]);
const SHAPING_ATTRIBUTES = words('class style title lang dir role colspan rowspan scope align valign width height aria-label aria-hidden aria-describedby aria-labelledby aria-level aria-current aria-live aria-description aria-roledescription');
const SVG_SHAPES = words('svg g path rect circle ellipse line polyline polygon defs lineargradient radialgradient stop clippath mask symbol text tspan');
const SVG_ATTRIBUTES = words('class style xmlns viewbox d points x y x1 y1 x2 y2 cx cy r rx ry fx fy dx dy width height fill fill-rule fill-opacity stroke stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset stroke-opacity opacity color transform offset stop-color stop-opacity clip-path clip-rule clippathunits mask maskunits gradientunits gradienttransform preserveaspectratio font-family font-size font-weight font-style letter-spacing text-anchor dominant-baseline vector-effect role aria-hidden aria-label focusable');
const SVG_FILE_ELEMENTS = new Set([...SVG_SHAPES, 'title', 'desc', 'style', 'use']);
const SVG_FILE_ATTRIBUTES = new Set([...SVG_ATTRIBUTES, 'id', 'version', 'xmlns:xlink', 'xml:space', 'href', 'xlink:href', 'data-name', 'enable-background']);
const SVG_NAMESPACES = { xmlns: 'http://www.w3.org/2000/svg', 'xmlns:xlink': 'http://www.w3.org/1999/xlink' };
const XML_DECLARATION = /^<\?xml\s+version="1\.[01]"(?:\s+encoding="utf-8")?(?:\s+standalone="(?:yes|no)")?\s*\?>$/i;

class UnreadableMarkup extends Error {}
const unreadable = () => { throw new UnreadableMarkup(); };
const at = (pattern, text, index) => { pattern.lastIndex = index; return pattern.exec(text); };

const CSS_AT_RULES = words('@media @supports @keyframes @-webkit-keyframes @font-face @container @layer @page @property @starting-style @scope @counter-style @apply @theme @utility @variant');
const CSS_ESCAPE = String.raw`\\(?:[\da-f]{1,6}(?:\r\n|[ \t\n\r\f])?|[^\n\r\f\da-f])`;
const CSS_SPACE = /[ \t\n\r\f]*/y;
const CSS_NAME = new RegExp(String.raw`[#@]?(?:[\w\x80-\uffff-]|${CSS_ESCAPE})+`, 'iy');
const CSS_STRING = /"(?:[^"\\\n\r\f]|\\(?:\r\n|[^]))*"|'(?:[^'\\\n\r\f]|\\(?:\r\n|[^]))*'/y;
const CSS_BARE_URL = new RegExp(String.raw`((?:[^\\)"'(\0-\x20\x7f]|${CSS_ESCAPE})*)[ \t\n\r\f]*\)`, 'iy');
const CSS_READ_DIFFERENTLY_ELSEWHERE = /\0|<!--|-->/;
const NAME_THAT_MAY_END_IN_URL = /[^\0-\x7f]url$/i;
const CSS_RUNS = words('behavior -moz-binding');
const CSS_LOADS = words('expression src');
const ADDRESS_OUTSIDE = /^(?:(?!data:(?:image|font)\/)[a-z][a-z\d+.-]*:|[/\\]{2})/i;
const cssUnescaped = text => text.replace(/\\(?:([\da-f]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([^]))/gi, (_, hex, newline, char) => (hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : newline ? '' : char));
const bareAddress = text => cssUnescaped(text).replace(/[\t\n\r]/g, '').replace(/^[\0-\x20]+/, '');

// The tokens of plain CSS as a browser reads them, spaces and comments left out. What a browser would repair is unreadable.
function cssTokens(css) {
  if (CSS_READ_DIFFERENTLY_ELSEWHERE.test(css)) unreadable();
  const tokens = [];
  const skipSpace = from => from + at(CSS_SPACE, css, from)[0].length;
  for (let i = skipSpace(0); i < css.length; i = skipSpace(i)) {
    const start = i;
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) unreadable();
      i = end + 2;
      continue;
    }
    if (css[i] === '"' || css[i] === "'") {
      const string = at(CSS_STRING, css, i)?.[0] ?? unreadable();
      i += string.length;
      tokens.push({ kind: 'string', start, end: i, value: bareAddress(string.slice(1, -1)), inUrl: tokens.at(-1)?.value === 'url(' });
      continue;
    }
    const name = at(CSS_NAME, css, i)?.[0];
    if (!name) {
      if (css[i] === '\\' || css[i] === '`' || (css[i] === '$' && css[i + 1] !== '=')) unreadable();
      tokens.push({ kind: css[i], start, end: ++i });
      continue;
    }
    i += name.length;
    const value = cssUnescaped(name).toLowerCase();
    const calls = css[i] === '(' && !/^[#@]/.test(name);
    if (calls && NAME_THAT_MAY_END_IN_URL.test(value)) unreadable();
    if (!calls) { tokens.push({ kind: name[0] === '@' ? 'at-rule' : 'name', start, end: i, value }); continue; }
    i++;
    const inside = skipSpace(i);
    if (value !== 'url' || /["']/.test(css[inside] ?? '')) { tokens.push({ kind: 'function', start, end: i, value: `${value}(` }); continue; }
    const url = at(CSS_BARE_URL, css, inside) ?? unreadable();
    i = inside + url[0].length;
    tokens.push({ kind: 'url', start, end: i, value: bareAddress(url[1]), inUrl: true });
  }
  return tokens;
}

// The parts of a stylesheet that load or run something, in order. Equal before and after means a change touched none of them.
function cssRisks(css, { fragmentsOnly = false } = {}) {
  const tokens = cssTokens(css);
  const risks = [];
  const statement = i => {
    let end = i;
    while (end + 1 < tokens.length && !/^[;{}]$/.test(tokens[end + 1].kind)) end++;
    return css.slice(tokens[i].start, tokens[end].end);
  };
  let afterBlock = false;
  tokens.forEach((t, i) => {
    if (t.kind === '{') afterBlock = true;
    const isAddress = t.kind === 'string' || t.kind === 'url';
    if (isAddress && (ADDRESS_OUTSIDE.test(t.value) || (fragmentsOnly && t.inUrl && !t.value.startsWith('#')))) risks.push(css.slice(t.start, t.end));
    if (t.kind === 'function' && CSS_LOADS.has(t.value.slice(0, -1))) risks.push(t.value);
    if (t.kind === 'name' && CSS_RUNS.has(t.value) && tokens[i + 1]?.kind === ':') risks.push(statement(i));
    if (t.kind !== 'at-rule' || CSS_AT_RULES.has(t.value)) return;
    const takesEffect = !afterBlock && (i === 0 || tokens[i - 1].kind === ';');
    risks.push(`${takesEffect ? 'first' : 'later'} ${statement(i)}`);
  });
  return risks;
}

const loadsNothing = (css, options) => {
  try { return cssRisks(css, options).length === 0; } catch (e) { if (!(e instanceof UnreadableMarkup)) throw e; return false; }
};

const TEMPLATE_CLOSINGS = { '{{': '}}', '{%': '%}', '{#': '#}', '<%': '%>' };
const CHANGES_HOW_HTML_READS = new RegExp(String.raw`<!--|-->|<\/?(?:${[...RAW_ELEMENTS].join('|')})\b`, 'i');
const TEMPLATE_SKIPS_HTML = /^\{%[-+~]?\s*(?:raw|verbatim|comment)\b/;
const TEMPLATE_STRINGS = /"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'/g;
const TEMPLATE_OUTPUT = /^\{\{[-+~]?\s*(?!(?:if|else|end|range|with|template|block|define|break|continue|each|unless|partial)\b)[\w(]/;
const PASSES_TEXT_ON = /^\{%[-+~]?\s*(?:if|elif|else|endif|for|endfor|let\b[^%]*=|trans|endtrans)(?!\w)|^\{\{[-+~]?\s*(?!(?:block|define|template)\b)[\w(]|^\{#/;
const SCRIPT_THAT_OUTLIVES_ITS_END = /<!--[^]*<script/i;
const UNREADABLE = 'markup, CSS or template code that cannot be read';

function templateEnd(text, at) {
  const opening = text.slice(at, at + 2);
  const closing = text.indexOf(TEMPLATE_CLOSINGS[opening], at + 2);
  if (closing < 0 || closing - at > LONGEST_TEMPLATE_CODE) unreadable();
  const inner = text.slice(at + 2, closing);
  const bare = inner.replace(TEMPLATE_STRINGS, '');
  const balanced = opening === '{#' || (!/["']/.test(bare) && bare.split('{').length === bare.split('}').length);
  if (!balanced || CHANGES_HOW_HTML_READS.test(inner) || TEMPLATE_SKIPS_HTML.test(text.slice(at, at + 40))) unreadable();
  return closing + 2;
}

// Where closing (a global pattern) first matches outside template code, and the template code passed on the way.
function scanTo(text, at, closing) {
  const next = new RegExp(String.raw`(\{\{|\{%|\{#|<%)|${closing}`, 'gi');
  const templates = [];
  next.lastIndex = at;
  for (let m; (m = next.exec(text));) {
    if (!m[1]) return { from: m.index, to: next.lastIndex, templates };
    next.lastIndex = templateEnd(text, m.index);
    templates.push([m.index, next.lastIndex]);
  }
  return unreadable();
}

const TEMPLATE_AT = /\{\{|\{%|\{#|<%/y;
const TAG_NAME = /<(\/?)([a-z](?:(?!\{\{|\{%|\{#|<%)[^\t\n\f\r />])*)/iy;
const ATTRIBUTE_NAME = /=?(?:(?!\{\{|\{%|\{#|<%)[^\t\n\f\r />=])+|=/y;
const HTML_SPACE = /[\t\n\f\r ]*/y;
const skipSpace = (text, index) => index + at(HTML_SPACE, text, index)[0].length;

function readTag(text, start) {
  const [opened, slash, name] = at(TAG_NAME, text, start);
  const tag = { kind: 'tag', start, name: name.toLowerCase(), closes: Boolean(slash), selfClosing: false, attributes: [], hasTemplate: false };
  let i = start + opened.length;
  for (;;) {
    i = skipSpace(text, i);
    if (i >= text.length) unreadable();
    if (text[i] === '>') return { ...tag, end: i + 1 };
    if (text[i] === '/') { tag.selfClosing = text[++i] === '>'; continue; }
    if (at(TEMPLATE_AT, text, i)) { tag.hasTemplate = true; i = templateEnd(text, i); continue; }
    const attribute = { name: at(ATTRIBUTE_NAME, text, i)[0].toLowerCase(), value: '' };
    tag.attributes.push(attribute);
    i += attribute.name.length;
    const equals = skipSpace(text, i);
    if (text[equals] !== '=') continue;
    i = skipSpace(text, equals + 1);
    const quote = /["']/.test(text[i] ?? '') ? text[i] : '';
    const value = scanTo(text, i + quote.length, quote || String.raw`(?=[\t\n\f\r >])`);
    if (value.templates.length) tag.hasTemplate = true;
    attribute.value = text.slice(i + quote.length, value.from);
    i = value.to;
  }
}

function markupTokens(text, { xml = false } = {}) {
  const tokens = [];
  const special = /\{\{|\{%|\{#|<%|<!--|<[!?]|<\/?[a-z]|<\//gi;
  const addText = (kind, from, to) => {
    for (let start = from; start < to;) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 || newline >= to ? to : newline + 1;
      tokens.push({ kind, start, end });
      start = end;
    }
  };
  let i = 0;
  while (i < text.length) {
    special.lastIndex = i;
    const m = special.exec(text);
    addText('text', i, m ? m.index : text.length);
    if (!m) break;
    const start = m.index;
    if (TEMPLATE_CLOSINGS[m[0]]) {
      if (xml) unreadable();
      tokens.push({ kind: 'template', start, end: (i = templateEnd(text, start)) });
    } else if (m[0] === '<!--') {
      const empty = !xml && /^<!---?>/.exec(text.slice(start, start + 6));
      tokens.push({ kind: 'comment', start, end: (i = empty ? start + empty[0].length : scanTo(text, start + 4, xml ? '-->' : '--!?>').to) });
    } else if (/^<\/?[a-z]/i.test(m[0])) {
      const tag = readTag(text, start);
      tokens.push(tag);
      i = tag.end;
      if (xml || tag.closes || !RAW_ELEMENTS.has(tag.name)) continue;
      const raw = scanTo(text, i, String.raw`(?=<\/${tag.name}[\t\n\f\r />])`);
      if (SCRIPT_THAT_OUTLIVES_ITS_END.test(text.slice(i, raw.from))) unreadable();
      const kind = tag.name === 'style' ? 'style' : 'raw';
      if (kind === 'style') tag.css = raw.templates.reduceRight((css, [from, to]) => `${css.slice(0, from - i)}template${css.slice(to - i)}`, text.slice(i, raw.from));
      addText(kind, i, raw.from);
      if (kind === 'style') for (const [from, to] of raw.templates) tokens.push({ kind: 'style template', start: from, end: to });
      i = raw.from;
    } else if (m[0] === '<?' && !xml) unreadable();
    else tokens.push({ kind: 'declaration', start, end: (i = scanTo(text, start + 2, '>').to) });
  }
  return tokens.map(t => ({ ...t, raw: text.slice(t.start, t.end) }));
}

const classIsPlain = value => !/\burl\(|\/\//i.test(value);
const svgValue = ({ name, value }) => !/[&{<]/.test(value) && (SVG_NAMESPACES[name] === undefined || SVG_NAMESPACES[name] === value) && (!/^(?:xlink:)?href$/.test(name) || /^#[\w.-]+$/.test(value)) && (name in SVG_NAMESPACES || (name === 'class' ? classIsPlain(value) : loadsNothing(value, { fragmentsOnly: true })));
const htmlValue = ({ name, value }) => !/[{}`]|\[\[/.test(value) && (name !== 'class' || classIsPlain(value)) && (name !== 'style' || (!value.includes('&') && loadsNothing(value)));
const unknownAttribute = (tag, names, valueIsPlain) => tag.attributes.find(a => !names.has(a.name) || !valueIsPlain(a));
const shapesSvg = tag => !tag.hasTemplate && SVG_SHAPES.has(tag.name) && !unknownAttribute(tag, SVG_ATTRIBUTES, svgValue);
const TEXT_THAT_MAY_RUN = /[<{}`]|\[\[|\$\{|(?:^|\s)@\w/;
const LINE_STATEMENT = /^\s*[#%]/;

function tagReason(tag) {
  if (!SHAPING_ELEMENTS.has(tag.name)) return `element <${tag.name}>`;
  if (tag.hasTemplate) return `template code in <${tag.name}>`;
  const unknown = unknownAttribute(tag, SHAPING_ATTRIBUTES, htmlValue);
  return unknown ? `attribute ${unknown.name}` : null;
}

const KIND_REASONS = { template: 'template code', comment: 'comment', declaration: 'declaration', raw: 'script or other raw text', 'style template': 'template code in a style element' };

// The first changed token that is not presentation. Text counts only inside an element opened in the same block or macro: bare text may be
// what another template puts in a script or an address.
function markupReason(text, tokens, isChanged) {
  const isInHeadPart = t => t.kind === 'tag' && (['meta', 'base'].includes(t.name) || (t.name === 'head' && t.closes));
  const headEnd = tokens.findLastIndex(isInHeadPart);
  let open = [];
  const holder = () => open.find(name => !MAY_HOLD_SHAPE.has(name));
  let svg = null;
  for (const [i, t] of tokens.entries()) {
    const changed = isChanged(t);
    if (svg || (t.kind === 'tag' && t.name === 'svg')) {
      svg ??= { depth: 0, changed: false, plain: true };
      svg.changed ||= changed;
      if (t.kind === 'tag' ? !shapesSvg(t) : t.kind !== 'text' || t.raw.trim()) svg.plain = false;
      if (t.kind === 'tag' && t.name === 'svg' && !(t.selfClosing && !t.closes)) svg.depth += t.closes ? -1 : 1;
      if (svg.changed && (!svg.plain || (changed && i < headEnd))) return 'inline SVG that is not only shapes';
      if (svg.depth <= 0) svg = null;
      if (!svg && changed && holder()) return `change inside <${holder()}>`;
      continue;
    }
    if (changed && !(t.kind === 'text' && !t.raw.trim()) && t.kind !== 'style') {
      if (t.kind === 'tag' && tagReason(t)) return tagReason(t);
      if (KIND_REASONS[t.kind] && !(t.kind === 'template' && TEMPLATE_OUTPUT.test(t.raw))) return KIND_REASONS[t.kind];
      if (i < headEnd) return 'change in the head of the page';
      if (holder()) return `change inside <${holder()}>`;
      if (t.kind === 'text' && (TEXT_THAT_MAY_RUN.test(t.raw) || ((t.start === 0 || text[t.start - 1] === '\n') && LINE_STATEMENT.test(t.raw)))) return 'text that may be template code';
      if (t.kind !== 'tag' && !open.length) return 'text outside any element';
    }
    if (t.kind === 'template' && !PASSES_TEXT_ON.test(t.raw)) open = [];
    if (t.kind !== 'tag' || VOID_ELEMENTS.has(t.name)) continue;
    if (!t.closes) open.push(t.name);
    else if (open.includes(t.name)) open.length = open.lastIndexOf(t.name);
    if (open.length > DEEPEST_NESTING) unreadable();
  }
  return svg?.changed ? 'inline SVG that is not closed' : null;
}

function changedIn(text, changedLines) {
  const lineOf = [];
  let line = 0;
  for (let i = 0; i <= text.length; i++) { lineOf.push(line); if (text[i] === '\n') line++; }
  const changedBefore = [0];
  for (let i = 0; i <= line; i++) changedBefore.push(changedBefore[i] + (changedLines.has(i) ? 1 : 0));
  return ({ start, end }) => changedBefore[lineOf[Math.max(start, end - 1)] + 1] > changedBefore[lineOf[start]];
}

const doesMoreThanShape = t => t.kind === 'template' || (t.kind === 'tag' && tagReason(t) !== null && !shapesSvg(t));
const joined = items => JSON.stringify(items);

function markupChangeReason(before, after) {
  const sides = [before, after].map(({ text, changedLines }) => {
    const tokens = markupTokens(text);
    const isChanged = changedIn(text, changedLines);
    return { reason: markupReason(text, tokens, isChanged), unchanged: tokens.filter(t => !isChanged(t)).map(t => [t.kind, t.raw]), behaviour: tokens.filter(doesMoreThanShape).map(t => t.raw), style: tokens.filter(t => t.css !== undefined).map(t => cssRisks(t.css)) };
  });
  const reason = sides.find(s => s.reason)?.reason;
  if (reason) return reason;
  const [old, now] = sides;
  if (joined(old.behaviour) !== joined(now.behaviour)) return 'template code added, removed, changed or moved';
  if (joined(old.style) !== joined(now.style)) return 'stylesheet import or address outside the app';
  return joined(old.unchanged) !== joined(now.unchanged) ? 'change that gives an unchanged line another meaning' : null;
}

function svgFileReason({ text }) {
  const tokens = markupTokens(text.replace(/^﻿/, ''), { xml: true });
  const styles = [];
  let inStyle = false;
  for (const t of tokens) {
    if (t.kind === 'declaration' && !XML_DECLARATION.test(t.raw)) return 'SVG declaration';
    if (t.kind === 'text' && inStyle) styles.push(t.raw);
    if (inStyle && t.kind !== 'text' && !(t.kind === 'tag' && t.closes)) return 'SVG style that cannot be read';
    if (t.kind !== 'tag') continue;
    if (!SVG_FILE_ELEMENTS.has(t.name)) return `SVG element <${t.name}>`;
    const unknown = unknownAttribute(t, SVG_FILE_ATTRIBUTES, svgValue);
    if (unknown) return `SVG attribute ${unknown.name}`;
    if (t.name === 'style') inStyle = !t.closes && !t.selfClosing;
  }
  const css = styles.join('');
  return css.includes('&') || !loadsNothing(css, { fragmentsOnly: true }) ? 'SVG style that loads something' : null;
}

const stylesheetReason = (before, after) => (joined(cssRisks(before.text)) === joined(cssRisks(after.text)) ? null : 'stylesheet import or address outside the app');

function changedLineNumbers(f) {
  const sides = { '-': new Set(), '+': new Set() };
  let shift = 0;
  for (const [i, hunk] of f.hunks.entries()) {
    const line = { '+': f.hunkStarts[i] - (hunk.some(([sign]) => sign !== '-') ? 1 : 0) };
    line['-'] = line['+'] - shift;
    for (const [sign] of hunk) {
      if (sign !== '+') { if (sign === '-') sides['-'].add(line['-']); line['-']++; }
      if (sign !== '-') { if (sign === '+') sides['+'].add(line['+']); line['+']++; }
    }
    shift = line['+'] - line['-'];
  }
  return sides;
}

function filePresentationReason(f, p, readFile) {
  if (f.unparsed) return 'a file the diff does not show';
  if (f.oldPath) return 'renamed or copied file';
  if (f.deleted) return 'deleted file';
  if (!f.modes.every(m => m === PLAIN_FILE_MODE)) return 'file mode';
  if (TEST_PATH.test(p) || FIXTURE.test(p)) return 'test or test data';
  if (IMAGE_OR_FONT.test(p)) return f.binary && !f.hunks.length ? null : 'image or font that is not binary';
  if (![CSS_FILE, MARKUP_FILE, SVG_FILE].some(kind => kind.test(p))) return 'not a stylesheet, markup, image or font';
  if (f.binary || !f.hunks.length) return 'a file the diff does not show';
  if (f.created && MARKUP_FILE.test(p)) return 'new page or template';
  const head = readText(readFile, p, () => null);
  if (typeof head !== 'string') return 'a file that cannot be read';
  if (head.length > LONGEST_FILE || f.removed.reduce((sum, l) => sum + l.length + 1, 0) > LONGEST_FILE) return 'a file too large to read';
  const headLines = head.split(/\r?\n/);
  if (headLines.length > MOST_LINES) return 'a file too large to read';
  const baseLines = baseOf(f, headLines);
  if (!baseLines) return 'a file that does not match the diff';
  const changed = changedLineNumbers(f);
  const before = { text: baseLines.join('\n'), changedLines: changed['-'] };
  const after = { text: headLines.join('\n'), changedLines: changed['+'] };
  try {
    if (CSS_FILE.test(p)) return stylesheetReason(before, after);
    return SVG_FILE.test(p) ? svgFileReason(before) ?? svgFileReason(after) : markupChangeReason(before, after);
  } catch (e) {
    if (!(e instanceof UnreadableMarkup)) throw e;
    return UNREADABLE;
  }
}

// null when the diff is presentation only, else the first reason it is not. It decides no tier and no gate.
export function presentationReason(diff, { extraPaths = [], readFile, exposure = 'external' } = {}) {
  if (exposure !== 'internal') return 'the base branch does not mark the repo internal';
  const files = parseDiff(diff);
  if (!files.length) return 'empty diff';
  const { tier, reasons } = riskTier(diff, { extraPaths, readFile, exposure });
  if (tier > 1) return `tier 2: ${reasons[0]}`;
  const weakened = reasons.find(why => why.startsWith(WEAKENED));
  if (weakened) return weakened;
  for (const f of files) {
    const p = f.path.replace(/\\/g, '/');
    const reason = filePresentationReason(f, p, readFile);
    if (reason) return `${reason}: ${p}`;
  }
  return null;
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
  const options = { extraPaths, readFile, exposure: exposureOf(exposure) };
  const risk = riskTier(diff, options);
  const notPresentation = presentationReason(diff, options);
  const plan = gatePlan(diff, risk.tier, { extraPaths });
  console.log(JSON.stringify({ ...risk, exposure: exposureOf(exposure), flow: plan.flow, steps: plan.steps, presentationOnly: notPresentation === null, notPresentation }, null, 2));
}

if (isMain(import.meta.url)) main();
