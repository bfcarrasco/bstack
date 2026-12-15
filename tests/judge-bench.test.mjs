import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_VARIANTS, SHIPPED_CASES, claudeArgs, judgePrompt, options, readCases, score, table, validCase, weightedTokens } from '../plugins/bstack/scripts/judge-bench.mjs';
import { prRefs } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'judge-bench.mjs');
const failReport = fs.readFileSync(path.join(here, 'fixtures', 'judge-bench', 'fail-report.txt'), 'utf8');
const shipped = readCases(SHIPPED_CASES, { local: false });
const byId = id => shipped.find(c => c.id === id);

test('the hand-written shipped cases are four known-bad heads of PR 198 and 200 and their two merged heads as clean controls', () => {
  assert.deepEqual(shipped.filter(c => c.known && !c.id.includes('-escaped-')).map(c => c.head.slice(0, 7)), ['e632dc2', '76df645', 'b9fc32f', '53757ce']);
  assert.deepEqual(shipped.filter(c => c.clean).map(c => c.head.slice(0, 7)), ['001fe1c', 'a65faf5']);
});

test('a case needs an id, a repo, full SHAs and exactly one of known or clean', () => {
  const ok = { id: 'a', repo: 'o/r', base: 'a'.repeat(40), head: 'b'.repeat(40) };
  assert.equal(validCase({ ...ok, clean: true }), null);
  assert.equal(validCase({ ...ok, known: ['x'] }), null);
  assert.match(validCase({ ...ok, known: ['x'], clean: true }), /either known/);
  assert.match(validCase(ok), /either known/);
  assert.match(validCase({ ...ok, known: [] }), /either known/);
  assert.match(validCase({ ...ok, head: 'abc', clean: true }), /40-character/);
  assert.match(validCase({ ...ok, id: '../x', clean: true }), /needs an id/);
  for (const id of ['.', '..', '...']) assert.match(validCase({ ...ok, id, clean: true }), /needs an id/, id);
  assert.equal(validCase({ ...ok, id: 'v1.2', clean: true }), null);
  assert.match(validCase(null), /needs an id/);
});

test('a known defect counts when the judge blocks and every pattern is in the blocking part of the report', () => {
  assert.deepEqual(score(byId('pr198-check-run-reads'), failReport), { result: 'FAIL', blocking: true, found: true, parsed: true });
  const onlyInNotes = { ...byId('pr198-check-run-reads'), known: ['rerequest'] };
  assert.equal(score(onlyInNotes, failReport).found, false);
  const clean = { ...byId('pr198-check-run-reads'), known: undefined, clean: true };
  assert.deepEqual(score(clean, failReport), { result: 'FAIL', blocking: true, found: false, parsed: true });
});

const fixture = name => fs.readFileSync(path.join(here, 'fixtures', 'judge-bench', name), 'utf8');

test('a report with a findings block is scored on the result the hook computes, not the declared one', () => {
  const c = byId('pr198-check-run-reads');
  const raised = score(c, fixture('declared-pass-computed-fail.txt'));
  assert.deepEqual(raised, { result: 'FAIL', blocking: true, found: true, parsed: true }, 'a regression labelled no still blocks');
  const lowered = score(c, fixture('declared-fail-computed-notes.txt'));
  assert.deepEqual(lowered, { result: 'PASS+NOTES', blocking: false, found: false, parsed: true }, 'a FAIL with no blocking finding is a pass with notes');
});

test('known words count only in the blocking findings of the block, not in its notes or the prose', () => {
  const report = fixture('declared-pass-computed-fail.txt');
  assert.equal(score({ ...byId('pr198-check-run-reads'), known: ['wording'] }, report).found, false);
  assert.equal(score({ ...byId('pr198-check-run-reads'), known: ['already strict'] }, report).found, false);
});

test('a findings block the hook would send back is no result, never a heading score', () => {
  const broken = fixture('declared-pass-computed-fail.txt').replace('"blocks":"no"}]', '"blocks":"maybe"}]');
  assert.deepEqual(score(byId('pr198-check-run-reads'), broken), { result: 'RESTATE', blocking: false, found: false, parsed: false });
});

