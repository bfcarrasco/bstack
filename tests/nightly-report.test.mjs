import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const lastScript = yaml => yaml.slice(yaml.lastIndexOf('run: |\n') + 7).replace(/^ {10}/gm, '');
const report = [process.execPath, '-e', lastScript(read('.github/workflows/nightly-report.yml'))];
const moved = /run: \|\n([\s\S]*?)\n\n/.exec(read('plugins/bstack/skills/mode/nightly.yml'))[1].replace(/^ {10}/gm, '');

// Answers reads from the fixture folder, through the caller's own --jq filter, and records writes.
const FAKE_GH = `#!/usr/bin/env bash
args=("$@"); filter=.
for i in "\${!args[@]}"; do [ "\${args[$i]}" = --jq ] && filter=\${args[$((i + 1))]}; done
case "$*" in
  *"/logs") cat "$FIXTURES/log" ;;
  *"/jobs?"*) jq -r "$filter" "$FIXTURES/jobs.json" ;;
  *"/runs "*) jq -r "$filter" "$FIXTURES/runs.json" ;;
  "issue list"*) jq -r "$filter" "$FIXTURES/issues.json" ;;
  "issue view"*) jq -r "$filter" "$FIXTURES/issue.json" ;;
  "label list"*) jq -r "$filter" "$FIXTURES/labels.json" ;;
  *) jq -nc '$ARGS.positional' --args -- "$@" >> "$FIXTURES/writes" ;;
esac
`;

const BASH = ['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c'];

function run([command, ...args], fixtures, env = {}) {
  const dir = tempFolder('nightly-');
  for (const [name, value] of Object.entries(fixtures)) fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  fs.writeFileSync(path.join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  const done = spawnSync(command, args, {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FIXTURES: dir, GITHUB_OUTPUT: path.join(dir, 'output'),
      GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '7',
      GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'abc', MENTION: 'owner', ...env },
  });
  assert.equal(done.status, 0, done.stderr);
  const lines = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n') : [];
  return { writes: lines('writes').map(line => JSON.parse(line)), output: lines('output') };
}

const job = (conclusion, ...steps) => ({ id: 1, name: 'nightly', conclusion, steps: steps.map(([name, conclusion]) => ({ name, conclusion })) });
const jobs = (...list) => ({ jobs: [...list, { id: 2, name: 'report / report', conclusion: null, steps: [] }] });
const red = jobs(job('failure', ['Install', 'success'], ['Tests', 'failure'], ['Advisories', 'failure']));
const green = jobs(job('success', ['Tests', 'success']));
const stamp = '2026-01-02T03:04:05.1234567Z ';
const asLog = lines => lines.map(line => stamp + line).join('\r\n');
const step = (name, ...output) => [`##[group]Run ${name}`, name, '##[endgroup]', ...output, '##[error]Process completed with exit code 1.'];
const checks = (...output) => ['##[group]Run checks', 'echo script', '##[endgroup]', '##[group]the command', ...output, '##[error]failed: the command', '##[endgroup]',
  '##[group]another', 'all good', '##[endgroup]', '##[error]Process completed with exit code 1.'];
const log = asLog([
  ...checks('FAILED tests/test_a.py::test_age[two words] - AssertionError: 1013.9 hours', 'test result: FAILED. 3 passed; finished in 1.21s'),
  ...step('pip-audit', 'Found 1 known vulnerability', '\x1b[31mpillow 13.0.0  CVE-2026-1\x1b[0m'),
]);
const open = [{ number: 9, title: 'Nightly failed on main' }, { number: 3, title: 'Nightly failed on main-2' }];
const base = { 'jobs.json': red, log, 'issues.json': [], 'labels.json': [{ name: 'needs-triage' }] };
const bodyOf = write => write[write.indexOf('--body') + 1];
const night = (fixtures, before) => run(report, { ...base, ...fixtures, ...(before && { 'issues.json': open, 'issue.json': { body: before, comments: [{ body: 'Triage.' }] } }) }).writes;
const twoNights = (one, two) => night(two, bodyOf(night(one)[0]));

test('the first failed night opens one issue that says what failed and mentions the owner', () => {
  const [write, ...others] = night();
  assert.deepEqual(others, []);
  assert.deepEqual(write.slice(0, 2), ['issue', 'create']);
  assert.deepEqual(write.slice(-2), ['--label', 'needs-triage']);
  assert.equal(bodyOf(write), `The nightly run failed:
- nightly: Advisories
- nightly: Tests

\`\`\`
FAILED tests/test_a.py::test_age[two words]
failed: the command
pillow 13.0.0 CVE-2026-1
\`\`\`

Run: https://github.com/o/r/actions/runs/7 (commit abc)

cc @owner`);
});

