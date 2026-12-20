#!/usr/bin/env node
// Derives the risk tier of a change from its unified diff, so the tier is computed, not chosen.
//   0  docs only                                        -> nothing
//   1  code, config, CI, instructions, weakened checks  -> checks + judge verdict
//   2  data, schema, side effects, auth, concurrency, importers -> + the judge breaks it (its tier 2 result)
// Usage: node risk-tier.mjs [--pr <n>] [--base <ref>]   (prints JSON: { tier, reasons, exposure, flow, steps, uiOnly, notUiOnly })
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
export const WEAKENED = 'weakened check: ';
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

const SQL_START = String.raw`(?:^|(?<!\bclass(?:Name)?[ \t]{0,20}=[ \t]{0,20})["'` + '`' + String.raw`]|[();]|\\[rn]|\$(?:[a-zA-Z_]\w{0,30})?\$|\b(?:BEGIN|THEN|ELSE|DO|ROW|ANALYZE|INSTEAD|ALSO)\b|\bEXPLAIN(?:[ \t]+(?:ANALYZE|VERBOSE|COSTS|BUFFERS|TIMING|SUMMARY|WAL|SETTINGS|MEMORY)){1,6}\b|\bPREPARE[ \t]+[\w$]{1,100}(?:[ \t]*\([^)\n]{0,200}\))?[ \t]+AS\b)[ \t]*`;
const SQL_PLAIN = String.raw`[a-z_][\w$]{0,100}`;
const SQL_QUOTED = String.raw`(?:\\"(?:[^"\\\n]|\\.){1,100}\\"|"(?:[^"\\\n]|\\.){1,100}"|` + '`' + String.raw`[^` + '`' + String.raw`\n]{1,100}` + '`' + String.raw`|\[[^\]\n]{1,100}\])`;
const SQL_PLACEHOLDER = String.raw`(?:\$?\{[^}\s]{0,100}\}|%[sd]\b|:\w{1,50}|\$\d{1,3})`;
const SQL_NAME = String.raw`(?:${SQL_QUOTED}|${SQL_PLACEHOLDER}|${SQL_PLAIN})`;
const SQL_IDENT = String.raw`${SQL_NAME}(?:\.${SQL_NAME}){0,3}`;
const SQL_DROP_TARGET = String.raw`(?:(?:COLUMN|PARTITION)\b|(?:IF[ \t]+EXISTS[ \t]+)?${SQL_IDENT}(?![ \t]*[(=:]))`;
const SQL_TRUNCATE_END = String.raw`(?=[ \t]*(?:[;,"'` + '`' + String.raw`\n*]|\\[rn]|--|$|\b(?:RESTART|CONTINUE|CASCADE|RESTRICT|DROP|REUSE|PRESERVE|PURGE|WITH|NOWAIT|IMMEDIATE|PARTITION)\b))`;
const SQL_DELETE_DATA = new RegExp([
  String.raw`${SQL_START}DELETE[ \t]+(?:(?:LOW_PRIORITY|QUICK|IGNORE)[ \t]+|TOP[ \t]*(?:\([ \t]*\d+[ \t]*\)|\d+)[ \t]+)*FROM\b`,
  String.raw`${SQL_START}TRUNCATE[ \t]+(?:TABLE\b|(?:ONLY[ \t]+)?${SQL_IDENT}${SQL_TRUNCATE_END})`,
  String.raw`${SQL_START}DROP[ \t]+(?:TEMPORARY[ \t]+)?(?:TABLE|DATABASE|SCHEMA|COLUMN|PARTITION)\b`,
  String.raw`${SQL_START}ALTER[ \t]+(?:TABLE|DATABASE|SCHEMA)\b(?:(?!--[ \t])[^;\n]){0,300}\bDROP[ \t]+${SQL_DROP_TARGET}`,
].join('|'), 'i');
const SQL_MULTILINE_ALTER_DROP = new RegExp(String.raw`${SQL_START}ALTER[ \t]+(?:TABLE|DATABASE|SCHEMA)\b[^;]{0,500}\n[ \t]*DROP[ \t]+${SQL_DROP_TARGET}`, 'im');
function stripInlineSqlBlockComments(line) {
  if (!line.includes('/*') || !line.includes('*/')) return line;
  let out = '';
  let from = 0;
  for (let i = line.indexOf('/*'); i >= 0; i = line.indexOf('/*', from)) {
    const end = line.indexOf('*/', i + 2);
    if (end < 0) break;
    const body = line.slice(i + 2, end);
    if (body.includes('"') || body.includes("'")) {
      out += line.slice(from, i + 2);
      from = i + 2;
      continue;
    }
    out += `${line.slice(from, i)} `;
    from = end + 2;
  }
  return out + line.slice(from);
}

