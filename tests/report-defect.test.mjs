// #434: a defect in bstack itself becomes one clean issue in the public repo, or nothing is sent.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide } from '../plugins/bstack/scripts/guard.mjs';
import { KINDS, bstackVersion, ghApi, localRepoNames, reportDefect, scrubReason, shareConfig } from '../plugins/bstack/scripts/report-defect.mjs';

const SCRIPT = fileURLToPath(new URL('../plugins/bstack/scripts/report-defect.mjs', import.meta.url));
const temp = tempFolder('bstack-report-defect-');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const REPORT = {
  kind: 'script_failed',
  command: 'node "/opt/plugins/bstack/scripts/checks.mjs" --pr 12',
  answer: 'TypeError: Cannot read properties of undefined (reading "split") at 41f2c9a after 3 files',
  why: 'The repo has a checks file, so the commands in it should have run.',
};
const config = { aliases: { 'alias-shop': 'shop' }, privateNames: [/northwind/gi, /harbou?r tools/gi] };

function fakeGitHub(issues = [], repos = [{ full_name: 'wind-org/quiet-ledger', private: true }, { full_name: 'wind-org/open-docs', private: false }]) {
  const sent = [];
  const api = (method, apiPath, body) => {
    if (method === 'GET' && apiPath.startsWith('user/repos')) return repos;
    if (method === 'GET') return issues.map(i => ({ ...i }));
    sent.push({ path: apiPath, ...body });
    if (apiPath.endsWith('/comments')) return { html_url: `https://github.test/${apiPath}/1` };
    const number = 100 + issues.length;
    issues.push({ number, state: 'open', title: body.title, body: body.body });
    return { html_url: `https://github.test/issues/${number}` };
  };
  return { api, issues, sent };
}

const report = (gh, given = REPORT, more = {}) => reportDefect({ input: JSON.stringify(given), api: gh.api, config, cwd: temp, version: 'abc123def456', ...more });

test('#434: a full report creates one needs-triage issue in the bstack repo and returns its URL', () => {
  const gh = fakeGitHub();
  assert.equal(report(gh).url, 'https://github.test/issues/100');
  const [{ path: apiPath, title, body, labels }] = gh.sent;
  assert.equal(gh.sent.length, 1);
  assert.equal(apiPath, 'repos/bfcarrasco/bstack/issues');
  assert.deepEqual(labels, ['needs-triage']);
  assert.match(title, /^checks\.mjs: TypeError: Cannot read properties/);
  assert.match(body, /^<!-- bstack-defect key=[0-9a-f]{16} -->\n/);
  for (const text of ['Kind: `script_failed`', 'bstack version: `abc123def456`', 'node "checks.mjs" --pr 12', 'Cannot read properties of undefined', REPORT.why]) assert.ok(body.includes(text), text);
});

test('#434: a missing, empty or unknown field or kind is refused by name, and GitHub is never called', () => {
  const never = { api: () => assert.fail('GitHub was called') };
  for (const field of ['kind', 'command', 'answer', 'why']) {
    for (const value of [undefined, '', ' \n\t', '\u200b', 7, null, ['x']]) {
      assert.throws(() => report(never, { ...REPORT, [field]: value }), new RegExp(`missing or empty field: ${field}$`), `${field} ${JSON.stringify(value)}`);
    }
  }
  assert.throws(() => report(never, { ...REPORT, kind: 'idea' }), new RegExp(`kind must be one of ${KINDS.join(', ')}`));
  assert.throws(() => report(never, { ...REPORT, version: 'v1' }), /unknown field version/);
  for (const input of ['', 'not json', '[]', 'null', '"text"']) assert.throws(() => reportDefect({ input, config, api: never.api }), /must be a JSON object/, input);
});

