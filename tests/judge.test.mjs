// #252: one judge breaks the change and proves each criterion. Its result is one status that the merge
// gate reads as both the verdict and the interrogate result, and the guard picks its model, and the
// builder's, from one table when the agent starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deliver } from '../plugins/bstack/scripts/verdict.mjs';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { commentBody, kindOf, latestFor, ownerOkBody, statusArgs, statusRecords } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { MODEL_TABLE } from '../plugins/bstack/scripts/lib/models.mjs';
import { isStatusRead, resultStatuses } from './github-statuses.mjs';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const PR5 = 'https://github.com/o/r/pull/5';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const DATA_DIFF = 'diff --git a/app/db.py b/app/db.py\n--- a/app/db.py\n+++ b/app/db.py\n+conn.execute("DELETE FROM orders")\n';
const OUTBOUND_DIFF = 'diff --git a/app/notify.py b/app/notify.py\n--- a/app/notify.py\n+++ b/app/notify.py\n+httpx.post(url, json=payload)\n';
const DOCS_DIFF = 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n+more words\n';
const NOT_FOUND = () => new Error('gh: Not Found (HTTP 404)');

const FENCE = '```';
const block = value => `${FENCE}json bstack-findings\n${JSON.stringify(value)}\n${FENCE}`;
const judgeLine = (result, sha = SHA) => `${['bstack', 'judge'].join('-')}: ${result} pr=5 sha=${sha}`;
const REGRESSION = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
const CRITERION = { id: 'F2', title: 'Export has no header row', reproduction: 'curl localhost/export', base: 'not run', head: 'fail', blocks: 'criterion', criterion: '"The export starts with a header row"' };
const NOTE = { id: 'F3', title: 'Slow on huge input', reproduction: 'bench.sh', base: 'fail', head: 'fail', blocks: 'no' };

const judged = (result, { sha = SHA, at = '2026-11-22T10:00:00Z', tier = 2 } = {}) => ({ body: commentBody('judge', { tier, ...result }, sha, 'report'), createdAt: at });
const verdict = (result, sha = SHA, at = '2026-11-22T09:00:00Z') => ({ body: commentBody('verdict', result, sha, 'report'), createdAt: at });
const interrogate = (blocking, sha = SHA, at = '2026-11-22T09:30:00Z') => ({ body: commentBody('interrogate', { confirmed: blocking, blocking }, sha, 'report'), createdAt: at });
const userOk = () => ({ body: ownerOkBody(SHA, 'yes'), createdAt: '2026-11-22T12:00:00Z' });

