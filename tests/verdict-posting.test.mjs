// #238: posting judge results, as the SubagentStop hook does it.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliver } from '../plugins/bstack/scripts/verdict.mjs';
import { commentBody, commentResult, computeResult, parseReport, readFindings, statusArgs, statusResults } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const SHA = 'c'.repeat(40);
const PR = 'https://github.com/o/r/pull/7';
const VERDICT = fileURLToPath(new URL('../plugins/bstack/scripts/verdict.mjs', import.meta.url));
const COMMENT = `${PR}#issuecomment-11`;
const resultOf = body => { const { sha, at, ...result } = commentResult({ body }); assert.equal(sha, SHA); return result; };
const FORBIDDEN = 'Command failed: gh api repos/o/r/statuses/x\ngh: Resource not accessible by personal access token (HTTP 403)';

const block = value => `\n\`\`\`json bstack-findings\n${JSON.stringify(value)}\n\`\`\`\n`;
const NONE = block([]);
const finding = (n, blocks = 'no') => ({ id: `F${n}`, title: `Finding ${n} about the cart total`, reproduction: `node --test tests/cart-${n}.test.mjs`, base: 'pass', head: blocks === 'no' ? 'pass' : 'fail', blocks });
const judgeLine = (result = 'PASS') => `bstack-judge: ${result} pr=7 sha=${SHA}`;

// GitHub as the hook sees it: the PR, an empty status read and diff, and the two posts.
function hookGitHub({ commentFails = null, statusFails = null } = {}) {
  const comments = [];
  const gh = (_cwd, args, input) => {
    if (args[1] === 'view') return JSON.stringify({ number: 7, url: PR, headRefOid: SHA, comments: [] });
    if (args[1] === 'comment') {
      if (commentFails) throw commentFails;
      comments.push(input);
      return COMMENT;
    }
    if (args[0] === 'api' && args[1].includes('/statuses/') && statusFails) throw statusFails;
    return '';
  };
  return { gh, comments };
}

const judged = report => ({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: report });
const PROMPT = { type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } };
const run = (report, github, entries = [PROMPT]) => deliver(judged(report), { gh: github.gh, names: { patterns: [], invalid: [] }, read: () => entries });

const field = (args, name) => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
const asStatus = (args, createdAt) => ({ sha: args[1].split('/').at(-1), context: field(args, 'context'), description: field(args, 'description'), targetUrl: field(args, 'target_url'), createdAt });

test('#248: a findings block too large for one comment is shortened, keeping every blocking finding readable', () => {
  const findings = Array.from({ length: 600 }, (_, i) => finding(i + 1, i < 40 ? 'regression' : 'no'));
  const report = `${'Checked it all. '.repeat(400)}${block(findings)}${judgeLine('FAIL')}`;
  const parsed = parseReport(report);
  const body = commentBody(computeResult(parsed).result, SHA, parsed.body);
  assert.ok(body.length <= 65536, `body has ${body.length} characters`);
  const back = readFindings(body);
  assert.equal(back.error, undefined);
  assert.deepEqual(back.findings.filter(f => f.blocks !== 'no').map(f => f.id), findings.slice(0, 40).map(f => f.id));
  assert.match(body, /560 non-blocking findings left out/);
});

test('#248: a long report quoting an opening findings fence in its prose is read back after the middle is cut', () => {
  const quoted = `The last run printed\n\`\`\`json bstack-findings\n${'{"id": "F9"},\n'.repeat(4000)}\`\`\`\n`;
  const report = `${quoted}${'Long notes. '.repeat(5000)}${block([finding(1)])}${judgeLine('PASS+NOTES')}`;
  const parsed = parseReport(report);
  const body = commentBody(computeResult(parsed).result, SHA, parsed.body);
  assert.match(body, /characters cut/);
  assert.deepEqual(readFindings(body).findings?.map(f => f.id), ['F1']);
});