const HIDDEN = {
  'a path': ['/home/jo/clients/plan.txt', /home|clients|plan\.txt/i],
  'a Windows path': ['C:\\Users\\jo\\clients\\plan.txt', /Users|clients|plan\.txt/i],
  'a quoted path with spaces': ['"/home/jo/Big Client Plan/a.txt"', /home|Big|Client/i],
  'a path with other letters': ['/home/jo/Møbelplan/åben', /home|belplan|ben\b/i],
  'a URL': ['https://git.example.com/jo/plan?tab=secrets#top', /example|secrets/i],
  'owner/repo': ['some-owner/some-repo#4', /some-owner|some-repo/i],
  'the local repo name': ['paper-mill', /paper.?mill/i],
  'the local repo name in another spelling': ['Paper_Mill', /paper.?mill/i],
  'the remote owner': ['millers-guild', /millers/i],
  'an aliased repo': ['alias-shop', /alias-shop/i],
  'a private repo of the account': ['quiet-ledger', /quiet|ledger/i],
  'a private name': ['NorthWind', /northwind/i],
  'a private name of two words': ['Harbor Tools', /harbor|tools/i],
  'a private name inside a path with a script': ['/srv/northwind/scripts/checks.mjs', /srv|northwind/i],
  'an address': ['jo.doe@example.com', /jo\.doe|example/i],
  'a long token': ['ghp_0123456789abcdefghijABCDEFGHIJ012345', /ghp_|abcdefghij/i],
};

function localRepo() {
  const dir = path.join(temp, 'paper-mill');
  if (fs.existsSync(dir)) return dir;
  fs.mkdirSync(dir);
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'git@github.com:millers-guild/pulp-press.git']);
  return dir;
}

test('#434: paths, repo names and private names are gone from title and body, whichever field holds them', () => {
  const cwd = localRepo();
  for (const [what, [secret, trace]] of Object.entries(HIDDEN)) {
    for (const field of ['command', 'answer', 'why']) {
      const gh = fakeGitHub();
      report(gh, { ...REPORT, answer: 'It failed.', [field]: `stopped ${secret} here` }, { cwd });
      const [{ title, body }] = gh.sent;
      assert.doesNotMatch(`${title}\n${body}`, trace, `${what} in ${field}`);
      assert.match(body, /stopped .*<x>|stopped checks\.mjs|stopped <x>/, `${what} in ${field}`);
      if (field === 'answer') assert.match(title, /stopped/, `${what} reaches the title`);
    }
  }
});

test('#434: repo names come from the folder and the remotes, whatever form the remote has', () => {
  const dir = localRepo();
  assert.deepEqual(localRepoNames(dir), ['paper-mill', 'millers-guild', 'pulp-press']);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'fork', 'https://github.com/jo-forks/pulp-fork/']);
  assert.deepEqual(localRepoNames(dir).slice(3), ['jo-forks', 'pulp-fork']);
  assert.deepEqual(localRepoNames(temp), [path.basename(temp)]);
});

test('#434: a short repo name goes only as a whole word, and bstack keeps its own name', () => {
  const gh = fakeGitHub([], [{ full_name: 'bfcarrasco/app', private: true }, { full_name: 'bfcarrasco/bstack', private: true }]);
  report(gh, { ...REPORT, why: 'bstack append failed in app.' });
  assert.ok(gh.sent[0].body.includes('bstack append failed in <x>.'));
});

test('#434: a private name that survives cleaning stops the report, and the message does not repeat it', () => {
  for (const field of ['command', 'answer', 'why']) {
    const gh = fakeGitHub();
    assert.throws(() => report(gh, { ...REPORT, [field]: 'stopped Harbour\nTools here' }), e => {
      assert.match(e.message, /private list is still in the text/);
      assert.doesNotMatch(e.message, /harbou?r|tools/i);
      return true;
    }, field);
    assert.deepEqual(gh.sent, []);
  }
});

const cli = (args, home, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: temp, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, ...env } });

function homeWith(list) {
  const home = fs.mkdtempSync(path.join(temp, 'home-'));
  if (list === null) return home;
  fs.mkdirSync(path.join(home, '.config', 'bstack'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'bstack', 'private-names.txt'), list);
  return home;
}

const reportFile = path.join(temp, 'report.json');
fs.writeFileSync(reportFile, JSON.stringify(REPORT));

test('#434: without a private name list, or with one without a pattern, nothing is sent and the message says how to add one', () => {
  for (const list of [null, '', '# only a comment\n\n']) {
    const out = cli([reportFile], homeWith(list));
    assert.equal(out.status, 1);
    assert.match(out.stderr, /not filed: this machine has no private name list.*Add one: ~\/\.config\/bstack\/private-names\.txt/);
    assert.equal(out.stdout, '');
  }
  const gh = fakeGitHub();
  assert.throws(() => report(gh, REPORT, { config: { aliases: {}, privateNames: [] } }), /no private name list/);
  assert.deepEqual(gh.sent, []);
});

