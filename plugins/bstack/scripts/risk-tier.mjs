#!/usr/bin/env node
// Derives the risk tier of a change from its unified diff, so the tier is computed, not chosen.
//   0  docs only                                        -> nothing
//   1  code, config, CI, instructions, weakened checks  -> checks + judge verdict
//   2  data, schema, side effects, auth, concurrency, importers -> + the judge breaks it (its tier 2 result)
// Usage: node risk-tier.mjs [--pr <n>] [--base <ref>]   (prints JSON: { tier, reasons, exposure, flow, steps })
// The policy files come from the base: the PR's base branch through gh, or <ref> through git.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathMatcher, policyLines, readBasePolicy } from './lib/base-policy.mjs';
import { repoOfUrl } from './lib/pending.mjs';
import { isMain } from './lib/is-main.mjs';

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
const FIXTURE = /(^|\/)(fixtures|__fixtures__|testdata)\//i;
const SCHEMA_FILE = /(^|\/)(migrations?|alembic)\/|(^|\/)schema[^/]*\.sql$|\.sql$/i;
const STYLESHEET = /\.(css|scss|sass|less)$/i;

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
const APP_FETCH = new RegExp(String.raw`(?<![.\w$])fetch\s*\(\s*(['"\`])\.?\/(?![/\\\s]|\$\{)[^'"\`\n]{0,1000}\1\s*,\s*${FETCH_OPTIONS}\s*\)`, 'g');
const SAME_ORIGIN_WRITE_SHAPES = {
  accepted: [['form to an app path', APP_FORM], ['fetch to an app path', APP_FETCH]],
  rejected: [['formaction to anything but an app path, anywhere in the added block', new RegExp(String.raw`formaction(?!\s*=\s*(?:"${APP_PATH}"|'${APP_PATH}'))`, 'i')]],
};
const COMMENT_OR_DECORATOR = /^\s*(#|\/\/|\*|@)/;
const blankKeepingLines = text => text.replace(/[^\n]/g, '');
const withoutAppWrites = block => {
  const text = block.map(l => (COMMENT_OR_DECORATOR.test(l) ? '' : l)).join('\n');
  return SAME_ORIGIN_WRITE_SHAPES.rejected.some(([, re]) => re.test(text))
    ? block
    : SAME_ORIGIN_WRITE_SHAPES.accepted.reduce((rest, [, re]) => rest.replace(re, blankKeepingLines), text).split('\n');
};
const SCHEMA_STATEMENT = /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|VIEW|TRIGGER|COLUMN)\b/i;

const PYTHON = /\.pyi?$/i;
const SHELL = /\.sh$/i;
const SCRIPT_THAT_CALLS_A_SHELL = /\.(py|[cm]?[jt]sx?)$/i;
const OWN_TEMP_DIR = String.raw`(?<quote>["']?)\$\{?(?:\w+_)?te?mp(?:_?(?:dir|path|root))?\}?\k<quote>(?:\s*(?:$|[;&|)])|['"\x60](?!\s*\+)(?=$|[\s;&|),]))`;
const RECURSIVE_RM = String.raw`(?:\/usr)?(?:\/bin\/)?rm\s+(?:-[\w-]+\s+){0,5}-(?:-recursive|(?=[a-z]*?r)[a-z]+)(?![\w-])(?!(?:\s+-[\w-]+){0,5}\s+${OWN_TEMP_DIR})`;
const ONLY_PRINTS = String.raw`\s*(?:echo|printf)\b[^;&|]*$`;
const SHELL_COMMAND_START = String.raw`^(?!${ONLY_PRINTS})(?:|.*[;&|(){\x60'"]|.*\b(?:sudo|then|do|else|xargs|exec)\b(?:\s+-[\w-]+){0,5}\s)`;
const SHELL_CALL = String.raw`(?:\b(?:exec|execSync|execaCommand|system|run|call|check_call|check_output|Popen|getoutput)\s*\(\s*f?|\$)['"\x60]`;