// Per tool: what a night with one failure prints, the same failure on a later night, and a second failure.
const TOOLS = {
  pytest: [['FAILED tests/a.py::one[a b] - 10 hours'], ['FAILED tests/a.py::one[a b] - 34 hours'], 'FAILED tests/a.py::one[a c] - x'],
  cargo: [['test a::one ... FAILED', 'finished in 1.2s'], ['test a::one ... FAILED', 'finished in 3.4s'], 'test a::two ... FAILED'],
  rustc: [['error[E0308]: mismatched types', 'error: could not compile'], ['error[E0308]: mismatched types', 'error: could not compile'], 'error[E0425]: cannot find value `x`'],
  gradle: [['com.x.ATest > first FAILED', 'BUILD FAILED in 12s'], ['com.x.ATest > first FAILED', 'BUILD FAILED in 40s'], 'com.x.BTest > second FAILED'],
  playwright: [['  1) [desktop] › test/a.spec.js:3:1 › old ────'], ['  1) [desktop] › test/a.spec.js:5:1 › old ────'], '  2) [desktop] › test/a.spec.js:9:1 › new ────'],
  node: [['✖ opens (12.5ms)', '✖ failing tests:'], ['✖ opens (99ms)', '✖ failing tests:'], '✖ closes (1ms)'],
  'a tool the report does not know': [['ERROR 03:04:05 up in 12s', 'x.js 4:2 no-undef a is not defined'], ['ERROR 04:05:06 up in 9s', 'x.js 7:2 no-undef a is not defined'], 'x.js 9:1 no-undef b is not defined'],
};
for (const [tool, [first, later, second]] of Object.entries(TOOLS)) {
  test(`${tool}: the same failure on a later night writes nothing, a second one is a comment, and a fixed one is not`, () => {
    for (const wrap of [checks, (...output) => step('tool', ...output)]) {
      const one = { log: asLog(wrap(...first)) }, same = { log: asLog(wrap(...later)) }, two = { log: asLog(wrap(...later, second)) };
      assert.deepEqual(twoNights(one, same), []);
      const [write, ...others] = twoNights(one, two);
      assert.deepEqual(others, []);
      assert.deepEqual(write.slice(0, 3), ['issue', 'comment', '9']);
      assert.deepEqual(twoNights(two, one), []);
    }
  });
}

test('a failure among very many is not lost, and the order of the jobs does not count', () => {
  const many = n => asLog(checks(...Array.from({ length: n }, (_, i) => `test t${i} ... FAILED`)));
  assert.deepEqual(twoNights({ log: many(100) }, { log: many(100) }), []);
  assert.equal(twoNights({ log: many(100) }, { log: many(101) }).length, 1);
  assert.ok(bodyOf(night({ log: many(5000) })[0]).length < 65536);
  const [a, b] = ['a', 'b'].map(name => ({ ...job('failure', ['Tests', 'failure']), name }));
  assert.deepEqual(twoNights({ 'jobs.json': jobs(a, b) }, { 'jobs.json': jobs(b, a) }), []);
});

test('a green run closes the open issue, and writes nothing without one', () => {
  const { writes } = run(report, { ...base, 'jobs.json': green, 'issues.json': open });
  assert.deepEqual(writes[0].slice(0, 3), ['issue', 'close', '9']);
  assert.deepEqual(run(report, { ...base, 'jobs.json': green }).writes, []);
});

test('a job stopped at its time limit is reported, also when nothing in its log is known', () => {
  const { writes } = run(report, { ...base, log: '', 'jobs.json': jobs(job('cancelled')), 'labels.json': [] }, { MENTION: '' });
  assert.equal(bodyOf(writes[0]), 'The nightly run failed:\n- nightly: stopped\n\nRun: https://github.com/o/r/actions/runs/7 (commit abc)');
  assert.ok(!writes[0].includes('--label'));
});

test('the template skips only an unchanged branch whose last run was green, and never on a Monday', () => {
  const decide = (conclusion, { sha = 'abc', event = 'schedule', weekday = 2 } = {}) =>
    run([...BASH, `date() { echo ${weekday}; }\n${moved}`], { 'runs.json': { workflow_runs: [{ conclusion, head_sha: sha }] } },
      { GITHUB_EVENT_NAME: event, GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/nightly.yml@refs/heads/main' }).output[0];
  assert.equal(decide('success'), 'run=false');
  assert.equal(decide('failure'), 'run=true');
  assert.equal(decide('success', { sha: 'old' }), 'run=true');
  assert.equal(decide('success', { weekday: 1 }), 'run=true');
  assert.equal(decide('success', { event: 'workflow_dispatch' }), 'run=true');
});
