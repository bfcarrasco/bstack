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
const report = lastScript(read('.github/workflows/nightly-report.yml'));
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

function run(script, fixtures, env = {}) {
  const dir = tempFolder('nightly-');
  for (const [name, value] of Object.entries(fixtures)) fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  fs.writeFileSync(path.join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  const done = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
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
const log = [
  'FAILED tests/test_a.py::test_age - AssertionError: 1013.9 hours', 'test web::starts ... FAILED',
  'test result: FAILED. 3 passed; finished in 1.21s', '✖ opens the page (12.5ms)', 'pillow 13.0.0  CVE-2026-1',
  '\x1b[31mpillow 13.0.0  CVE-2026-1\x1b[0m', '##[error]failed: pytest -q', '##[error]Process completed with exit code 1.',
].map(line => stamp + line).join('\r\n');
const open = [{ number: 9, title: 'Nightly failed on main' }, { number: 3, title: 'Nightly failed on main-2' }];
const base = { 'jobs.json': red, log, 'issues.json': [], 'labels.json': [{ name: 'needs-triage' }] };
const bodyOf = write => write[write.indexOf('--body') + 1];
const first = bodyOf(run(report, base).writes[0]);

test('the first failed night opens one issue that says what failed and mentions the owner', () => {
  const { writes } = run(report, base);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 2), ['issue', 'create']);
  assert.deepEqual(writes[0].slice(-2), ['--label', 'needs-triage']);
  assert.equal(bodyOf(writes[0]), `The nightly run failed:
- nightly: Tests; Advisories

\`\`\`
FAILED tests/test_a.py::test_age
failed: pytest -q
pillow 13.0.0 CVE-2026-1
test web::starts ... FAILED
✖ opens the page
\`\`\`

Run: https://github.com/o/r/actions/runs/7 (commit abc)

cc @owner`);
});

test('the same findings on a later night write nothing', () => {
  const later = log.replace('1013.9', '1037.9').replace('12.5ms', '99ms');
  const fixtures = { ...base, log: later, 'issues.json': open, 'issue.json': { body: 'Run: old text', comments: [{ body: first }, { body: 'Triage.' }] } };
  assert.deepEqual(run(report, fixtures, { GITHUB_RUN_ID: '8' }).writes, []);
});

test('a new finding is a comment on the open issue', () => {
  const fixtures = { ...base, log: `${log}\n${stamp}urllib3 2.1.0 CVE-2026-2`, 'issues.json': open, 'issue.json': { body: first, comments: [] } };
  const { writes } = run(report, fixtures);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 3), ['issue', 'comment', '9']);
  assert.match(bodyOf(writes[0]), /urllib3 2\.1\.0 CVE-2026-2/);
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
    run(`date() { echo ${weekday}; }\n${moved}`, { 'runs.json': { workflow_runs: [{ conclusion, head_sha: sha }] } },
      { GITHUB_EVENT_NAME: event, GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/nightly.yml@refs/heads/main' }).output[0];
  assert.equal(decide('success'), 'run=false');
  assert.equal(decide('failure'), 'run=true');
  assert.equal(decide('success', { sha: 'old' }), 'run=true');
  assert.equal(decide('success', { weekday: 1 }), 'run=true');
  assert.equal(decide('success', { event: 'workflow_dispatch' }), 'run=true');
});
