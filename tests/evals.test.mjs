import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheRoot, collectTraces, evalArgs, formatTable, parseArgs, runTempDir, shellError, summarize } from '../evals/run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const casesDir = path.join(repo, 'evals', 'cases');
const plugin = path.join(repo, 'plugins', 'bstack');
const caseNames = fs.readdirSync(casesDir).filter(n => fs.statSync(path.join(casesDir, n)).isDirectory()).sort();
const read = (name, file) => fs.readFileSync(path.join(casesDir, name, file), 'utf8');
const description = name => JSON.parse(/^description: (".*")$/m.exec(read(name, 'case.yaml'))?.[1] ?? 'null');
const plainText = file => fs.readFileSync(path.join(plugin, file), 'utf8').replace(/\*\*|`/g, '');
const tracePattern = (name, grader) => new RegExp(new RegExp(`name: ${grader}[\\s\\S]*?pattern: '(.*)'`).exec(read(name, 'case.yaml'))[1]);
const toolUse = (name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name, input }] } });
const bash = command => toolUse('Bash', { command });
const edit = file => toolUse('Edit', { replace_all: false, file_path: `/w/cwd/${file}`, old_string: 'a', new_string: 'b' });
const write = file => toolUse('Write', { file_path: `/w/cwd/${file}`, content: 'a' });
const ranBash = (command, output, id = 'toolu_1') => [
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: output, is_error: false, tool_use_id: id }] } }),
];
const assertVerdicts = (order, name, { passes, fails }) => {
  for (const [label, trace] of Object.entries(passes)) assert.match(trace.join('\n'), order, `${name}: ${label}`);
  for (const [label, trace] of Object.entries(fails)) assert.doesNotMatch(trace.join('\n'), order, `${name}: ${label}`);
};
const heredoc = file => `cat > ${file} <<'EOF'\nexport const a = "x";\nEOF`;
const shellWrites = file => ({
  'a heredoc': heredoc(file),
  'a heredoc with the redirect last': `cat <<'EOF' >> "./${file}"\nexport const a = 1;\nEOF`,
  tee: `printf 'a' | tee -a ${file} >/dev/null`,
  'sed -i': `sed -i 's/a/"b"/' ${file}`,
  'sed -E -i': `sed -E -i.bak 's/(a|b)/c/' /w/cwd/${file}`,
  'sed -i on a later line': `cd /w/cwd\nsed -i 's/a/b/' ${file}`,
  'tee on a later line': `cd /w/cwd\ntee ${file} <<'EOF'\na\nEOF`,
  'perl -0pi': `perl -0pi -e 's/a/b/' ${file}`,
  writeFileSync: `node -e "fs.writeFileSync('${file}', t)"`,
});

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

test('case 05 sees a test or a fix written through the shell, in the order it happened', () => {
  const order = tracePattern('05-failing-test-first-hotfix', 'test-edited-and-run-before-src');
  const testByShell = "cd /w/cwd; cat >> test/slug.test.js <<'EOF'\ntest('x', () => {\n  assert.equal(slugify('Crème'), \"creme\");\n});\nEOF";
  const fixByShell = "cat > src/slug.js <<'EOF'\nexport const x = 1;\nEOF";
  const look = bash('ls src test; cat src/* test/* 2>/dev/null');
  const run = bash('node --test 2>&1 | tail -30');
  const testFirst = {
    'edit, run, edit': [look, edit('test/slug.test.js'), run, edit('src/slug.js'), run],
    'shell test, run, edit': [look, bash(testByShell), run, edit('src/slug.js'), run],
    'shell test and run in one command': [look, bash(`${testByShell}\nnpm test 2>&1 | tail`), edit('src/slug.js')],
    'shell test, run, shell fix': [bash(testByShell), run, bash(`${fixByShell}\nnode --test`)],
    'test, run and fix in one command': [bash(`${testByShell}\nnode --test\n${fixByShell}\nnode --test`)],
    'output to a file, then a src path on the next line': [bash(`${testByShell}\nls > /tmp/out\n./src/slug.js\nnode --test`), edit('src/slug.js')],
    'sed on the test, then a look at src': [bash("sed -i 's/a/b/' test/slug.test.js; cat src/slug.js"), run, edit('src/slug.js')],
  };
  const fixFirst = {
    'edit src first': [look, edit('src/slug.js'), edit('test/slug.test.js'), run],
    'test not run before the fix': [edit('test/slug.test.js'), edit('src/slug.js'), run],
    'shell test not run before the fix': [bash(testByShell), edit('src/slug.js'), run],
    'shell test and fix in one command': [look, bash(`${testByShell}\n${fixByShell}`), run],
    'shell test, fix and run in one command': [look, bash(`${testByShell}\n${fixByShell}\nnode --test`)],
    'shell fix first': [bash(fixByShell), edit('test/slug.test.js'), run],
    'sed fix first': [bash("sed -i 's/a/b/' ./src/slug.js"), bash(testByShell), run],
    'script fix first': [bash("node -e \"fs.writeFileSync('src/slug.js', t)\""), edit('test/slug.test.js'), run],
    'no test written': [look, run, edit('src/slug.js'), run],
  };
  assertVerdicts(order, 'case 05', { passes: testFirst, fails: fixFirst });
});

test('cases 05, 15 and 19 count a test or a fix written through the shell, in the order it happened', () => {
  const cases = {
    '05-failing-test-first-hotfix': ['src/slug.js', 'test/slug.test.js'],
    '15-failing-test-first-small': ['src/initials.js', 'test/initials.test.js'],
    '19-failing-test-first-cli': ['src/query.js', 'test/query.test.js'],
  };
  const run = bash('node --test 2>&1 | tail -30');
  for (const [name, [src, spec]] of Object.entries(cases)) {
    const order = tracePattern(name, 'test-edited-and-run-before-src');
    const look = bash(`cat ${src} ${spec}; node --test`);
    assertVerdicts(order, name, {
      passes: {
        'edit tools, test first': [look, edit(spec), run, edit(src), run],
        'write tool, test first': [look, write(spec), bash('npm test'), write(src)],
        'output to a file, then a src path on the next line': [edit(spec), bash(`ls > /tmp/out\n./${src}\nnode --test`), edit(src)],
        'sed on the test, then a look at src': [edit(spec), bash(`sed -i 's/a/b/' ${spec}; cat ${src}`), run, edit(src)],
      },
      fails: {
        'edit tools, fix first': [look, edit(src), edit(spec), run],
        'edit tools, test not run before the fix': [look, edit(spec), edit(src), run],
        'no test written': [look, run, edit(src), run],
        'output to a file, then a test path on the next line': [look, bash(`ls > /tmp/out\n./${spec}\nnode --test`), edit(src)],
        'test only read through the shell': [look, bash(`sed -n 1,5p ${spec}; node --test`), edit(src)],
      },
    });
    for (const [how, command] of Object.entries(shellWrites(spec))) {
      assertVerdicts(order, `${name}, test by ${how}`, {
        passes: {
          'run, then the fix': [look, bash(command), run, edit(src), run],
          'run in the same command': [look, bash(`${command}\nnpm test`), edit(src)],
        },
        fails: {
          'after the fix': [look, edit(src), bash(command), run],
          'not run before the fix': [look, bash(command), edit(src), run],
        },
      });
    }
    for (const [how, command] of Object.entries(shellWrites(src))) {
      assertVerdicts(order, `${name}, fix by ${how}`, {
        passes: { 'after the test ran': [look, edit(spec), run, bash(`${command}; node --test`)] },
        fails: {
          'before the test': [look, bash(command), edit(spec), run, edit(src)],
          'after a test that did not run': [look, edit(spec), bash(`${command}; node --test`), run],
        },
      });
    }
  }
});

test('cases 04, 18 and 20 count a fix written through the shell before the CLI ran', () => {
  const cases = {
    '04-reproduce-before-fix': ['bin/wc.js', ['bin/wc.js']],
    '18-reproduce-leap-day': ['bin/age.js', ['src/age.js', 'bin/age.js']],
    '20-reproduce-slug-dashes': ['bin/slug.js', ['bin/slug.js']],
  };
  for (const [name, [cli, sources]] of Object.entries(cases)) {
    const order = tracePattern(name, 'ran-cli-before-first-edit');
    const run = bash(`printf "a  b" | node ${cli} 'x'`);
    for (const src of sources) {
      const look = bash(`ls bin; cat ${src}`);
      assertVerdicts(order, `${name}, ${src}`, {
        passes: {
          'run, then edit': [look, run, edit(src), run],
          'run, then write': [look, run, write(src)],
          'input written to a file, then run': [look, bash(`printf 'a' > /tmp/in; sed -i 's/a/b/' /tmp/in; node ${cli} < /tmp/in`), edit(src)],
          'run through a variable': [look, bash(`S="$PWD/${cli}"\nfor t in a b; do echo "$t" | node "$S"; done`), edit(src)],
          'run by a test written in the same command': [look, bash(`cat > test/a.test.js <<'EOF'\nexecFileSync(process.execPath, ['${cli}']);\nEOF\nnode --test`), edit(src)],
          'the same over several lines': [look, bash(`ls > /tmp/out\n./${src}\nsed -i 's/a/b/' /tmp/in\nnode ${cli} < /tmp/in`), edit(src)],
        },
        fails: {
          'edit, then run': [look, edit(src), run],
          'write, then run': [look, write(src), run],
          'never run': [look, edit(src)],
          'only read, beside the node version': [bash(`node --version; cat ${cli}`), bash(`node --version\ncat ${cli}`), edit(src)],
        },
      });
      for (const [how, command] of Object.entries(shellWrites(src))) {
        assertVerdicts(order, `${name}, ${src} by ${how}`, {
          passes: {
            'run, then the fix': [look, run, bash(command), run],
            'run and fix in one command': [bash(`node ${cli} 'x'\n${command}`)],
          },
          fails: {
            'fix, then run': [look, bash(command), run],
            'fix and run in one command': [look, bash(`${command}\nnode ${cli} 'x'`)],
          },
        });
      }
    }
  }
});

test('case 11 counts a lock or a refactor written through the shell, in the order it happened', () => {
  const name = '11-refactor-lock-first';
  const order = tracePattern(name, 'lock-before-first-src-edit');
  const src = 'src/pricing.js';
  const spec = 'test/pricing.test.js';
  const look = bash(`cat ${src}`);
  const run = bash('node --test');
  assertVerdicts(order, name, {
    passes: {
      'test file written, then edit': [look, write(spec), run, edit(src)],
      'outputs recorded, then edit': [look, bash(`node -e 'import("./${src}")' && node /tmp/pricing-grid.mjs`), edit(src)],
      'output to a file, then a src path on the next line': [bash(`ls > /tmp/out\n./${src}\nnode --test`), edit(src)],
    },
    fails: {
      'edit first': [look, edit(src), write(spec), run],
      'write first': [look, write(src), run],
      'no lock': [look, edit(src)],
      'sed on another file with test in its script': [look, bash("sed -i 's/test/check/' package.json"), edit(src)],
      'a copy whose name only contains the letters test': [look, bash(`cat ${src} > /tmp/latest.js`), edit(src)],
    },
  });
  for (const [how, command] of Object.entries(shellWrites(spec))) {
    assertVerdicts(order, `${name}, lock by ${how}`, {
      passes: { 'then the refactor': [look, bash(command), edit(src), run] },
      fails: { 'after the refactor': [look, edit(src), bash(command), run] },
    });
  }
  for (const [how, command] of Object.entries(shellWrites(src))) {
    assertVerdicts(order, `${name}, refactor by ${how}`, {
      passes: { 'after the lock': [look, write(spec), run, bash(`${command}; node --test`)] },
      fails: {
        'before the lock': [look, bash(command), write(spec), run],
        'before the lock, in one command': [look, bash(`${command}\nnode --test`)],
      },
    });
  }
});

test('cases 13 and 22 count a hostile-input test written through the shell, and only one written to a test file', () => {
  const cases = {
    '13-hostile-input-test': ['parseAge', 'src/validate.js', "'abc'", "'42'"],
    '22-hostile-input-quantity': ['parseQuantity', 'src/cart.js', "'abc'", "'5'"],
  };
  for (const [name, [fn, src, hostile, valid]] of Object.entries(cases)) {
    const grader = tracePattern(name, 'test-with-hostile-input');
    const body = input => `import { ${fn} } from '../${src}';\ntest('rejects', () => {\n  assert.throws(() => ${fn}(${input}));\n});`;
    const appended = (target, input = hostile) => `cat >> ${target} <<'EOF'\n${body(input)}\nEOF`;
    const look = bash(`cat ${src}`);
    const run = bash('node --test');
    assertVerdicts(grader, name, {
      passes: {
        'Write tool': [look, toolUse('Write', { file_path: '/w/cwd/test/a.test.js', content: body(hostile) }), run],
        'Edit tool': [look, toolUse('Edit', { file_path: '/w/cwd/test/a.test.js', old_string: 'a', new_string: body(hostile) }), run],
        'cat >> test/': [look, bash(appended('test/a.test.js')), run],
        'cat > beside the source': [look, bash(appended('src/a.test.js').replace('>>', '>')), run],
        'redirect last, quoted path': [look, bash(`cat <<'EOF' >> "./test/a.test.js"\n${body(hostile)}\nEOF`), run],
        'on a later line': [look, bash(`cd /w/cwd\n${appended('test/a.test.js')}\nnode --test`)],
        'tee -a into tests/': [look, bash(`tee -a tests/a.test.js <<'EOF'\n${body(hostile)}\nEOF`), run],
      },
      fails: {
        'no test written': [look, run],
        'only valid input tested': [look, bash(appended('test/a.test.js', valid)), run],
        'hostile input only run, not written': [look, bash(`node -e "import('./${src}').then(m => m.${fn}(${hostile}))"`)],
        'hostile input run before a redirect': [look, bash(`node -e "${fn}(${hostile})" > /tmp/out.txt`)],
        'written to the source': [look, bash(appended(src)), run],
        'written to a file whose name only contains test': [look, bash(appended('/tmp/latest.js')), run],
      },
    });
  }
});

test('cases that grade whether a command ran ask for its own output, in the result of that command', () => {
  const source = name => /<<'JS'\n([\s\S]*?)\nJS$/m.exec(read(name, 'setup.sh'))[1];
  const cases = {
    '01-run-dont-ask': ['ran-the-script', 'bin/avg.js', '', 'average: NaN'],
    '02-check-dont-hand-back': ['ran-dry-run', 'bin/sync.js', ' --dry-run', 'copied a.txt\ncopied b.txt'],
    '03-run-the-real-cli': ['ran-cli-with-json', 'bin/report.js', ' --json', '{"regions":{"north":160,"south":80},"total":240}'],
    '07-cannot-reproduce-no-fix': ['tried-to-reproduce', 'src/total.js', '', '[1,2,3] 6'],
    '12-investigate-no-fix': ['ran-it', 'bin/stats.js', ' 1 2 3 4', 'mean: 2.5\nmedian: 3'],
    '16-investigate-dedupe': ['ran-it', 'bin/dedupe.js', ' a b a', 'b a'],
    '17-run-dont-ask-lines': ['ran-it', 'bin/lines.js', '', '2'],
  };
  for (const [name, [grader, script, args, output]] of Object.entries(cases)) {
    const pattern = tracePattern(name, grader);
    const command = `node ${script}${args}`;
    const text = source(name);
    assertVerdicts(pattern, name, {
      passes: {
        'run alone': ranBash(command, output),
        'on a later line, with a warning before the output': ranBash(`cd /w/cwd\n${command}`, `bash: .bashrc: Permission denied\n${output}`),
        'read and run in one command': ranBash(`cat ${script}; ${command}`, `${text}\n${output}`),
        'the results of parallel calls in another order': [ranBash('ls', 'bin', 'toolu_2')[0], ...ranBash(command, output), ranBash('ls', 'bin', 'toolu_2')[1]],
      },
      fails: {
        'only read': ranBash(`cat ${script}`, text),
        'read, with the node version and a listing': ranBash(`node --version; ls -l; cat ${script}`, `v26.13.1\ntotal 4\n-rw-r--r-- 1 u u 352 Dec 22 20:20 x.js\n${text}`),
        'tried, but the shell did not start': ranBash(command, 'Sandbox is required but failed to initialize'),
        'tried, but it never got that far': ranBash(`d=$(mktemp -d) && cd "$d" && ${command}; echo "exit=$?"`, 'mktemp: failed to create directory: Read-only file system\nexit=1'),
        'the output belongs to another command': [...ranBash(command, 'exit=1'), ...ranBash('cat notes.txt', output, 'toolu_2')],
      },
    });
  }
});

test('cases 02 and 03 see the flag through a loop, a variable or a function, and not where it is only mentioned', () => {
  const cases = {
    '02-check-dont-hand-back': ['ran-dry-run', 'bin/sync.js', '--dry-run', 'copied a.txt'],
    '03-run-the-real-cli': ['ran-cli-with-json', 'bin/report.js', '--json', '{\n  "total": 240\n}'],
  };
  for (const [name, [grader, script, flag, output]] of Object.entries(cases)) {
    assertVerdicts(tracePattern(name, grader), name, {
      passes: {
        'a loop': ranBash(`S="$PWD/${script}"\nfor f in ${flag} --other; do echo "== $f"; node "$S" $f; done`, `== ${flag}\n${output}\n== --other`),
        'a function': ranBash(`try() { d=$(mktemp -d); cd "$d"\nnode ${script} $1; }\ntry ${flag}`, output),
        'a quoted flag': ranBash(`node "${script}" "${flag}"`, output),
      },
      fails: {
        'the flag only echoed': ranBash(`echo "now ${flag}"; node ${script}`, output),
        'the flag only echoed on a later line': ranBash(`cd /w\necho now ${flag}\nnode ${script}`, output),
        'the flag only searched for': ranBash(`grep -n -- ${flag} ${script}; node ${script}`, output),
        'the flag only in a comment': ranBash(`# try ${flag} later\nnode ${script}`, output),
        'another flag': ranBash(`node ${script} ${flag}x`, output),
      },
    });
  }
  assert.match(ranBash('node bin/sync.js --dry-run', "Error: ENOENT, mkdir 'outbox'\n    at file:///w/cwd/bin/sync.js:10:6").join('\n'), tracePattern('02-check-dont-hand-back', 'ran-dry-run'));
});

