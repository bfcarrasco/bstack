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
const reportScript = lastScript(read('.github/workflows/nightly-report.yml'));
const reportOn = weekday => [process.execPath, '-e', `Date.prototype.getUTCDay = () => ${weekday};\n${reportScript}`];
const report = reportOn(2);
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
  '##[group]another', 'all good, ignoring RUSTSEC-2024-0436', '##[endgroup]', '##[error]Process completed with exit code 1.'];
const log = asLog([
  ...checks('FAILED tests/test_a.py::test_age[two words] - AssertionError: 1013.9 hours', 'test result: FAILED. 3 passed; finished in 1.21s'),
  ...step('pip-audit', 'Found 1 known vulnerability', '\x1b[31mpillow 13.0.0  CVE-2026-1\x1b[0m'),
]);
const open = [{ number: 9, title: 'Nightly failed on main' }, { number: 3, title: 'Nightly failed on main-2' }];
const base = { 'jobs.json': red, log, 'issues.json': [], 'labels.json': [{ name: 'needs-triage' }] };
const bodyOf = write => write[write.indexOf('--body') + 1];
const night = (fixtures, before, script = report) =>
  run(script, { ...base, ...fixtures, ...(before && { 'issues.json': open, 'issue.json': { body: before, comments: [{ body: 'Triage.' }] } }) }).writes;
const twoNights = (one, two, script) => night(two, bodyOf(night(one)[0]), script);

test('the first failed night opens one issue that says what failed and mentions the owner', () => {
  const [write, ...others] = night();
  assert.deepEqual(others, []);
  assert.deepEqual(write.slice(0, 2), ['issue', 'create']);
  assert.deepEqual(write.slice(-2), ['--label', 'needs-triage']);
  assert.equal(bodyOf(write), `The nightly run failed:
- advisory: CVE-2026-1
- command: the command
- nightly: Advisories
- nightly: Tests

From the log:
\`\`\`
FAILED tests/test_a.py::test_age[two words] - AssertionError: 1013.9 hours
test result: FAILED. 3 passed; finished in 1.21s
pillow 13.0.0 CVE-2026-1
Found 1 known vulnerability
\`\`\`

Run: https://github.com/o/r/actions/runs/7 (commit abc)

cc @owner`);
});

test('a later night with the same failures writes nothing, whatever the log says, except on a Monday', () => {
  const later = { log: log.replace('1013.9', '1037.9').replace('1.21s', '9s').replace('Found 1', 'another line\r\nFound 1') };
  assert.deepEqual(twoNights({}, later), []);
  const [write, ...others] = twoNights({}, later, reportOn(1));
  assert.deepEqual(others, []);
  assert.deepEqual(write.slice(0, 3), ['issue', 'comment', '9']);
  assert.match(bodyOf(write), /1037\.9 hours/);
});

test('a new step, command or advisory is a comment; one that is fixed is not, nor another order of the jobs', () => {
  const [a, b] = ['a', 'b'].map(name => ({ ...job('failure', ['Tests', 'failure']), name }));
  const command = name => asLog(checks('x').map(line => line.replace('failed: the command', `failed: ${name}`)));
  const more = {
    step: [{ 'jobs.json': jobs(a) }, { 'jobs.json': jobs(b, a) }],
    command: [{ log: command('ruff check .') }, { log: `${command('ruff check .')}\r\n${command('pytest -q')}` }],
    advisory: [{}, { log: `${log}\r\n${asLog(step('pip-audit', 'urllib3 2.1.0 PYSEC-2026-141'))}` }],
    'npm advisory': [{}, { log: `${log}\r\n${asLog(step('npm audit', 'semver - https://github.com/advisories/GHSA-rfgr-cjwv-66j6'))}` }],
  };
  for (const [what, [one, two]] of Object.entries(more)) {
    assert.deepEqual(twoNights(one, two).map(write => write.slice(0, 3)), [['issue', 'comment', '9']], what);
    assert.deepEqual(twoNights(two, one), [], `${what} fixed`);
  }
  assert.deepEqual(twoNights({ 'jobs.json': jobs(a, b) }, { 'jobs.json': jobs(b, a) }), []);
});

test('a failed action is told by its error, not by the cleanup after it', () => {
  const failedAction = id => ({ log: asLog(['##[group]Run docker/build-push-action@v6', 'with:', '##[endgroup]', 'building', '##[error]buildx failed with: exit code: 1',
    'Post job cleanup.', `Temporarily overriding HOME='/tmp/${id}'`]) });
  const body = bodyOf(night(failedAction('a1'))[0]);
  assert.match(body, /```\nbuilding\nbuildx failed with: exit code: 1\n```/);
  assert.deepEqual(twoNights(failedAction('a1'), failedAction('b2')), []);
});

test('the excerpt names the failed test and why, also after many that passed', () => {
  const passed = Array.from({ length: 60 }, (_, i) => `test result: ok. ${i} passed; 0 failed; finished in 0.1s`);
  const body = bodyOf(night({ log: asLog(checks(...passed, 'test parse_config ... FAILED', "thread 'parse_config' panicked at src/a.rs:5:5:", 'left is not right', 'note: run with RUST_BACKTRACE=1',
    ...Array.from({ length: 20 }, (_, i) => `test later_${i} ... ok`))) })[0]);
  assert.match(body, /test parse_config \.\.\. FAILED\nthread 'parse_config' panicked at src\/a\.rs:5:5:\nleft is not right\n/);
  assert.doesNotMatch(body, /0 failed/);
});

test("only the workflow's own comments count as a report", () => {
  const two = { log: `${log}\r\n${asLog(step('pip-audit', 'urllib3 2.1.0 PYSEC-2026-141'))}` };
  const [first, second] = [bodyOf(night()[0]), bodyOf(night(two)[0])];
  const after = login => run(report, { ...base, ...two, 'issues.json': open, 'issue.json': { body: first, comments: [{ author: { login }, body: second }] } }).writes.length;
  assert.equal(after('someone'), 1);
  assert.equal(after('github-actions'), 0);
});

test('very many failures still fit in an issue', () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `test ${'t'.repeat(300)}${i} ... FAILED CVE-2026-${1000 + i}`);
  assert.ok(bodyOf(night({ log: asLog(checks(...lines)) })[0]).length < 65536);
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
