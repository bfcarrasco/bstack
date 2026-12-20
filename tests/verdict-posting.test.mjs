// #238: posting judge results, as the SubagentStop hook and the merge gate do it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { deliver } from '../plugins/bstack/scripts/verdict.mjs';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { commentBody, computeResult, latestFor, parseReport, readFindings, statusArgs, statusRecords, timeOf } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const SHA = 'c'.repeat(40);
const PR = 'https://github.com/o/r/pull/7';
const COMMENT = `${PR}#issuecomment-11`;
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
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
const run = (report, github, saved = []) => deliver(judged(report), { gh: github.gh, read: () => [{ type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } }], save: e => saved.push(e), now: () => '2026-11-22T09:00:00.000Z' });

// The merge gate with saved entries: CI green, a code diff, statuses as given.
function gate(entries, { statusFails = null, commentFails = null, comments = [], statuses = [] } = {}) {
  const posted = [];
  const written = [];
  const removed = [];
  const deps = {
    git: () => { throw new Error('no git'); },
    readFile: () => null,
    pending: { list: () => entries.map((entry, i) => ({ file: `f${i}`, entry })), remove: f => removed.push(f) },
    postComment: (_cwd, url, body) => {
      if (commentFails) throw commentFails;
      posted.push(body);
    },
    postStatus: (_cwd, prUrl, sha, kind, result, carriedFrom, commentUrl, at) => {
      if (statusFails) throw statusFails;
      written.push(statusArgs(prUrl, sha, kind, result, carriedFrom, commentUrl, '', at));
    },
    gh: (_cwd, args) => {
      if (args[1] === 'view') return JSON.stringify({ number: 7, url: PR, headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments });
      if (args[1] === 'diff') return 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
      if (args[1] === 'graphql') return statuses.map(s => JSON.stringify(s)).join('\n');
      if (args.at(-1) === 'repos/o/r') return 'o/r';
      throw new Error('gh: Not Found (HTTP 404)');
    },
  };
  const reason = decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 7 -R o/r --squash' }, cwd: '/repo' }, deps);
  return { reason, posted, written, removed };
}

const field = (args, name) => args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
const asStatus = (args, createdAt) => ({ sha: args[1].split('/').at(-1), context: field(args, 'context'), description: field(args, 'description'), targetUrl: field(args, 'target_url'), createdAt });

test('#233: a status post GitHub refuses for good falls back to the comment, says so, and does not refuse every later merge', () => {
  const saved = [];
  const out = run(`Works.${NONE}${judgeLine()}`, hookGitHub({ statusFails: new Error(FORBIDDEN) }), saved);
  assert.doesNotMatch(out.systemMessage, /did not answer/);
  assert.match(out.systemMessage, /HTTP 403/);
  assert.equal(saved.length, 1);

  const merged = gate(saved, { statusFails: new Error(FORBIDDEN) });
  assert.equal(merged.reason, null);
  assert.deepEqual(merged.removed, ['f0']);
  assert.equal(merged.posted.length, 1);
  assert.match(merged.posted[0], /comment only/);
  assert.match(merged.posted[0], /HTTP 403/);
});

test('#233: a saved status that still times out keeps the gate closed and the entry', () => {
  const saved = [];
  run(`Works.${NONE}${judgeLine()}`, hookGitHub({ statusFails: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }) }), saved);
  const merged = gate(saved, { statusFails: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
  assert.match(merged.reason ?? '', /could not post/);
  assert.deepEqual(merged.removed, []);
});

test('#233: a status posted late from a saved verdict keeps the time it was judged', () => {
  const saved = [];
  run(`Works.${NONE}${judgeLine()}`, hookGitHub({ statusFails: new Error('gh: Server Error (HTTP 502)') }), saved);
  const merged = gate(saved);
  assert.equal(merged.reason, null);
  assert.equal(merged.written.length, 1);
  const [record] = statusRecords([asStatus(merged.written[0], '2026-11-23T12:00:00Z')], PR);
  assert.equal(new Date(timeOf(record)).toISOString(), '2026-11-22T09:00:00.000Z');
  assert.equal(latestFor('judge', [record], SHA).result, 'PASS');

  const newerFail = { body: commentBody('judge', { result: 'FAIL', blocking: 1 }, SHA, 'r', '2026-11-22T10:00:00Z'), createdAt: '2026-11-22T10:00:00Z' };
  assert.equal(latestFor('judge', [newerFail, record], SHA).result, 'FAIL');
});

