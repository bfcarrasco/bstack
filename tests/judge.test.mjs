// #252: one judge breaks the change and proves each criterion. Its result is one status, and the guard picks its model, and the
// builder's, from one table when the agent starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deliver } from '../plugins/bstack/scripts/verdict.mjs';
import { decide as guardDecide } from '../plugins/bstack/scripts/guard.mjs';
import { freshBase, gateAnswer } from './github-statuses.mjs';
const decide = (input, d) => guardDecide(input, freshBase(d));
import { FINDINGS_TAG, commentBody, isJudge, ownerOkBody, readFindings, resultOn, statusArgs, statusResults } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { MODEL_TABLE } from '../plugins/bstack/scripts/lib/models.mjs';
import { isStatusRead, resultStatuses } from './github-statuses.mjs';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const PR5 = 'https://github.com/o/r/pull/5';
const GREEN = [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const CODE_DIFF = 'diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n';
const DATA_DIFF = 'diff --git a/app/db.py b/app/db.py\n--- a/app/db.py\n+++ b/app/db.py\n+conn.execute("DELETE FROM orders")\n';
const WRITE_DIFF = 'diff --git a/app/store.py b/app/store.py\n--- a/app/store.py\n+++ b/app/store.py\n+conn.execute("UPDATE rows SET a = 1")\n';
const DOCS_DIFF = 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n+more words\n';
const NOT_FOUND = () => new Error('gh: Not Found (HTTP 404)');

const FENCE = '```';
const block = value => `${FENCE}json bstack-findings\n${JSON.stringify(value)}\n${FENCE}`;
const judgeLine = (result, sha = SHA) => `${['bstack', 'judge'].join('-')}: ${result} pr=5 sha=${sha}`;
const REGRESSION = { id: 'F1', title: 'Empty cart crashes checkout', reproduction: 'node --test tests/cart.test.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
const CRITERION = { id: 'F2', title: 'Export has no header row', reproduction: 'curl localhost/export', base: 'not run', head: 'fail', blocks: 'criterion', criterion: '"The export starts with a header row"' };
const NOTE = { id: 'F3', title: 'Slow on huge input', reproduction: 'bench.sh', base: 'fail', head: 'fail', blocks: 'no' };

const judged = (result, { sha = SHA, at = '2026-11-22T10:00:00Z', tier = 2 } = {}) => ({ body: commentBody({ tier, ...result }, sha, 'report'), createdAt: at });
const userOk = () => ({ body: ownerOkBody(SHA, 'yes'), createdAt: '2026-11-22T12:00:00Z' });

// The stop hook on a judge's last message; returns the posted status fields.
function stop(text) {
  const calls = [];
  const gh = (_cwd, args) => { calls.push(args); return args[1] === 'view' ? JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, comments: [] }) : ''; };
  const out = deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: text },
    { gh, read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
  const status = calls.find(a => a[0] === 'api' && /\/statuses\//.test(a[1]));
  const field = name => status?.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return { out, context: field('context'), state: field('state'), description: field('description'), comment: calls.find(a => a[1] === 'comment') };
}

test('a bstack:judge report is posted as the bstack/judge status', () => {
  assert.deepEqual(['bstack:judge', 'judge', 'bstack:judges'].map(isJudge), [true, true, false]);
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
    const out = deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: report }, { gh, read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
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
    const description = statusArgs(PR5, SHA, said).find(a => a.startsWith('description=')).slice('description='.length);
    const records = statusResults([{ sha: SHA, context: 'bstack/judge', description, targetUrl: PR5, createdAt: '2026-11-22T10:00:00Z' }], PR5);
    const { sha, at, ...read } = resultOn(records, SHA);
    assert.deepEqual(read, said);
  }
});

test('a judge report with missing posts UNPROVEN, whatever its result line claims', () => {
  for (const claimed of ['PASS', 'PASS+NOTES', 'UNPROVEN', 'FAIL']) {
    const out = stop(`No simulator here.\n\n${block({ findings: [NOTE], missing: 'an iPhone simulator' })}\n${judgeLine(claimed)}`);
    assert.deepEqual([out.state, out.description], ['failure', 'UNPROVEN missing=an iPhone simulator pr=5'], claimed);
  }
  assert.deepEqual(stop(`Also broken.\n\n${block({ findings: [REGRESSION], missing: 'a simulator' })}\n${judgeLine('UNPROVEN')}`).description, 'FAIL blocking=1 pr=5');
  assert.equal(stop(`${block([])}\n${judgeLine('UNPROVEN')}`).out.decision, 'block', 'UNPROVEN without missing is sent back');
  assert.equal(statusArgs(PR5, SHA, { result: 'UNPROVEN', missing: 'x' }).find(a => a.startsWith('state=')), 'state=failure');
});

test('#254: hooks.json sends only bstack:judge to the stop hook', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../plugins/bstack/hooks/hooks.json', import.meta.url), 'utf8')).hooks.SubagentStop;
  const matcher = new RegExp(hooks[0].matcher);
  assert.ok(matcher.test('bstack:judge'));
  for (const agent of ['bstack:reviewer', 'bstack:adversary']) assert.ok(!matcher.test(agent), agent);
});