function stripCodeComments(source, p) {
  let out = '';
  const n = source.length;
  const skipQuoted = (i, q, multiline, esc) => {
    for (let j = i + 1; j < n; j++) {
      if (esc && source[j] === '\\') { j++; continue; }
      if (!multiline && source[j] === '\n') return j - 1;
      if (source[j] === q) return j;
    }
    return n - 1;
  };
  const endOfLine = i => {
    const nl = source.indexOf('\n', i);
    return nl < 0 ? n : nl;
  };
  if (/\.pyi?$/i.test(p)) {
    const noTriple = { '"': false, "'": false };
    for (let i = 0; i < n; i++) {
      const ch = source[i];
      if ((ch === '"' || ch === "'") && source[i + 1] === ch && source[i + 2] === ch) {
        const end = noTriple[ch] ? -1 : source.indexOf(ch.repeat(3), i + 3);
        if (end < 0) noTriple[ch] = true;
        const stop = end < 0 ? n : end + 3;
        out += source.slice(i, stop);
        i = stop - 1;
      } else if (ch === '"' || ch === "'") {
        const stop = skipQuoted(i, ch, false, true);
        out += source.slice(i, stop + 1);
        i = stop;
      } else if (ch === '#') {
        const stop = endOfLine(i);
        out += blankKeepingLines(source.slice(i, stop));
        i = stop - 1;
      } else out += ch;
    }
    return out;
  }
  if (/\.(?:(?:ba)?sh|ps1)$/i.test(p)) {
    for (let i = 0; i < n; i++) {
      const ch = source[i];
      if (ch === "'" || ch === '"') {
        const stop = skipQuoted(i, ch, false, ch === '"');
        out += source.slice(i, stop + 1);
        i = stop;
      } else if (ch === '#' && (i === 0 || /[\s;&|()]/.test(source[i - 1]))) {
        const stop = endOfLine(i);
        out += blankKeepingLines(source.slice(i, stop));
        i = stop - 1;
      } else out += ch;
    }
    return out;
  }
  if (/\.rs$/i.test(p)) {
    let noBlockEnd = false;
    for (let i = 0; i < n; i++) {
      const lit = skipRustLiteral(source, i);
      if (lit >= 0) { out += source.slice(i, lit + 1); i = lit; continue; }
      if (source[i] === '/' && source[i + 1] === '/') {
        const stop = endOfLine(i);
        out += blankKeepingLines(source.slice(i, stop));
        i = stop - 1;
      } else if (!noBlockEnd && source[i] === '/' && source[i + 1] === '*') {
        let depth = 1;
        let j = i + 2;
        for (; j < n && depth > 0; j++) {
          if (source[j] === '/' && source[j + 1] === '*') { depth++; j++; }
          else if (source[j] === '*' && source[j + 1] === '/') { depth--; j++; }
        }
        if (depth === 0) { out += blankKeepingLines(source.slice(i, j)); i = j - 1; }
        else { noBlockEnd = true; out += source[i]; }
      } else out += source[i];
    }
    return out;
  }
  if (/\.sql$/i.test(p)) {
    let noBlockEnd = false;
    for (let i = 0; i < n; i++) {
      const ch = source[i];
      if (ch === "'" || ch === '"') {
        let j = i + 1;
        for (; j < n; j++) {
          if (source[j] === ch) {
            if (source[j + 1] === ch) { j++; continue; }
            break;
          }
        }
        const stop = Math.min(j, n - 1);
        out += source.slice(i, stop + 1);
        i = stop;
      } else if (ch === '-' && source[i + 1] === '-') {
        const stop = endOfLine(i);
        out += blankKeepingLines(source.slice(i, stop));
        i = stop - 1;
      } else if (!noBlockEnd && ch === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2);
        if (end >= 0) { out += blankKeepingLines(source.slice(i, end + 2)); i = end + 1; }
        else { noBlockEnd = true; out += ch; }
      } else out += ch;
    }
    return out;
  }
  const isGo = /\.go$/i.test(p);
  const isHtml = /\.(?:html?|vue|svelte)$/i.test(p);
  let noBlockEnd = false;
  let noHtmlEnd = false;
  for (let i = 0; i < n; i++) {
    const ch = source[i];
    if (isHtml && !noHtmlEnd && source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end >= 0) { out += blankKeepingLines(source.slice(i, end + 3)); i = end + 2; continue; }
      noHtmlEnd = true;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const stop = skipQuoted(i, ch, ch === '`', !isGo || ch !== '`');
      out += source.slice(i, stop + 1);
      i = stop;
    } else if (ch === '/' && source[i + 1] === '/' && (i === 0 || /[\s{}()[\],;>]/.test(source[i - 1]))) {
      const stop = endOfLine(i);
      out += blankKeepingLines(source.slice(i, stop));
      i = stop - 1;
    } else if (!noBlockEnd && ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end >= 0) { out += blankKeepingLines(source.slice(i, end + 2)); i = end + 1; }
      else { noBlockEnd = true; out += ch; }
    } else out += ch;
  }
  return out;
}