test('#233: a time in a status is never later than GitHub says it was written', () => {
  const args = statusArgs(PR, SHA, 'judge', { result: 'PASS' }, null, COMMENT, '', '2027-01-01T00:00:00.000Z');
  const [record] = statusRecords([asStatus(args, '2026-11-23T12:00:00Z')], PR);
  assert.equal(new Date(timeOf(record)).toISOString(), '2026-11-23T12:00:00.000Z');
});

test('#233: a comment posted before the status failed is not posted again at the next merge', () => {
  const saved = [];
  const github = hookGitHub({ statusFails: new Error('gh: Server Error (HTTP 502)') });
  run(`Works.${NONE}${judgeLine()}`, github, saved);
  assert.equal(github.comments.length, 1);
  const merged = gate(saved, { comments: [{ body: github.comments[0], createdAt: '2026-11-22T09:00:01Z' }] });
  assert.equal(merged.reason, null);
  assert.deepEqual(merged.posted, []);
  assert.equal(field(merged.written[0], 'target_url'), COMMENT);
});

test('#248: a findings block too large for one comment is shortened, keeping every blocking finding readable', () => {
  const findings = Array.from({ length: 600 }, (_, i) => finding(i + 1, i < 40 ? 'regression' : 'no'));
  const report = `${'Checked it all. '.repeat(400)}${block(findings)}${judgeLine('FAIL')}`;
  const parsed = parseReport('judge', report);
  const body = commentBody('judge', computeResult('judge', parsed).result, SHA, parsed.body);
  assert.ok(body.length <= 65536, `body has ${body.length} characters`);
  const back = readFindings(body);
  assert.equal(back.error, undefined);
  assert.deepEqual(back.findings.filter(f => f.blocks !== 'no').map(f => f.id), findings.slice(0, 40).map(f => f.id));
  assert.match(body, /560 non-blocking findings left out/);
});

test('#248: a comment GitHub refuses is not reported as GitHub not answering', () => {
  const out = run(`Works.${NONE}${judgeLine()}`, hookGitHub({ commentFails: new Error('Command failed: gh pr comment\nGraphQL: Body is too long (maximum is 65536 characters) (addComment)') }));
  assert.doesNotMatch(out.systemMessage, /did not answer/);
  assert.match(out.systemMessage, /Body is too long/);
});

test('#512: a FAIL this machine cannot post for want of disk space says so and is saved for the retry', () => {
  for (const code of ['ENOSPC', 'EDQUOT']) {
    const saved = [];
    const full = Object.assign(new Error(`${code}: no space left on device, write`), { code });
    const out = run(`Broken.${block([finding(1, 'regression')])}${judgeLine('FAIL')}`, hookGitHub({ commentFails: full }), saved);
    assert.match(out.systemMessage, new RegExp(`this machine could not post the comment \\(${code}: no space left on device, write\\), so the judge for PR 7 in o/r \\(ccccccc\\) was saved locally`));
    assert.doesNotMatch(out.systemMessage, /GitHub refused/);
    assert.equal(saved.length, 1);
    assert.match(saved[0].body, /^bstack-judge: FAIL tier=\d blocking=1 sha=c{40}$|^bstack-judge: FAIL blocking=1 sha=c{40}$/m);
  }
});

test('#248: a long report quoting an opening findings fence in its prose is read back after the middle is cut', () => {
  const quoted = `The last run printed\n\`\`\`json bstack-findings\n${'{"id": "F9"},\n'.repeat(4000)}\`\`\`\n`;
  const report = `${quoted}${'Long notes. '.repeat(5000)}${block([finding(1)])}${judgeLine('PASS+NOTES')}`;
  const parsed = parseReport('judge', report);
  const body = commentBody('judge', computeResult('judge', parsed).result, SHA, parsed.body);
  assert.match(body, /characters cut/);
  assert.deepEqual(readFindings(body).findings?.map(f => f.id), ['F1']);
});

test('#248: a missing text that contains carried-from= is read back from the comment and the status', () => {
  const parsed = parseReport('judge', `Could not run it.${block({ findings: [], missing: 'the lab device; see carried-from=lab notes' })}${judgeLine('UNPROVEN')}`);
  const { result } = computeResult('judge', parsed);
  const posted = latestFor('judge', [{ body: commentBody('judge', result, SHA, parsed.body) }], SHA);
  assert.equal(posted?.result, 'UNPROVEN');
  assert.match(posted.missing, /lab device/);
  const [record] = statusRecords([asStatus(statusArgs(PR, SHA, 'judge', result, null, COMMENT), '2026-11-22T10:00:00Z')], PR);
  assert.equal(latestFor('judge', [record], SHA)?.result, 'UNPROVEN');
});