test('#254: the reviewer and adversary agents and the interrogate skill are gone', () => {
  for (const file of ['agents/reviewer.md', 'agents/adversary.md', 'skills/interrogate/SKILL.md']) {
    assert.ok(!fs.existsSync(new URL(`../plugins/bstack/${file}`, import.meta.url)), file);
  }
});

// GitHub as the merge gate and the guard read it.
function github({ diff = CODE_DIFF, comments = [], riskPaths = NOT_FOUND, exposure = NOT_FOUND, commits = [] } = {}) {
  const calls = [];
  const gh = (_cwd, args) => {
    calls.push(args);
    const end = String(args.at(-1));
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: PR5, headRefOid: SHA, baseRefName: 'main', state: 'OPEN', statusCheckRollup: GREEN, comments });
    if (isStatusRead(args)) return resultStatuses(comments, PR5, args);
    if (args[0] === 'pr' && args[1] === 'diff') return diff;
    const policy = value => { if (typeof value === 'function') throw value(); return value; };
    if (/\/contents\/\.github\/risk-paths\.txt/.test(end)) return policy(riskPaths);
    if (/\/contents\/\.github\/bstack-exposure\.txt/.test(end)) return policy(exposure);
    if (/\/compare\/main\.\.\./.test(end)) return end.endsWith(SHA) ? diff : `${diff}+earlier\n`;
    if (/\/pulls\/5\/commits/.test(args.join(' '))) return commits.map(c => [c, ...(c === SHA ? [OLD] : [])].join(' ')).join('\n');
    if (/^repos\/[\w.-]+\/[\w.-]+$/.test(end)) return 'o/r';
    if (args[0] === 'api' && args[1] === `repos/o/r/statuses/${SHA}` && args.includes('state=success') && args.includes('context=bstack/judge')) return '{}';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const d = {
    git: () => { throw new Error('no git'); }, gh, readFile: () => null,
    postComment: () => assert.fail('unexpected comment'),
  };
  return { d, calls };
}
const merge = opts => gateAnswer(github(opts).d);

test('a judge PASS on the head satisfies the gate on tier 1 and tier 2', () => {
  assert.equal(merge({ comments: [judged({ result: 'PASS' })] }), null);
  assert.equal(merge({ comments: [judged({ result: 'PASS+NOTES' })] }), null);
  assert.equal(merge({ diff: DATA_DIFF, comments: [judged({ result: 'PASS' })] }), null, 'tier 2');
  assert.equal(merge({ diff: CODE_DIFF, riskPaths: 'app/**\n', comments: [judged({ result: 'PASS' })] }), null, 'tier 2, risk path');
  assert.match(merge({ diff: DATA_DIFF }) ?? '', /no verdict for head aaaaaaa.*bstack:judge/s);
  assert.equal(merge({ diff: DOCS_DIFF }), null, 'tier 0 needs no judge');
});

test('a judge FAIL blocks the merge and counts as a blocking round', () => {
  assert.match(merge({ comments: [judged({ result: 'FAIL', blocking: 2 })] }) ?? '', /verdict for aaaaaaa is FAIL/);
  assert.match(merge({ diff: DATA_DIFF, comments: [judged({ result: 'FAIL', blocking: 2 })] }) ?? '', /FAIL/);
  const rounds = ['1', '2', '3'].map((c, i) => judged({ result: 'FAIL', blocking: 1 }, { sha: c.repeat(40), at: `2026-11-1${i}T10:00:00Z` }));
  const fixed = [...rounds, judged({ result: 'PASS' })];
  assert.equal(merge({ diff: CODE_DIFF, riskPaths: 'app/**\n', comments: fixed }), null, 'a PASS merges after three blocking rounds');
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
  for (const opts of [{}, { diff: DATA_DIFF }, { diff: DATA_DIFF, comments: [judged({ result: 'PASS' }, { tier: 1 })] }]) {
    const reason = merge(opts) ?? '';
    assert.match(reason, /bstack:judge/, JSON.stringify(opts));
    assert.doesNotMatch(reason, /reviewer|adversary/i, JSON.stringify(opts));
  }
});

test('#901: a judge starts on a head that has a verdict, whichever it is', () => {
  const start = comments => decide({ tool_name: 'Agent', tool_input: { subagent_type: 'bstack:judge', model: 'sonnet', prompt: 'PR 5 in o/r' }, cwd: '/repo' }, github({ comments }).d);
  for (const result of [{ result: 'PASS' }, { result: 'FAIL', blocking: 1 }, { result: 'UNPROVEN', missing: 'x' }]) assert.equal(start([judged(result)]), null, result.result);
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
  assert.equal(startJudge({ diff: WRITE_DIFF }), 'opus');
  assert.equal(startJudge({ diff: WRITE_DIFF, exposure: 'internal\n' }), 'sonnet', 'an internal repo lowers SQL that writes to tier 1');
  assert.equal(startJudge({ diff: DATA_DIFF, exposure: 'internal\n' }), 'opus', 'but not a deletion');
  assert.equal(startJudge({ diff: CODE_DIFF }, 'PR 5 in o/r', 'sonnet'), null, 'the model the table gives starts');
  assert.equal(startJudge({ diff: DATA_DIFF }, 'PR 5 in o/r', 'opus'), null);
});

