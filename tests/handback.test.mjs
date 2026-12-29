// #282: a judge that hands back a report whose findings block fails validation is asked to restate
// it while it still runs, since a SubagentStop block after a hand-back never reaches the agent.
import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HANDBACK_RETRIES, deliver, handbackCheck as check } from '../plugins/bstack/scripts/verdict.mjs';

const SHA = 'c'.repeat(40);
const PR7 = 'https://github.com/o/r/pull/7';
const LINE = `${['bstack', 'judge'].join('-')}: PASS+NOTES pr=7 sha=${SHA}`;
const block = findings => `\`\`\`json bstack-findings\n${JSON.stringify(findings)}\n\`\`\``;
const NOTE = { id: 'F1', title: 'Slow on huge input', reproduction: 'node bench.mjs', base: 'fail', head: 'fail', blocks: 'no' };
const report = findings => `Works.\n\n${block(findings)}\n${LINE}`;

const prompt = { type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } };
let calls = 0;
const handback = message => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${++calls}`, name: 'SubagentHandback', input: { message } }] } });
const delivered = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: [{ type: 'text', text: '{"success":true}' }] }] } };
const refused = reason => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: `PreToolUse:SubagentHandback hook error: ${reason}` }] } });

// The session layout Claude Code writes: <session>.jsonl, and the subagent's run under <session>/subagents.
function session(entries) {
  const dir = tempFolder('bstack-handback-');
  const main = path.join(dir, 'sess.jsonl');
  fs.writeFileSync(main, '');
  const agent = path.join(dir, 'sess', 'subagents', 'agent-a1.jsonl');
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  const write = list => fs.writeFileSync(agent, list.map(e => JSON.stringify(e)).join('\n') + '\n');
  write(entries);
  return { main, agent, write };
}

const preToolUse = (main, message, agent_type = 'bstack:judge') => ({
  hook_event_name: 'PreToolUse', agent_type, agent_id: 'a1', transcript_path: main, cwd: '/repo',
  tool_name: 'SubagentHandback', tool_input: { message },
});

// GitHub with PR 7 open; it keeps the comments, so a verdict on the PR is seen again.
function github({ commentFails = null } = {}) {
  const posted = [];
  const comments = [];
  const gh = (_cwd, args, input) => {
    posted.push(args);
    if (args[1] === 'comment') { if (commentFails) throw commentFails; comments.push({ body: input }); }
    return args[1] === 'view' ? JSON.stringify({ number: 7, url: PR7, headRefOid: SHA, comments }) : '';
  };
  return { gh, posted, comments };
}

const NO_NAMES = { patterns: [], invalid: [] };
const handbackCheck = (input, gh = github().gh) => check(input, gh, NO_NAMES);
const stop = (agent, gh) => deliver({ agent_type: 'bstack:judge', cwd: '/repo', stop_hook_active: false, agent_transcript_path: agent }, { gh, names: NO_NAMES });

const statusOf = posted => posted.find(a => a[0] === 'api' && a[1].includes('/statuses/'))?.find(a => a.startsWith('description='));

test('#282 PR 273: a finding with a field the installed hook does not know is posted, the field ignored', () => {
  const text = report([{ ...NOTE, severity: 'low', evidence: ['x'] }]);
  const s = session([prompt, handback(text), delivered]);
  const { gh, posted } = github();
  assert.deepEqual(stop(s.agent, gh), { systemMessage: `bstack: verdict posted on ${PR7}` });
  assert.equal(statusOf(posted), 'description=PASS+NOTES pr=7');
  assert.equal(handbackCheck(preToolUse(s.main, text)), null, 'the hand-back goes through');
});

test('#282 PR 277: a note with id N1 is sent back with the problem and the schema, and the restated report posts', () => {
  const bad = report([{ ...NOTE, id: 'N1' }]);
  const s = session([prompt, handback(bad)]);
  const first = handbackCheck(preToolUse(s.main, bad));
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny');
  const reason = first.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /finding 1: id must be F followed by a number/);
  assert.match(reason, /```json bstack-findings/, 'the schema is shown');
  assert.match(reason, /"blocks": "regression\|criterion\|weakened-check\|no"/);

  const good = report([NOTE]);
  s.write([prompt, handback(bad), refused(reason), handback(good)]);
  assert.equal(handbackCheck(preToolUse(s.main, good)), null, 'the restated hand-back goes through');
  s.write([prompt, handback(bad), refused(reason), handback(good), delivered]);
  const { gh, posted } = github();
  assert.deepEqual(stop(s.agent, gh), { systemMessage: `bstack: verdict posted on ${PR7}` });
  assert.equal(statusOf(posted), 'description=PASS+NOTES pr=7');
});