test('#248: a missing text that contains carried-from= is read back from the comment and the status', () => {
  const parsed = parseReport(`Could not run it.${block({ findings: [], missing: 'the lab device; see carried-from=lab notes' })}${judgeLine('UNPROVEN')}`);
  const { result } = computeResult(parsed);
  const posted = resultOf(commentBody(result, SHA, parsed.body));
  assert.equal(posted?.result, 'UNPROVEN');
  assert.match(posted.missing, /lab device/);
  const [record] = statusResults([asStatus(statusArgs(PR, SHA, result, { commentUrl: COMMENT }), '2026-11-22T10:00:00Z')], PR);
  assert.equal(record?.result, 'UNPROVEN');
});

test('an empty reproduction is refused, so the judge is asked to restate', () => {
  for (const reproduction of ['', '   ']) {
    const read = readFindings(block([{ ...finding(1), reproduction }]));
    assert.match(read.error ?? '', /F1: reproduction must be/, JSON.stringify(reproduction));
  }
  const parsed = parseReport(`${block([{ ...finding(1), reproduction: '' }])}${judgeLine()}`);
  assert.equal(computeResult(parsed).ask, 'restate');
});

test('PR 293 F1: a missing text too large for one comment is shortened, and shortening ends', () => {
  const parsed = parseReport(`Could not run it.${block({ findings: [finding(1)], missing: 'x '.repeat(40000) })}${judgeLine('UNPROVEN')}`);
  const body = commentBody(computeResult(parsed).result, SHA, parsed.body);
  assert.ok(body.length <= 65536, `body has ${body.length} characters`);
  const back = readFindings(body);
  assert.deepEqual(back.findings, []);
  assert.match(back.missing, /^x x /);
  assert.match(body, /1 non-blocking findings left out, long fields cut/);
});

test('PR 293 F2: GitHub URLs that name a worktree path are posted unchanged', () => {
  const url = 'https://github.com/o/r/blob/main/.claude/worktrees/agent-x/README.md';
  const github = hookGitHub();
  run(`See ${url} and http://example.com/a/.claude/worktrees/b.${NONE}${judgeLine()}`, github);
  assert.ok(github.comments[0].includes(`See ${url} and http://example.com/a/.claude/worktrees/b.`), github.comments[0]);
});

test('PR 293 F4: machine paths after file:/// or a colon are replaced; web URLs are not', () => {
  const home = os.homedir();
  const slashed = home.replace(/\\/g, '/');
  const frame = `file:///${slashed.replace(/^\//, '')}/dev/acme/.claude/worktrees/agent-x/a.mjs:1:1`;
  const outside = 'file:///srv/acme/.claude/worktrees/agent-y/b.mjs:2:3';
  const labelled = `path:${path.join(home, 'dev', 'acme', 'c.mjs')}`;
  const web = 'https://github.com/o/r/blob/main/.claude/worktrees/agent-x/README.md https://example.com/~u/.claude/worktrees/z/d.md';
  const github = hookGitHub();
  run(`at ${frame}\nat ${outside}\n${labelled}\n${web}\n${NONE}${judgeLine()}`, github);
  const [body] = github.comments;
  for (const raw of [home, slashed, 'srv/acme']) assert.ok(!body.includes(raw), `${raw} is in the posted report:\n${body}`);
  assert.match(body, /at file:\/\/\/?<worktree>\/a\.mjs:1:1/);
  assert.match(body, /at file:\/\/\/?<worktree>\/b\.mjs:2:3/);
  assert.ok(body.includes(`path:~${path.sep}dev${path.sep}acme${path.sep}c.mjs`), body);
  assert.ok(body.includes(web), body);
});

