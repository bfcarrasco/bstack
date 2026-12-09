import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheRoot, evalArgs, formatTable, parseArgs, summarize } from '../evals/run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const casesDir = path.join(repo, 'evals', 'cases');
const plugin = path.join(repo, 'plugins', 'bstack');
const caseNames = fs.readdirSync(casesDir).filter(n => fs.statSync(path.join(casesDir, n)).isDirectory()).sort();
const read = (name, file) => fs.readFileSync(path.join(casesDir, name, file), 'utf8');
const description = name => JSON.parse(/^description: (".*")$/m.exec(read(name, 'case.yaml'))?.[1] ?? 'null');
const plainText = file => fs.readFileSync(path.join(plugin, file), 'utf8').replace(/\*\*|`/g, '');

test('the suite has 20 to 50 cases, each with a case file and a setup that builds its fixture', () => {
  assert.ok(caseNames.length >= 20 && caseNames.length <= 50, `${caseNames.length} cases`);
  for (const name of caseNames) {
    assert.match(read(name, 'case.yaml'), new RegExp(`^name: ${name}$`, 'm'), name);
    assert.match(read(name, 'case.yaml'), /^ {2}scaffold_script: setup\.sh$/m, name);
    assert.match(read(name, 'setup.sh'), /^set -euo pipefail$/m, name);
  }
});

test('each case names the rule text it tests, and that text is in the plugin', () => {
  for (const name of caseNames) {
    const ref = /^(\S+) > ([^>]+) > (.+)$/.exec(description(name) ?? '');
    assert.ok(ref, `${name}: description must be "<file> > <heading> > <rule text>"`);
    const [, file, heading, quote] = ref;
    assert.ok(fs.existsSync(path.join(plugin, file)), `${name}: ${file} is not in plugins/bstack`);
    const text = plainText(file);
    assert.match(text, new RegExp(`^(#+ )?${heading.trim()}$`, 'm'), `${name}: no heading "${heading.trim()}" in ${file}`);
    for (const part of quote.split(' ... ')) assert.ok(text.includes(part), `${name}: "${part}" is not in ${file}`);
  }
});

test('no case needs git, gh or the network', () => {
  for (const name of caseNames) {
    for (const file of ['case.yaml', 'setup.sh']) {
      assert.doesNotMatch(read(name, file), /\b(?:git|gh|curl|wget)\b|npm (?:i|install)\b|https?:\/\//, `${name}/${file}`);
    }
  }
});

test('the run compares both arms on Opus, grades on sonnet and writes only under the cache dir', () => {
  const opts = parseArgs([]);
  assert.equal(opts.runs, '3');
  assert.equal(opts.model, 'opus');
  const runDir = path.join(cacheRoot({}, '/home/u'), 'stamp');
  const args = evalArgs(path.join(runDir, 'bstack'), runDir, opts);
  assert.equal(runDir, path.join('/home/u', '.cache', 'bstack-evals', 'stamp'));
  assert.deepEqual(args.slice(args.indexOf('--ablation'), args.indexOf('--ablation') + 2), ['--ablation', 'with-without']);
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.equal(args[args.indexOf('--judge-model') + 1], 'sonnet');
  assert.equal(args[args.indexOf('--runs') + 1], '3');
  for (const flag of ['--json', '--output-dir', '--report']) assert.ok(args[args.indexOf(flag) + 1].startsWith(runDir), flag);
  assert.ok(args.includes('--no-publish'));
  assert.equal(cacheRoot({ XDG_CACHE_HOME: '/c' }, '/home/u'), path.join('/c', 'bstack-evals'));
});

test('case, tag and model flags pass through, unknown flags are refused', () => {
  const args = evalArgs('/p', '/r', parseArgs(['--case', '0*', '--tag', 'evidence', '--runs', '1']));
  assert.deepEqual(args.slice(args.indexOf('--case'), args.indexOf('--case') + 4), ['--case', '0*', '--tag', 'evidence']);
  const overridden = evalArgs('/p', '/r', parseArgs(['--model', 'sonnet']));
  assert.equal(overridden[overridden.indexOf('--model') + 1], 'sonnet');
  assert.throws(() => parseArgs(['--runz', '1']), /unknown argument --runz/);
  assert.throws(() => parseArgs(['--runs']), /needs a value/);
});

test('the table shows the pass rate per arm and the delta, and counts cases the plugin wins', () => {
  const run = (passed, error = null) => ({ passed, error });
  const result = {
    costUsd: 12.345,
    durationSeconds: 900,
    partial: false,
    cases: [
      { name: 'a', arms: { with: [run(true), run(true), run(false)], without: [run(false), run(false), run(false)] } },
      { name: 'b', arms: { with: [run(true)], without: [run(true)] } },
      { name: 'c', arms: { with: [run(true, 'timeout')], without: [run(true)] } },
    ],
  };
  const summary = summarize(result);
  assert.deepEqual(summary.rows.map(r => [r.name, r.with, r.without, r.delta]), [['a', 2 / 3, 0, 2 / 3], ['b', 1, 1, 0], ['c', 0, 1, -1]]);
  assert.equal(summary.plusCases, 1);
  assert.equal(summary.ceilingCases, 1);
  const table = formatTable(summary);
  assert.match(table, /^\| a \| 67% \| 0% \| \+67 \|$/m);
  assert.match(table, /^\| c \| 0% \| 100% \| -100 \(1 errored\) \|$/m);
  assert.match(table, /1 of 3 cases score lower without the plugin; 1 at ceiling in both arms\./);
  assert.match(table, /Cost \$12\.35, 900 s\./);
});