test('#295 PR 290: a blocks no finding with base pass and head fail is sent back naming it and the rule, not posted as a silent FAIL', () => {
  const bad = report([{ ...NOTE, base: 'pass', head: 'fail' }]);
  const s = session([prompt, handback(bad)]);
  const first = handbackCheck(preToolUse(s.main, bad));
  assert.equal(first?.hookSpecificOutput.permissionDecision, 'deny');
  const reason = first.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /F1 says blocks no, but base pass and head fail is a regression, which blocks without a reason/);
  assert.match(reason, /The result line says PASS\+NOTES, but the findings block makes it FAIL blocking=1/);

  const good = `Works.\n\n${block([{ ...NOTE, base: 'pass', head: 'fail', blocks: 'regression' }])}\n${LINE.replace('PASS+NOTES', 'FAIL')}`;
  s.write([prompt, handback(bad), refused(reason), handback(good)]);
  assert.equal(handbackCheck(preToolUse(s.main, good)), null, 'the agreeing report goes through');
  const reasoned = report([{ ...NOTE, base: 'pass', head: 'fail', reason: 'Only a contrived input.' }]);
  assert.equal(handbackCheck(preToolUse(s.main, reasoned)), null, 'a reason lets the note through');
});

test('#295: a result line the findings block contradicts is sent back, both ways', () => {
  const s = session([prompt]);
  const criterion = { ...NOTE, blocks: 'criterion', criterion: '"Test: it restates"' };
  const passed = handbackCheck(preToolUse(s.main, report([criterion])));
  assert.match(passed.hookSpecificOutput.permissionDecisionReason, /The result line says PASS\+NOTES, but the findings block makes it FAIL blocking=1/);
  const failed = handbackCheck(preToolUse(s.main, `Works.\n\n${block([NOTE])}\n${LINE.replace('PASS+NOTES', 'FAIL')}`));
  assert.match(failed.hookSpecificOutput.permissionDecisionReason, /The result line says FAIL, but the findings block makes it PASS\+NOTES/);
});

test('#901: a report is not sent back over PASS against PASS+NOTES', () => {
  const s = session([prompt]);
  const line = said => LINE.replace('PASS+NOTES', said);
  assert.equal(handbackCheck(preToolUse(s.main, `Works.\n\n${block([{ ...NOTE, base: 'pass', head: 'fail', reason: 'Only a contrived input.' }])}\n${line('PASS')}`)), null);
  assert.equal(handbackCheck(preToolUse(s.main, `Works.\n\n${block([])}\n${line('PASS+NOTES')}`)), null);
});

test('#295: after two refusals a disagreeing report goes through, saying what the hook posts, and the hook posts its own result', () => {
  const bad = report([{ ...NOTE, base: 'pass', head: 'fail' }]);
  const s = session([prompt]);
  const reasons = [];
  for (let i = 0; i < 2; i++) {
    reasons.push(handbackCheck(preToolUse(s.main, bad)).hookSpecificOutput.permissionDecisionReason);
    s.write([prompt, ...reasons.flatMap(r => [handback(bad), refused(r)])]);
  }
  const last = handbackCheck(preToolUse(s.main, bad));
  assert.equal(last.hookSpecificOutput.permissionDecision, 'allow');
  assert.match(last.hookSpecificOutput.updatedInput.message, /bstack: the hook posts FAIL blocking=1 for PR 7 in o\/r, not the result line above\. F1 says blocks no/);
  s.write([prompt, ...reasons.flatMap(r => [handback(bad), refused(r)]), handback(bad), delivered]);
  const { gh, posted } = github();
  assert.deepEqual(stop(s.agent, gh), { systemMessage: `bstack: verdict posted on ${PR7}` });
  assert.equal(statusOf(posted), 'description=FAIL blocking=1 pr=7');
});

test('#282: a hand-back with no result line is sent back with the line to end on', () => {
  const s = session([prompt]);
  const out = handbackCheck(preToolUse(s.main, 'Looks fine.'));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /has no result line/);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /bstack-judge: <PASS\|PASS\+NOTES\|FAIL\|UNPROVEN> pr=<number> sha=/);
});

