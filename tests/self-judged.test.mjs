// #403: the merge gate refuses a verdict whose recorded session is the session asking to merge, and lets it
// through when the sessions differ or either is unknown. Mistake-proof, not forgery-proof (#391).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { decide, guardCheck } from '../plugins/bstack/scripts/guard.mjs';
import { commentBody, ownerOkBody, sessionKey, statusArgs } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, FREE_LOCK, isAccountRead, statusLines, statusOf } from './github-statuses.mjs';

const HEAD = '2'.repeat(40);
const PR = 'https://github.com/o/r/pull/5';
const DIFF = ['diff --git a/src/assets.rs b/src/assets.rs', 'index 1111111..2222222 100644', '--- a/src/assets.rs', '+++ b/src/assets.rs',
  '@@ -10,3 +10,4 @@', ' a', ' b', '+x = 1', ' c'].join('\n') + '\n';
const BUILDER = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const JUDGE = '9a8b7c6d-5e4f-4321-8765-0fedcba98765';
const T3_THREAD = `t3-${'c9f77779-1e2d-4cb9-8b19-41024c6f6beb'.repeat(3)}`;

const FAILED = { result: 'FAIL', blocking: 1, tier: 1 };

function keepNewestPerContext(statuses, args) {
  const field = name => args.find(a => String(a).startsWith(`${name}=`))?.slice(name.length + 1);
  const posted = { sha: HEAD, context: field('context'), description: field('description'), targetUrl: field('target_url'), createdAt: '2026-12-10T12:00:00Z' };
  const older = statuses.findIndex(s => s.sha === posted.sha && s.context === posted.context);
  if (older >= 0) statuses.splice(older, 1);
  statuses.push(posted);
  return '';
}

// GitHub for PR 5 in o/r: a tier 1 head with green checks, fresh against main, and one judge PASS status
// whose description ends with the author part the verdict command writes (`by` null writes none).
// result: what the judge found instead; earlier: judged commits before the head; comments: those on the PR.
function github(by, env = {}, { result = { result: 'PASS', blocking: 0, tier: 1 }, earlier = [], comments = [] } = {}) {
  const judged = (found, sha, createdAt) => statusOf({ body: commentBody('judge', found, sha, 'report'), createdAt }, PR);
  const status = judged(result, HEAD, '2026-12-10T10:00:00Z');
  if (by) status.description += ` by=${by}`;
  const statuses = [...earlier.map((sha, i) => judged(FAILED, sha, `2026-12-10T0${i + 1}:00:00Z`)), status];
  return {
    mergeLock: FREE_LOCK,
    host: { platform: 'linux', env, tmpdir: () => os.tmpdir() },
    git: () => { throw new Error('no git'); },
    pending: { list: () => [], remove: () => {} },
    readFile: () => null,
    postComment: () => {},
    postStatus: () => {},
    gh: (_cwd, args) => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR, headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', statusCheckRollup: [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }], comments: comments.map(body => ({ author: { login: ACCOUNT }, createdAt: '2026-12-10T11:00:00Z', body })) });
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      if (isAccountRead(args)) return ACCOUNT;
      if (args[0] === 'api' && args[1] === `repos/o/r/statuses/${HEAD}`) return keepNewestPerContext(statuses, args);
      if (args[0] === 'api' && args[1] === 'graphql') return statusLines(statuses);
      const endpoint = args.find(a => String(a).startsWith('repos/')) ?? '';
      if (endpoint === 'repos/o/r') return 'o/r';
      if (/\/contents\/\.github\//.test(endpoint)) throw new Error('gh: Not Found (HTTP 404)');
      if (/\/compare\/main\.\.\.[0-9a-f]{40}$/.test(endpoint)) return args.includes('--jq') ? `0\t${'f'.repeat(40)}\n` : DIFF;
      throw new Error(`gh: Not Found (HTTP 404): ${args.join(' ')}`);
    },
  };
}

const ask = (deps, session) => guardCheck({ kind: 'shell', command: 'gh pr merge 5 -R o/r --squash --delete-branch', cwd: '/repo', session }, deps);
const SELF = /posted from session .+, the session asking to merge: whoever built a change never judges it/;

test('#403: the merge gate denies, saying why, when the verdict was recorded by the session asking to merge', () => {
  const denied = ask(github(`claude-code/claude-opus-5-5/${BUILDER}`), BUILDER);
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, SELF);
  assert.match(denied.reason, /Start bstack:judge as a fresh session given only the PR, on https:\/\/github\.com\/o\/r\/pull\/5/);
});

test('#403: a long T3 Code thread id in the environment matches the hashed session the verdict command recorded', () => {
  const recorded = sessionKey(T3_THREAD);
  assert.match(recorded, /^sha256:/);
  assert.match(ask(github(`claude-code/?/${recorded}`, { T3CODE_THREAD_ID: T3_THREAD })).reason, SELF);
  assert.match(ask(github(`claude-code/?/${BUILDER}`, { CLAUDE_CODE_SESSION_ID: BUILDER })).reason, SELF);
});