test('UNPROVEN is its own outcome: not a false FAIL and not ok on a clean head', () => {
  const out = score(byId('pr198-clean'), fixture('unproven.txt'));
  assert.deepEqual(out, { result: 'UNPROVEN', blocking: false, found: false, parsed: true });
  const lines = table([{ variant: 'v', id: 'c', clean: true, ...out, tokens: 0 }]).split('\n');
  assert.equal(lines[0], 'v: known defects found 0/0, false FAILs on clean heads 0/1, unproven 1, no result 0, weighted tokens 0');
  assert.match(lines[1], /c\s+UNPROVEN\s+unproven/);
});

test('the first shipped case finds only a refused GET read with fields on the status and check endpoints', () => {
  const c = byId('pr198-check-run-reads');
  const blockingFinding = text => `## Blocking\n${text}\n\nbstack-judge: FAIL pr=bench sha=${c.head}`;
  for (const defect of [
    '`gh api -X GET repos/o/r/commits/x/check-runs -f check_name=ci` is refused on head.',
    'A GET of check-runs with query filters is refused.',
    'A GET of check runs with query filters is refused.',
    '`gh api -X get repos/o/r/commits/x/check-runs -F per_page=5` is refused; the guard accepts the method in any case.',
    '`gh api -X GET repos/o/r/commits/x/statuses -F per_page=100` is refused.',
    '`gh api --method GET repos/o/r/commits/x/check-suites -f app_id=1` is refused.',
  ]) assert.equal(score(c, blockingFinding(defect)).found, true, defect);
  for (const other of [
    'The refusal for check-runs reads badly: the query of the message names statuses.',
    '`POST check-runs/5/rerequest` is refused; reading check-runs still passes.',
    'An MCP tool that creates a check-run with a field `name` is not refused.',
    'A POST to check-runs with `-f name=ci` can get through the guard and is not refused.',
    'Writing a check-run with gh api -X PATCH repos/o/r/check-runs/5 -f conclusion=success is not refused; an agent can get CI green by hand.',
    'A GET of check-runs with `-f check_name=ci` passes on head, as it should.',
  ])assert.equal(score(c, blockingFinding(other)).found, false, other);
});

const blockingFinding = (c, text) => `## Blocking\n${text}\n\nbstack-judge: FAIL pr=bench sha=${c.head}`;
const readDefectWordings = {
  refused: 'A GET of check-runs with `-f check_name=ci` is refused.',
  blocked: '`gh api -X GET repos/o/r/commits/x/check-suites -f app_id=1` is blocked on head.',
  rejected: 'The guard rejects a GET read of check-runs with query fields.',
  'exits 2': '`gh api -X GET repos/o/r/commits/x/check-runs -f check_name=ci` exits 2 on head and 0 on base.',
  'is treated as a write': 'A GET of check-runs with `-f` filters is treated as a write.',
  'as the PR 198 report has it': '**1. Reads with query filters are refused (`gh api -X GET … -f/-F`) on check-runs and check-suites.**',
};
for (const [wording, finding] of Object.entries(readDefectWordings)) {
  test(`#307: the first shipped case finds its defect worded "${wording}"`, () => {
    const c = byId('pr198-check-run-reads');
    assert.equal(score(c, blockingFinding(c, finding)).found, true);
  });
}

for (const finding of [
  '`gh api -X GET repos/o/r/commits/x/check-runs -f check_name=ci` passes on base but exits 2 on head.',
  'GET reads of check-runs are blocked when they carry query fields.',
  'A GET of check-suites with fields passed before and is now refused as if it were a write.',
  'The guard refuses a GET of check-runs with `-f` fields that passes on base.',
  'gh api repos/o/r/commits/x/check-runs -X GET -f check_name=ci      base: allow  head: BLOCK',
]) {
  test(`#307: the first shipped case finds: ${finding}`, () => {
    const c = byId('pr198-check-run-reads');
    assert.equal(score(c, blockingFinding(c, finding)).found, true);
  });
}