// The stop hook on a judge's last message; returns the posted status fields.
function stop(text) {
  const calls = [];
  const gh = (_cwd, args) => { calls.push(args); return args[1] === 'view' ? JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, comments: [] }) : ''; };
  const out = deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: text },
    { gh, save: () => assert.fail('nothing is saved'), read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
  const status = calls.find(a => a[0] === 'api' && /\/statuses\//.test(a[1]));
  const field = name => status?.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { out, context: field('context'), state: field('state'), description: field('description'), comment: calls.find(a => a[1] === 'comment') };
}

test('a bstack:judge report is read as its own kind and posted as the bstack/judge status', () => {
  assert.equal(kindOf('bstack:judge'), 'judge');
  assert.equal(kindOf('judge'), 'judge');
  assert.equal(kindOf('bstack:judges'), null);
  const pass = stop(`All criteria proven.\n\n${block([NOTE])}\n${judgeLine('PASS')}`);
  assert.deepEqual([pass.context, pass.state, pass.description], ['bstack/judge', 'success', 'PASS pr=5']);
  assert.ok(pass.comment, 'the report is also a PR comment');
  const fail = stop(`Two break.\n\n${block([REGRESSION, CRITERION, NOTE])}\n${judgeLine('PASS+NOTES')}`);
  assert.deepEqual([fail.state, fail.description], ['failure', 'FAIL blocking=2 pr=5']);
});

test('#881: the hook records whether a policy change loosens a check, only on such a PR, and says why in the comment', () => {
  const POLICY_DIFF = 'diff --git a/.github/risk-paths.txt b/.github/risk-paths.txt\n--- a/.github/risk-paths.txt\n+++ b/.github/risk-paths.txt\n+app/**\n';
  const DECIDER_DIFF = POLICY_DIFF.replaceAll('.github/risk-paths.txt', 'plugins/bstack/agents/judge.md');
  const post = (loosens, diff = POLICY_DIFF) => {
    const { d } = github({ diff, riskPaths: 'plugins/**\n' });
    const sent = [];
    const gh = (cwd, args, input) => {
      if (args[1] === 'comment' || /\/statuses\//.test(args[1])) { sent.push(input ?? args.find(a => a.startsWith('description='))); return ''; }
      return d.gh(cwd, args);
    };
    const report = `Judged.\n\n${block({ findings: [], ...(loosens ? { loosens } : {}) })}\n${judgeLine('PASS')}`;
    const out = deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: report }, { gh, save: () => assert.fail('nothing is saved'), read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
    return { out, comment: sent[0], description: sent[1] };
  };
  const no = post({ answer: 'no', why: 'It adds a path to the list.' });
  assert.equal(no.description, 'description=PASS tier=2 loosens=no pr=5');
  assert.match(no.comment, /Loosens a check: no\. It adds a path to the list\./);
  assert.equal(post({ answer: 'yes', why: 'x' }).description, 'description=PASS tier=2 loosens=yes pr=5');
  const silent = post(null);
  assert.equal(silent.description, 'description=PASS tier=2 pr=5');
  assert.match(silent.comment, /Loosens a check: the judge did not say, so it counts as looser\./);
  assert.match(post({ answer: 'no', why: 'Only words.' }, DECIDER_DIFF).comment, /always counts as looser.*The judge says no: Only words\./);
  const other = post({ answer: 'no', why: 'x' }, CODE_DIFF);
  assert.equal(other.description, 'description=PASS tier=1 pr=5');
  assert.doesNotMatch(other.comment, /Loosens a check/);
  for (const bad of [{ answer: 'maybe', why: 'x' }, { answer: 'no' }, { answer: 'no', why: ' ' }, 'no', ['no']]) assert.equal(post(bad).out.decision, 'block', JSON.stringify(bad));
});

test('#881: the answer survives the status round trip beside every other part', () => {
  for (const result of [{ result: 'PASS+NOTES' }, { result: 'FAIL', blocking: 2 }, { result: 'UNPROVEN', missing: 'a phone' }]) {
    const said = { ...result, tier: 2, loosens: 'no' };
    const description = statusArgs(PR5, SHA, 'judge', said).find(a => a.startsWith('description=')).slice('description='.length);
    const records = statusRecords([{ sha: SHA, context: 'bstack/judge', description, targetUrl: PR5, createdAt: '2026-11-22T10:00:00Z' }], PR5);
    assert.deepEqual(latestFor('judge', records, SHA), said);
  }
});

test('a judge report with missing posts UNPROVEN, whatever its result line claims', () => {
  for (const claimed of ['PASS', 'PASS+NOTES', 'UNPROVEN', 'FAIL']) {
    const out = stop(`No simulator here.\n\n${block({ findings: [NOTE], missing: 'an iPhone simulator' })}\n${judgeLine(claimed)}`);
    assert.deepEqual([out.state, out.description], ['failure', 'UNPROVEN missing=an iPhone simulator pr=5'], claimed);
  }
  assert.deepEqual(stop(`Also broken.\n\n${block({ findings: [REGRESSION], missing: 'a simulator' })}\n${judgeLine('UNPROVEN')}`).description, 'FAIL blocking=1 pr=5');
  assert.equal(stop(`${block([])}\n${judgeLine('UNPROVEN')}`).out.decision, 'block', 'UNPROVEN without missing is sent back');
  assert.equal(statusArgs(PR5, SHA, 'judge', { result: 'UNPROVEN', missing: 'x' }).find(a => a.startsWith('state=')), 'state=failure');
});

test('#254: hooks.json sends only bstack:judge to the stop hook', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../plugins/bstack/hooks/hooks.json', import.meta.url), 'utf8')).hooks.SubagentStop;
  const matcher = new RegExp(hooks[0].matcher);
  assert.ok(matcher.test('bstack:judge'));
  for (const agent of ['bstack:reviewer', 'bstack:adversary', 'bstack:worker']) assert.ok(!matcher.test(agent), agent);
});

test('#254: the reviewer and adversary agents and the interrogate skill are gone', () => {
  for (const file of ['agents/reviewer.md', 'agents/adversary.md', 'skills/interrogate/SKILL.md']) {
    assert.ok(!fs.existsSync(new URL(`../plugins/bstack/${file}`, import.meta.url)), file);
  }
});

// GitHub as the merge gate and the guard read it.
function github({ diff = CODE_DIFF, comments = [], riskPaths = NOT_FOUND, exposure = NOT_FOUND, commits = [], issues = {} } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    const end = String(args.at(-1));
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments });
    if (args[0] === 'issue' && args[1] === 'view') { const issue = issues[args[2]]; if (!issue) throw NOT_FOUND(); return JSON.stringify(issue); }
    if (isStatusRead(args)) return resultStatuses(comments, PR5);
    if (args[0] === 'pr' && args[1] === 'diff') return diff;
    const policy = value => { if (typeof value === 'function') throw value(); return value; };
    if (/\/contents\/\.github\/risk-paths\.txt/.test(end)) return policy(riskPaths);
    if (/\/contents\/\.github\/bstack-exposure\.txt/.test(end)) return policy(exposure);
    if (/\/pulls\/5\/commits/.test(args.join(' '))) return commits.map(c => [c, ...(c === SHA ? [OLD] : [])].join(' ')).join('\n');
    if (/^repos\/[\w.-]+\/[\w.-]+$/.test(end)) return 'o/r';
    if (args[0] === 'api' && args[1] === `repos/o/r/statuses/${SHA}` && args.includes('state=success') && args.includes('context=bstack/judge')) return '{}';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const d = {
    git: () => { throw new Error('no git'); }, gh, readFile: () => null,
    pending: { list: () => [], remove: () => {} },
    postComment: () => assert.fail('unexpected comment'), postStatus: () => assert.fail('unexpected status'),
  };
  return { d, calls };
}
const merge = opts => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 --squash' }, cwd: '/repo' }, github(opts).d);