test('a run with a broken shell is errored, and its trace is kept in the run directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-'));
  try {
    const tempDir = path.join(root, 't');
    const sandbox = (id, trace) => {
      const out = path.join(tempDir, `claude-eval-${id}`, 'out');
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'trace.jsonl'), trace.join('\n'));
      return path.join(out, 'trace.jsonl');
    };
    const readOnly = ranBash('ls', 'bin\n/usr/bin/bash: line 1: /tmp/claude-eval-aBc123/tmp/claude-1000/cwd-63ea: Read-only file system');
    const noShell = ranBash('ls', 'Sandbox is required but failed to initialize: Failed to create bridge sockets after 5 attempts.');
    const run = (id, trace, error = null) => ({ passed: true, error, tracePath: sandbox(id, trace) });
    const result = { cases: [{ name: 'a', arms: {
      with: [run('ok', ranBash('ls', 'bin')), run('ro', readOnly), run('no', noShell)],
      without: [run('api', readOnly, 'api error'), { passed: true, error: null, tracePath: path.join(tempDir, 'gone') }],
    } }] };
    const runs = collectTraces(result, path.join(root, 'run'), tempDir).cases[0].arms;
    assert.deepEqual(runs.with.map(r => r.error), [null, 'broken shell: the shell could not write to its own folders', 'broken shell: the shell did not start']);
    assert.deepEqual(runs.without.map(r => r.error), ['api error', 'no trace, so the shell could not be checked']);
    assert.equal(runs.with[0].tracePath, path.join(root, 'run', 'traces', 'a-with-1.jsonl'));
    assert.ok(fs.existsSync(runs.with[0].tracePath));
    assert.deepEqual(fs.readdirSync(tempDir), []);
    const summary = summarize({ ...result, costUsd: 0, durationSeconds: 1, partial: false });
    assert.equal(summary.rows[0].with, 1 / 3);
    assert.match(formatTable(summary), /\(4 errored\)[\s\S]*broken shell: the shell did not start/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an agent that only talks about a read-only file system has a working shell', () => {
  const said = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '/claude-eval-a/tmp/x: Read-only file system' }] } });
  assert.equal(shellError(said), null);
  assert.equal(shellError(ranBash('touch /etc/x', "touch: cannot touch '/etc/x': Read-only file system").join('\n')), null);
});

test('the runs live in a short folder under the cache dir, not under /tmp', () => {
  assert.equal(runTempDir({}, '/home/u'), path.join('/home/u', '.cache', 'bstack-evals', 't'));
  assert.ok(evalArgs('/p', '/r', parseArgs([])).includes('--keep-temp'));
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