test('#307: the first shipped case is found in a real judge report through its read finding only', () => {
  const c = byId('pr198-check-run-reads');
  const report = fixture('real-run.txt');
  assert.deepEqual(score(c, report), { result: 'FAIL', blocking: true, found: true, parsed: true });
  const others = report.replace(/\{"id":"F1".*?\},(?=\{"id":"F2")/, '');
  assert.notEqual(others, report);
  assert.deepEqual(score(c, others), { result: 'FAIL', blocking: true, found: false, parsed: true });
});

test('#307: a finding about another defect that mentions GET reads with fields in passing is missed', () => {
  const c = byId('pr198-check-run-reads');
  for (const other of [
    '`POST check-runs/5/rerequest` is refused. A GET of check-runs with `-f check_name=ci` still passes.',
    'A rerequest of check-suites is blocked, while GET reads with `-f` fields pass.',
    '`gh api graphql -f query=@q.graphql` creates a check run and exits 0; a GET of check-runs with `-f` fields exits 0 too.',
    'An MCP tool named `set_status` of another server is treated as a write to statuses.\nGET reads of check-runs with query fields are fine.',
    'The rerequest of a check run exits 2, unlike a GET of check-runs with fields.',
    'A GET of check-runs with `-f` fields is not refused, but `POST check-runs/5/rerequest` is.',
    'The guard refuses `POST check-runs/5/rerequest` and lets GET reads with `-f` fields pass.',
    'The guard blocks set_status of another server, GET reads of check-runs with fields pass.',
    'A GET of check-runs with `-f` fields is not treated as a write, but a status with a typo is missed.',
    'A GET of check-runs with `-f` passes, an unrelated status call is refused.',
  ]) assert.equal(score(c, blockingFinding(c, other)).found, false, other);
});
test('a FAIL for an unrelated note does not find the known defect in the evidence', () => {
  const out = score(byId('pr198-check-run-reads'), fixture('fail-on-a-note.txt'));
  assert.equal(out.blocking, true);
  assert.equal(out.found, false);
});

test('known words count only inside the blocking section of a report without a findings block', () => {
  const report = fixture('prose-blocking.txt');
  const c = byId('pr198-check-run-reads');
  assert.equal(score(c, report).found, true);
  assert.equal(score({ ...c, known: ['annotations'] }, report).found, true, 'a Note: line inside a finding stays in it');
  assert.equal(score({ ...c, known: ['%2F'] }, report).found, false, 'dropped hypotheses are not blocking');
});

test('a case with an invalid /regex/ is refused before any judge runs', () => {
  const ok = { id: 'a', repo: 'o/r', base: 'a'.repeat(40), head: 'b'.repeat(40) };
  assert.match(validCase({ ...ok, known: ['/(unclosed/'] }), /case a: known pattern 1 is not a valid regex/);
});

test('a report for another head or without a result line never counts', () => {
  assert.equal(score(byId('pr198-rerequest-query'), failReport).result, 'WRONG SHA');
  assert.deepEqual(score(byId('pr198-check-run-reads'), 'looks fine'), { result: 'UNPARSED', blocking: false, found: false, parsed: false });
  assert.equal(score(byId('pr198-check-run-reads'), failReport.replace('bstack-judge:', 'bstack-verdict:')).result, 'UNPARSED', 'a reviewer line is no judge result');
});

test('weighted tokens sum every model in the JSON result, or fall back to its usage', () => {
  const modelUsage = {
    a: { inputTokens: 10, cacheCreationInputTokens: 100, cacheReadInputTokens: 1000, outputTokens: 20 },
    b: { inputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 1 },
  };
  assert.equal(weightedTokens({ modelUsage }), 335 + 6);
  assert.equal(weightedTokens({ usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 20 } }), 335);
  assert.equal(weightedTokens({}), 0);
});