test('#282: after two refused hand-backs the third goes through and tells the caller that nothing will be posted', () => {
  const bad = report([{ ...NOTE, id: 'N1' }]);
  const s = session([prompt]);
  const reasons = [];
  for (let i = 0; i < 2; i++) {
    const out = handbackCheck(preToolUse(s.main, bad));
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', `refusal ${i + 1}`);
    reasons.push(out.hookSpecificOutput.permissionDecisionReason);
    s.write([prompt, ...reasons.flatMap(r => [handback(bad), refused(r)])]);
  }
  const last = handbackCheck(preToolUse(s.main, bad));
  assert.equal(last.hookSpecificOutput.permissionDecision, 'allow');
  const message = last.hookSpecificOutput.updatedInput.message;
  assert.ok(message.startsWith(bad), 'the report is kept');
  assert.match(message, /bstack: nothing was posted for PR 7 in o\/r\. finding 1: id must be F followed by a number\..* Run a fresh bstack:judge agent for it\.$/s);
});

test('#282: without a readable transcript the hand-back is not refused, so it cannot loop, and says why nothing posts', () => {
  const out = handbackCheck({ ...preToolUse(path.join(os.tmpdir(), 'no-such-session.jsonl'), 'Looks fine.') });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'allow');
  assert.match(out.hookSpecificOutput.updatedInput.message, /nothing was posted for its PR\. The bstack:judge report has no result line\./);
});

test('#282: other agents and other tools are left alone, and a valid report passes', () => {
  const s = session([prompt]);
  assert.equal(handbackCheck(preToolUse(s.main, 'hello', 'general-purpose')), null);
  assert.equal(handbackCheck({ ...preToolUse(s.main, 'hello'), tool_name: 'Bash' }), null);
  assert.equal(handbackCheck(preToolUse(s.main, report([NOTE]))), null);
});

test('#282: a report written before a short hand-back passes, as the stop hook posts it', () => {
  const said = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: report([NOTE]) }] } };
  const s = session([prompt, said]);
  assert.equal(handbackCheck(preToolUse(s.main, 'See the report above.')), null);
  s.write([prompt, said, handback('See the report above.'), delivered]);
  const { gh, posted } = github();
  assert.deepEqual(stop(s.agent, gh), { systemMessage: `bstack: verdict posted on ${PR7}` });
  assert.equal(statusOf(posted), 'description=PASS+NOTES pr=7');
});

test('#282: the hand-back check is wired as a PreToolUse hook on SubagentHandback', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../plugins/bstack/hooks/hooks.json', import.meta.url), 'utf8')).hooks;
  const entry = hooks.PreToolUse.find(h => new RegExp(h.matcher).test('SubagentHandback'));
  assert.ok(entry, 'a PreToolUse entry matches SubagentHandback');
  assert.ok(!new RegExp(entry.matcher).test('SubagentHandbackX'));
  assert.match(entry.hooks[0].args.join(' '), /scripts\/verdict\.mjs handback$/);
});

// Claude Code: onFailure "block" refuses the tool call each time the hook fails or times out;
// "continue" (the default) reports the failure and lets the call go ahead.
const failingHookLetsThrough = hook => hook.onFailure !== 'block';

test('#287: a hand-back hook that fails or times out lets the report reach the caller, and the stop hook says nothing was posted', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../plugins/bstack/hooks/hooks.json', import.meta.url), 'utf8')).hooks;
  const hook = hooks.PreToolUse.find(h => new RegExp(h.matcher).test('SubagentHandback')).hooks[0];
  assert.ok(failingHookLetsThrough(hook), `onFailure ${hook.onFailure} refuses every hand-back while the hook fails`);

  const bad = report([{ ...NOTE, id: 'N1' }]);
  const s = session([prompt, handback(bad), delivered]);
  const out = stop(s.agent, github().gh);
  assert.match(out.systemMessage, /^bstack: nothing was posted for PR 7 in o\/r\. finding 1: id must be F followed by a number\..* Run a fresh bstack:judge agent for it\.$/s);
});

