// #398: a judge that is not a Claude Code subagent checks and posts its verdict by command.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../plugins/bstack/scripts/antigravity-plugin.mjs';
import { deliver, envAuthor, verdictCheck, verdictPost } from '../plugins/bstack/scripts/verdict.mjs';
import { authorOf, sessionKey, statusArgs, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const SHA = 'c'.repeat(40);
const PR7 = 'https://github.com/o/r/pull/7';
const VERDICT = fileURLToPath(new URL('../plugins/bstack/scripts/verdict.mjs', import.meta.url));
const DECIDE = fileURLToPath(new URL('../plugins/bstack/scripts/decide.mjs', import.meta.url));
const LINE = ['bstack', 'judge'].join('-');

const block = findings => `\n\`\`\`json bstack-findings\n${JSON.stringify(findings)}\n\`\`\`\n`;
const PASSING = `PR 7 in o/r works.${block([])}${LINE}: PASS pr=7 sha=${SHA}`;
const REGRESSION = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
const MALFORMED = `Broken.${block([{ id: 'X', title: '', reproduction: 'node t.mjs', base: 'pass', head: 'fail', blocks: 'regression' }])}${LINE}: FAIL pr=7 sha=${SHA}`;
const AUTHOR = { provider: 'antigravity', model: 'gemini-4-carbon', session: '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b' };

function recording(head = SHA) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    if (args[1] === 'view') return JSON.stringify({ number: 7, url: PR7, headRefOid: head, baseRefName: 'main', comments: [] });
    return args[1] === 'comment' ? `${PR7}#issuecomment-99` : '';
  };
  return { gh, calls, posts: () => calls.filter(a => a[1] === 'comment' || String(a[1]).includes('/statuses/')) };
}

const field = (args, name) => args.find(a => String(a).startsWith(`${name}=`))?.slice(name.length + 1);
const statusOf = calls => calls.find(a => String(a[1]).includes('/statuses/'));
const commentFile = calls => calls.find(a => a[1] === 'comment');

test('#398: the command posts the same comment and status as the Claude Code hook for the same report', () => {
  const hook = recording();
  const bodies = [];
  const keep = calls => (cwd, args, input) => { if (args[1] === 'comment') bodies.push(input); return calls.gh(cwd, args); };
  deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: PASSING }, { gh: keep(hook), read: () => [], save: () => assert.fail('nothing should be saved') });
  const command = recording();
  const out = verdictPost({ report: PASSING, cwd: '/repo' }, { gh: keep(command), save: () => assert.fail('nothing should be saved') });
  assert.deepEqual(out, { posted: PR7 });
  assert.deepEqual(command.calls.map(a => a[1]), hook.calls.map(a => a[1]));
  assert.deepEqual(statusOf(command.calls), statusOf(hook.calls));
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1], bodies[0]);
  assert.equal(field(statusOf(command.calls), 'description'), 'PASS pr=7');
});

test('#398: a malformed report posts nothing and lists each problem', () => {
  const github = recording();
  const out = verdictPost({ report: MALFORMED, cwd: '/repo', by: AUTHOR }, { gh: github.gh, save: () => assert.fail('nothing should be saved') });
  assert.deepEqual(out.refused, ['finding 1: id must be F followed by a number.', 'finding 1: title must be a non-empty string.']);
  assert.match(out.ask, /End the report with this block/);
  assert.deepEqual(github.calls, []);
  assert.deepEqual(verdictCheck({ report: MALFORMED, cwd: '/repo' }, { gh: github.gh }).refused, out.refused);
  const lineless = verdictPost({ report: 'Looks fine to me.', cwd: '/repo' }, { gh: github.gh });
  assert.deepEqual(lineless.refused, ['The bstack:judge report has no result line.']);
  assert.match(lineless.ask, /Then run the verdict command again\.$/);
});