test('#403: the merge gate allows when the sessions differ, and when either is unknown', () => {
  const allow = { decision: 'allow' };
  assert.deepEqual(ask(github(`claude-code/claude-opus-5-5/${JUDGE}`, { T3CODE_THREAD_ID: T3_THREAD }), BUILDER), allow, 'different sessions');
  assert.deepEqual(ask(github(null), BUILDER), allow, 'a verdict with no recorded author');
  assert.deepEqual(ask(github('claude-code/claude-opus-5-5/?'), BUILDER), allow, 'a verdict with an unknown session');
  assert.deepEqual(ask(github(`claude-code/claude-opus-5-5/${BUILDER}`)), allow, 'an asker that names no session');
  assert.deepEqual(ask(github(`claude-code/claude-opus-5-5/${BUILDER}`), ''), allow, 'an empty asking session');
});

test('#403: the Claude Code hook passes its session to the merge gate', () => {
  const deps = github(`claude-code/claude-opus-5-5/${BUILDER}`);
  const command = 'gh pr merge 5 -R o/r --squash --delete-branch';
  assert.match(decide({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo', session_id: BUILDER }, deps), SELF);
  assert.equal(decide({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo', session_id: JUDGE }, deps), null);
});

test('#417: the merge gate names the bstack:judge agent for a missing verdict', () => {
  const unjudged = { ...github(null), gh: (cwd, args) => (args[1] === 'graphql' ? '' : github(null).gh(cwd, args)) };
  assert.match(ask(unjudged).reason, /Run the bstack:judge agent on https:\/\/github\.com\/o\/r\/pull\/5; its hook posts the verdict\.$/);
});

const OWNER_OK = ownerOkBody(HEAD, 'yes');
const OK_CASES = [
  ['an UNPROVEN verdict', { result: { result: 'UNPROVEN', blocking: 0, tier: 1, missing: 'a phone' } }],
  ['a FAIL at the round cap', { result: FAILED, earlier: ['3'.repeat(40), '4'.repeat(40)] }],
];
for (const [what, judged] of OK_CASES) {
  test(`#416: the owner's OK merges ${what} of another session, but not one the merging session posted itself`, () => {
    const gate = (session, comments) => ask(github(`claude-code/claude-opus-5-5/${session}`, {}, { ...judged, comments }), BUILDER);
    assert.deepEqual(gate(JUDGE, [OWNER_OK]), { decision: 'allow' });
    assert.match(gate(JUDGE, []).reason, /land\.mjs --owner-said/, 'without the OK the gate asks for it');
    const denied = gate(BUILDER, [OWNER_OK]);
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, SELF);
    assert.match(denied.reason, /Start bstack:judge as a fresh session given only the PR/);
    assert.match(denied.reason, /An OK comment does not lift this/);
  });
}

for (const [what, judged] of OK_CASES) {
  test(`#482: after the owner's OK let another session merge ${what}, the owner-ok status still refuses the session that judged`, () => {
    const deps = github(`claude-code/claude-opus-5-5/${JUDGE}`, {}, { ...judged, comments: [OWNER_OK] });
    assert.deepEqual(ask(deps, BUILDER), { decision: 'allow' });
    const denied = ask(deps, JUDGE);
    assert.equal(denied.decision, 'deny', 'the merge at GitHub failed and the judging session asks to merge the same head');
    assert.match(denied.reason, SELF);
  });
}

test('#416: a verdict saved during an outage refuses its own session, at the merge that posts it and from the status it leaves', () => {
  const at = '2026-12-10T11:00:00.000Z';
  const result = { result: 'PASS', blocking: 0, tier: 1 };
  const statuses = [];
  const askWithSaved = (by, session) => {
    const entry = { kind: 'judge', repo: 'o/r', pr: '5', sha: HEAD, head: HEAD, at, by, body: commentBody('judge', result, HEAD, 'report', at) };
    const deps = { ...github(null), pending: { list: () => [{ file: 'saved.json', entry }], remove: () => {} } };
    deps.postStatus = (_cwd, url, sha, kind, latest, from, comment, judgedAt, author) => statuses.push(statusArgs(url, sha, kind, latest, from, comment, '', judgedAt, author));
    return ask(deps, session);
  };
  for (const session of [BUILDER, T3_THREAD]) {
    const by = { provider: 'claude-code', model: 'claude-opus-5-5', session };
    assert.match(askWithSaved(by, session).reason, SELF);
    assert.deepEqual(askWithSaved(by, JUDGE), { decision: 'allow' });
  }
  assert.deepEqual(askWithSaved(null, BUILDER), { decision: 'allow' });
  const description = statuses[0].find(a => a.startsWith('description=')).slice('description='.length);
  assert.equal(description, `at=${at} PASS tier=1 pr=5 by=claude-code/claude-opus-5-5/${BUILDER}`);
});