test('a judge whose PR cannot be read or named starts on opus', () => {
  assert.equal(startJudge({ diff: CODE_DIFF }, 'Judge the branch feat/x.'), 'opus');
  assert.equal(startJudge({ diff: CODE_DIFF, riskPaths: () => new Error('HTTP 502') }), 'opus');
  assert.equal(startJudge({ diff: '' }), 'opus');
});

test('other agents start unchanged and read nothing', () => {
  const { d, calls } = github({});
  for (const type of ['Explore', 'bstack:reviewer', 'bstack:adversary', 'general-purpose', 'judge', 'acme:judge', 'bstack:judges', undefined]) {
    assert.equal(askedModel({ tool_name: 'Agent', tool_input: { subagent_type: type, prompt: 'PR 5 in o/r, #12', model: 'haiku' }, cwd: '/repo' }, d), null);
  }
  assert.equal(askedModel({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/repo' }, d), null);
  assert.deepEqual(calls, []);
});

test('#227: a workflow stage asks the same table for the model on the command line', async () => {
  const { modelOf } = await import('../plugins/bstack/scripts/model.mjs');
  const ask = (args, opts) => modelOf(args, github(opts).d, '/repo');
  assert.equal(ask(['judge', '5', '-R', 'o/r'], { diff: DATA_DIFF }), 'opus');
  assert.equal(ask(['judge', '5', '-R', 'o/r'], { diff: CODE_DIFF }), 'sonnet');
  assert.equal(ask(['judge', '5', '-R', 'o/r'], { diff: DOCS_DIFF }), 'none: this change needs no judge. Start none and run land');
  for (const args of [[], ['judge', '5'], ['judge', 'x', '-R', 'o/r'], ['builder', '5', '-R', 'o/r'], ['worker', '12', '-R', 'o/r'], ['lane', 'research'], ['judge', '5', '-R', 'o/r', 'x']]) assert.throws(() => ask(args, {}), /usage: model\.mjs/);
});

test('#333: a repeated flag exits 2 and the message names the flag', () => {
  const script = fileURLToPath(new URL('../plugins/bstack/scripts/model.mjs', import.meta.url));
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, 'judge', '5', '-R', 'o/r', '-R', 'o/r'], { encoding: 'utf8' });
  assert.deepEqual([status, stdout], [2, '']);
  assert.ok(stderr.startsWith('-R is repeated\nusage: model.mjs'), stderr);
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

test('PR 267 round 4: after three blocking rounds a judge FAIL stops for the owner, and the OK reopens it', () => {
  const failed = judged({ result: 'FAIL', blocking: 1 });
  const comments = [...['1', '2'].map((c, i) => judged({ result: 'FAIL', blocking: 1 }, { sha: c.repeat(40), at: `2026-11-1${i}T10:00:00Z` })), failed];
  for (const opts of [{ diff: CODE_DIFF }, { diff: CODE_DIFF, riskPaths: 'app/**\n' }, { diff: DATA_DIFF }]) {
    assert.match(merge({ ...opts, comments }) ?? '', /3 rounds found blocking findings: stop and report.*land\.mjs --owner-said/s);
    assert.equal(merge({ ...opts, comments: [...comments, userOk()] }), null);
    assert.match(merge({ ...opts, comments: comments.slice(1) }) ?? '', /verdict for aaaaaaa is FAIL/, 'below the cap it asks for a fix');
  }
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
      { gh, read: () => [{ type: 'user', message: { role: 'user', content: 'PR 5 in o/r.' } }] });
    return calls.find(a => a[0] === 'api' && a[1].includes('/statuses/'))?.find(a => a.startsWith('description='));
  };
  assert.equal(judgeHook(DATA_DIFF), 'description=PASS tier=2 pr=5');
  assert.equal(judgeHook(CODE_DIFF), 'description=PASS tier=1 pr=5');
  assert.equal(judgeHook(''), 'description=PASS pr=5', 'an unreadable diff records no tier');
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

test('the agent file states the rule the hook holds a regression label to', () => {
  const agent = fs.readFileSync(new URL('../plugins/bstack/agents/judge.md', import.meta.url), 'utf8');
  const refused = readFindings(`\`\`\`${FINDINGS_TAG}\n${JSON.stringify([{ id: 'F1', title: 'A new page crashes', reproduction: 'node new.mjs', base: 'not run', head: 'fail', blocks: 'regression' }])}\n\`\`\``);
  assert.deepEqual(refused.problems, ['F1: blocks regression needs base pass and head fail.']);
  assert.match(agent, /`regression` \(base `pass` and head `fail`; a defect in code the PR adds cannot pass on base and is a `criterion`\)/);
});
