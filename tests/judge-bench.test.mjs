import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHIPPED_CASES, claudeArgs, judgePrompt, options, readCases, score, table, validCase, weightedTokens } from '../plugins/bstack/scripts/judge-bench.mjs';
import { prRefs } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'judge-bench.mjs');
const failReport = fs.readFileSync(path.join(here, 'fixtures', 'judge-bench', 'fail-report.txt'), 'utf8');
const shipped = readCases(SHIPPED_CASES, { local: false });
const byId = id => shipped.find(c => c.id === id);

test('the shipped cases are four known-bad heads of PR 198 and 200 and their two merged heads as clean controls', () => {
  assert.deepEqual(shipped.filter(c => c.known).map(c => c.head.slice(0, 7)), ['e632dc2', '76df645', 'b9fc32f', '53757ce']);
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
  assert.match(validCase(null), /needs an id/);
});

test('a known defect counts when the judge blocks and every pattern is in the blocking part of the report', () => {
  assert.deepEqual(score('verdict', byId('pr198-check-run-reads'), failReport), { result: 'FAIL', blocking: true, found: true, parsed: true });
  const onlyInNotes = { ...byId('pr198-check-run-reads'), known: ['rerequest'] };
  assert.equal(score('verdict', onlyInNotes, failReport).found, false);
  const clean = { ...byId('pr198-check-run-reads'), known: undefined, clean: true };
  assert.deepEqual(score('verdict', clean, failReport), { result: 'FAIL', blocking: true, found: false, parsed: true });
});

const fixture = name => fs.readFileSync(path.join(here, 'fixtures', 'judge-bench', name), 'utf8');

test('a FAIL for an unrelated note does not find the known defect in the evidence', () => {
  const out = score('verdict', byId('pr198-check-run-reads'), fixture('reviewer-fail-on-a-note.txt'));
  assert.equal(out.blocking, true);
  assert.equal(out.found, false);
});

test('known words count only inside the blocking section of an adversary report', () => {
  const report = fixture('adversary-blocking.txt');
  const c = byId('pr198-check-run-reads');
  assert.equal(score('interrogate', c, report).found, true);
  assert.equal(score('interrogate', { ...c, known: ['annotations'] }, report).found, true, 'a Note: line inside a finding stays in it');
  assert.equal(score('interrogate', { ...c, known: ['%2F'] }, report).found, false, 'dropped hypotheses are not blocking');
});

test('a case with an invalid /regex/ is refused before any judge runs', () => {
  const ok = { id: 'a', repo: 'o/r', base: 'a'.repeat(40), head: 'b'.repeat(40) };
  assert.match(validCase({ ...ok, known: ['/(unclosed/'] }), /case a: known pattern 1 is not a valid regex/);
});

test('a report for another head or without a result line never counts', () => {
  assert.equal(score('verdict', byId('pr198-rerequest-query'), failReport).result, 'WRONG SHA');
  assert.deepEqual(score('verdict', byId('pr198-check-run-reads'), 'looks fine'), { result: 'UNPARSED', blocking: false, found: false, parsed: false });
  assert.equal(score('interrogate', byId('pr198-check-run-reads'), failReport).result, 'UNPARSED');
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
  const c = byId('pr200-clean');
  for (const kind of ['verdict', 'interrogate']) {
    const prompt = judgePrompt(kind, c);
    assert.ok(prompt.includes(`git diff ${c.base}..${c.head}`));
    assert.deepEqual(prRefs(prompt), []);
    assert.doesNotMatch(prompt, /\bPR\s*#?\d|#\d|\b200\b/);
  }
});

test('the judge runs headless with the variant as claude --help names the flags', () => {
  const args = claudeArgs({ agent: 'bstack:reviewer', model: 'sonnet', effort: 'medium' }, 'P', '/p');
  assert.deepEqual(args.slice(0, 2), ['-p', 'P']);
  for (const [flag, value] of [['--agent', 'bstack:reviewer'], ['--model', 'sonnet'], ['--effort', 'medium'], ['--output-format', 'json'], ['--plugin-dir', '/p']]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
});

test('options refuse a variant that is not a judge and unknown flags', () => {
  assert.equal(options(['--variant', 'bstack:adversary/opus/high']).variants[0].effort, 'high');
  assert.throws(() => options(['--variant', 'bstack:worker/opus/high']), /reviewer or adversary/);
  assert.throws(() => options(['--bogus']), /usage/);
  assert.throws(() => options(['--cases']), /needs a value/);
});

test('the table scores each variant: known found, false FAILs on clean heads, tokens', () => {
  const rows = [
    { variant: 'v', id: 'k1', clean: false, result: 'FAIL', blocking: true, found: true, tokens: 10 },
    { variant: 'v', id: 'k2', clean: false, result: 'PASS', blocking: false, found: false, tokens: 5 },
    { variant: 'v', id: 'c1', clean: true, result: 'FAIL', blocking: true, found: false, tokens: 1.4 },
    { variant: 'v', id: 'c2', clean: true, result: 'UNPARSED', blocking: false, found: false, parsed: false, tokens: 0 },
  ];
  const out = table(rows).split('\n');
  assert.equal(out[0], 'v: known defects found 1/2, false FAILs on clean heads 1/2, no result 1, weighted tokens 16');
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
  const out = spawnSync('node', [script, '--dry-run', '--cases', cases, '--only', 'local-1'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /bstack:reviewer sonnet medium: known defects found 0\/0, false FAILs on clean heads 0\/1/);
  assert.match(out.stdout, /local-1\s+PASS\s+ok/);
  assert.match(out.stdout, /local-1\s+blocking=0\s+ok/);
  assert.doesNotMatch(out.stdout + out.stderr, /secret-client-repo|bench-/);
  assert.equal(g('worktree', 'list').split('\n').length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a broken machine-local case fails without printing its repo', () => {
  const { root, repo, base, head } = scratchRepo();
  const cases = path.join(root, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify([{ id: 'gone', repo: `${repo}-missing`, base, head, clean: true }]));
  const out = spawnSync('node', [script, '--dry-run', '--cases', cases, '--only', 'gone', '--variant', 'bstack:reviewer/haiku/low'], { encoding: 'utf8' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /case gone \(bstack:reviewer haiku low\): failed/);
  assert.doesNotMatch(out.stdout + out.stderr, /secret-client-repo/);
  fs.writeFileSync(cases, '[{"id": "x", "repo": "secret-client-repo"');
  const bad = spawnSync('node', [script, '--dry-run', '--cases', cases], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.doesNotMatch(bad.stderr, /secret-client-repo/);
  fs.rmSync(root, { recursive: true, force: true });
});