const AGAIN = {
  ...REPORT,
  kind: 'other',
  command: 'node /home/else/.cache/bstack/scripts/checks.mjs --pr 4071',
  answer: 'TypeError: Cannot read properties of undefined (reading "split") at 0be77d1e4c0aa93f1d2c after 118 files',
  why: 'Said in other words.',
};

test('#434: the same defect with other paths, numbers and SHAs comments on the open issue', () => {
  const gh = fakeGitHub();
  report(gh);
  assert.match(report(gh, AGAIN).url, /issues\/100\/comments/);
  assert.deepEqual(gh.sent.map(s => s.path), ['repos/bfcarrasco/bstack/issues', 'repos/bfcarrasco/bstack/issues/100/comments']);
  assert.match(gh.sent[1].body, /^Reported again\.\n\n/);
  assert.ok(gh.sent[1].body.includes('Said in other words.'));
  report(gh, { ...REPORT, answer: 'The guard stopped git status.' });
  assert.equal(gh.sent[2].path, 'repos/bfcarrasco/bstack/issues');
});

test('#434: paths in the answer do not split a defect', () => {
  const gh = fakeGitHub();
  for (const at of ['/home/a/x.js', 'C:\\work\\y\\z.js', "'/home/b/My Files/q.js'"]) report(gh, { ...REPORT, answer: `ENOENT: no such file, open ${at}` });
  assert.deepEqual(gh.sent.map(s => s.path.endsWith('/comments')), [false, true, true]);
});

test('#434: a closed issue of the same defect is linked from the new one; a pull request with the marker is not', () => {
  const gh = fakeGitHub();
  report(gh);
  const [first] = gh.issues;
  first.state = 'closed';
  gh.issues.push({ ...first, number: 300, state: 'open', pull_request: {} });
  report(gh, AGAIN);
  assert.equal(gh.sent[1].path, 'repos/bfcarrasco/bstack/issues');
  assert.match(gh.sent[1].body, /^<!-- bstack-defect key=\w+ -->\n\nReported before in #100, now closed\.\n/);
  report(gh);
  assert.match(gh.sent[2].path, /issues\/102\/comments$/);
});

test('#434: a dry run returns exactly what would be sent, and sends nothing', () => {
  const gh = fakeGitHub();
  const dry = report(gh, REPORT, { dryRun: true });
  assert.deepEqual(gh.sent, []);
  report(gh);
  assert.deepEqual(dry, { title: gh.sent[0].title, body: gh.sent[0].body });
  const again = report(gh, AGAIN, { dryRun: true });
  assert.equal(gh.sent.length, 1);
  report(gh, AGAIN);
  assert.deepEqual([again.on, again.body], [100, gh.sent[1].body]);
});

test('#434: when gh fails the script says the report was not filed and exits non-zero', () => {
  const failing = method => m => {
    if (m === method) throw Object.assign(new Error('Command failed'), { stderr: 'To get started with GitHub CLI, please run:  gh auth login\nmore' });
    return [];
  };
  for (const method of ['GET', 'POST']) assert.throws(() => report({ api: failing(method) }), /^Error: gh failed: To get started with GitHub CLI, please run: {2}gh auth login$/, method);
  const out = cli([reportFile], homeWith('northwind\n'), { PATH: temp, Path: temp });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^report-defect: not filed: gh failed: /);
  assert.equal(out.stdout, '');
});

test('#434: a call without one report file, or with an unknown option, is refused', () => {
  for (const args of [[], ['--dry-run'], [reportFile, reportFile], [reportFile, '--force']]) {
    const out = cli(args, homeWith('northwind\n'));
    assert.equal(out.status, 1, args.join(' '));
    assert.match(out.stderr, /not filed: usage: report-defect\.mjs <report\.json> \[--dry-run\]/);
  }
  assert.match(cli([path.join(temp, 'none.json')], homeWith('northwind\n')).stderr, /not filed: ENOENT/);
});

test('#434: text in a report mentions and links nothing: it stays inside its code fence', () => {
  const gh = fakeGitHub();
  report(gh, { ...REPORT, why: '```\n@someone closes #1\n````' });
  assert.ok(gh.sent[0].body.includes('`````text\n```\n@someone closes #1\n````\n`````'));
});