test('the posted report names no absolute machine path: home, scratch dir and worktrees become placeholders', () => {
  const home = os.homedir();
  const worktree = path.join(home, 'dev', 'acme', '.claude', 'worktrees', 'agent-a1b2');
  const scratch = path.join(os.tmpdir(), 'claude', '36fbc147', 'session-1', 'scratchpad');
  const inWorktree = path.join(worktree, 'src', 'cart.mjs');
  const inScratch = path.join(scratch, 'repro.mjs');
  const inHome = path.join(home, 'notes', 'run.log');
  const findings = [{ ...finding(1), reproduction: `node ${inScratch} ${inWorktree}`, title: `log in ${inHome}` }];
  const github = hookGitHub();
  run(`Ran ${inScratch} in ${worktree}; output at ${inHome}.${block(findings)}${judgeLine('PASS+NOTES')}`, github);
  const [body] = github.comments;
  for (const raw of [home, home.replace(/\\/g, '/'), JSON.stringify(home).slice(1, -1), os.tmpdir()]) assert.ok(!body.includes(raw), `${raw} is in the posted report`);
  const sep = path.sep;
  assert.ok(body.includes(`Ran <scratchpad>${sep}repro.mjs in <worktree>; output at ~${sep}notes${sep}run.log.`), body);
  const back = readFindings(body);
  assert.equal(back.findings[0].reproduction, `node <scratchpad>${sep}repro.mjs <worktree>${sep}src${sep}cart.mjs`);
  assert.equal(back.findings[0].title, `log in ~${sep}notes${sep}run.log`);
});

test('#296: every judge comment body fits GitHub, whatever follows the findings block or however large it is', () => {
  const report = `Could not run it.${block({ findings: [finding(1)], missing: 'x '.repeat(40000) })}${judgeLine('UNPROVEN')}`;
  const parsed = parseReport(report);
  const { result } = computeResult(parsed);
  const reports = {
    'the whole report with its result line': report,
    'notes after the findings block': `${parsed.body}\n\nNotes after the block.`,
    'an unreadable findings block': `\`\`\`json bstack-findings\n{"missing": "${'x '.repeat(40000)}\n\`\`\``,
    'long prose and a long missing text': `${'Long notes. '.repeat(20000)}${parsed.body}`,
  };
  for (const [name, text] of Object.entries(reports)) {
    const body = commentBody(result, SHA, text);
    assert.ok(body.length <= 65536, `${name}: body has ${body.length} characters`);
    assert.equal(resultOf(body).result, 'UNPROVEN', name);
  }
});

const PASS_REPORT = `Works.${NONE}${judgeLine()}`;
const FAIL_REPORT = `Broken.${block([finding(1, 'regression')])}${judgeLine('FAIL')}`;

test('#900: a judge that did not hand back is asked once to tell its session what was not posted', () => {
  const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const github = hookGitHub({ commentFails: full });
  const asked = run(FAIL_REPORT, github);
  assert.equal(asked.decision, 'block');
  const [line, ask] = asked.reason.split('\n');
  assert.equal(line, `bstack: nothing was posted for ${PR}. this machine could not post the comment (ENOSPC: no space left on device, write). Run a fresh bstack:judge agent for it.`);
  assert.match(ask, /Answer with the line above alone/);
  const feedback = { type: 'user', message: { role: 'user', content: `Stop hook feedback:\n${asked.reason}` } };
  const recovered = hookGitHub();
  assert.equal(run(line, recovered, [PROMPT, feedback]), null, 'the judge may end');
  assert.deepEqual(recovered.comments, []);
  const again = { type: 'user', message: { role: 'user', content: 'Judge it again.' } };
  assert.equal(run(FAIL_REPORT, recovered, [PROMPT, feedback, again]).systemMessage, `bstack: verdict posted on ${PR}`, 'continued later, its verdict is posted');
});

test('#900: a judge that read the words of that request in a file still gets its verdict posted', () => {
  const { reason } = run(PASS_REPORT, hookGitHub({ commentFails: new Error(FORBIDDEN) }));
  const read = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: reason }] } };
  const github = hookGitHub();
  assert.equal(run(PASS_REPORT, github, [PROMPT, read]).systemMessage, `bstack: verdict posted on ${PR}`);
  assert.equal(github.comments.length, 1);
});

test('#900: when only the status fails the session hears whether the posted comment blocks', () => {
  const failing = () => hookGitHub({ statusFails: new Error(FORBIDDEN) });
  assert.match(run(FAIL_REPORT, failing()).reason, /^bstack: only the comment was posted for .* GitHub refused the status \(gh: Resource not accessible.*\)\. The FAIL in it still blocks the merge: fix it\.\n/);
  assert.match(run(PASS_REPORT, failing()).reason, /^bstack: only the comment was posted for .*The merge gate does not read it: run a fresh bstack:judge agent for it\.\n/);
});