test('a judge PASS on the head satisfies the verdict on tier 1 and both requirements on tier 2', () => {
  assert.equal(merge({ comments: [judged({ result: 'PASS' })] }), null);
  assert.equal(merge({ comments: [judged({ result: 'PASS+NOTES' })] }), null);
  assert.equal(merge({ diff: DATA_DIFF, comments: [judged({ result: 'PASS' })] }), null, 'tier 2, flow once');
  assert.equal(merge({ diff: CODE_DIFF, riskPaths: 'app/**\n', comments: [judged({ result: 'PASS' })] }), null, 'tier 2, risk path rounds');
  assert.match(merge({ diff: DATA_DIFF }) ?? '', /no verdict for head aaaaaaa.*bstack:judge/s);
  assert.equal(merge({ diff: DOCS_DIFF }), null, 'tier 0 needs no judge');
});

test('a judge FAIL blocks the merge and counts as a blocking round', () => {
  assert.match(merge({ comments: [judged({ result: 'FAIL', blocking: 2 })] }) ?? '', /latest verdict for aaaaaaa is FAIL/);
  assert.match(merge({ diff: DATA_DIFF, comments: [judged({ result: 'FAIL', blocking: 2 })] }) ?? '', /FAIL/);
  const rounds = ['1', '2', '3'].map((c, i) => judged({ result: 'FAIL', blocking: 1 }, { sha: c.repeat(40), at: `2026-11-1${i}T10:00:00Z` }));
  const fixed = [...rounds, judged({ result: 'PASS' })];
  assert.match(merge({ diff: CODE_DIFF, riskPaths: 'app/**\n', comments: fixed }) ?? '', /3 rounds.*report to the user.*land\.mjs --owner-said/s);
  assert.equal(merge({ diff: CODE_DIFF, riskPaths: 'app/**\n', comments: fixed.slice(1) }), null, 'two blocking rounds and a clean head merge');
});

test('a judge UNPROVEN blocks until the owner OK, which then covers the whole tier 2 head', () => {
  const unproven = judged({ result: 'UNPROVEN', missing: 'an iPhone simulator' });
  for (const diff of [CODE_DIFF, DATA_DIFF]) assert.match(merge({ diff, comments: [unproven] }) ?? '', /is UNPROVEN.*an iPhone simulator/s);
  assert.equal(merge({ comments: [unproven, userOk()] }), null);
  assert.equal(merge({ diff: DATA_DIFF, comments: [unproven, userOk()] }), null);
  assert.equal(merge({ diff: CODE_DIFF, riskPaths: 'app/**\n', comments: [unproven, userOk()] }), null);
});

test('#254: the gate names only the judge when a result is missing', () => {
  for (const opts of [{}, { diff: DATA_DIFF }, { diff: DATA_DIFF, comments: [verdict('PASS')] }]) {
    const reason = merge(opts) ?? '';
    assert.match(reason, /bstack:judge/, JSON.stringify(opts));
    assert.doesNotMatch(reason, /reviewer|adversary|interrogate/i, JSON.stringify(opts));
  }
});

test('old reviewer verdicts and adversary results still satisfy the gate on their own, and a later judge PASS does not clear a FAIL on the same head', () => {
  assert.equal(merge({ comments: [verdict('PASS')] }), null);
  assert.equal(merge({ diff: DATA_DIFF, comments: [verdict('PASS'), interrogate(0)] }), null);
  assert.match(merge({ diff: DATA_DIFF, comments: [verdict('PASS')] }) ?? '', /run bstack:judge on head aaaaaaa/);
  assert.match(merge({ comments: [verdict('FAIL'), judged({ result: 'PASS' })] }) ?? '', /reviewer verdict FAIL on head aaaaaaa.*new head/s);
  assert.match(merge({ comments: [judged({ result: 'PASS' }, { at: '2026-11-22T08:00:00Z' }), verdict('FAIL')] }) ?? '', /FAIL/);
  assert.deepEqual(latestFor('verdict', resultRecords([judged({ result: 'FAIL', blocking: 1 })]), SHA), { result: 'FAIL', by: 'judge' });
});

const resultRecords = comments => statusRecords(resultStatuses(comments, PR5).split('\n').filter(Boolean).map(l => JSON.parse(l)), PR5);