const ADDED_OR_REMOVED = [
  [SCHEMA_STATEMENT, 'SQL schema statement'],
  [/\bDELETE\s+FROM\b|\bTRUNCATE\b/i, 'SQL that deletes data'],
  [/\bUPDATE\s+[\w."]+\s+SET\b|\bINSERT\s+(OR\s+\w+\s+)?INTO\b|\bON\s+CONFLICT\b/i, 'SQL that writes data'],
  [/\b(os\.remove|os\.unlink|shutil\.rmtree|\.unlink\(|\.rmdir\(|fs\.(rm|rmSync|unlink|unlinkSync|rmdir)\(|remove_file|remove_dir_all)\b/, 'code that removes files'],
  [/\bfs\.promises\.(rm|rmdir|unlink)\s*\(/, 'code that removes files'],
  [new RegExp(`${SHELL_COMMAND_START}\\s*${RECURSIVE_RM}`, 'i'), 'code that removes files', null, SHELL],
  [new RegExp(`${SHELL_CALL}\\s*(?:sudo\\s+)?${RECURSIVE_RM}`, 'i'), 'code that removes files', null, SCRIPT_THAT_CALLS_A_SHELL],
  [/\b(requests|httpx|session|client|reqwest|axios)\s*\.\s*delete\s*\(|Method::DELETE/i, 'call that deletes'],
  [/repo(?:sitory)?(?:\([^()]*\))?\s*\??\.\s*delete\s*\(/i, 'call that deletes'],
  [/\.\s*deleteMany\s*\(/, 'call that deletes'],
  [/(?:\)|^|\b(?:\w+_)?(?:qs|queryset))\s*\.\s*a?delete\s*\(\s*\)/, 'call that deletes', null, PYTHON],
  [/method\s*[:=]\s*['"]DELETE['"]/i, 'call that deletes', withoutAppWrites],
  [/\b(requests|httpx|session|client|reqwest|axios)\s*\.\s*(post|put|patch)\s*\(|Method::(POST|PUT|PATCH)/i, 'outbound call with side effects'],
  [/method\s*[:=]\s*['"](POST|PUT|PATCH)['"]/i, 'outbound call with side effects', withoutAppWrites],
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

const COLLECT_IGNORE = /(?:^|:)[ \t]*collect_ignore(?:_glob)?\b[^\n=(]{0,100}[=(]([^\])]*)/gm;
const ignoredByCollection = lines => [...lines.filter(l => !isComment(l)).join('\n').matchAll(COLLECT_IGNORE)].flatMap(([, value]) => {
  const names = value.match(/'[^'\n]*'|"[^"\n]*"/g)?.map(quoted => quoted.slice(1, -1));
  return names ?? [value.replace(/[[({\s]/g, '')].filter(Boolean);
});
const ignoresMoreTests = f => {
  const before = new Set(ignoredByCollection(f.removed));
  return ignoredByCollection(f.added).some(name => !before.has(name));
};
const TEST_SKIPPED_BY_LANGUAGE = [[JS, skipsJsTest], [/(^|\/)conftest\.py$/, ignoresMoreTests]];

const GO_TEST_FILE = /_test\.go$/;
const GO_TEST = /^func\s+(?:\([^)]*\)\s*(Test(?![a-z])\w*)\s*\(\s*\)\s*\{|(Test(?![a-z])\w*)\s*\(\s*\w+\s+\*testing\.T\s*\))/;
const goTests = lines => lines.map(l => GO_TEST.exec(l)).filter(Boolean).map(([, method, func]) => method ?? func);
const goTestsRenamedInPlace = f => f.hunks.flatMap(({ lines }) => lines.flatMap(([sign, text], i) => {
  if (sign !== '-' || lines[i + 1]?.[0] !== '+' || !GO_TEST.test(text)) return [];
  const runEnd = lines.findIndex(([next], j) => j > i && next !== '+');
  const replacement = lines.slice(i + 1, runEnd < 0 ? undefined : runEnd).map(([, l]) => l);
  return goTests(replacement).length ? goTests([text]) : [];
}));
const losesGoTest = f => {
  const still = new Set([...goTests(f.added), ...goTestsRenamedInPlace(f)]);
  return goTests(f.removed).some(name => !still.has(name));
};

const COLLECTED_BY_NAME = [
  { named: /(^|\/)(test_[^/]*|[^/]*_test)\.py$/i, collected: /(^|\/)(test[^/]*|[^/]*_test)\.py$/i, holdsTests: /^\s*(async\s+)?def\s+test|^\s*class\s+\w*Test/m },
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
const STEP_TURNED_OFF = /^\s*(?:-\s+)?if:\s*(['"]?)(?:\$\{\{\s*)?false\s*(?:&&[^#]*|\}\}\s*)?\1\s*(?:#.*)?$/;
const YAML_LINE = /^\s*(?:#|- |-$|[\w.-]+:(?:\s|$))/;
const BLOCK_SCALAR = /^(\s*(?:-\s+)*)["']?([\w.-]+)["']?\s*:\s*([|>])[-+\d]*\s*(?:#.*)?$/;
const ONE_LINE_RUN = /^\s*(?:-\s+)?run:\s+(?![|>])(.+)$/;

function linesLost(removed, added) {
  const left = new Map();
  for (const l of added) left.set(l, (left.get(l) ?? 0) + 1);
  return removed.filter(l => {
    const n = left.get(l) ?? 0;
    if (n) left.set(l, n - 1);
    return !n;
  });
}

function workflowBeforeAndAfter(hunks, head) {
  const without = sign => h => h.lines.filter(([s]) => s !== sign).map(([, text]) => text);
  if (typeof head !== 'string' || hunks.some(h => Number.isNaN(h.start))) return ['+', '-'].map(sign => hunks.flatMap(h => [null, ...without(sign)(h)]));
  const after = head.split(/\r?\n/);
  const before = [];
  let next = 0;
  for (const h of hunks) {
    const kept = without('-')(h).length;
    const at = kept ? h.start - 1 : h.start;
    before.push(...after.slice(next, at), ...without('+')(h));
    next = at + kept;
  }
  return [[...before, ...after.slice(next)], after];
}

function runScripts(lines) {
  const scripts = [];
  let scalar = null;
  for (const text of lines) {
    if (text === null) {
      scalar = { key: null, script: { folded: false, lines: [] } };
      scripts.push(scalar.script);
      continue;
    }
    if (!text.trim()) continue;
    if (scalar?.key && indent(text) <= scalar.indent) scalar = null;
    const opens = !scalar?.key && BLOCK_SCALAR.exec(text);
    const oneLine = !scalar?.key && ONE_LINE_RUN.exec(text);
    if (opens) {
      scalar = { key: opens[2], indent: opens[1].length, script: { folded: opens[3] === '>', lines: [] } };
      if (scalar.key === 'run') scripts.push(scalar.script);
    } else if (oneLine) scripts.push({ folded: false, lines: [oneLine[1].replace(/^(["'])(.*)\1$/, '$2')] });
    else if (scalar?.key === 'run' || (scalar?.key === null && !YAML_LINE.test(text))) scalar.script.lines.push(text);
  }
  return scripts;
}

const HEREDOC = /(?<!<)<<-?\s*(["']?)([A-Za-z_]\w*)\1/;
const FEEDS_A_SHELL = /\b(?:bash|sh|ssh)\b/;
function withoutHeredocs(lines) {
  let tag = null;
  return lines.filter(l => {
    if (tag) {
      if (l.trim() === tag) tag = null;
      return false;
    }
    tag = FEEDS_A_SHELL.test(l) ? null : HEREDOC.exec(l)?.[2] ?? null;
    return true;
  });
}

const QUOTED_TEXT = String.raw`'[^']*'|"(?:[^"\\]|\\[^])*"`;
const SHELL_COMMAND = new RegExp(String.raw`(?:${QUOTED_TEXT}|[^'"&;\n]|&(?!&)|['"])+`, 'g');
const BEFORE_THE_PROGRAM = [
  /^[&|\s]+/,
  /^[^()\s'"]+\)\s*/,
  /^(?:(?:then|do|else|if|elif|while|until|sudo|time|exec|command|[!{(])\s+|\(+)+/,
  /^(?:echo|printf)\b(?:'[^']*'|"[^"]*"|[^|'"])*\|(?!\|)\s*/,
  /^(?:export\s+)?[A-Za-z_]\w*=["']?\$\(\s*/,
  /^\$[\w.:]+\s*=\s*/,
  new RegExp(String.raw`^(?:[A-Za-z_]\w*=(?:${QUOTED_TEXT}|[^\s'"])*\s+)+`),
];
const CHECKS_NOTHING = /^(?:$|#|(?:fi|done|then|else|do|esac|case|for|in|echo|printf|cd|pushd|popd|mkdir|export|test)(?:\s|$)|[[\]{}()]|[A-Za-z_]\w*=)/;
const TOLD_APART_BY_ARGUMENT = /^(?:npm|npx|pnpm|yarn|bun|bunx|deno|node|python3?|py|uv|uvx|poetry|pipx|cargo|go|git|gh|docker|make|just|dotnet|bash|sh|pwsh|exit)$/;
const RUNS_A_TOOL = /^(?:npm|pnpm|yarn|bun|deno|uv|poetry|pipx) (?:run|exec|tool)$/;
const INLINE_CODE = /^(?:-[ce]|--eval|-)$/;

function program(command) {
  const text = BEFORE_THE_PROGRAM.reduce((rest, prefix) => rest.replace(prefix, ''), command.trim());
  if (CHECKS_NOTHING.test(text)) return [];
  const [name, ...args] = text.replace(/['"]/g, '').split(/\s+/);
  if (!TOLD_APART_BY_ARGUMENT.test(name)) return [name];
  return [`${name} ${args.find(w => INLINE_CODE.test(w) || (!/^[-+]/.test(w) && !RUNS_A_TOOL.test(`${name} ${w}`))) ?? ''}`];
}

const programsRun = lines => runScripts(lines).flatMap(script => {
  const code = withoutHeredocs(script.lines).filter(l => !/^\s*#/.test(l));
  return (code.join(script.folded ? ' ' : '\n').replace(/\\\n\s*/g, ' ').match(SHELL_COMMAND) ?? []).flatMap(program);
});
const losesRunCommand = (f, readHead) => {
  if (!f.removed.length) return false;
  const [before, after] = workflowBeforeAndAfter(f.hunks, readHead()).map(programsRun);
  return linesLost(before, after).length > 0;
};
const turnsStepOff = f => linesLost(f.added.map(l => l.trim()), f.removed.map(l => l.trim())).some(l => STEP_TURNED_OFF.test(l));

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
const HUNK_START = /^@@ -\d+(?:,\d+)? \+(\d+)/;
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
      f = { header: header ?? [line, line], unparsed: !header, rename: [undefined, undefined], patch: [undefined, undefined], inHunk: false, added: [], removed: [], hunks: [], blocks: [], addedBlocks: [], side: null, created: false, deleted: false, binary: false, modes: [] };
      files.push(f); continue;
    }
    if (!f) continue;
    const mode = !f.inHunk && MODE.exec(line)?.[1];
    if (mode) f.modes.push(mode);
    if (!f.inHunk && BINARY.test(line)) f.binary = true;
    if (f.inHunk && line.startsWith(' ')) f.hunks.at(-1).lines.push([' ', line.slice(1)]);
    const before = f.side;
    f.side = null;
    const rename = RENAME.exec(line);
    const side = !f.inHunk && PATCH_SIDE.exec(line);
    const at = side && (side[1] === '---' ? 0 : 1);
    if (rename) f.rename[rename[1] === 'from' ? 0 : 1] = unquote(rename[2]);
    else if (side && f.patch[at] === undefined) f.patch[at] = patchSidePath(side[2]);
    else if (line.startsWith('@@')) {
      f.inHunk = true;
      f.hunks.push({ start: Number(HUNK_START.exec(line)?.[1] ?? NaN), lines: [] });
    }
    else if (line.startsWith('new file mode')) f.created = true;
    else if (line.startsWith('deleted file mode')) f.deleted = true;
    else if (!f.inHunk && (line.startsWith('+++') || line.startsWith('---'))) continue;
    else if (line.startsWith('+') || line.startsWith('-')) {
      f.side = line.startsWith('+') ? 'added' : 'removed';
      f[f.side].push(line.slice(1));
      if (!f.hunks.length) f.hunks.push({ start: NaN, lines: [] });
      f.hunks.at(-1).lines.push([line[0], line.slice(1)]);
      if (f.side !== before) {
        f.blocks.push([]);
        if (f.side === 'added') f.addedBlocks.push(f.blocks.at(-1));
      }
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

const readOrNull =(readFile, p) => { try { return readFile?.(p) ?? null; } catch { return null; } };

export function riskTier(diff, { extraPaths = [], readFile, exposure = 'external' } = {}) {
  const files = parseDiff(diff);
  const reasons = new Set();
  let tier = 0;
  const raise = (t, why) => { if (t > tier) tier = t; if (t >= 1 && why) reasons.add(why); };
  const risky = (why, p) => raise(exposure === 'internal' && !INTERNAL_TIER_2.has(why) ? 1 : 2, `${why}: ${p}`);
  const weakened = why => raise(1, WEAKENED + why);
  const extra = pathMatcher(extraPaths);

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
    const readHead = () => (read ??= { text: readOrNull(readFile, p) }).text;
    if (isTest && f.deleted) weakened(`test file deleted: ${p}`);
    if (f.oldPath && runnableTest(paths[1]) && (!runnableTest(p) || leavesCollection(paths[1], p, readHead))) weakened(`test file renamed out of the suite: ${paths[1]} -> ${p}`);
    const go = GO_TEST_FILE.test(p);
    if (isTest && (f.removed.some(l => TEST_REMOVED.test(l)) || (go && losesGoTest(f)))) weakened(`test removed: ${p}`);
    if (isTest) {
      const asserts = lines => lines.filter(l => ASSERT.test(l) || (go && GO_ASSERT.test(l))).length;
      const lost = asserts(f.removed) - asserts(f.added);
      if (lost > 0) weakened(`fewer assertions: ${p}`);
    }
    const prose = isProse(p);
    const executes = (l, re) => !prose || executedMatch(readHead(), l, re);
    for (const l of f.added) for (const [re, why] of WEAKENING_ADDED) if (re.test(l) && executes(l, re)) weakened(`${why}: ${p}`);
    if (TEST_SKIPPED_BY_LANGUAGE.some(([language, skips]) => language.test(p) && skips(f))) weakened(`test skipped: ${p}`);
    if (runnableTest(p)) for (const [weakens, why] of WEAKENING_IN_TESTS) if (f.addedBlocks.some(weakens)) weakened(`${why}: ${p}`);
    if (!PROSE_EXTENSION.test(p) && !fixture && !testOnly && f.added.some(l => SUPPRESSION.test(l))) weakened(`new lint or type suppression: ${p}`);
    if (WORKFLOW.test(p)) {
      if (f.removed.some(l => /^\s*(-\s+)?(run|uses):/.test(l)) || losesRunCommand(f, readHead)) weakened(`CI step removed or changed: ${p}`);
      if (turnsStepOff(f)) weakened(`CI step turned off: ${p}`);
    }
    if (p === CHECKS && policyLines(f.removed.join('\n')).length) weakened(`check command removed or changed: ${p}`);

    if (CODE.test(p) && !isTest) {
      for (const block of f.blocks) {
        let appOnlyLines;
        block.forEach((l, i) => {
          if (COMMENT_OR_DECORATOR.test(l)) return;
          for (const [re, why, appOnly, onlyIn] of ADDED_OR_REMOVED) if ((!onlyIn || onlyIn.test(p)) && re.test(l) && (!appOnly || re.test((appOnlyLines ??= appOnly(block))[i]))) risky(why, p);
        });
      }
    }
  }
  if (!files.length) reasons.add('empty diff');
  let others = 0;
  return { tier, reasons: [...reasons].filter(why => why.startsWith(WEAKENED) || others++ < OTHER_REASONS_SHOWN) };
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
    const gitDiff = range => run('git', ['-c', 'diff.mnemonicPrefix=false', '-c', 'diff.noprefix=false', 'diff', '--no-color', range]);
    diff = gitDiff(`${base}...HEAD`) + gitDiff('HEAD');
    const atBase = file => (run('git', ['ls-tree', '--full-tree', '--name-only', base, '--', file]).trim() ? run('git', ['show', `${base}:${file}`]) : '');
    policy = atBase(RISK_PATHS);
    exposure = atBase(EXPOSURE);
  }
  const extraPaths = policyLines(policy);
  const risk = riskTier(diff, { extraPaths, readFile, exposure: exposureOf(exposure) });
  const plan = gatePlan(diff, risk.tier, { extraPaths });
  console.log(JSON.stringify({ ...risk, exposure: exposureOf(exposure), flow: plan.flow, steps: plan.steps }, null, 2));
}

if (isMain(import.meta.url)) main();