// gh is node itself under that name, so `gh pr ...` and `gh api ...` run the files pr and api in the cwd.
function fakeGh() {
  const dir = tempFolder('bstack-verdict-command-');
  const bin = path.join(dir, 'bin');
  const work = path.join(dir, 'work');
  const log = path.join(dir, 'gh.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(work);
  const gh = path.join(bin, 'gh');
  fs.symlinkSync(process.execPath, gh);
  const record = cmd => `require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(cmd)} + ' ' + process.argv.slice(2).join(' ') + '\\n');\n`;
  const view = JSON.stringify({ number: 7, url: PR, headRefOid: SHA, baseRefName: 'main', comments: [] });
  const body = path.join(dir, 'body.md');
  const keepBody = `if (process.argv[2] === 'comment') { require('fs').writeFileSync(${JSON.stringify(body)}, require('fs').readFileSync(0)); process.stdout.write(${JSON.stringify(`${PR}#issuecomment-99`)}); }\n`;
  fs.writeFileSync(path.join(work, 'pr'), `${record('pr')}${keepBody}if (process.argv[2] === 'view') process.stdout.write(${JSON.stringify(view)});\n`);
  fs.writeFileSync(path.join(work, 'api'), record('api'));
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: dir, USERPROFILE: dir };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  const posted = () => (fs.existsSync(body) ? fs.readFileSync(body, 'utf8') : '');
  return { dir, work, env, calls, posted };
}

test('#512: with no writable temp folder the stop hook still posts a FAIL on the PR and tells the session', () => {
  const { dir, work, env, calls, posted } = fakeGh();
  const full = path.join(dir, 'full-temp');
  fs.writeFileSync(full, '');
  const tempAtQuota = { ...env, TMPDIR: full, TEMP: full, TMP: full };
  const failing = `PR 7 in o/r breaks checkout.${block([finding(1, 'regression')])}${judgeLine('FAIL')}`;
  const run = spawnSync(process.execPath, [VERDICT], { cwd: work, env: tempAtQuota, encoding: 'utf8', input: JSON.stringify({ agent_type: 'bstack:judge', cwd: work, last_assistant_message: failing }) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).systemMessage, `bstack: verdict posted on ${PR}`);
  assert.match(calls(), /^pr comment https:\/\/github\.com\/o\/r\/pull\/7 -R o\/r --body-file -$/m);
  assert.match(posted(), new RegExp(`^bstack-judge: FAIL (tier=\\d )?blocking=1 sha=${SHA}$`, 'm'));
  assert.match(calls(), new RegExp(`^api repos/o/r/statuses/${SHA} -f state=failure `, 'm'));
});

test('#512: with no writable temp folder land and the guard still post their comments', () => {
  const { dir, work, env, calls, posted } = fakeGh();
  const full = path.join(dir, 'full-temp');
  fs.writeFileSync(full, '');
  const guard = new URL('../plugins/bstack/scripts/guard.mjs', import.meta.url).href;
  const script = `const { realDeps } = await import(${JSON.stringify(guard)}); realDeps.postComment(process.cwd(), ${JSON.stringify(PR)}, 'comment body');`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: work, env: { ...env, TMPDIR: full, TEMP: full, TMP: full }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(calls(), new RegExp(`^pr comment ${PR.replace(/[./]/g, '\\$&')} --body-file -$`, 'm'));
  assert.equal(posted(), 'comment body');
});

test('#408: a failure in the SubagentStop hook still says the hook failed', () => {
  const run = spawnSync(process.execPath, [VERDICT], { input: 'not json', encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(run.stderr, /^bstack verdict hook failed: /);
  assert.match(JSON.parse(run.stdout).systemMessage, /^bstack: the verdict hook failed \(.+\), so the judge's verdict may not be posted\. Run a fresh bstack:judge agent for it\.$/);
});