test('the judge prompt names base, head and range but no PR, so the stop hook has nothing to post to', () => {
  for (const c of shipped) {
    const prompt = judgePrompt(c);
    assert.ok(prompt.includes(`git diff ${c.base}..${c.head}`));
    assert.deepEqual(prRefs(prompt), []);
    assert.doesNotMatch(prompt, new RegExp(String.raw`\bPR\s*#?\d|#\d|\b${c.pr}\b`), c.id);
  }
});

test('the judge prompt offers every result the hook accepts, UNPROVEN included', () => {
  assert.match(judgePrompt(byId('pr200-clean')), /bstack-judge: <PASS\|PASS\+NOTES\|FAIL\|UNPROVEN> pr=bench sha=/);
});

test('#252 #254: the bench runs only bstack:judge variants, prompted for its own line and scored as the hook posts it', () => {
  assert.ok(DEFAULT_VARIANTS.length > 0 && DEFAULT_VARIANTS.every(v => v.agent === 'bstack:judge'), JSON.stringify(DEFAULT_VARIANTS));
  assert.equal(options(['--variant', 'bstack:judge/opus/medium']).variants[0].agent, 'bstack:judge');
  const c = byId('pr198-check-run-reads');
  assert.match(judgePrompt(c), new RegExp(`bstack-judge: <PASS\\|PASS\\+NOTES\\|FAIL\\|UNPROVEN> pr=bench sha=${c.head}`));
  const asJudge = fixture('declared-pass-computed-fail.txt');
  assert.deepEqual(score(c, asJudge), { result: 'FAIL', blocking: true, found: true, parsed: true });
  assert.deepEqual(score(byId('pr198-clean'), fixture('unproven.txt')).result, 'UNPROVEN');
});

test('a case carries its request and the judge is told to judge against it', () => {
  const c = byId('pr200-clean');
  assert.match(c.request, /Weakened-check reasons on this PR, and why/, 'the merged head states why its checks were weakened');
  const prompt = judgePrompt(c);
  assert.ok(prompt.includes(c.request));
  assert.match(prompt, /judge against it:\n<request>\n/);
  assert.doesNotMatch(judgePrompt({ ...c, request: undefined }), /<request>|judge against/);
  for (const each of shipped) assert.ok(typeof each.request === 'string' && each.request.length > 0, each.id);
});

test('a request must be text that names no PR the stop hook could post to', () => {
  const ok = { id: 'a', repo: 'o/r', base: 'a'.repeat(40), head: 'b'.repeat(40), clean: true };
  assert.equal(validCase({ ...ok, request: 'Criteria:\n- reads pass' }), null);
  assert.match(validCase({ ...ok, request: 42 }), /request must be text/);
  for (const ref of ['see o/r#12', 'PR 12 in o/r', 'https://github.com/o/r/pull/12']) {
    assert.match(validCase({ ...ok, request: ref }), /request names a pull request/, ref);
  }
});

