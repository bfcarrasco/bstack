import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { friction, mergedReport, readCalls } from '../plugins/bstack/scripts/friction-report.mjs';
import { aliasOf, anonymise, ghApi, machineId, markerLine, mergePosts, parsePost, postSummary, readPosts, scrubReason, shareArgs, shareConfig } from '../plugins/bstack/scripts/friction-share.mjs';
import { judges, readJudges } from '../plugins/bstack/scripts/judges.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'friction-report.mjs');
const period = { since: '2026-11-21', until: '2026-11-25' };
const fixture = name => path.join(here, 'fixtures', name);

async function summary() {
  const calls = await readCalls({ ...period, configDirs: [fixture('friction-report')] });
  const judged = await readJudges({ ...period, configDirs: [fixture('friction-judges')], home: '/home/u' });
  return { ...period, ...friction(calls), judges: judges(judged) };
}

function fakeGitHub(comments = []) {
  const calls = [];
  let next = 100;
  const api = (method, apiPath, body) => {
    calls.push(`${method} ${apiPath}`);
    if (method === 'GET') return comments.map(c => ({ ...c }));
    if (method === 'POST') { comments.push({ id: next, body: body.body }); return { id: next++ }; }
    const id = Number(apiPath.split('/').at(-1));
    comments.find(c => c.id === id).body = body.body;
    return { id };
  };
  return { api, comments, calls };
}

const config = { aliases: { 'work-shop': 'shop' }, privateNames: [/checkout/gi] };
const hex6 = label => crypto.createHash('sha256').update(label).digest('hex').slice(0, 6);

test('a posted summary aliases every repo label and posts an unaliased one only as a hash', async () => {
  const s = await summary();
  assert.deepEqual(s.judges.byRepo.map(r => r.repo), ['work-cafe', 'work-shop']);
  const gh = fakeGitHub();
  postSummary({ issue: '7', repo: 'o/r', summary: s, machine: 'abcd1234', config, api: gh.api });
  const [{ body }] = gh.comments;
  assert.doesNotMatch(body, /work-cafe|work-shop/);
  const posted = parsePost(body).summary;
  assert.deepEqual(posted.judges.byRepo.map(r => r.repo), [`repo-${hex6('work-cafe')}`, 'shop']);
  assert.ok(posted.judges.prs.every(p => p.repo === 'shop' || p.repo === `repo-${hex6('work-cafe')}`));
  assert.equal(aliasOf('anything', {}), `repo-${hex6('anything')}`);
});

test('refusal reasons are posted as keys with paths, variable names and private names replaced', async () => {
  assert.equal(scrubReason('cp on C:\\a\\b, outside ~/x/y with $HOME_DIR and ${TOKEN} and %APPDATA% and GH_TOKEN.', []),
    'cp on <x>, outside <x> with <x> and <x> and <x> and <x>.');
  assert.equal(scrubReason('push to Acme-Internal blocked', [/acme-\w+/gi]), 'push to <x> blocked');
  const gh = fakeGitHub();
  postSummary({ issue: '7', repo: 'o/r', summary: await summary(), machine: 'abcd1234', config, api: gh.api });
  const posted = parsePost(gh.comments[0].body).summary;
  assert.deepEqual(posted.total.reasons.map(r => r.reason), ['git <x> -q <sha> is not on the list.', 'Direct push to main is blocked.', 'cp on <path>, outside its own worktree.']);
  assert.doesNotMatch(gh.comments[0].body, /checkout/i);
});

test('escaped defects post their repo as an alias and their subjects and errors scrubbed', () => {
  const gh = fakeGitHub();
  const escaped = {
    defects: [{ repo: 'work-cafe', week: '2026-11-23', fix: { pr: 5, hash: 'abc1234', subject: 'fix(work-cafe): checkout in /srv/x' }, introduced: 3, signal: 'names', passedBy: 'reviewer' }],
    nightly: [{ repo: 'work-shop', error: 'gh failed in /home/u/work/shop for work-shop' }],
  };
  postSummary({ issue: '7', repo: 'o/r', summary: { ...period, versions: [], escaped }, machine: 'abcd1234', config, api: gh.api });
  const posted = parsePost(gh.comments[0].body).summary.escaped;
  assert.deepEqual([posted.defects[0].repo, posted.nightly[0].repo], [`repo-${hex6('work-cafe')}`, 'shop']);
  assert.equal(posted.defects[0].fix.subject, 'fix(<x>): <x> in <x>');
  assert.equal(posted.nightly[0].error, 'gh failed in <x> for <x>');
});

test('role names other than main and bstack:* are posted as a hash, and repo labels in reasons are replaced', () => {
  const gh = fakeGitHub();
  const summaryOf = {
    ...period,
    judges: { byRepo: [{ repo: 'work-cafe' }] },
    versions: [{
      version: 'v1',
      roles: [{ role: 'main' }, { role: 'bstack:worker' }, { role: 'acme-helper' }],
      reasons: [{ reason: 'push to work-cafe and work-shop and other-repo refused.', stops: 1, roles: { 'acme-helper': 1, main: 2 } }],
    }],
  };
  postSummary({ issue: '7', repo: 'o/r', summary: summaryOf, machine: 'abcd1234', config: { aliases: { 'work-shop': 'shop', 'other-repo': 'other' }, privateNames: [] }, api: gh.api });
  const [v] = parsePost(gh.comments[0].body).summary.versions;
  assert.deepEqual(v.roles.map(r => r.role), ['main', 'bstack:worker', `role-${hex6('acme-helper')}`]);
  assert.deepEqual(v.reasons[0].roles, { [`role-${hex6('acme-helper')}`]: 1, main: 2 });
  assert.equal(v.reasons[0].reason, 'push to <x> and <x> and <x> refused.');
  assert.doesNotMatch(gh.comments[0].body, /acme|work-cafe|work-shop|other-repo/);
});