test('#398: a result line the findings block disagrees with is refused, not corrected silently', () => {
  const github = recording();
  const out = verdictPost({ report: `Fine.${block([REGRESSION])}${LINE}: PASS pr=7 sha=${SHA}`, cwd: '/repo' }, { gh: github.gh });
  assert.match(out.refused.join(' '), /result line says PASS, but the findings block makes it FAIL/);
  assert.deepEqual(github.posts(), []);
});

test('#398: a head that moved past the judged SHA is refused with what to do', () => {
  const github = recording('d'.repeat(40));
  const moved = (cwd, args) => (args[0] === 'api' && args[1] !== 'graphql' ? JSON.stringify([]) : github.gh(cwd, args));
  const out = verdictPost({ report: PASSING, cwd: '/repo' }, { gh: moved });
  assert.match(out.refused[0], /head changed while the judge ran/);
  assert.match(out.ask, /end with the line for the new SHA/);
  assert.deepEqual(github.posts(), []);
});

test('#398: check reads the PR and posts nothing', () => {
  const github = recording();
  assert.deepEqual(verdictCheck({ report: PASSING, cwd: '/repo' }, { gh: github.gh }), { ok: true, pr: '7', repo: 'o/r', sha: SHA, result: 'PASS' });
  assert.deepEqual(github.posts(), []);
});

test('#398: the status names provider, model and session, and the gate still reads its result', () => {
  const github = recording();
  verdictPost({ report: PASSING, cwd: '/repo', by: AUTHOR }, { gh: github.gh });
  const description = field(statusOf(github.calls), 'description');
  assert.equal(description, `PASS pr=7 by=antigravity/gemini-4-carbon/${AUTHOR.session}`);
  assert.deepEqual(authorOf(description).by, AUTHOR);
  const status = { sha: SHA, context: 'bstack/judge', description, targetUrl: field(statusOf(github.calls), 'target_url'), createdAt: '2026-12-10T10:00:00Z' };
  assert.match(statusRecords([status], PR7)[0].body, new RegExp(`^${LINE}: PASS sha=${SHA}$`, 'm'));
});

test('#398: the description stays within 140 characters, and the result gives way before the author', () => {
  const long = { provider: 'p'.repeat(50), model: 'm'.repeat(80), session: 's'.repeat(80) };
  const missing = 'a device lab with an iPhone 15, an Android tablet and a Windows laptop with a touch screen and a pen';
  const cases = [
    [{ result: 'UNPROVEN', tier: 2, missing }, null, '', null],
    [{ result: 'UNPROVEN', tier: 2, missing }, null, '', '2026-12-10T09:00:00.000Z'],
    [{ result: 'PASS+NOTES', tier: 2, blocking: 99 }, 'e'.repeat(40), 'orchestrator-ok judge=', null],
    [{ result: 'UNPROVEN', tier: 2, missing }, 'e'.repeat(40), 'orchestrator-ok judge=', null],
  ];
  for (const [result, carried, lead, at] of cases) {
    const description = field(statusArgs('https://github.com/o/r/pull/12345', SHA, 'judge', result, carried, null, lead, at, long), 'description');
    assert.ok(description.length <= 140, `${description.length}: ${description}`);
    assert.match(description, / pr=12345( by=\S+)?$/);
  }
  const roomy = field(statusArgs(PR7, SHA, 'judge', { result: 'UNPROVEN', missing }, null, null, '', null, AUTHOR), 'description');
  assert.ok(roomy.endsWith(` pr=7 by=antigravity/gemini-4-carbon/${AUTHOR.session}`), roomy);
  assert.equal(field(statusArgs(PR7, SHA, 'judge', { result: 'PASS' }, null, null, '', null, { provider: 'claude-code' }), 'description'), 'PASS pr=7 by=claude-code/?/?');
  assert.deepEqual(authorOf('PASS pr=7 by=claude-code/?/?').by, { provider: 'claude-code', model: null, session: null });
});

