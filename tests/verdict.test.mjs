import { tempFolder } from './temp.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commentArgs, deliver, handle, readSettled, retrying, transient } from '../plugins/bstack/scripts/verdict.mjs';
import { commentResult, isJudge, parseReport } from '../plugins/bstack/scripts/lib/verdicts.mjs';

const NO_NAMES = { patterns: [], invalid: [] };
const SHA = 'c'.repeat(40);
const resultOf = body => { const { sha, at, ...result } = commentResult({ body }); assert.equal(sha, SHA); return result; };

// An agent transcript as Claude Code writes it: one JSON entry per line.
function transcript(entries) {
  const file = path.join(tempFolder('bstack-test-'), 'agent.jsonl');
  fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  return file;
}
const prompt = text => ({ type: 'user', message: { role: 'user', content: text } });
const said = text => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const handback = message => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'SubagentHandback', input: { message } }] } });
const delivered = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '{"success":true}' }] }] } };

const gh = head => () => JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', headRefOid: head });

// Every report ends with its findings block, right before the result line.
const findingsBlock = findings => `\n\`\`\`json bstack-findings\n${JSON.stringify(findings)}\n\`\`\`\n`;
const NONE = findingsBlock([]);
const REGRESSION = findingsBlock([{ id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' }]);

test('#254: only the bstack judge is handled; the removed reviewer and adversary post nothing', () => {
  for (const type of ['bstack:judge', 'judge']) assert.equal(isJudge(type), true, type);
  for (const type of ['bstack:reviewer', 'bstack:adversary', 'Explore', 'acme:judge', 'bstack:x:judge']) assert.equal(isJudge(type), false, type);
  assert.deepEqual(handle({ agent_type: 'Explore', last_assistant_message: 'x' }, gh(SHA)), {});
  assert.deepEqual(handle({ agent_type: 'bstack:reviewer', last_assistant_message: `${NONE}bstack-verdict: PASS pr=7 sha=${SHA}` }, gh(SHA)), {});
  assert.deepEqual(handle({ agent_type: 'bstack:adversary', last_assistant_message: `${NONE}bstack-interrogate: confirmed=0 blocking=0 pr=7 sha=${SHA}` }, gh(SHA)), {});
});

test('a report with a matching head is posted with the marker', () => {
  const out = handle({ agent_type: 'bstack:judge', last_assistant_message: `Works.${NONE}bstack-judge: PASS+NOTES pr=7 sha=${SHA}` }, gh(SHA));
  assert.equal(out.post.pr, 'https://github.com/o/r/pull/7');
  assert.ok(out.post.body.startsWith('<!-- bstack-judge v1 -->'));
  assert.equal(resultOf(out.post.body).result, 'PASS+NOTES');
});

test('a report handed back through SubagentHandback is posted on the first stop', () => {
  // The run ends with the hand-back tool call, so Claude Code sends no last_assistant_message.
  const file = transcript([prompt('PR 7 in o/r.'), said('Checking the diff.'), handback(`Works.${NONE}bstack-judge: PASS+NOTES pr=7 sha=${SHA}`), delivered]);
  const out = handle({ agent_type: 'bstack:judge', stop_hook_active: false, agent_transcript_path: file }, gh(SHA));
  assert.equal(out.post?.pr, 'https://github.com/o/r/pull/7');
  assert.match(out.post.body, /^Works\.$/m);
  assert.equal(resultOf(out.post.body).result, 'PASS+NOTES');
});

test('the newest report in the transcript wins', () => {
  const file = transcript([
    prompt('PR 7 in o/r.'),
    handback(`${REGRESSION}bstack-judge: FAIL pr=7 sha=${SHA}`),
    said(`Re-ran it.${NONE}bstack-judge: PASS pr=7 sha=${SHA}`),
    handback(`Re-ran it.${NONE}bstack-judge: PASS pr=7 sha=${SHA}`),
  ]);
  const out = handle({ agent_type: 'bstack:judge', agent_transcript_path: file }, gh(SHA));
  assert.match(out.post.body, /^bstack-judge: PASS sha=/m);
  assert.deepEqual(resultOf(out.post.body), { result: 'PASS' });
});

test('a missing line or a moved head sends the agent back once, then warns the user', () => {
  assert.ok(handle({ agent_type: 'bstack:judge', last_assistant_message: 'looks fine' }, gh(SHA)).block);
  const file = transcript([prompt('PR 7 in o/r. Judge it.'), handback('looks fine')]);
  const gaveUp = handle({ agent_type: 'bstack:judge', last_assistant_message: 'looks fine', stop_hook_active: true, agent_transcript_path: file }, gh(SHA));
  assert.equal(gaveUp.block, undefined);
  assert.match(gaveUp.warn, /PR 7 in o\/r/);
  assert.match(gaveUp.warn, /nothing was posted/i);
  const moved = handle({ agent_type: 'bstack:judge', last_assistant_message: `${NONE}bstack-judge: PASS pr=7 sha=${SHA}` }, gh('d'.repeat(40)));
  assert.match(moved.block, /head changed while the judge ran/);
  const movedAgain = handle({ agent_type: 'bstack:judge', stop_hook_active: true, last_assistant_message: `${NONE}bstack-judge: PASS pr=7 sha=${SHA}` }, gh('d'.repeat(40)));
  assert.match(movedAgain.warn, /head changed while the judge ran/);
});

test('#217: a head that moved during the run by anything but a merge-in of the base gets no verdict, and the message says so', () => {
  const PUSHED = 'd'.repeat(40);
  const BASE = 'e'.repeat(40);
  const MERGED = 'f'.repeat(40);
  const withCommits = (head, rows) => (_cwd, args) => (args[0] === 'api' ? rows.join('\n') : JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', headRefOid: head, baseRefName: 'main' }));
  const line = `${NONE}bstack-judge: PASS pr=7 sha=${SHA}`;
  const pushedFromJudge = withCommits(PUSHED, [`${SHA} ${BASE}`, `${PUSHED} ${SHA}`]);
  const sent = handle({ agent_type: 'bstack:judge', last_assistant_message: line }, pushedFromJudge);
  assert.equal(sent.post, undefined);
  assert.match(sent.block, new RegExp(`head changed while the judge ran: it is now ${PUSHED}, not the judged ${SHA}`));
  const warned = handle({ agent_type: 'bstack:judge', stop_hook_active: true, last_assistant_message: line }, pushedFromJudge);
  assert.equal(warned.post, undefined);
  assert.match(warned.warn, /nothing was posted .*head changed while the judge ran/);
  const mergedIn = handle({ agent_type: 'bstack:judge', last_assistant_message: line }, withCommits(MERGED, [`${SHA} ${BASE}`, `${MERGED} ${SHA} ${'1'.repeat(40)}`]));
  assert.equal(mergedIn.post?.sha, SHA);
  assert.equal(mergedIn.post?.head, MERGED);
});

test('a run that ended with a hand-back is warned about at once, since a block no longer reaches the agent', () => {
  const file = transcript([prompt('PR 7 in o/r.'), handback('looks fine'), delivered]);
  const out = handle({ agent_type: 'bstack:judge', stop_hook_active: false, agent_transcript_path: file }, gh(SHA));
  assert.equal(out.block, undefined);
  assert.match(out.warn, /for PR 7 in o\/r\. The/);
});

test('a report already on the PR is not posted twice', () => {
  const file = transcript([prompt('PR 7 in o/r.'), said(`Works.${NONE}bstack-judge: PASS pr=7 sha=${SHA}`), handback(`Works.${NONE}bstack-judge: PASS pr=7 sha=${SHA}`)]);
  const input = { agent_type: 'bstack:judge', agent_transcript_path: file };
  const first = handle(input, gh(SHA));
  const withComment = () => JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', headRefOid: SHA, comments: [{ body: first.post.body }] });
  assert.equal(handle(input, withComment).post, undefined);
});

function recording(head) {
  const calls = [];
  const gh = (cwd, args) => { calls.push({ cwd, args }); return JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', headRefOid: head }); };
  return { gh, calls };
}

test('a PR in another repo is read and posted there, whatever the cwd', () => {
  const prompts = ['PR 7 in o/r. Judge it.', 'Review o/r#7.', 'Review https://github.com/o/r/pull/7 please.'];
  for (const text of prompts) {
    const { gh, calls } = recording(SHA);
    const file = transcript([prompt(text), handback(`Works.${NONE}bstack-judge: PASS pr=7 sha=${SHA}`), delivered]);
    const out = handle({ agent_type: 'bstack:judge', cwd: '/elsewhere/other-repo', agent_transcript_path: file }, gh);
    assert.deepEqual(calls[0].args.slice(0, 5), ['pr', 'view', '7', '-R', 'o/r'], text);
    assert.deepEqual(commentArgs(out.post), ['pr', 'comment', 'https://github.com/o/r/pull/7', '-R', 'o/r', '--body-file', '-']);
  }
});

test('a repo named only in the report is used too', () => {
  const { gh, calls } = recording(SHA);
  handle({ agent_type: 'bstack:judge', last_assistant_message: `PR 7 in o/r works.${NONE}bstack-judge: PASS pr=7 sha=${SHA}` }, gh);
  assert.deepEqual(calls[0].args.slice(0, 5), ['pr', 'view', '7', '-R', 'o/r']);
});

test('a repo named for another PR number is not used, and no repo keeps the cwd', () => {
  for (const text of ['PR 7. It fixes a regression from o/x#3.', 'PR 7. Judge it.']) {
    const { gh, calls } = recording(SHA);
    const file = transcript([prompt(text), handback(`${NONE}bstack-judge: PASS pr=7 sha=${SHA}`), delivered]);
    const out = handle({ agent_type: 'bstack:judge', cwd: '/repo', agent_transcript_path: file }, gh);
    assert.ok(!calls[0].args.includes('-R'), text);
    assert.ok(!commentArgs(out.post).includes('-R'), text);
  }
});

test('the last verdict line wins and backticks are tolerated', () => {
  const r = parseReport(`bstack-judge: FAIL pr=7 sha=${'e'.repeat(40)}\nre-checked\n\`bstack-judge: PASS pr=7 sha=${SHA}\``);
  assert.equal(r.result, 'PASS');
  assert.equal(r.sha, SHA);
});

test('a hand-back written after the hook starts is still read and posted', () => {
  const file = transcript([prompt('PR 7 in o/r.'), said('Checking the diff.')]);
  let pauses = 0;
  const pause = () => {
    if (++pauses === 2) fs.appendFileSync(file, JSON.stringify(handback(`Works.${NONE}bstack-judge: PASS pr=7 sha=${SHA}`)) + '\n');
  };
  const input = { agent_type: 'bstack:judge', stop_hook_active: false, agent_transcript_path: file };
  const out = handle(input, gh(SHA), f => readSettled(f, { pause }));
  assert.equal(out.post?.pr, 'https://github.com/o/r/pull/7');
});

const timedOut = () => Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' });

function outage(ms) {
  const clock = { now: 0, calls: [] };
  clock.gh = (cwd, args) => {
    if (clock.now < ms) { clock.now += 25000; throw timedOut(); }
    clock.calls.push(args);
    return args[1] === 'view' ? JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', headRefOid: SHA, comments: [] }) : '';
  };
  clock.pause = wait => { clock.now += wait; };
  return clock;
}

const reviewed = () => ({
  agent_type: 'bstack:judge',
  cwd: '/repo',
  agent_transcript_path: transcript([prompt('PR 7 in o/r.'), handback(`Works.${NONE}bstack-judge: PASS pr=7 sha=${SHA}`), delivered]),
});

test('a verdict is posted after a 30 s gh outage, with no agent rerun', () => {
  const clock = outage(30000);
  const out = deliver(reviewed(), { gh: retrying(clock.gh, { pause: clock.pause }), names: NO_NAMES });
  assert.match(out.systemMessage, /verdict posted/);
  assert.deepEqual(clock.calls.map(a => a[1]), ['view', 'graphql', 'diff', 'comment', 'repos/o/r/statuses/' + SHA]);
});

test('a refused connection is retried like a timeout', () => {
  let calls = 0;
  const refused = 'Command failed: gh pr view 7\nPost "https://api.github.com/graphql": proxyconnect tcp: dial tcp 127.0.0.1:9: connectex: No connection could be made because the target machine actively refused it.\n';
  const gh = retrying(() => { if (++calls < 3) throw new Error(refused); return 'ok'; }, { pause: () => {} });
  assert.equal(gh('/repo', ['pr', 'view', '7']), 'ok');
  assert.equal(calls, 3);
});

test('retries stop at once on an error that is not transient', () => {
  let calls = 0;
  const gh = retrying(() => { calls++; throw new Error('GraphQL: Could not resolve to a PullRequest with the number of 70.'); }, { pause: () => {} });
  assert.throws(() => gh('/repo', ['pr', 'view', '70']));
  assert.equal(calls, 1);
});

test('a repo name in the failed command line does not make the error transient', () => {
  for (const repo of ['acme/network-tools', 'acme/timeout-service', 'acme/eof']) {
    const e = new Error(`Command failed: gh pr view 999999 -R ${repo} --json number\nGraphQL: Could not resolve to a Repository with the name '${repo}'. (repository)\n`);
    assert.equal(transient(e), false, repo);
  }
  assert.equal(transient(new Error('Command failed: gh pr view 7 -R acme/eof\nerror connecting to api.github.com\n')), true);
});

test('a connection the remote end resets is transient on Windows and POSIX', () => {
  for (const reason of ['wsarecv: An existing connection was forcibly closed by the remote host.', 'write: broken pipe', 'read: connection reset by peer']) {
    assert.equal(transient(new Error(`Command failed: gh pr view 5 -R o/r\nPost "https://api.github.com/graphql": read tcp 127.0.0.1:63016->127.0.0.1:18082: ${reason}\n`)), true, reason);
  }
});

const NO_DNS = 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com';
const GRAPHQL_EOF = 'Post "https://api.github.com/graphql": EOF';

test('DNS and dropped-connection failures from gh are retried', () => {
  for (const message of [NO_DNS, GRAPHQL_EOF]) {
    let calls = 0;
    const gh = retrying(() => { if (++calls < 3) throw new Error(`Command failed: gh pr view 7\n${message}\n`); return 'ok'; }, { pause: () => {} });
    assert.equal(gh('/repo', ['pr', 'view', '7']), 'ok', message);
  }
});

test('a transcript that stops growing without a hand-back is read once it is quiet', () => {
  const file = transcript([prompt('PR 7 in o/r.'), said('Done.')]);
  let pauses = 0;
  const entries = readSettled(file, { pause: () => pauses++, step: 100, quiet: 500, limit: 5000 });
  assert.equal(entries.length, 2);
  assert.equal(pauses, 5);
});

test('#215: the hook posts the comment, then the result as a commit status on the judged head', () => {
  for (const [agent, report, state, context, description] of [
    ['bstack:judge', `Works.${NONE}${['bstack', 'judge'].join('-')}: PASS+NOTES pr=7 sha=${SHA}`, 'success', 'bstack/judge', 'PASS+NOTES'],
    ['bstack:judge', `Broken.\n${REGRESSION}\n${['bstack', 'judge'].join('-')}: FAIL pr=7 sha=${SHA}`, 'failure', 'bstack/judge', 'FAIL blocking=1'],
  ]) {
    const calls = [];
    const gh = (_cwd, args) => {
      calls.push(args);
      return args[1] === 'view' ? JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', headRefOid: SHA, comments: [] }) : '';
    };
    const out = deliver({ agent_type: agent, cwd: '/repo', last_assistant_message: report, agent_transcript_path: transcript([prompt('PR 7 in o/r.')]) }, { gh, names: NO_NAMES });
    assert.match(out.systemMessage, /verdict posted/);
    assert.deepEqual(calls.map(a => a[1]), ['view', 'graphql', 'diff', 'comment', `repos/o/r/statuses/${SHA}`]);
    assert.deepEqual(calls[4], ['api', `repos/o/r/statuses/${SHA}`, '-f', `state=${state}`, '-f', `context=${context}`, '-f', `description=${description} pr=7`, '-f', 'target_url=https://github.com/o/r/pull/7']);
  }
});

test('#900: a verdict GitHub does not take is never kept: the session is told what is on the PR and what to do', () => {
  const NOTHING = 'Run a fresh bstack:judge agent for it.';
  const cases = [
    ['view', `Command failed: gh pr view 7\n${NO_DNS}`, /^bstack: nothing was posted for PR 7 in o\/r\. GitHub did not answer\./, NOTHING, ['view']],
    ['comment', `Command failed: gh pr comment\n${GRAPHQL_EOF}`, /^bstack: nothing was posted for https:\/\/github\.com\/o\/r\/pull\/7\. GitHub did not answer \(/, NOTHING, ['view', 'graphql', 'diff', 'comment']],
    ['comment', 'Command failed: gh pr comment\nGraphQL: Body is too long (addComment)', /^bstack: nothing was posted for .* GitHub refused the comment \(GraphQL: Body is too long/, NOTHING, ['view', 'graphql', 'diff', 'comment']],
    [`repos/o/r/statuses/${SHA}`, 'gh: Server Error (HTTP 502)', /^bstack: only the comment was posted for .* GitHub did not answer \(/, `The merge gate does not read it: run a fresh bstack:judge agent for it.`, ['view', 'graphql', 'diff', 'comment', `repos/o/r/statuses/${SHA}`]],
  ];
  for (const [failing, error, told, next, expected] of cases) {
    const calls = [];
    const gh = (_cwd, args) => {
      calls.push(args[1]);
      if (args[1] === failing) throw new Error(error);
      return args[1] === 'view' ? JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', headRefOid: SHA, comments: [] }) : '';
    };
    const { systemMessage } = deliver(reviewed(), { gh, names: NO_NAMES });
    assert.match(systemMessage, told);
    assert.ok(systemMessage.endsWith(next), systemMessage);
    assert.deepEqual(calls, expected);
  }
});