test('the comment starts with the machine and period marker, and posting them again edits it', async () => {
  const s = await summary();
  const gh = fakeGitHub([{ id: 1, body: 'an unrelated comment' }]);
  const post = (summaryOf, machine) => postSummary({ issue: '7', repo: 'o/r', summary: summaryOf, machine, config, api: gh.api });
  assert.deepEqual(post(s, 'abcd1234'), { action: 'created', id: 100 });
  assert.equal(gh.comments[1].body.split('\n')[0], '<!-- bstack-friction machine=abcd1234 period=2026-11-21..2026-11-25 -->');
  assert.deepEqual(post({ ...s, files: 99 }, 'abcd1234'), { action: 'updated', id: 100 });
  assert.equal(parsePost(gh.comments[1].body).summary.files, 99);
  assert.deepEqual(post(s, 'ffff0000'), { action: 'created', id: 101 });
  assert.deepEqual(post({ ...s, since: '2026-11-14', until: '2026-11-20' }, 'abcd1234'), { action: 'created', id: 102 });
  assert.equal(gh.comments.length, 4);
  assert.deepEqual(gh.calls.filter(c => !c.startsWith('GET')), ['POST repos/o/r/issues/7/comments', 'PATCH repos/o/r/issues/comments/100', 'POST repos/o/r/issues/7/comments', 'POST repos/o/r/issues/7/comments']);
  assert.equal(machineId('host-a'), crypto.createHash('sha256').update('host-a').digest('hex').slice(0, 8));
});

const post = (machine, versions, p = period) => ({ id: 0, body: `${markerLine({ machine, ...p })}\n\`\`\`json\n${JSON.stringify({ versions })}\n\`\`\`\n` });
const version = (v, calls, stops) => ({ version: v, roles: [{ role: 'main', calls, shell: calls, stops, stopShare: stops / calls }], reasons: stops ? [{ reason: 'No.', stops, roles: { main: stops } }] : [] });

test('merge sums each plugin version over both machines and warns when two versions were in use', () => {
  const gh = fakeGitHub([
    post('aaaa0000', [version('v1', 10, 2), version('unknown', 1, 0)]),
    post('bbbb1111', [version('v1', 6, 1), version('v2', 4, 4)]),
    post('cccc2222', [version('v9', 100, 100)], { since: '2026-11-14', until: '2026-11-20' }),
    { id: 9, body: 'no marker here' },
    { id: 10, body: `${markerLine({ machine: 'dddd3333', ...period })}\nnot json` },
  ]);
  const merged = mergePosts(readPosts({ issue: '7', repo: 'o/r', ...period, api: gh.api }));
  assert.deepEqual(merged.machines, ['aaaa0000', 'bbbb1111']);
  assert.deepEqual(merged.versions.map(v => [v.version, v.machines, v.roles[0].calls, v.roles[0].stops, v.reasons[0]?.stops ?? 0]),
    [['unknown', ['aaaa0000'], 1, 0, 0], ['v1', ['aaaa0000', 'bbbb1111'], 16, 3, 3], ['v2', ['bbbb1111'], 4, 4, 4]]);
  assert.equal(merged.warning, '2 plugin versions were in use in the period: v1, v2');
  const text = mergedReport(merged, period);
  assert.match(text, /^Warning: 2 plugin versions/m);
  assert.match(text, /^Plugin version v1 \(machines aaaa0000, bbbb1111\)$/m);
  assert.match(text, /^ {2}main +16 +16 +3 +18\.8 %$/m);
  assert.equal(mergePosts([parsePost(post('aaaa0000', [version('v1', 1, 0)]).body)]).warning, null);
});

test('aliases and private names come from the machine-local config, and a bad private-name line stops the post', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-share-'));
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

test('share options: an issue number, owner/repo, and one mode at a time', () => {
  assert.deepEqual(shareArgs(['--post', '12', '-R', 'o/r', '--json']), { post: '12', merge: null, repo: 'o/r', rest: ['--json'] });
  assert.equal(shareArgs(['--merge', '3']).repo, 'bfcarrasco/bstack');
  const fails = (args, message) => {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, message);
  };
  fails(['--post', 'abc'], /abc is not an issue number/);
  fails(['--post', '1', '--merge', '2'], /--post and --merge do not go together/);
  fails(['-R', 'o/r'], /-R goes with --post or --merge/);
  fails(['--merge', '1', '-R', 'not a repo'], /-R needs owner\/repo/);
  fails(['--post'], /--post needs a value/);
});

test('a harness problem detail is scrubbed like a refusal reason before it is posted', () => {
  const summary = { harness: { laneResults: 1, kinds: [{ kind: 'script_failed', count: 1, problems: [{ ticket: 7, detail: 'checks.mjs failed on /home/u/acme-shop/a.js in acme-shop' }] }] } };
  const posted = anonymise(summary, { aliases: { 'acme-shop': 'shop' }, privateNames: [] });
  assert.equal(posted.harness.kinds[0].problems[0].detail, 'checks.mjs failed on <x> in <x>');
});