test('#416: a late post of a saved verdict keeps the session, giving up the model and then the provider before it', () => {
  const missing = 'a device lab with an iPhone 15, an Android tablet and a Windows laptop with a touch screen and a pen';
  const at = '2026-12-10T09:00:00.000Z';
  const longest = { provider: 'p'.repeat(16), model: 'm'.repeat(32), session: 's'.repeat(40) };
  const author = (result, by, pr = 12345) => {
    const description = field(statusArgs(`https://github.com/o/r/pull/${pr}`, SHA, 'judge', result, null, null, '', at, by), 'description');
    assert.ok(description.length <= 140, `${description.length}: ${description}`);
    return authorOf(description).by;
  };
  assert.deepEqual(author({ result: 'PASS+NOTES', tier: 2 }, AUTHOR), AUTHOR);
  assert.deepEqual(author({ result: 'FAIL', tier: 2, blocking: 12 }, AUTHOR), AUTHOR);
  assert.deepEqual(author({ result: 'UNPROVEN', tier: 2, missing }, AUTHOR), { ...AUTHOR, model: null });
  assert.deepEqual(author({ result: 'UNPROVEN', tier: 2, missing }, longest), { ...longest, model: null });
  assert.deepEqual(author({ result: 'UNPROVEN', tier: 2, missing }, longest, 1234567), { provider: null, model: null, session: longest.session });
});

test('#398: a long session id, such as a T3 Code thread id, is recorded as a hash that tells threads apart', () => {
  const thread = n => `thread:delegated-task:command%3Amcp%3A${'1'.repeat(36)}%3Adelegate-task%3A${String(n).repeat(36)}`;
  assert.match(sessionKey(thread(2)), /^sha256:[0-9a-f]{24}$/);
  assert.notEqual(sessionKey(thread(2)), sessionKey(thread(3)));
  assert.equal(sessionKey(AUTHOR.session), AUTHOR.session);
  assert.equal(sessionKey('a b'), sessionKey(' a b '));
  const description = field(statusArgs(PR7, SHA, 'judge', { result: 'PASS' }, null, null, '', null, { ...AUTHOR, session: thread(2) }), 'description');
  assert.equal(authorOf(description).by.session, sessionKey(thread(2)));
});

test('#398: the Claude Code hook records the judge subagent and the model from its transcript', () => {
  const github = recording();
  const transcript = [
    { type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: PASSING }] } },
  ];
  deliver({ agent_type: 'bstack:judge', agent_id: 'a1c01c7750e4db5d2', session_id: 'builder-session', cwd: '/repo' }, { gh: github.gh, read: () => transcript, save: () => assert.fail('nothing should be saved') });
  assert.equal(field(statusOf(github.calls), 'description'), 'PASS pr=7 by=claude-code/claude-opus-5-5/a1c01c7750e4db5d2');
});

test('#398: a verdict saved during an outage keeps its author for the guard to post', () => {
  const saved = [];
  const down = () => { throw new Error('Command failed: gh pr view 7\nerror connecting to api.github.com\n'); };
  const out = verdictPost({ report: PASSING, cwd: '/repo', by: AUTHOR }, { gh: down, save: e => saved.push(e) });
  assert.deepEqual(out.saved, { repo: 'o/r', pr: '7', sha: SHA });
  assert.deepEqual(saved[0].by, AUTHOR);
});