function sqlDeletesData(lines) {
  const cleanedLines = lines.map(stripInlineSqlBlockComments);
  return cleanedLines.some(l => SQL_DELETE_DATA.test(l)) || SQL_MULTILINE_ALTER_DROP.test(cleanedLines.join('\n'));
}

const TEST_HELPER_PATH = /(^|\/)(tests?|__tests__|specs?|testing|test[-_]?helpers?|test[-_]?utils?|test[-_]?support|e2e)\/|(^|\/)conftest\.py$/i;
const isTestOrHelperPath = p => TEST_PATH.test(p) || TEST_HELPER_PATH.test(p);

const JS_EXT = /\.[cm]?[jt]sx?$/i;
const JS_IMPORTER = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const JS_SPECIFIERS = [
  /(?:^|[;{}\n>])[ \t]*(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]{0,1000}\}|[\w$]+(?:\s*,\s*(?:\{[^}]{0,1000}\}|\*\s+as\s+[\w$]+))?)\s+from\s+(['"])([^'"\n]+)\1/g,
  /(?:^|[;{}\n>])[ \t]*import\s+(['"])([^'"\n]+)\1/g,
  /\b(?:require|import)\s*\(\s*(['"`])([^'"`\n]+)\1\s*[,)]/g,
];

function jsImports(importer, code, target) {
  const strip = s => s.replace(JS_EXT, '');
  const targetNoExt = strip(target);
  const targetIndex = /\/index\.[cm]?[jt]sx?$/i.test(target) ? target.replace(/\/index\.[cm]?[jt]sx?$/i, '') : null;
  const dir = path.posix.dirname(importer);
  const exactOrIndex = s => s === target || strip(s) === targetNoExt || (targetIndex !== null && s === targetIndex);
  const suffix = s => targetNoExt.endsWith(`/${strip(s)}`) || (targetIndex !== null && targetIndex.endsWith(`/${s}`));
  const pkgSrcMatch = s => {
    const slash = s.indexOf('/');
    if (slash <= 0) return false;
    const pkg = s.slice(0, slash);
    const sub = s.slice(slash + 1);
    return ['src', 'lib'].some(mid => exactOrIndex(`${pkg}/${mid}/${sub}`) || suffix(`${pkg}/${mid}/${sub}`));
  };
  for (const re of JS_SPECIFIERS) {
    for (const m of code.matchAll(re)) {
      const spec = m[2];
      if (spec.startsWith('.')) {
        const resolved = path.posix.normalize(path.posix.join(dir, spec)).replace(/\/+$/, '');
        if (exactOrIndex(resolved)) return true;
        continue;
      }
      const aliased = /^[@~$#]/.test(spec);
      const noSigil = spec.replace(/^(?:[@~]\/|[@~$#])/, '').replace(/\/+$/, '');
      if (exactOrIndex(noSigil)) return true;
      if ((aliased || noSigil.includes('/')) && (suffix(noSigil) || pkgSrcMatch(noSigil))) return true;
      if (aliased && noSigil.includes('/')) {
        const tail = noSigil.slice(noSigil.indexOf('/') + 1);
        if (tail && (exactOrIndex(tail) || suffix(tail) || pkgSrcMatch(tail))) return true;
      }
    }
  }
  return false;
}

const PY_FROM = /(?:^|[:;])[ \t]*from[ \t]+(\.*)([a-zA-Z_][\w.]*)?[ \t]+import[ \t]+(?:\(([^)]{1,2000})\)|([^\n;#]{1,500}))/gm;
const PY_IMPORT = /(?:^|[:;])[ \t]*import[ \t]+([^\n;#]{1,500})/gm;
const PY_IMPORT_MODULE = /\bimport_module[ \t]*\([ \t]*['"]([a-zA-Z_][\w.]*)['"]/g;
const PY_SOURCE_ROOTS = ['src', 'app', 'lib', 'backend', 'server', 'api'];

function pyImports(importer, code, target) {
  const joined = code.replace(/\\\r?\n/g, ' ');
  const targetNoExt = target.replace(/\.pyi?$/i, '');
  const targetPkg = /\/__init__\.pyi?$/i.test(target) ? target.replace(/\/__init__\.pyi?$/i, '') : null;
  const exact = m => m === targetNoExt || (targetPkg !== null && (m === targetPkg || m.startsWith(`${targetPkg}/`)));
  const dir = path.posix.dirname(importer);
  const dirParts = dir === '.' ? [] : dir.split('/');
  const ancestorPrefixes = dirParts.map((_, i) => dirParts.slice(0, i + 1).join('/'));
  const matchesAbs = m => {
    if (exact(m)) return true;
    const parts = m.split('/');
    for (let len = parts.length; len >= 1; len--) {
      const pre = parts.slice(0, len).join('/');
      const isPrefix = len < parts.length;
      if (isPrefix && targetPkg === null) continue;
      if (pre.includes('/')) {
        if (!isPrefix && targetNoExt.endsWith(`/${pre}`)) return true;
        if (targetPkg !== null && (targetPkg === pre || targetPkg.endsWith(`/${pre}`))) return true;
      } else {
        if (ancestorPrefixes.some(a => exact(`${a}/${m}`))) return true;
        if (PY_SOURCE_ROOTS.some(r => exact(`${r}/${m}`))) return true;
      }
    }
    return false;
  };
  for (const [, dots, mod = '', grouped, plain] of joined.matchAll(PY_FROM)) {
    const names = (grouped ?? plain ?? '').split(',').map(s => s.trim().split(/\s+/)[0]).filter(Boolean);
    if (dots) {
      if (dots.length - 1 > dirParts.length) continue;
      const base = dirParts.slice(0, dirParts.length - (dots.length - 1)).join('/');
      const modPath = [base, mod.replace(/\./g, '/')].filter(Boolean).join('/');
      if (mod && exact(modPath)) return true;
      if (names.some(n => exact([modPath, n].filter(Boolean).join('/')))) return true;
      continue;
    }
    if (!mod) continue;
    const modPath = mod.replace(/\./g, '/');
    if (matchesAbs(modPath) || names.some(n => matchesAbs(`${modPath}/${n}`))) return true;
  }
  for (const [, list] of joined.matchAll(PY_IMPORT)) {
    for (const item of list.split(',')) {
      const mod = item.trim().split(/\s+/)[0];
      if (mod && matchesAbs(mod.replace(/\./g, '/'))) return true;
    }
  }
  for (const [, mod] of joined.matchAll(PY_IMPORT_MODULE)) {
    if (matchesAbs(mod.replace(/\./g, '/'))) return true;
  }
  return false;
}

const RUST_CFG_TEST_AT = /^#[ \t]*\[[ \t]*cfg[ \t]*\([ \t]*test[ \t]*\)[ \t]*\]/;

function skipRustLiteral(code, i) {
  const ch = code[i];
  const rawAt = ch === 'r' ? i : ((ch === 'b' || ch === 'c') && code[i + 1] === 'r' ? i + 1 : -1);
  if (rawAt >= 0 && (code[rawAt + 1] === '"' || code[rawAt + 1] === '#')) {
    let hashes = 0;
    let j = rawAt + 1;
    while (code[j] === '#') { hashes++; j++; }
    if (code[j] === '"') {
      const end = code.indexOf(`"${'#'.repeat(hashes)}`, j + 1);
      return end < 0 ? code.length : end + hashes;
    }
  }
  if (ch === '"') {
    for (let j = i + 1; j < code.length; j++) {
      if (code[j] === '\\') j++;
      else if (code[j] === '"') return j;
    }
    return code.length;
  }
  if (ch === "'" && (code[i + 2] === "'" || (code[i + 1] === '\\' && code[i + 3] === "'"))) {
    return i + (code[i + 1] === '\\' ? 3 : 2);
  }
  return -1;
}

function splitRustCfgTest(code) {
  let prod = '';
  let test = '';
  let at = 0;
  for (let i = 0; i < code.length; i++) {
    const skipped = skipRustLiteral(code, i);
    if (skipped >= 0) { i = skipped; continue; }
    if (code[i] !== '#') continue;
    const m = RUST_CFG_TEST_AT.exec(code.slice(i));
    if (!m) continue;
    const start = i;
    i += m[0].length;
    while (i < code.length) {
      while (i < code.length && /\s/.test(code[i])) i++;
      if (code[i] === '#' && code[i + 1] === '[') {
        let depth = 0;
        for (; i < code.length; i++) {
          const lit = skipRustLiteral(code, i);
          if (lit >= 0) { i = lit; continue; }
          if (code[i] === '[') depth++;
          else if (code[i] === ']' && --depth === 0) { i++; break; }
        }
        continue;
      }
      break;
    }
    const rest = code.slice(i);
    const isItem = /^(?:(?:pub(?:\s*\([^)]*\))?|async|unsafe|default)\s+)*(?:mod|use|fn|struct|enum|trait|impl|type|const|static|extern)\b/.test(rest);
    let brace = 0;
    let paren = 0;
    let bracket = 0;
    for (; i < code.length; i++) {
      const lit = skipRustLiteral(code, i);
      if (lit >= 0) { i = lit; continue; }
      const ch = code[i];
      if (ch === '{') brace++;
      else if (ch === '}') {
        if (brace > 0) { if (--brace === 0 && paren === 0 && bracket === 0) { i++; break; } }
        else break;
      } else if (ch === '(') paren++;
      else if (ch === ')') {
        if (paren > 0) paren--;
        else break;
      } else if (ch === '[') bracket++;
      else if (ch === ']') {
        if (bracket > 0) bracket--;
        else break;
      } else if (brace === 0 && paren === 0 && bracket === 0) {
        if (ch === ';' || (!isItem && ch === ',')) { i++; break; }
      }
    }
    prod += code.slice(at, start);
    test += `${code.slice(start, i)}\n`;
    at = i;
    i--;
  }
  return { prod: prod + code.slice(at), test };
}

function rsMatchesCode(importer, code, target) {
  const isModRs = /\/mod\.rs$/i.test(target);
  const modName = isModRs ? path.posix.basename(path.posix.dirname(target)) : path.posix.basename(target, '.rs');
  if (!modName || modName === '.') return false;
  const esc = escapeRegex(modName);
  const parentDir = isModRs ? path.posix.dirname(path.posix.dirname(target)) : path.posix.dirname(target);
  if ((path.posix.dirname(importer) === parentDir || importer === `${parentDir}.rs`) && new RegExp(String.raw`\bmod[ \t]+${esc}[ \t]*;`).test(code)) return true;
  if (new RegExp(String.raw`\buse\s+[^;]{0,1000}\b${esc}\b|\b${esc}::`).test(code)) return true;
  for (const [, rel] of code.matchAll(/#[ \t]*\[[ \t]*path[ \t]*=[ \t]*"([^"\n]+)"[ \t]*\]/g)) {
    if (path.posix.normalize(path.posix.join(path.posix.dirname(importer), rel)) === target) return true;
  }
  return false;
}

function rsImports(importer, code, target) {
  if (isTestOrHelperPath(importer)) return rsMatchesCode(importer, code, target) ? 'test' : null;
  const { prod, test } = splitRustCfgTest(code);
  if (rsMatchesCode(importer, prod, target)) {
    const isModRs = /\/mod\.rs$/i.test(target);
    const modName = isModRs ? path.posix.basename(path.posix.dirname(target)) : path.posix.basename(target, '.rs');
    const parentDir = isModRs ? path.posix.dirname(path.posix.dirname(target)) : path.posix.dirname(target);
    if ((path.posix.dirname(importer) === parentDir || importer === `${parentDir}.rs`)
      && new RegExp(String.raw`\bpub(?:\s*\([^)]*\))?\s+mod[ \t]+${escapeRegex(modName)}[ \t]*;`).test(prod)) return 'public';
    return 'prod';
  }
  return rsMatchesCode(importer, test, target) ? 'test' : null;
}

const GO_IMPORT_BLOCK = /\bimport[ \t]+(?:\(([^)]{0,4000})\)|(?:(?:[._]|[a-zA-Z_]\w*)[ \t]+)?(["`])([^"`\n]+)\2)/g;

function goImports(importer, code, target) {
  const targetDir = path.posix.dirname(target);
  if (targetDir === '.' || path.posix.dirname(importer) === targetDir) return false;
  for (const [, block, , single] of code.matchAll(GO_IMPORT_BLOCK)) {
    const specs = single ? [single] : [...(block ?? '').matchAll(/(["`])([^"`\n]+)\1/g)].map(m => m[2]);
    if (specs.some(s => s === targetDir || s.endsWith(`/${targetDir}`))) return true;
  }
  return false;
}

const SH_PREFIX = String.raw`(?:^|[;&|(\n])[ \t]*(?:(?:if|then|else|elif|do|while|until|!)[ \t]+)*`;
const SH_DQ_INNER = String.raw`(?:\$\([^)\n]{1,200}\)|(?!\$\()[^"\n;#]){1,300}`;
const SH_SOURCE = new RegExp(String.raw`${SH_PREFIX}(?:source|\.)[ \t]+(?:"(${SH_DQ_INNER})"|'([^'\n;#]+)'|([^"'\s;#]+))`, 'g');
const SH_EXEC = new RegExp(String.raw`${SH_PREFIX}(?:(?:ba|z|da|a)?sh[ \t]+(?:-[a-zA-Z]+[ \t]+)*|exec[ \t]+)?(?:"(${SH_DQ_INNER}\.(?:ba)?sh)"|'([^'\n;#]+\.(?:ba)?sh)'|((?:\$\{?\w+\}?\/|\.\.?\/|[\w.-]+\/)*[\w.-]+\.(?:ba)?sh))`, 'g');

function shImports(importer, code, target) {
  const dir = path.posix.dirname(importer);
  for (const re of [SH_SOURCE, SH_EXEC]) {
    for (const m of code.matchAll(re)) {
      const raw = m[1] ?? m[2] ?? m[3];
      if (!raw) continue;
      const expanded = raw.replace(/^(?:\$\([^)\n]{1,200}\)\/|\$\{[^}\n]{1,100}\}\/|\$\w+\/)+/, './');
      const stripped = expanded.replace(/^\.\//, '');
      const resolved = path.posix.normalize(path.posix.join(dir, expanded));
      if (resolved === target || stripped === target || (stripped.includes('/') && target.endsWith(`/${stripped}`))) return true;
    }
  }
  return false;
}

const IMPORT_FAMILIES = [
  { target: JS_EXT, importer: JS_IMPORTER, match: (q, c, t) => (jsImports(q, c, t) ? (isTestOrHelperPath(q) ? 'test' : 'prod') : null) },
  { target: /\.pyi?$/i, importer: /\.pyi?$/i, match: (q, c, t) => (pyImports(q, c, t) ? (isTestOrHelperPath(q) ? 'test' : 'prod') : null) },
  { target: /\.rs$/i, importer: /\.rs$/i, match: rsImports },
  { target: /\.go$/i, importer: /\.go$/i, match: (q, c, t) => (goImports(q, c, t) ? (isTestOrHelperPath(q) ? 'test' : 'prod') : null) },
  { target: /\.(?:ba)?sh$/i, importer: /\.(?:ba)?sh$/i, match: (q, c, t) => (shImports(q, c, t) ? (isTestOrHelperPath(q) ? 'test' : 'prod') : null) },
];

const MAX_IMPORT_SCAN_FILES = 500;
const MAX_IMPORT_SCAN_CHARS = 2000000;

function importerChecker(readFile, listFiles, onFailedRead) {
  const list = listFiles ?? readFile?.listFiles;
  let allFiles;
  const contents = new Map();
  let chars = 0;

  const loadFiles = () => {
    if (allFiles !== undefined) return allFiles;
    if (!list) { allFiles = null; return null; }
    try {
      const found = list();
      allFiles = Array.isArray(found) ? found.map(p => String(p).replace(/\\/g, '/')) : null;
    } catch (e) {
      onFailedRead(e);
      allFiles = null;
    }
    return allFiles;
  };

  const loadTexts = paths => {
    if (chars > MAX_IMPORT_SCAN_CHARS) return false;
    const missing = paths.filter(q => !contents.has(q));
    if (!missing.length) return true;
    if (readFile?.readMany) {
      let batch;
      try { batch = readFile.readMany(missing); } catch (e) { onFailedRead(e); return false; }
      for (const q of missing) {
        const text = batch?.get(q) ?? null;
        if (typeof text === 'string') chars += text.length;
        contents.set(q, typeof text === 'string' ? stripCodeComments(text, q) : null);
      }
      return chars <= MAX_IMPORT_SCAN_CHARS;
    }
    for (const q of missing) {
      const text = readText(readFile, q, onFailedRead);
      if (typeof text === 'string') {
        chars += text.length;
        if (chars > MAX_IMPORT_SCAN_CHARS) return false;
      }
      contents.set(q, typeof text === 'string' ? stripCodeComments(text, q) : null);
    }
    return true;
  };

  const findImporters = target => {
    const family = IMPORT_FAMILIES.find(f => f.target.test(target));
    if (!family || !readFile) return null;
    const files = loadFiles();
    if (!files) return null;
    if (/\.go$/i.test(target)) {
      const dir = path.posix.dirname(target);
      if (files.some(q => q !== target && /\.go$/i.test(q) && path.posix.dirname(q) === dir && !isTestOrHelperPath(q))) return null;
    }
    const candidates = files.filter(q => q !== target && family.importer.test(q));
    if (candidates.length > MAX_IMPORT_SCAN_FILES || !loadTexts(candidates)) return null;
    const found = [];
    for (const q of candidates) {
      const code = contents.get(q);
      if (code === null) {
        if (!isTestOrHelperPath(q)) return null;
        continue;
      }
      const kind = family.match(q, code, target);
      if (kind) found.push({ path: q, kind });
    }
    return found;
  };

  const isOnlyByTests = (target, visiting = new Set()) => {
    if (visiting.has(target)) return false;
    visiting.add(target);
    const importers = findImporters(target);
    if (!importers || !importers.length) return false;
    return importers.every(({ path: importer, kind }) =>
      kind !== 'public' && (kind === 'test' || isTestOrHelperPath(importer) || isOnlyByTests(importer, new Set(visiting))));
  };

  return p => isTestOrHelperPath(p) || isOnlyByTests(p);
}

const PYTHON = /\.pyi?$/i;

const EXCEPT_APP_WRITES = true;
const ADDED_OR_REMOVED = [
  [SCHEMA_STATEMENT, 'SQL schema statement'],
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

const FAST_LANE_STEPS = ['checks green', 'bstack/browser success on the head', 'no verdict: the batch judges it after the merge into the default branch'];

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
export function riskTier(diff, { extraPaths = [], readFile, listFiles, onFailedRead = () => null, exposure = 'external' } = {}) {
  const files = parseDiff(diff);
  const reasons = new Set();
  let tier = 0;
  let reachedTier2;
  const raise = (t, why) => { if (t === 2) reachedTier2 ??= why; if (t > tier) tier = t; if (t >= 1 && why) reasons.add(why); };
  const risky = (why, p) => raise(exposure === 'internal' && !INTERNAL_TIER_2.has(why) ? 1 : 2, `${why}: ${p}`);
  const weakened = why => raise(1, WEAKENED + why);
  const extra = pathMatcher(extraPaths);
  const left = { characters: MOST_READ_PER_CHANGE };
  const isTestHelper = importerChecker(readFile, listFiles, onFailedRead);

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
      const sqlSides = f.hunks.map(hunk => stripCodeComments(hunk.map(([s, text]) => (s === '+' || s === ' ' ? text : '')).join('\n'), p).split('\n'));
      const remoteFormactionInFile = sides.some(side => hasRemoteFormaction(side['+'].map(({ code }) => code)));
      let deletesSql = false;
      f.blocks.forEach((block, b) => {
        const { hunk, line, sign } = f.blockStarts[b];
        const read = sides[hunk][sign].slice(line, line + block.length);
        if (sign === '+' && !deletesSql && sqlDeletesData(sqlSides[hunk].slice(line, line + block.length))) deletesSql = true;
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
      if (deletesSql && !isTestHelper(p)) risky('SQL that deletes data', p);
    }
  }
  if (!files.length) reasons.add('empty diff');
  let others = 0;
  return { tier, reasons: [...reasons].filter(why => why.startsWith(WEAKENED) || others++ < OTHER_REASONS_SHOWN || why === reachedTier2) };
}

const WEB_FILE = /\.(?:css|scss|sass|less|x?html?(?:\.(?:j2|jinja2?|njk|tera|hbs|mustache|liquid))?|png|jpe?g|gif|webp|avif|bmp|ico|svg|woff2?|ttf|otf|eot)$/i;
const PROJECT = String.raw`^(?:(?:apps|crates|packages|projects|services|sites)\/[^/]+\/)?`;
const WEB_FOLDER = String.raw`(?:(?:client|frontend|site|ui|web|www)\/)?`;
const BROWSER_SCRIPT = new RegExp(String.raw`${PROJECT}(?:(?:${WEB_FOLDER}|(?:app|src)\/)static\/(?:js\/)?|${WEB_FOLDER}(?:public|wwwroot)\/js\/)([^/]+)\.m?js$`, 'i');
const ORDINARY_NAME = /^[\p{L}\d][^[\]()]*$/u;
const NOT_FOR_THE_BROWSER = new Set(['server', 'ssr', 'node', 'middleware', 'build', 'config', 'conf', 'gulpfile', 'gruntfile', 'webpack', 'rollup', 'vite', 'esbuild']);
const wordsOf = name => name.replace(/([a-z\d])([A-Z])/g, '$1-$2').toLowerCase().split(/[^\p{L}\d]+/u);
const SERVER_FILE_OF_AN_APP_FOLDER = new RegExp(String.raw`${PROJECT}app\/(?:.*\/)?(?:route|page|layout|template|default|loading|not-found|sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image|actions?)\.m?js$`, 'i');
const TEST_FOLDER = new RegExp(String.raw`${PROJECT}tests?\/`, 'i');
const TEST_CODE_OR_DATA = /\.(?:pyi?|rs|go|[cm]?[jt]sx?|java|kt|cs|rb|php|json|csv|txt|snap)$/i;
const SETTINGS_FILE = /(?:^|\/)(?:package(?:-lock)?|npm-shrinkwrap|composer|deno|jsr|lerna|nx|turbo|[jt]sconfig[^/]*|[^/]*(?:config|settings))\.jsonc?$|(?:^|\/)(?:requirements|constraints)[^/]*\.txt$|(?:^|\/)(?:conf|setup|noxfile|tasks|build)\.(?:py|rs)$|[._-](?:config|conf|setup)\.(?:[cm]?[jt]s|py)$/i;
const DOCS_IMAGE = /^docs\/.*\.(?:png|jpe?g|gif|webp|avif|svg)$/i;

const runsInTheBrowser = p => {
  const name = BROWSER_SCRIPT.exec(p)?.[1];
  return name !== undefined && ORDINARY_NAME.test(name) && !SERVER_FILE_OF_AN_APP_FOLDER.test(p) && !wordsOf(name).some(word => NOT_FOR_THE_BROWSER.has(word));
};

const UI_KINDS = [
  ['document', p => isDocs(p) || DOCS_IMAGE.test(p)],
  [null, p => p.includes('\\') || /(?:^|\/)\./.test(p) || CONFIG.test(p) || SETTINGS_FILE.test(p)],
  ['test', p => TEST_FOLDER.test(p) && (TEST_CODE_OR_DATA.test(p) || WEB_FILE.test(p))],
  [null, p => TEST_PATH.test(p)],
  ['ui', p => WEB_FILE.test(p) || runsInTheBrowser(p)],
];
const uiKind = p => UI_KINDS.find(([, matches]) => matches(p))?.[0] ?? null;

function notUiFile(f) {
  if (f.unparsed) return `cannot be parsed: ${f.path}`;
  const other = [f.path, f.oldPath].filter(Boolean).find(p => !uiKind(p));
  if (other !== undefined) return `not a UI file, a test or a document: ${other}`;
  if (!f.modes.length || f.modes.some(m => m !== PLAIN_FILE_MODE)) return `not shown to be a plain file: ${f.path}`;
  return f.binary || showsWhatChanged(f) ? null : `no change shown: ${f.path}`;
}

const LISTED = /^listed in /;

export function uiOnly(diff, { tier, reasons }, { exposure = 'external' } = {}) {
  const because = why => ({ uiOnly: false, notUiOnly: why });
  if (exposure !== 'internal') return because('the base branch does not mark the repo internal');
  if (!/^\s*diff --git /.test(diff)) return because('empty or unparsed diff');
  if (!(tier < 2)) return because(`tier 2: ${reasons.find(why => LISTED.test(why) || INTERNAL_TIER_2.has(why.split(': ')[0])) ?? 'see reasons'}`);
  const weakened = reasons.find(why => why.startsWith(WEAKENED));
  if (weakened) return because(weakened);
  const files = parseDiff(diff);
  for (const f of files) {
    const why = notUiFile(f);
    if (why) return because(why);
  }
  return files.some(f => uiKind(f.path) === 'ui') ? { uiOnly: true, notUiOnly: null } : because('only tests or documents');
}

export function ghFileReader(gh, repo, sha) {
  const reader = p =>
    gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`]);
  let tree;
  const blobCache = new Map();
  reader.listFiles = () => {
    if (tree !== undefined) return tree;
    try {
      const data = JSON.parse(gh(['api', `repos/${repo}/git/trees/${sha}?recursive=1`]));
      tree = data && !data.truncated && Array.isArray(data.tree)
        ? data.tree.filter(e => e.type === 'blob' && typeof e.path === 'string').map(e => e.path)
        : null;
    } catch (e) {
      if (/Not Found \(HTTP 404\)|unexpected gh\b/.test(`${e?.message ?? e}\n${e?.stderr ?? ''}`)) { tree = null; return null; }
      throw e;
    }
    return tree;
  };
  reader.readMany = paths => {
    const out = new Map();
    const pending = [];
    for (const p of paths) {
      if (blobCache.has(p)) out.set(p, blobCache.get(p));
      else pending.push(p);
    }
    const [owner, name] = String(repo).split('/');
    for (let i = 0; i < pending.length; i += 50) {
      const batch = pending.slice(i, i + 50);
      const fields = batch.map((p, j) => `f${j}: object(expression: ${JSON.stringify(`${sha}:${p}`)}) { ... on Blob { text isBinary } }`).join(' ');
      let data = null;
      if (owner && name && /^[0-9a-f]{40}$/i.test(String(sha))) {
        try {
          data = JSON.parse(gh(['api', 'graphql', '-f', `query=query($o:String!,$n:String!){repository(owner:$o,name:$n){${fields}}}`, '-f', `o=${owner}`, '-f', `n=${name}`]))?.data?.repository ?? null;
        } catch { data = null; }
      }
      if (!data) {
        for (const p of batch) {
          const text = reader(p);
          blobCache.set(p, text);
          out.set(p, text);
        }
        continue;
      }
      batch.forEach((p, j) => {
        const blob = data[`f${j}`];
        const text = blob && !blob.isBinary && typeof blob.text === 'string' ? blob.text : null;
        blobCache.set(p, text);
        out.set(p, text);
      });
    }
    return out;
  };
  return reader;
}

function main() {
  const args = process.argv.slice(2);
  const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const run = (cmd, a) => execFileSync(cmd, a, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  let diff;
  let policy;
  let exposure = '';
  let readFile;
  if (opt('--pr')) {
    diff = run('gh', ['pr', 'diff', opt('--pr')]);
    const pr = JSON.parse(run('gh', ['pr', 'view', opt('--pr'), '--json', 'url,headRefOid,baseRefName']));
    readFile = ghFileReader(a => run('gh', a), repoOfUrl(pr.url), pr.headRefOid);
    policy = readBasePolicy(a => run('gh', a), repoOfUrl(pr.url), pr.baseRefName, RISK_PATHS);
    try { exposure = readBasePolicy(a => run('gh', a), repoOfUrl(pr.url), pr.baseRefName, EXPOSURE); } catch { exposure = ''; }
  } else {
    const top = run('git', ['rev-parse', '--show-toplevel']).trim();
    readFile = p => fs.readFileSync(path.join(top, p), 'utf8');
    readFile.listFiles = () => run('git', ['-C', top, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'])
      .split('\0').filter(p => p && fs.existsSync(path.join(top, p)));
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
  const ui = uiOnly(diff, risk, { exposure: exposureOf(exposure) });
  console.log(JSON.stringify({ ...risk, exposure: exposureOf(exposure), flow: plan.flow, steps: ui.uiOnly ? FAST_LANE_STEPS : plan.steps, ...ui }, null, 2));
}

if (isMain(import.meta.url)) main();