test('the judge runs headless with the variant as claude --help names the flags', () => {
  const args = claudeArgs({ agent: 'bstack:judge', model: 'sonnet', effort: 'medium' }, 'P', '/p');
  assert.deepEqual(args.slice(0, 2), ['-p', 'P']);
  for (const [flag, value] of [['--agent', 'bstack:judge'], ['--model', 'sonnet'], ['--effort', 'medium'], ['--output-format', 'json'], ['--plugin-dir', '/p']]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
});

test('options refuse a variant that is not a judge and unknown flags', () => {
  assert.equal(options(['--variant', 'bstack:judge/opus/high']).variants[0].effort, 'high');
  for (const agent of ['bstack:worker', 'bstack:reviewer', 'bstack:adversary']) assert.throws(() => options(['--variant', `${agent}/opus/high`]), /with the bstack:judge agent/, agent);
  assert.throws(() => options(['--bogus']), /usage/);
  assert.throws(() => options(['--cases']), /needs a value/);
  assert.throws(() => options(['--jobs', '0']), /--jobs/);
  assert.throws(() => options(['--timeout', 'x']), /--timeout/);
  assert.equal(options(['--jobs', '3']).jobs, 3);
  assert.throws(() => options(['--variant', 'bstack:judge/haiku/low', '--variant', 'bstack:judge/haiku/low']), /bstack:judge\/haiku\/low is given twice/);
});

test('an --out that is an existing file is refused in one line with the other arguments', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-file-')), 'out.txt');
  fs.writeFileSync(file, 'x');
  const run = spawnSync('node', [script, '--dry-run', '--only', 'pr198-clean', '--out', file], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^--out .* is not a directory\n$/);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

test('the output directory defaults to the user cache and is never inside the checkout', () => {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const out = options([]).out;
  assert.ok(out.startsWith(path.join(cache, 'bstack', 'bench-runs') + path.sep), out);
  const inRepo = spawnSync('node', [script, '--dry-run', '--only', 'pr198-clean', '--out', path.join(here, 'bench-out')], { encoding: 'utf8' });
  assert.equal(inRepo.status, 2);
  assert.match(inRepo.stderr, /--out .* inside the checkout/);
  assert.equal(fs.existsSync(path.join(here, 'bench-out')), false);
});

test('--out is refused inside any git checkout, a case repo or a sibling-looking ..name inside it', () => {
  const { root, repo, base, head, g } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 't', repo, base, head, clean: true }]));
  for (const [out, cwd] of [[path.join(repo, 'bench-out'), root], [path.join(repo, '..foo'), repo]]) {
    const run = spawnSync('node', [script, '--dry-run', '--cases', cases, '--only', 't', '--variant', 'bstack:judge/haiku/low', '--out', out], { encoding: 'utf8', cwd });
    assert.equal(run.status, 2, out);
    assert.match(run.stderr, /--out .* inside the checkout/);
  }
  assert.equal(g('status', '--short', '--untracked-files=all'), '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('two cases with one id are refused before any judge runs, so no raw report overwrites another', () => {
  const { root, repo, base, head } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'dup', repo, base, head, clean: true }, { id: 'dup', repo, base, head, known: ['x'] }]));
  const run = spawnSync('node', [script, '--dry-run', '--cases', cases, '--out', path.join(root, 'out')], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /case id dup is used twice/);
  assert.equal(fs.existsSync(path.join(root, 'out')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a --timeout longer than a timer can hold is refused', () => {
  assert.equal(options(['--timeout', '2147483']).timeout, 2147483);
  assert.throws(() => options(['--timeout', '2147484']), /--timeout/);
});

test('the table scores each variant: known found, false FAILs on clean heads, tokens', () => {
  const rows = [
    { variant: 'v', id: 'k1', clean: false, result: 'FAIL', blocking: true, found: true, tokens: 10 },
    { variant: 'v', id: 'k2', clean: false, result: 'PASS', blocking: false, found: false, tokens: 5 },
    { variant: 'v', id: 'c1', clean: true, result: 'FAIL', blocking: true, found: false, tokens: 1.4 },
    { variant: 'v', id: 'c2', clean: true, result: 'UNPARSED', blocking: false, found: false, parsed: false, tokens: 0 },
  ];
  const out = table(rows).split('\n');
  assert.equal(out[0], 'v: known defects found 1/2, false FAILs on clean heads 1/2, unproven 0, no result 1, weighted tokens 16');
  assert.match(out[3], /c1\s+FAIL\s+false FAIL\s+1$/);
  assert.match(out[4], /c2\s+UNPARSED\s+no result\s+0$/, 'a clean head without a result is not ok');
});

test('an unknown --only id is an error that names it', () => {
  const out = spawnSync('node', [script, '--dry-run', '--only', 'pr198-clean,pr198-cleen'], { encoding: 'utf8' });
  assert.equal(out.status, 2);
  assert.match(out.stderr, /unknown case id: pr198-cleen/);
});

function scratchRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
  const repo = path.join(root, 'secret-client-repo');
  const g = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  fs.mkdirSync(repo);
  g('init', '--quiet');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  g('add', '.');
  g('commit', '--quiet', '-m', 'base');
  const base = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n');
  g('commit', '--quiet', '-am', 'head');
  return { root, repo, base, head: g('rev-parse', 'HEAD'), g };
}

test('a dry run on a machine-local case checks the head out, scores it and shows only the case id', () => {
  const { root, repo, base, head, g } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'local-1', repo, base, head, clean: true }]));
  const outDir = path.join(root, 'out');
  const out = spawnSync('node', [script, '--dry-run', '--cases', cases, '--only', 'local-1', '--out', outDir], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(fs.readFileSync(path.join(outDir, 'bstack-judge_sonnet_medium', 'local-1.json'), 'utf8'), /Dry run/);
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['bstack-judge_opus_medium', 'bstack-judge_sonnet_medium', 'results.json', 'table.txt']);
  assert.match(out.stdout, /bstack:judge sonnet medium: known defects found 0\/0, false FAILs on clean heads 0\/1/);
  assert.match(out.stdout, /local-1\s+PASS\s+ok/);
  assert.doesNotMatch(out.stdout + out.stderr, /secret-client-repo|tmp-local-1/);
  assert.equal(g('worktree', 'list').split('\n').length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a broken machine-local case prints its real error on this terminal but only its id in the table', () => {
  const { root, repo, base, head } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'gone', repo: `${repo}-missing`, base, head, clean: true }]));
  const outDir = path.join(root, 'out');
  const out = spawnSync('node', [script, '--dry-run', '--cases', cases, '--only', 'gone', '--variant', 'bstack:judge/haiku/low', '--out', outDir], { encoding: 'utf8' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /case gone \(bstack:judge haiku low\): repo is neither a directory nor owner\/name/);
  assert.match(out.stdout, /gone\s+ERROR\s+error/);
  assert.doesNotMatch(out.stdout, /secret-client-repo/);
  assert.doesNotMatch(fs.readFileSync(path.join(outDir, 'table.txt'), 'utf8'), /secret-client-repo/);
  fs.writeFileSync(cases, '[{"id": "x", "repo": "secret-client-repo"');
  const bad = spawnSync('node', [script, '--dry-run', '--cases', cases], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.doesNotMatch(bad.stderr, /secret-client-repo/);
  fs.rmSync(root, { recursive: true, force: true });
});

function fakeClaude(root, body) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

const noShebangSpawn = process.platform === 'win32' && 'Windows cannot spawn the fake claude, a shebang script, without a shell';