test('#282: a crash in the hand-back check lets the hand-back through instead of refusing it on every retry', () => {
  const script = fileURLToPath(new URL('../plugins/bstack/scripts/verdict.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, 'handback'], { input: 'not json', encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /hand-back check failed, hand-back let through/);
});

// #288: the PR checks that lose a verdict at SubagentStop run at the hand-back too, so the judge
// re-checks while it still runs, and after HANDBACK_RETRIES the caller reads why in the hand-back.
const PUSHED = 'd'.repeat(40);
const prAt = head => JSON.stringify({ number: 7, url: PR7, headRefOid: head, baseRefName: 'main', comments: [] });
const ghFailing = message => Object.assign(new Error(`Command failed: gh\n${message}`), { stderr: message });
const pushedOver = (_cwd, args) => (args[0] === 'api' ? `${SHA} ${'e'.repeat(40)}\n${PUSHED} ${SHA}` : prAt(PUSHED));
const unreadable = () => { throw ghFailing('GraphQL: Could not resolve to a PullRequest with the number of 7.'); };
const commitsUnreadable = (_cwd, args) => { if (args[0] === 'api') throw ghFailing('HTTP 403: Resource not accessible'); return prAt(PUSHED); };

function refusedTwiceThenAllowed(gh, text) {
  const s = session([prompt]);
  const reasons = [];
  for (let i = 0; i < HANDBACK_RETRIES; i++) {
    const out = handbackCheck(preToolUse(s.main, text), gh);
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', `refusal ${i + 1}`);
    reasons.push(out.hookSpecificOutput.permissionDecisionReason);
    s.write([prompt, ...reasons.flatMap(r => [handback(text), refused(r)])]);
  }
  const last = handbackCheck(preToolUse(s.main, text), gh);
  assert.equal(last.hookSpecificOutput.permissionDecision, 'allow');
  return { reason: reasons[0], message: last.hookSpecificOutput.updatedInput.message };
}

test('#288: a head pushed during the judgement sends the judge back to the new head, then tells the caller nothing was posted', () => {
  const { reason, message } = refusedTwiceThenAllowed(pushedOver, report([NOTE]));
  assert.match(reason, new RegExp(`head changed while the judge ran: it is now ${PUSHED}, not the judged ${SHA}\\. Check out the new head`));
  assert.match(message, new RegExp(`\\n\\nbstack: nothing was posted for ${PR7}\\. PR 7 head changed while the judge ran: it is now ${PUSHED}.* Run a fresh bstack:judge agent for it\\.$`, 's'));
});

test('#288: a PR that cannot be read sends the judge back to check the number, then tells the caller nothing was posted', () => {
  const { reason, message } = refusedTwiceThenAllowed(unreadable, report([NOTE]));
  assert.match(reason, /bstack could not read PR 7 in o\/r \(Command failed: gh\)\. Check the PR number/);
  assert.match(message, /\n\nbstack: nothing was posted for PR 7 in o\/r\. bstack could not read PR 7 in o\/r .* Run a fresh bstack:judge agent for it\.$/s);
});

test('#288: a moved head whose commits cannot be read sends the judge back, then tells the caller nothing was posted', () => {
  const { reason, message } = refusedTwiceThenAllowed(commitsUnreadable, report([NOTE]));
  assert.match(reason, /head changed while the judge ran.*, and bstack could not read its commits/);
  assert.match(message, new RegExp(`\\n\\nbstack: nothing was posted for ${PR7}\\. .*could not read its commits.* Run a fresh bstack:judge agent for it\\.$`, 's'));
});

test('#288: the hand-back hook asks GitHub for the PR head', () => {
  const s = session([prompt]);
  const bin = tempFolder('bstack-fake-gh-');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ncase "$1" in api) printf '%s\\n' '${SHA} ${'e'.repeat(40)}' '${PUSHED} ${SHA}';; *) printf '%s' '${prAt(PUSHED)}';; esac\n`, { mode: 0o755 });
  const script = fileURLToPath(new URL('../plugins/bstack/scripts/verdict.mjs', import.meta.url));
  const input = JSON.stringify({ ...preToolUse(s.main, report([NOTE])), cwd: bin });
  const run = spawnSync(process.execPath, [script, 'handback'], { input, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(run.stderr, '');
  assert.match(JSON.parse(run.stdout).hookSpecificOutput.permissionDecisionReason, /head changed while the judge ran/);
});

test('#288: a head moved only by a merge-in of the base, and an unchanged head, let the hand-back through', () => {
  const s = session([prompt]);
  const mergedIn = (_cwd, args) => (args[0] === 'api' ? `${SHA} ${'e'.repeat(40)}\n${PUSHED} ${SHA} ${'1'.repeat(40)}` : prAt(PUSHED));
  for (const gh of [mergedIn, () => prAt(SHA)]) assert.equal(handbackCheck(preToolUse(s.main, report([NOTE])), gh), null);
});

test('#900: the hand-back posts the verdict, and the stop hook does not post it again', () => {
  const text = report([NOTE]);
  const s = session([prompt, handback(text)]);
  const { gh, posted, comments } = github();
  assert.equal(handbackCheck(preToolUse(s.main, text), gh), null);
  assert.equal(statusOf(posted), 'description=PASS+NOTES pr=7');
  s.write([prompt, handback(text), delivered]);
  assert.equal(stop(s.agent, gh), null);
  assert.equal(comments.length, 1);
});

test('#900: a verdict GitHub does not take is told in the hand-back the session reads, not refused', () => {
  const s = session([prompt]);
  const timedOut = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
  const down = () => { throw timedOut; };
  const commitsDown = (_cwd, args) => { if (args[0] === 'api') throw timedOut; return prAt(PUSHED); };
  for (const [gh, why] of [[down, 'PR 7 in o/r. GitHub did not answer.'], [commitsDown, 'PR 7 in o/r. GitHub did not answer.'], [github({ commentFails: ghFailing('GraphQL: Body is too long (addComment)') }).gh, `${PR7}. GitHub refused the comment (GraphQL: Body is too long (addComment)).`]]) {
    const { permissionDecision, updatedInput } = handbackCheck(preToolUse(s.main, report([NOTE])), gh).hookSpecificOutput;
    assert.equal(permissionDecision, 'allow');
    assert.equal(updatedInput.message, `${report([NOTE])}\n\nbstack: nothing was posted for ${why} Run a fresh bstack:judge agent for it.`);
  }
});

// The stop hook of a run that handed back gets the handed-back message, with what the hand-back hook added to it.
const stopAfter = (agent, said, gh, names = NO_NAMES) => deliver({ agent_type: 'bstack:judge', cwd: '/repo', stop_hook_active: false, agent_transcript_path: agent, last_assistant_message: said }, { gh, names });

test('a verdict GitHub did not take at the hand-back is posted by the stop hook, which reads the report without the hook\'s own line', () => {
  const text = report([NOTE]);
  const s = session([prompt, handback(text)]);
  const down = () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); };
  const said = handbackCheck(preToolUse(s.main, text), down).hookSpecificOutput.updatedInput.message;
  assert.match(said, /\n\nbstack: nothing was posted for PR 7 in o\/r\. GitHub did not answer\./);
  s.write([prompt, handback(text), delivered]);
  const { gh, comments } = github();
  assert.deepEqual(stopAfter(s.agent, said, gh), { systemMessage: `bstack: verdict posted on ${PR7}` });
  assert.equal(comments.length, 1);
});

test('a verdict the hand-back posted with a line of its own is not called unposted by the stop hook', () => {
  const text = report([{ ...NOTE, title: 'Slow in Acme' }]);
  const names = { patterns: [/acme/], invalid: [] };
  const s = session([prompt, handback(text)]);
  const { gh, comments } = github();
  const said = check(preToolUse(s.main, text), gh, names).hookSpecificOutput.updatedInput.message;
  assert.match(said, /\n\nbstack: 1 hits of the private-name list/);
  s.write([prompt, handback(text), delivered]);
  assert.equal(stopAfter(s.agent, said, gh, names), null);
  assert.equal(comments.length, 1);
});

test('PR 939 F1: a corrected report the transcript does not hold yet is the one posted, not the refused one before it', () => {
  const refusedReport = `Works.\n\n${block([NOTE])}\n${LINE.replace('PASS+NOTES', 'FAIL')}`;
  const corrected = `Broken.\n\n${block([{ ...NOTE, base: 'pass', blocks: 'regression' }])}\n${LINE.replace('PASS+NOTES', 'FAIL')}`;
  const s = session([prompt, handback(refusedReport)]);
  const { gh, posted } = github();
  stopAfter(s.agent, corrected, gh);
  assert.equal(statusOf(posted), 'description=FAIL blocking=1 pr=7');
});