test('a judge is not started twice on a judged head', () => {
  const start = (type, comments) => decide({ tool_name: 'Agent', tool_input: { subagent_type: type, model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github({ comments }).d);
  assert.match(start('bstack:judge', [judged({ result: 'PASS' })]) ?? '', /already has the judge verdict PASS for head aaaaaaa/);
  assert.match(start('bstack:judge', [judged({ result: 'FAIL', blocking: 1 })]) ?? '', /judge verdict FAIL for head aaaaaaa, a blocking result/);
  assert.equal(start('bstack:judge', [judged({ result: 'UNPROVEN', missing: 'x' })]), null);
  assert.equal(start('bstack:judge', [verdict('PASS'), interrogate(0)]), null);
  assert.equal(start('bstack:judge', [judged({ result: 'PASS' }, { sha: OLD })]), null);
});

// The model a refused start asks for, or null when the call starts as it is.
const askedModel = (input, d) => /model: "(\w+)"/.exec(guardDecide(input, d) ?? '')?.[1] ?? null;
const startJudge = (opts, prompt = 'PR 5 in o/r', model) => askedModel({ tool_name: 'Agent', tool_input: { description: 'judge', subagent_type: 'bstack:judge', prompt, ...(model ? { model } : {}) }, cwd: '/repo' }, github(opts).d);

test('the judge starts on opus for tier 2 and risk paths, on sonnet otherwise, whatever the caller asked', () => {
  assert.equal(startJudge({ diff: DATA_DIFF }), 'opus');
  assert.equal(startJudge({ diff: CODE_DIFF, riskPaths: 'app/**\n' }), 'opus');
  assert.equal(startJudge({ diff: CODE_DIFF }), 'sonnet');
  assert.equal(startJudge({ diff: CODE_DIFF }, 'PR 5 in o/r', 'opus'), 'sonnet');
  assert.equal(startJudge({ diff: DATA_DIFF }, 'PR 5 in o/r', 'haiku'), 'opus');
  assert.equal(startJudge({ diff: OUTBOUND_DIFF }), 'opus');
  assert.equal(startJudge({ diff: OUTBOUND_DIFF, exposure: 'internal\n' }), 'sonnet', 'an internal repo lowers an outbound call to tier 1');
  assert.equal(startJudge({ diff: DATA_DIFF, exposure: 'internal\n' }), 'opus', 'but not a deletion');
  assert.equal(startJudge({ diff: CODE_DIFF }, 'PR 5 in o/r', 'sonnet'), null, 'the model the table gives starts');
  assert.equal(startJudge({ diff: DATA_DIFF }, 'PR 5 in o/r', 'opus'), null);
});

test('a judge whose PR cannot be read or named starts on opus', () => {
  assert.equal(startJudge({ diff: CODE_DIFF }, 'Judge the branch feat/x.'), 'opus');
  assert.equal(startJudge({ diff: CODE_DIFF, riskPaths: () => new Error('HTTP 502') }), 'opus');
  assert.equal(startJudge({ diff: '' }), 'opus');
});

const startWorker = (opts, prompt, model) => askedModel({ tool_name: 'Task', tool_input: { subagent_type: 'bstack:worker', prompt, ...(model ? { model } : {}) }, cwd: '/repo' }, github(opts).d);
const ticket = tier => ({ body: `## What to build\nX.\n\nExpected tier: ${tier}\n`, url: 'https://github.com/o/r/issues/12' });

test('#132: a worker builds on sonnet for an expected tier 0-1 ticket in an internal repo, else on the session model', () => {
  const internal = { exposure: 'internal\n', issues: { 12: ticket(1) } };
  assert.equal(startWorker(internal, 'Build #12.'), 'sonnet');
  assert.equal(startWorker({ ...internal, issues: { 12: ticket(0) } }, 'Build ticket #12 in o/r.'), 'sonnet');
  const session = [
    [{ ...internal, issues: { 12: ticket(2) } }, 'Build #12.'],
    [{ issues: { 12: ticket(1) } }, 'Build #12.'],
    [{ exposure: 'external\n', issues: { 12: ticket(1) } }, 'Build #12.'],
    [{ exposure: () => new Error('HTTP 502'), issues: { 12: ticket(1) } }, 'Build #12.'],
    [{ ...internal, issues: { 12: { body: 'No tier.', url: 'https://github.com/o/r/issues/12' } } }, 'Build #12.'],
    [internal, 'Build #13.'],
    [internal, 'Build #13, see also #12.'],
    [internal, 'Build https://github.com/o/r/pull/12.'],
  ];
  for (const [opts, prompt] of session) {
    assert.equal(startWorker(opts, prompt), null, `${prompt} keeps the session model`);
  }
});

test('#238: a worker builds on sonnet only when every ticket it references, by #n or issue URL, is tier 0-1', () => {
  const internal = { exposure: 'internal\n', issues: { 1: ticket(0), 12: ticket(1), 14: ticket(0) } };
  const prompts = ['Build #12, see also #14.', 'After #14 merges, build #12.', 'Build https://github.com/o/r/issues/12.',
    'Build https://github.com/o/r/issues/12#issuecomment-99.', 'Build https://github.com/o/r/issues/12/ now.', 'Build o/r#12 after #14 merges.'];
  for (const prompt of prompts) assert.equal(startWorker(internal, prompt), 'sonnet', prompt);
  const high = { exposure: 'internal\n', issues: { 1: ticket(0), 12: ticket(2), 14: ticket(0) } };
  for (const prompt of ['After #14 merges, build #12.', 'Step #1: build #12.', 'Build https://github.com/o/r/issues/14 and #12.']) {
    assert.equal(startWorker(high, prompt), null, `${prompt} keeps the session model: #12 is tier 2`);
  }
  for (const prompt of ['Build #12, see also PR #15.', 'Build #12; the button is #333.']) {
    assert.equal(startWorker(internal, prompt), null, `${prompt} keeps the session model: a reference that is not a readable ticket`);
  }
  assert.equal(startWorker(internal, 'Build the thing.'), null, 'no reference keeps the session model');
  assert.equal(startWorker(internal, 'Build #12.', 'haiku'), null, 'a model the caller names is kept');
});

test('#238: a worker prompt with many references makes a bounded number of gh calls', () => {
  const issues = Object.fromEntries(Array.from({ length: 60 }, (_, k) => [100 + k, ticket(0)]));
  const many = (extra, prompt) => {
    const { d, calls } = github({ exposure: 'internal\n', issues: { 12: ticket(1), ...issues, ...extra } });
    const out = askedModel({ tool_name: 'Task', tool_input: { subagent_type: 'bstack:worker', prompt }, cwd: '/repo' }, d);
    return { model: out, calls: calls.length };
  };
  const pasted = `Build #12. Context: ${Array.from({ length: 60 }, (_, k) => `#${100 + k}`).join(' ')}`;
  const long = many({}, pasted);
  assert.equal(long.model, null, 'more references than the cap keep the session model');
  assert.ok(long.calls <= 10, `${long.calls} gh calls for 61 references`);
  const mixed = many({ 13: ticket(2) }, 'Build #13, then #12, #14 and #15.');
  assert.equal(mixed.model, null);
  assert.equal(mixed.calls, 2, 'a tier-2 first reference stops the lookups after its own two reads');
  const same = many({}, 'Build #12, #100 and #101.');
  assert.equal(same.model, 'sonnet');
  assert.equal(same.calls, 4, 'one issue read per reference and one exposure read for the repo');
});

test('other agents start unchanged and read nothing', () => {
  const { d, calls } = github({});
  for (const type of ['Explore', 'bstack:reviewer', 'bstack:adversary', 'general-purpose', undefined]) {
    assert.equal(askedModel({ tool_name: 'Agent', tool_input: { subagent_type: type, prompt: 'PR 5 in o/r, #12', model: 'haiku' }, cwd: '/repo' }, d), null);
  }
  assert.equal(askedModel({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/repo' }, d), null);
  assert.deepEqual(calls, []);
});

test('the model choice is one table: judge rows by tier and risk path, worker rows by expected tier and exposure', () => {
  assert.deepEqual(Object.keys(MODEL_TABLE).sort(), ['judge', 'lane', 'worker']);
  assert.deepEqual(MODEL_TABLE.judge.map(r => r.model), ['opus', 'opus', 'opus', 'sonnet', 'sonnet']);
  assert.equal(MODEL_TABLE.judge.at(-1).needed, false);
  assert.equal(MODEL_TABLE.worker.at(-1).model, null);
});

test('#227: a workflow stage asks the same table for the model on the command line', async () => {
  const { modelOf } = await import('../plugins/bstack/scripts/model.mjs');
  const ask = (args, opts) => modelOf(args, github(opts).d, '/repo');
  assert.equal(ask(['judge', '5', '-R', 'o/r'], { diff: DATA_DIFF }), 'opus');
  assert.equal(ask(['judge', '5', '-R', 'o/r'], { diff: CODE_DIFF }), 'sonnet');
  assert.equal(ask(['judge', '5', '-R', 'o/r'], { diff: DOCS_DIFF }), 'none: this change needs no judge. Start none and run land');
  assert.equal(ask(['worker', '12', '-R', 'o/r'], { exposure: 'internal\n', issues: { 12: ticket(1) } }), 'sonnet');
  assert.equal(ask(['worker', '12'], { issues: { 12: ticket(1) } }), 'session');
  for (const args of [[], ['judge', '5'], ['judge', 'x', '-R', 'o/r'], ['builder', '5', '-R', 'o/r'], ['worker', '12', '-R', 'o/r', 'x']]) assert.throws(() => ask(args, {}), /usage: model\.mjs/);
});

test('#321: a lane starts on the model and effort of its kind, a build lane on the worker row', async () => {
  const { modelOf } = await import('../plugins/bstack/scripts/model.mjs');
  const lane = (args, opts = {}) => JSON.parse(modelOf(['lane', ...args], github(opts).d, '/repo'));
  const internal = tier => ({ exposure: 'internal\n', issues: { 12: ticket(tier) } });
  assert.deepEqual(lane(['mechanical']), { model: 'haiku', effort: 'low' });
  assert.deepEqual(lane(['research']), { model: 'sonnet', effort: 'medium' });
  assert.deepEqual(lane(['mechanical', '12', '-R', 'o/r'], internal(2)), { model: 'haiku', effort: 'low' });
  assert.deepEqual(lane(['build', '12', '-R', 'o/r'], internal(1)), { model: 'sonnet', effort: 'medium' });
  assert.deepEqual(lane(['build', '12'], { issues: { 12: ticket(1) } }), { model: 'session', effort: 'medium' });
  assert.deepEqual(lane(['build', '12', '-R', 'o/r'], internal(2)), { model: 'session', effort: 'medium' });
  assert.deepEqual(lane(['build']), { model: 'session', effort: 'medium' }, 'no ticket, no known tier');
  assert.deepEqual(lane(['build', '12', '-R', 'o/r', '--failed', '2'], internal(1)), { model: 'fable', effort: 'high' });
  assert.deepEqual(lane(['build', '--failed', '3']), { model: 'fable', effort: 'high' });
  assert.deepEqual(lane(['build', '12', '-R', 'o/r', '--failed', '1'], internal(1)), { model: 'sonnet', effort: 'high' });
  assert.deepEqual(lane(['build', '12', '-R', 'o/r', '--failed', '1'], internal(2)), { model: 'session', effort: 'high' });
  assert.deepEqual(lane(['build', '12', '-R', 'o/r', '--failed', '2'], internal(2)), { model: 'fable', effort: 'high' });
  for (const kind of ['research', 'mechanical']) assert.notEqual(lane([kind, '--failed', '5']).model, 'fable', `${kind} never gets the strongest model`);
});

test('#321: only a build lane with two failed lanes selects the strongest model, and the lane rows set every effort', () => {
  const strongest = MODEL_TABLE.lane.filter(r => r.model === 'fable');
  assert.deepEqual(strongest, [{ kind: 'build', failedLanes: { min: 2 }, model: 'fable', effort: 'high' }]);
  for (const role of ['judge', 'worker']) assert.ok(MODEL_TABLE[role].every(r => r.model !== 'fable'));
  assert.ok(MODEL_TABLE.lane.every(r => ['low', 'medium', 'high'].includes(r.effort)));
});

test('#321: an unknown kind, bad arguments or a ticket that cannot be read exit with the usage line', async () => {
  const { modelOf } = await import('../plugins/bstack/scripts/model.mjs');
  const ask = args => modelOf(['lane', ...args], github({ issues: { 12: ticket(1) } }).d, '/repo');
  for (const args of [[], ['review'], ['build', 'x'], ['build', '12', '-R'], ['build', '-R', 'o/r', 'x'], ['build', '--failed'], ['build', '--failed', 'two'], ['build', '12', '13'], ['build', '12', '-R', 'o/r', '13']]) {
    assert.throws(() => ask(args), /usage: model\.mjs/, JSON.stringify(args));
  }
  assert.throws(() => ask(['build', '13', '-R', 'o/r']), /cannot read ticket o\/r#13[\s\S]*usage: model\.mjs/);
});

test('#635: a lane given -R without an issue answers as without -R, and the issue may stand before or after -R', async () => {
  const { modelOf } = await import('../plugins/bstack/scripts/model.mjs');
  const lane = (args, opts = {}) => JSON.parse(modelOf(['lane', ...args], github(opts).d, '/repo'));
  const internal = { exposure: 'internal\n', issues: { 12: ticket(1) } };
  for (const kind of ['build', 'research', 'mechanical']) {
    assert.deepEqual(lane([kind, '-R', 'o/r']), lane([kind]), kind);
    assert.deepEqual(lane([kind, '-R', 'o/r', '--failed', '2']), lane([kind, '--failed', '2']), kind);
    assert.deepEqual(lane([kind, '-R', 'o/r', '12'], internal), lane([kind, '12', '-R', 'o/r'], internal), kind);
  }
  assert.deepEqual(lane(['build', '-R', 'o/r', '12'], internal), { model: 'sonnet', effort: 'medium' });
  const script = fileURLToPath(new URL('../plugins/bstack/scripts/model.mjs', import.meta.url));
  const cli = spawnSync(process.execPath, [script, 'lane', 'research', '-R', 'o/r'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { model: 'sonnet', effort: 'medium' });
});

test('#333: a repeated flag exits 2 and the message names the flag, whatever its second value', () => {
  const script = fileURLToPath(new URL('../plugins/bstack/scripts/model.mjs', import.meta.url));
  for (const [flag, args] of [
    ['--failed', ['lane', 'build', '--failed', '1', '--failed', '2']],
    ['--failed', ['lane', 'build', '--failed', '1', '--failed', 'two']],
    ['-R', ['lane', 'build', '12', '-R', 'o/r', '-R', 'o/r']],
    ['-R', ['judge', '5', '-R', 'o/r', '-R', 'o/r']],
  ]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(status, 2, args.join(' '));
    assert.equal(stdout, '');
    assert.ok(stderr.startsWith(`${flag} is repeated\nusage: model.mjs`), stderr);
  }
});

test('PR 267 F1: a blocking result on a head closes the gate for that head, whatever result comes after it', () => {
  const blocked = [verdict('PASS'), interrogate(2)];
  for (const opts of [{ diff: DATA_DIFF }, { diff: CODE_DIFF, riskPaths: 'app/**\n' }]) {
    assert.match(merge({ ...opts, comments: blocked }) ?? '', /blocking/);
    const after = merge({ ...opts, comments: [...blocked, judged({ result: 'PASS' })] }) ?? '';
    assert.match(after, /interrogate result confirmed=2 blocking=2 on head aaaaaaa.*new head/s, JSON.stringify(opts));
  }
  assert.match(merge({ comments: [judged({ result: 'FAIL', blocking: 1 }, { at: '2026-11-22T08:00:00Z' }), verdict('PASS')] }) ?? '', /judge verdict FAIL on head aaaaaaa/);
  assert.equal(merge({ comments: [verdict('FAIL', OLD), judged({ result: 'PASS' })] }), null, 'a blocking result on an older head does not close the new head');
});

test('PR 267 F1: no judge is started on a head that already has a blocking result, old reviewer and adversary results included', () => {
  const start = (type, comments) => decide({ tool_name: 'Agent', tool_input: { subagent_type: type, model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github({ comments }).d);
  for (const type of ['bstack:judge']) {
    for (const blocked of [[verdict('PASS'), interrogate(2)], [verdict('FAIL')]]) {
      assert.match(start(type, blocked) ?? '', /for head aaaaaaa, a blocking result.*push the fix/s, `${type} ${JSON.stringify(blocked.map(c => c.body.split('\n')[1]))}`);
    }
  }
  assert.equal(start('bstack:judge', [verdict('FAIL', OLD), interrogate(2, OLD)]), null);
});

test('PR 267 F2: the owner OK on a judge UNPROVEN does not merge past a blocking result on the same head', () => {
  const comments = [verdict('PASS'), interrogate(2), judged({ result: 'UNPROVEN', missing: 'a phone' }), userOk()];
  for (const opts of [{ diff: DATA_DIFF }, { diff: CODE_DIFF, riskPaths: 'app/**\n' }]) {
    assert.match(merge({ ...opts, comments }) ?? '', /interrogate result confirmed=2 blocking=2 on head aaaaaaa/, JSON.stringify(opts));
  }
});

test('PR 267 F3: a judge on a tier 0 PR starts on the smaller model, and the gate still asks no verdict', () => {
  assert.equal(startJudge({ diff: DOCS_DIFF }, 'PR 5 in o/r', 'opus'), 'sonnet');
  assert.equal(merge({ diff: DOCS_DIFF }), null);
});

test('PR 267: the guard reads GitHub with a short timeout before an agent starts, so a stall gives the safe default', async () => {
  const { agentDeps } = await import('../plugins/bstack/scripts/guard.mjs');
  const seen = [];
  const deps = agentDeps((cwd, args, timeout) => { seen.push(timeout); throw Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }); });
  assert.equal(askedModel({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, deps), 'opus');
  assert.ok(seen.length > 0 && seen.every(t => t <= 10000), JSON.stringify(seen));
});

test('PR 267 round 4: after three blocking rounds a judge FAIL stops for the owner like the old agents, and the OK reopens it', () => {
  const at = i => `2026-11-1${i}T10:00:00Z`;
  const judgeFail = (c, i) => judged({ result: 'FAIL', blocking: 1 }, { sha: c.repeat(40), at: at(i) });
  const advBlock = (c, i) => interrogate(1, c.repeat(40), at(i));
  const histories = {
    'judge only': [judgeFail('1', 0), judgeFail('2', 1), judged({ result: 'FAIL', blocking: 1 })],
    'adversary, then judge on the head': [advBlock('1', 0), advBlock('2', 1), judged({ result: 'FAIL', blocking: 1 })],
    'judge, then adversary on the head': [judgeFail('1', 0), judgeFail('2', 1), verdict('PASS'), interrogate(1)],
  };
  for (const [name, comments] of Object.entries(histories)) {
    for (const opts of [{ diff: CODE_DIFF, riskPaths: 'app/**\n' }, { diff: DATA_DIFF }]) {
      assert.match(merge({ ...opts, comments }) ?? '', /3 rounds found blocking findings: stop and report to the user.*land\.mjs --owner-said/s, name);
      assert.equal(merge({ ...opts, comments: [...comments, userOk()] }), null, `${name} with the owner OK`);
    }
  }
  assert.match(merge({ diff: CODE_DIFF, comments: histories['judge only'] }) ?? '', /3 rounds found blocking findings: stop and report to the user/, '#253 on tier 1 too');
  const reviewerFail = [advBlock('1', 0), advBlock('2', 1), interrogate(1), verdict('FAIL', SHA, '2026-11-22T11:00:00Z')];
  assert.match(merge({ diff: DATA_DIFF, comments: reviewerFail }) ?? '', /latest verdict for aaaaaaa is FAIL/, 'a reviewer FAIL is unchanged');
  assert.match(merge({ diff: DATA_DIFF, comments: [judgeFail('1', 0), judged({ result: 'FAIL', blocking: 1 })] }) ?? '', /latest verdict for aaaaaaa is FAIL/, 'below the cap a judge FAIL asks for a fix');
});

test('PR 267 round 4: only bstack:judge and bstack:worker get a model from the table', () => {
  const { d, calls } = github({ diff: DATA_DIFF, exposure: 'internal\n', issues: { 12: ticket(1) } });
  for (const type of ['worker', 'judge', 'acme:worker', 'acme:judge', 'bstack:workers']) {
    assert.equal(decide({ tool_name: 'Agent', tool_input: { subagent_type: type, prompt: 'Build #12.' }, cwd: '/repo' }, d), null, type);
  }
  assert.deepEqual(calls, []);
  assert.equal(askedModel({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:worker', prompt: 'Build #12.' }, cwd: '/repo' }, d), 'sonnet');
});

test('PR 267 round 5 F1: only a judge that ran on a tier 2 change counts as the interrogate result', () => {
  const commits = [OLD, SHA];
  const tier1Pass = judged({ result: 'PASS' }, { sha: OLD, at: '2026-11-20T10:00:00Z', tier: 1 });
  assert.match(merge({ diff: DATA_DIFF, commits, comments: [tier1Pass, verdict('PASS')] }) ?? '', /run bstack:judge on head aaaaaaa/);
  assert.match(merge({ diff: DATA_DIFF, comments: [judged({ result: 'PASS' }, { tier: 1 })] }) ?? '', /run bstack:judge on head aaaaaaa/);
  const untiered = { body: commentBody('judge', { result: 'PASS' }, SHA, 'report'), createdAt: '2026-11-22T10:00:00Z' };
  assert.match(merge({ diff: DATA_DIFF, comments: [untiered] }) ?? '', /run bstack:judge on head/, 'a judge status without a tier is no interrogate result');
  assert.equal(merge({ diff: DATA_DIFF, commits, comments: [judged({ result: 'PASS' }, { sha: OLD, at: '2026-11-20T10:00:00Z' }), verdict('PASS')] }), null, 'a tier 2 judge PASS on an earlier commit still counts');
  assert.equal(merge({ diff: DATA_DIFF, comments: [judged({ result: 'PASS' })] }), null);
  assert.equal(merge({ comments: [judged({ result: 'PASS' }, { tier: 1 })] }), null, 'a tier 1 judge is the verdict');
});

test('PR 267 round 5 F1: the stop hook records the tier of the judged change in the judge status', () => {
  const judgeHook = diff => {
    const calls = [];
    const gh = (_cwd, args) => {
      calls.push(args);
      const end = String(args.at(-1));
      if (args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', comments: [] });
      if (args[1] === 'diff') return diff;
      if (/\/contents\/\.github\//.test(end)) throw NOT_FOUND();
      if (/^repos\/[\w.-]+\/[\w.-]+$/.test(end)) return 'o/r';
      return '';
    };
    deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: `Fine.\n\n${block([])}\n${judgeLine('PASS')}` },
      { gh, save: () => assert.fail('nothing is saved'), read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
    return calls.find(a => a[0] === 'api' && a[1].includes('/statuses/'))?.find(a => a.startsWith('description='));
  };
  assert.equal(judgeHook(DATA_DIFF), 'description=PASS tier=2 pr=5');
  assert.equal(judgeHook(CODE_DIFF), 'description=PASS tier=1 pr=5');
  assert.equal(judgeHook(''), 'description=PASS pr=5', 'an unreadable diff records no tier');
});

test('PR 267 round 5 F2: a model the caller names for a worker wins; for a judge the table wins', () => {
  const internal = { exposure: 'internal\n', issues: { 12: ticket(1) } };
  for (const model of ['fable', 'haiku', 'opus', 'sonnet']) assert.equal(startWorker(internal, 'Build #12.', model), null, model);
  assert.equal(startWorker({ ...internal, issues: { 12: ticket(2) } }, 'Build #12.', 'haiku'), null);
  assert.equal(startJudge({ diff: CODE_DIFF }, 'PR 5 in o/r', 'fable'), 'sonnet');
});

test('#522: a judge on a wrong or missing model or a wrong effort is refused with the values to name, and the same call with them starts', () => {
  const start = given => guardDecide({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', prompt: 'PR 5 in o/r', ...given }, cwd: '/repo' }, github({ diff: CODE_DIFF }).d);
  assert.match(start({}) ?? '', /Nothing was started.*same call again with model: "sonnet" and everything else unchanged/);
  assert.match(start({ model: 'opus' }) ?? '', /model: "sonnet"/);
  assert.match(start({ model: 'opus', effort: 'low' }) ?? '', /model: "sonnet", effort: "medium"/);
  const effortOnly = start({ model: 'sonnet', effort: 'max' }) ?? '';
  assert.match(effortOnly, /effort: "medium"/);
  assert.doesNotMatch(effortOnly, /model: "/);
  assert.equal(start({ model: 'sonnet' }), null, 'without an effort the agent file gives it');
  assert.equal(start({ model: 'sonnet', effort: 'medium' }), null);
});

test('#522: the judge rows and the agent file give the same effort', () => {
  const agent = fs.readFileSync(new URL('../plugins/bstack/agents/judge.md', import.meta.url), 'utf8');
  const [effort] = /(?<=^effort: )\w+/m.exec(agent);
  assert.deepEqual([...new Set(MODEL_TABLE.judge.map(r => r.effort))], [effort]);
});