test('#398: the author comes from the environment when the caller names none', () => {
  assert.deepEqual(envAuthor({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' }), { provider: 'claude-code', model: null, session: 'abc' });
  assert.deepEqual(envAuthor({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc', T3CODE_THREAD_ID: 't3' }).session, 't3');
  assert.deepEqual(envAuthor({}), { provider: null, model: null, session: null });
});

// gh is node itself under that name, so `gh pr ...` and `gh api ...` run the files pr and api in the cwd.
function fakeGh() {
  const dir = tempFolder('bstack-verdict-command-');
  const bin = path.join(dir, 'bin');
  const work = path.join(dir, 'work');
  const log = path.join(dir, 'gh.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(work);
  const gh = path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh');
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, gh);
  else fs.symlinkSync(process.execPath, gh);
  const record = cmd => `require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(cmd)} + ' ' + process.argv.slice(2).join(' ') + '\\n');\n`;
  const view = JSON.stringify({ number: 7, url: PR7, headRefOid: SHA, baseRefName: 'main', comments: [] });
  const body = path.join(dir, 'body.md');
  const keepBody = `if (process.argv[2] === 'comment') { require('fs').writeFileSync(${JSON.stringify(body)}, require('fs').readFileSync(0)); process.stdout.write(${JSON.stringify(`${PR7}#issuecomment-99`)}); }\n`;
  fs.writeFileSync(path.join(work, 'pr'), `${record('pr')}${keepBody}if (process.argv[2] === 'view') process.stdout.write(${JSON.stringify(view)});\n`);
  fs.writeFileSync(path.join(work, 'api'), record('api'));
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: dir, USERPROFILE: dir, CLAUDECODE: '', T3CODE_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '' };
  const reportFile = text => { const file = path.join(dir, 'report.md'); fs.writeFileSync(file, text); return file; };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  const posted = () => (fs.existsSync(body) ? fs.readFileSync(body, 'utf8') : '');
  return { dir, work, env, reportFile, calls, posted };
}

test('#512: with no writable temp folder the stop hook still posts a FAIL on the PR and tells the session', () => {
  const { dir, work, env, calls, posted } = fakeGh();
  const full = path.join(dir, 'full-temp');
  fs.writeFileSync(full, '');
  const tempAtQuota = { ...env, TMPDIR: full, TEMP: full, TMP: full };
  const failing = `PR 7 in o/r breaks checkout.${block([REGRESSION])}${LINE}: FAIL pr=7 sha=${SHA}`;
  const run = spawnSync(process.execPath, [VERDICT], { cwd: work, env: tempAtQuota, encoding: 'utf8', input: JSON.stringify({ agent_type: 'bstack:judge', cwd: work, last_assistant_message: failing }) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).systemMessage, `bstack: verdict posted on ${PR7}`);
  assert.match(calls(), /^pr comment https:\/\/github\.com\/o\/r\/pull\/7 -R o\/r --body-file -$/m);
  assert.match(posted(), new RegExp(`^bstack-judge: FAIL (tier=\\d )?blocking=1 sha=${SHA}$`, 'm'));
  assert.match(calls(), new RegExp(`^api repos/o/r/statuses/${SHA} -f state=failure `, 'm'));
});

test('#512: with no writable temp folder the guard still posts a saved verdict at the merge', () => {
  const { dir, work, env, calls, posted } = fakeGh();
  const full = path.join(dir, 'full-temp');
  fs.writeFileSync(full, '');
  const guard = new URL('../plugins/bstack/scripts/guard.mjs', import.meta.url).href;
  const script = `const { realDeps } = await import(${JSON.stringify(guard)}); realDeps.postComment(process.cwd(), ${JSON.stringify(PR7)}, 'saved verdict body');`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: work, env: { ...env, TMPDIR: full, TEMP: full, TMP: full }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(calls(), new RegExp(`^pr comment ${PR7.replace(/[./]/g, '\\$&')} --body-file -$`, 'm'));
  assert.equal(posted(), 'saved verdict body');
});

test('#398: verdict.mjs post with a report file posts the comment and the status, exit 0', () => {
  const { work, env, reportFile, calls } = fakeGh();
  const run = spawnSync(process.execPath, [VERDICT, 'post', reportFile(PASSING), '--provider', 'antigravity', '--model', 'gemini-4-carbon', '--session', 'thread-1'], { cwd: work, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { posted: PR7 });
  assert.match(calls(), /^pr comment https:\/\/github\.com\/o\/r\/pull\/7 -R o\/r --body-file -$/m);
  assert.match(calls(), new RegExp(`^api repos/o/r/statuses/${SHA} -f state=success -f context=bstack/judge -f description=PASS pr=7 by=antigravity/gemini-4-carbon/thread-1 `, 'm'));
});

const PLUGIN = tempFolder('bstack-verdict-antigravity-');
after(() => fs.rmSync(PLUGIN, { recursive: true, force: true }));

test('#416: an Antigravity judge that runs its skill\'s command with the id the session-start hook gave it is recorded by that id', () => {
  const { out } = build(path.join(PLUGIN, 'plugin'), fileURLToPath(new URL('../plugins/bstack', import.meta.url)));
  const { work, env, reportFile, calls } = fakeGh();
  const conversationId = AUTHOR.session;
  const hook = spawnSync(process.execPath, ['./hooks/session-start.mjs'], { cwd: out, env, encoding: 'utf8', input: JSON.stringify({ conversationId, rootConversationId: conversationId }) });
  const context = JSON.parse(hook.stdout).injectSteps[0].systemMessage.systemMessage;
  const given = /conversation id: `([^`]+)`/.exec(context)?.[1];
  const skill = fs.readFileSync(path.join(out, 'skills', 'judge', 'SKILL.md'), 'utf8');
  const filled = { '<report-file>': reportFile(PASSING), '<owner/repo>': 'o/r', '<your model>': AUTHOR.model, '<your conversation id>': given };
  const args = /verdict\.mjs" (post .*)$/m.exec(skill)[1].match(/<[^>]+>|\S+/g).map(a => filled[a] ?? a);
  const run = spawnSync(process.execPath, [path.join(out, 'scripts', 'verdict.mjs'), ...args], { cwd: work, env: { ...env, T3CODE_THREAD_ID: 't3-thread' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(calls(), new RegExp(` -f description=PASS pr=7 by=antigravity/${AUTHOR.model}/${conversationId} `));
});

test('#398: verdict.mjs post with a malformed report posts nothing, exits 1 and prints each problem', () => {
  const { work, env, reportFile, calls } = fakeGh();
  const run = spawnSync(process.execPath, [VERDICT, 'post', reportFile(MALFORMED)], { cwd: work, env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^- finding 1: id must be F followed by a number\.$/m);
  assert.match(run.stderr, /^- finding 1: title must be a non-empty string\.$/m);
  assert.equal(calls(), '');
});

test('#398: decide.mjs runs verdict.check with a JSON request', () => {
  const { work, env } = fakeGh();
  const run = spawnSync(process.execPath, [DECIDE, 'verdict.check'], { input: JSON.stringify({ report: PASSING, cwd: work }), cwd: work, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { ok: true, pr: '7', repo: 'o/r', sha: SHA, result: 'PASS' });
});

test('#398: verdict.mjs without an action or a report file prints its usage and exits 1', () => {
  const run = spawnSync(process.execPath, [VERDICT, 'post'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /usage: verdict\.mjs <check\|post> <report-file>/);
});

const MISUSES = [
  ['no report file', ['post'], /^bstack verdict: usage: verdict\.mjs <check\|post> <report-file>/],
  ['an unknown action', ['publish', 'report.md'], /^bstack verdict: usage: verdict\.mjs <check\|post> <report-file>/],
  ['a missing report file', ['post', 'no-such-report.md'], /^bstack verdict: ENOENT: .*no-such-report\.md/],
  ['an unknown option', ['post', 'report.md', '--nope'], /^bstack verdict: .*--nope/],
];
for (const [misuse, args, message] of MISUSES) {
  test(`#408: verdict.mjs with ${misuse} names the command, not a hook, and exits 1`, () => {
    const { work, env, calls } = fakeGh();
    const run = spawnSync(process.execPath, [VERDICT, ...args], { input: '{}', cwd: work, env, encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, message);
    assert.doesNotMatch(run.stderr, /hook failed/);
    assert.equal(calls(), '');
  });
}

test('#408: a failure in the SubagentStop hook still says the hook failed', () => {
  const run = spawnSync(process.execPath, [VERDICT], { input: 'not json', encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(run.stderr, /^bstack verdict hook failed: /);
  assert.match(JSON.parse(run.stdout).systemMessage, /^bstack: the verdict hook failed \(.+\), so the judge's verdict may not be posted\. Run a fresh bstack:judge agent for it\.$/);
});