test('an empty reproduction is refused, so the judge is asked to restate', () => {
  for (const reproduction of ['', '   ']) {
    const read = readFindings(block([{ ...finding(1), reproduction }]));
    assert.match(read.error ?? '', /F1: reproduction must be/, JSON.stringify(reproduction));
  }
  const parsed = parseReport('judge', `${block([{ ...finding(1), reproduction: '' }])}${judgeLine()}`);
  assert.equal(computeResult('judge', parsed).ask, 'restate');
});

test('PR 293 F1: a missing text too large for one comment is shortened, and shortening ends', () => {
  const parsed = parseReport('judge', `Could not run it.${block({ findings: [finding(1)], missing: 'x '.repeat(40000) })}${judgeLine('UNPROVEN')}`);
  const body = commentBody('judge', computeResult('judge', parsed).result, SHA, parsed.body);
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

test('PR 293 F3: a secondary rate limit on the saved status is transient: the gate stays closed and keeps the entry', () => {
  const limited = new Error('Command failed: gh api repos/o/r/statuses/x\ngh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)');
  const saved = [];
  const out = run(`Works.${NONE}${judgeLine()}`, hookGitHub({ statusFails: limited }), saved);
  assert.match(out.systemMessage, /did not answer/);
  const merged = gate(saved, { statusFails: limited });
  assert.match(merged.reason ?? '', /could not post/);
  assert.deepEqual(merged.removed, []);
  assert.deepEqual(merged.posted, []);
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
  const parsed = parseReport('judge', report);
  const { result } = computeResult('judge', parsed);
  const reports = {
    'the whole report with its result line': report,
    'notes after the findings block': `${parsed.body}\n\nNotes after the block.`,
    'an unreadable findings block': `\`\`\`json bstack-findings\n{"missing": "${'x '.repeat(40000)}\n\`\`\``,
    'long prose and a long missing text': `${'Long notes. '.repeat(20000)}${parsed.body}`,
  };
  for (const [name, text] of Object.entries(reports)) {
    const body = commentBody('judge', result, SHA, text, '2026-11-22T09:00:00.000Z');
    assert.ok(body.length <= 65536, `${name}: body has ${body.length} characters`);
    assert.equal(latestFor('judge', [{ body }], SHA)?.result, 'UNPROVEN', name);
  }
});

const LOCKED = new Error('Command failed: gh pr comment\nGraphQL: Unable to create comment because issue is locked. (addComment)');

test('#296: a saved comment GitHub refuses for good refuses one merge, says how to clear it, and is not saved for the next', () => {
  const saved = [];
  const out = run(`Works.${NONE}${judgeLine()}`, hookGitHub({ commentFails: LOCKED }), saved);
  assert.match(out.systemMessage, /refused the comment/);
  assert.equal(saved.length, 1);

  const merged = gate(saved, { commentFails: LOCKED });
  assert.match(merged.reason ?? '', /GitHub refused the judge comment saved for c{7} \(GraphQL: Unable to create comment because issue is locked/);
  assert.match(merged.reason, /removed/);
  assert.match(merged.reason, /status is posted.*retry the merge/);
  assert.deepEqual(merged.removed, ['f0']);
  assert.equal(merged.written.length, 1);

  const left = saved.filter((_, i) => !merged.removed.includes(`f${i}`));
  const next = gate(left, { commentFails: LOCKED, statuses: [asStatus(merged.written[0], '2026-11-23T12:00:00Z')] });
  assert.equal(next.reason, null);
});

test('#296: a saved result GitHub refuses as both status and comment is dropped, and the refusal asks for a fresh judge', () => {
  const saved = [];
  run(`Works.${NONE}${judgeLine()}`, hookGitHub({ commentFails: LOCKED }), saved);
  const merged = gate(saved, { commentFails: LOCKED, statusFails: new Error(FORBIDDEN) });
  assert.match(merged.reason ?? '', /GitHub refused the judge comment saved for c{7}/);
  assert.match(merged.reason, /fresh bstack:judge/);
  assert.deepEqual(merged.removed, ['f0']);
});

test('#296: a saved comment that still fails transiently keeps the gate closed and the entry', () => {
  const saved = [];
  run(`Works.${NONE}${judgeLine()}`, hookGitHub({ commentFails: new Error('gh: Server Error (HTTP 502)') }), saved);
  const merged = gate(saved, { commentFails: new Error('gh: Server Error (HTTP 502)') });
  assert.match(merged.reason ?? '', /could not post/);
  assert.deepEqual(merged.removed, []);
});