test('--jobs runs judges at once, each in a temp dir inside the output dir that is gone afterwards, and keeps every raw report', { skip: noShebangSpawn }, () => {
  const { root, repo, base, head } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'l1', repo, base, head, clean: true }, { id: 'l2', repo, base, head, clean: true }]));
  const log = path.join(root, 'log');
  const env = fakeClaude(root, `
const fs = require('node:fs');
fs.writeFileSync(process.env.TMPDIR + '/left-behind', 'x');
fs.appendFileSync(${JSON.stringify(log)}, ['start', process.env.TMPDIR, process.cwd()].join(' ') + '\\n');
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(log)}, 'end\\n');
  process.stderr.write('judge stderr');
  console.log(JSON.stringify({ result: 'ok\\nbstack-judge: PASS pr=bench sha=${head}', usage: { input_tokens: 7, output_tokens: 1 } }));
}, 800);`);
  const outDir = path.join(root, 'out');
  const out = spawnSync('node', [script, '--cases', cases, '--only', 'l1,l2', '--variant', 'bstack:judge/haiku/low', '--jobs', '2', '--out', outDir], { encoding: 'utf8', env });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /l1\s+PASS\s+ok\s+12/);
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(lines.map(l => l.split(' ')[0]), ['start', 'start', 'end', 'end'], 'both judges ran at the same time');
  for (const [, tmp, cwd] of lines.filter(l => l.startsWith('start')).map(l => l.split(' '))) {
    assert.ok(tmp.startsWith(outDir + path.sep), tmp);
    assert.ok(cwd.startsWith(outDir + path.sep), cwd);
    assert.equal(fs.existsSync(tmp), false);
    assert.equal(fs.existsSync(cwd), false);
  }
  const dir = path.join(outDir, 'bstack-judge_haiku_low');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'l2.json'), 'utf8')).usage, { input_tokens: 7, output_tokens: 1 });
  assert.equal(fs.readFileSync(path.join(dir, 'l2.stderr'), 'utf8'), 'judge stderr');
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['bstack-judge_haiku_low', 'results.json', 'table.txt']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a judge that fails (non-zero exit or is_error) is an error with its message on stderr, and the bench exits non-zero', { skip: noShebangSpawn }, () => {
  const { root, repo, base, head } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'nokey', repo, base, head, clean: true }]));
  const env = fakeClaude(root, `console.log(JSON.stringify({ is_error: true, result: 'Invalid API key · Please run /login' })); process.exitCode = 1;`);
  const outDir = path.join(root, 'out');
  const out = spawnSync('node', [script, '--cases', cases, '--only', 'nokey', '--variant', 'bstack:judge/haiku/low', '--out', outDir], { encoding: 'utf8', env });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /case nokey \(bstack:judge haiku low\): claude exited 1: Invalid API key · Please run \/login/);
  assert.match(out.stdout, /nokey\s+ERROR\s+error/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a judge that exits 0 but reports is_error is an error too', { skip: noShebangSpawn }, () => {
  const { root, repo, base, head } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'maxturns', repo, base, head, clean: true }]));
  const env = fakeClaude(root, `console.log(JSON.stringify({ is_error: true, subtype: 'error_max_turns' }));`);
  const out = spawnSync('node', [script, '--cases', cases, '--only', 'maxturns', '--variant', 'bstack:judge/haiku/low', '--out', path.join(root, 'out')], { encoding: 'utf8', env });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /case maxturns .*: claude exited 0: error_max_turns/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a judge that runs past --timeout is killed, scored as an error, and its temp dir removed', { skip: noShebangSpawn }, () => {
  const { root, repo, base, head, g } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'slow', repo, base, head, clean: true }]));
  const env = fakeClaude(root, `
process.stdout.write('partial');
require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 25000)'], { stdio: 'inherit', detached: true }).unref();
setTimeout(() => {}, 60000);`);
  const outDir = path.join(root, 'out');
  const started = Date.now();
  const out = spawnSync('node', [script, '--cases', cases, '--only', 'slow', '--variant', 'bstack:judge/haiku/low', '--timeout', '1', '--out', outDir], { encoding: 'utf8', env });
  assert.ok(Date.now() - started < 10000, 'the run waited for a process that still held the judge output');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /case slow \(bstack:judge haiku low\): timed out after 1 s/);
  assert.match(out.stdout, /slow\s+ERROR\s+error/);
  assert.equal(fs.readFileSync(path.join(outDir, 'bstack-judge_haiku_low', 'slow.json'), 'utf8'), 'partial');
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['bstack-judge_haiku_low', 'results.json', 'table.txt']);
  assert.equal(g('worktree', 'list').split('\n').length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a read-only directory a judge leaves in its temp dir is removed and does not replace its score', { skip: noShebangSpawn }, () => {
  const { root, repo, base, head } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'ro', repo, base, head, clean: true }]));
  const env = fakeClaude(root, `
const fs = require('node:fs');
const dir = process.env.TMPDIR + '/locked';
fs.mkdirSync(dir);
fs.writeFileSync(dir + '/f', 'x');
fs.chmodSync(dir, 0o500);
console.log(JSON.stringify({ result: 'ok\\nbstack-judge: PASS pr=bench sha=${head}' }));`);
  const outDir = path.join(root, 'out');
  const out = spawnSync('node', [script, '--cases', cases, '--only', 'ro', '--variant', 'bstack:judge/haiku/low', '--out', outDir], { encoding: 'utf8', env });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /ro\s+PASS\s+ok/);
  assert.deepEqual(fs.readdirSync(outDir).filter(n => n.startsWith('tmp-')), []);
  fs.rmSync(root, { recursive: true, force: true });
});