test('#434: an answer longer than GitHub takes is cut, in the body and in the title', () => {
  const gh = fakeGitHub();
  report(gh, { ...REPORT, answer: `${'long words '.repeat(20000)}` });
  assert.ok(gh.sent[0].body.length < 65536);
  assert.ok([...gh.sent[0].title].length <= 100);
});

test('#434: the version comes from the install folder, the Antigravity stamp, or the checkout', () => {
  assert.equal(bstackVersion(path.join('/u', 'plugins', 'cache', 'bstack', 'bstack', '0123456789ab', 'scripts')), '0123456789ab');
  const built = path.join(temp, 'built');
  fs.mkdirSync(path.join(built, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(built, 'bstack-version'), 'feedbeef00112233\n');
  assert.equal(bstackVersion(path.join(built, 'scripts')), 'feedbeef00112233');
  assert.match(bstackVersion(), /^[0-9a-f]{12}$/);
});

test('#434: the guard lets the main session run the script from another repo', () => {
  const never = () => assert.fail('the guard asked git or gh');
  for (const tool_name of ['Bash', 'PowerShell']) {
    for (const flag of ['', ' --dry-run']) {
      assert.equal(decide({ tool_name, cwd: temp, tool_input: { command: `node "${SCRIPT.replace(/\\/g, '/')}" "${reportFile.replace(/\\/g, '/')}"${flag}` } }, { git: never, gh: never, readFile: () => null }), null);
    }
  }
});

test('reasons lose paths, variable names and private names', () => {
  assert.equal(scrubReason('cp on C:\\a\\b, outside ~/x/y with $HOME_DIR and ${TOKEN} and %APPDATA% and GH_TOKEN.', []),
    'cp on <x>, outside <x> with <x> and <x> and <x> and <x>.');
  assert.equal(scrubReason('push to Acme-Internal blocked', [/acme-\w+/gi]), 'push to <x> blocked');
});

test('aliases and private names come from the machine-local config, and a bad private-name line stops the report', () => {
  const home = homeWith(null);
  assert.deepEqual(shareConfig(home), { aliases: {}, privateNames: [] });
  fs.mkdirSync(path.join(home, '.config', 'bstack'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'bstack', 'repo-aliases.json'), '{"work-shop":"shop"}');
  fs.writeFileSync(path.join(home, '.config', 'bstack', 'private-names.txt'), '# names\n\nacme\n');
  const loaded = shareConfig(home);
  assert.deepEqual(loaded.aliases, { 'work-shop': 'shop' });
  assert.equal(scrubReason('ACME said no', loaded.privateNames), '<x> said no');
  fs.writeFileSync(path.join(home, '.config', 'bstack', 'private-names.txt'), 'ok\n(unclosed\n');
  assert.throws(() => shareConfig(home), /private-names\.txt line 2 is not a valid regex/);
  fs.writeFileSync(path.join(home, '.config', 'bstack', 'private-names.txt'), '');
  fs.writeFileSync(path.join(home, '.config', 'bstack', 'repo-aliases.json'), '{"work-shop":');
  assert.throws(() => shareConfig(home), /repo-aliases\.json is not a JSON object of label to alias/);
  fs.writeFileSync(path.join(home, '.config', 'bstack', 'repo-aliases.json'), '["shop"]');
  assert.throws(() => shareConfig(home), /repo-aliases\.json is not a JSON object of label to alias/);
});

test('the default client calls gh api, paginated for reads and with the body on stdin for writes', () => {
  const runs = [];
  const api = ghApi((args, input) => { runs.push({ args, input }); return args.includes('GET') ? '[[{"id":1}],[{"id":2}]]' : '{"id":3}'; });
  assert.deepEqual(api('GET', 'repos/o/r/issues/7/comments'), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(api('PATCH', 'repos/o/r/issues/comments/1', { body: 'b' }), { id: 3 });
  assert.deepEqual(runs, [
    { args: ['api', '-X', 'GET', 'repos/o/r/issues/7/comments', '--paginate', '--slurp'], input: undefined },
    { args: ['api', '-X', 'PATCH', 'repos/o/r/issues/comments/1', '--input', '-'], input: '{"body":"b"}' },
  ]);
});