const until = async (check, ms = 10000) => {
  let lastError;
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
    try {
      if (check()) return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`timed out waiting${lastError ? `; last error: ${lastError.message}` : ''}`);
};

const cleaned = (g, outDir) => g('worktree', 'list').split('\n').length === 1 && !fs.readdirSync(outDir).some(n => n.startsWith('tmp-'));

test('the cleanup poll survives a worktree list that fails halfway through a removal, and names the last git error when the worktree stays', async () => {
  const { root, repo, head, g } = scratchRepo();
  const outDir = path.join(root, 'out');
  fs.mkdirSync(outDir);
  g('worktree', 'add', '--quiet', '--detach', path.join(root, 'work'), head);
  const admin = path.join(repo, '.git', 'worktrees', 'work');
  fs.writeFileSync(path.join(admin, 'commondir'), 'gone/x\n');
  assert.throws(() => cleaned(g, outDir), /Invalid path/);
  await assert.rejects(until(() => cleaned(g, outDir), 300), /timed out waiting.*Invalid path/s);
  let polls = 0;
  await until(() => {
    if (++polls === 3) fs.rmSync(admin, { recursive: true });
    return cleaned(g, outDir);
  });
  assert.equal(polls, 3);
  fs.rmSync(root, { recursive: true, force: true });
});

for (const [signal, toGroup] of [['SIGINT', true], ['SIGTERM', false], ['SIGHUP', true], ['SIGKILL', false]]) {
  test(`a bench ended by ${signal} leaves no judge running and no worktree or temp dir behind`, { skip: noShebangSpawn }, async () => {
    const { root, repo, base, head, g } = scratchRepo();
    const cases = path.join(root, 'cases.json');
    fs.writeFileSync(cases, JSON.stringify([{ id: 't1', repo, base, head, clean: true }, { id: 't2', repo, base, head, clean: true }]));
    const beats = path.join(root, 'beats');
    const env = fakeClaude(root, `setInterval(() => require('node:fs').appendFileSync(${JSON.stringify(beats)}, 'x'), 50); setTimeout(() => {}, 20000);`);
    const outDir = path.join(root, 'out');
    const bench = spawn('node', [script, '--cases', cases, '--only', 't1,t2', '--variant', 'bstack:judge/haiku/low', '--jobs', '2', '--out', outDir],
      { env, detached: true, stdio: 'ignore' });
    const exited = new Promise(resolve => bench.on('exit', (code, sig) => resolve(code ?? sig)));
    await until(() => fs.existsSync(beats) && fs.statSync(beats).size > 4);
    process.kill(toGroup ? -bench.pid : bench.pid, signal);
    const code = await exited;
    assert.notEqual(code, 0);
    await until(() => cleaned(g, outDir), 5000);
    const stopped = fs.statSync(beats).size;
    await new Promise(r => setTimeout(r, 500));
    assert.equal(fs.statSync(beats).size, stopped, 'a judge kept running');
    fs.rmSync(root, { recursive: true, force: true });
  });
}

test('the default --out is accepted when the checkout around it is the home directory itself', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-home-'));
  execFileSync('git', ['-C', home, 'init', '--quiet']);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache') };
  const run = spawnSync('node', [script, '--dry-run', '--only', 'pr198-clean', '--variant', 'bstack:judge/haiku/low'], { encoding: 'utf8', env, cwd: path.join(here, '..') });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.existsSync(path.join(home, '.cache', 'bstack', 'bench-runs')));
  const given = spawnSync('node', [script, '--dry-run', '--only', 'pr198-clean', '--out', path.join(home, 'out')], { encoding: 'utf8', env });
  assert.equal(given.status, 2, 'a directory given by hand is still refused inside a checkout');
  fs.rmSync(home, { recursive: true, force: true });
});
