import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failCause, findingItems, handoffs, judgeRun, judges, judgesReport, mergeMinutes, readJudges, repoLabel } from '../plugins/bstack/scripts/judges.mjs';
import { githubDirs } from '../plugins/bstack/scripts/friction-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'friction-judges');
const script = path.join(here, '..', 'plugins', 'bstack', 'scripts', 'friction-report.mjs');
const range = { configDirs: [fixture], since: '2026-11-21', until: '2026-11-25', home: '/home/u' };
const SHOP = 'work-shop';
const CAFE = 'work-cafe';

test('a judge run is a reviewer or adversary transcript with a result line, started in the range', async () => {
  const { runs } = await readJudges(range);
  assert.deepEqual(runs.map(r => `${r.repo} ${r.judge} #${r.pr} ${r.outcome}`), [
    `${SHOP} adversary #7 blocking`,
    `${SHOP} reviewer #7 FAIL`,
    `${SHOP} adversary #7 none`,
    `${SHOP} reviewer #7 PASS`,
    `${CAFE} reviewer #3 FAIL`,
    `${CAFE} reviewer #4 PASS+NOTES`,
  ]);
});

test('verdicts per judge kind and per repo', async () => {
  const j = judges(await readJudges(range));
  assert.equal(j.runs, 6);
  assert.deepEqual(j.byJudge, {
    reviewer: { FAIL: 2, PASS: 1, 'PASS+NOTES': 1 },
    adversary: { blocking: 1, none: 1 },
    judge: {},
  });
  assert.deepEqual(j.byRepo, [
    { repo: CAFE, reviewer: { FAIL: 1, 'PASS+NOTES': 1 }, adversary: {}, judge: {} },
    { repo: SHOP, reviewer: { FAIL: 1, PASS: 1 }, adversary: { blocking: 1, none: 1 }, judge: {} },
  ]);
});

test('a FAIL whose only blocking item is the missing run is "proof", one with a real defect is "finding"', async () => {
  const j = judges(await readJudges(range));
  assert.deepEqual(j.fails, { proof: 1, finding: 1 });
  assert.equal(failCause('**FAIL (unproven).** The guard blocked the build.\n\n**Findings**\n1. Blocking: the Linux behaviour is unproven.\n2. Note, a leak.'), 'proof');
  assert.equal(failCause('**FAIL (unproven).**\n\n**Findings (non-blocking if the gate re-runs green)**\n1. The runner differs from nightly.'), 'proof');
  assert.equal(failCause('**FAIL.** Tests fail.\n\n**Findings**\n1. Blocking: the test is skipped.'), 'finding');
  assert.equal(failCause(''), 'finding');
});

test('findings are numbered items under Findings, Notes, Blocking or Non-blocking headings', () => {
  assert.deepEqual(findingItems('**Evidence**\n1. ran it\n\n**Notes (non-blocking)**\n1. a\n   more of a\n2. b\n\n**Scope**\n1. c'), [
    { text: '1. a\n   more of a', blocking: false },
    { text: '2. b', blocking: false },
  ]);
  assert.deepEqual(findingItems('## Blocking\n**1. x**\n- why\n## Non-blocking, most common first\n**2. y**').map(i => i.blocking), [true, false]);
  assert.deepEqual(findingItems('1. no heading above me'), []);
  assert.deepEqual(findingItems('**PASS+NOTES**\n1. a\n2. b\n\nEvidence:\n1. ran it'), [
    { text: '1. a', blocking: false },
    { text: '2. b', blocking: false },
  ]);
  assert.deepEqual(findingItems('**Verdict: FAIL.** The import drops a row.\n1. `a.js:3` drops it.').map(i => i.blocking), [true]);
  assert.deepEqual(findingItems(undefined), []);
});

test('findings per run, and the share followed by a judge run on a new head of the same PR', async () => {
  const { runs } = await readJudges(range);
  assert.deepEqual(runs.map(r => [r.findings, r.blocking]), [[2, 1], [2, 1], [0, 0], [0, 0], [3, 2], [2, 0]]);
  assert.deepEqual(judges({ runs, handoffs: [] }).findings, { total: 9, runsWithFindings: 4, followedByNewHead: 2, followedShare: 0.5 });
});

test('#219: finding blocks are counted as the hook posts them, and UNPROVEN could not run the proof', () => {
  const SHA = 'c'.repeat(40);
  const finding = (id, base, head) => ({ id, title: 'title', reproduction: 'tests/x.mjs', base, head, blocks: base === 'pass' && head === 'fail' ? 'regression' : 'no' });
  const tagged = value => `\n\`\`\`json bstack-findings\n${JSON.stringify(value)}\n\`\`\`\n`;
  const run = (kind, text) => judgeRun({ repo: 'r', kind, startedAt: 1, text });
  const verdictLine = result => `${['bstack', 'verdict'].join('-')}: ${result} pr=7 sha=${SHA}`;
  const passedRegression = run('verdict', `**Notes (non-blocking)**\n1. prose item\n2. another${tagged([finding('F1', 'pass', 'fail'), finding('F2', 'fail', 'fail')])}${verdictLine('PASS+NOTES')}`);
  assert.deepEqual([passedRegression.result, passedRegression.outcome, passedRegression.findings, passedRegression.blocking], ['FAIL', 'FAIL', 2, 1]);
  const adversary = run('interrogate', `${tagged([finding('F1', 'pass', 'fail'), finding('F2', 'not run', 'fail')])}${['bstack', 'interrogate'].join('-')}: confirmed=2 blocking=0 pr=7 sha=${SHA}`);
  assert.deepEqual([adversary.outcome, adversary.findings, adversary.blocking], ['blocking', 2, 1]);
  const prose = run('verdict', `**Findings**\n1. Blocking: a bug\n2. another\n${verdictLine('FAIL')}`);
  assert.deepEqual([prose.findings, prose.blocking], [2, 2], 'an old report without a block is counted from its prose');
  const unproven = run('verdict', `${tagged({ findings: [], missing: 'a phone' })}${verdictLine('UNPROVEN')}`);
  assert.deepEqual([unproven.outcome, unproven.cause, unproven.findings, unproven.blocking], ['UNPROVEN', 'proof', 0, 0]);
  const tallied = judges({ runs: [passedRegression, unproven], handoffs: [] });
  assert.equal(tallied.fails.proof, 1);
  assert.match(judgesReport(tallied).join('\n'), /FAIL causes: 1 could not run the proof, 1 finding/);
});

test('#275: a PR judged only by the judge counts its blocking heads as rounds', () => {
  const run = (sha, at, findings, blocking) => ({ repo: SHOP, judge: 'judge', pr: '9', sha: sha.repeat(40), startedAt: at, outcome: blocking ? 'FAIL' : 'PASS', result: blocking ? 'FAIL' : 'PASS', cause: null, findings, blocking });
  const j = judges({ runs: [run('a', 1, 2, 1), run('a', 2, 3, 2), run('b', 3, 1, 1), run('c', 4, 1, 0)], handoffs: [] });
  assert.deepEqual(j.prs, [{ repo: SHOP, pr: '9', reviews: 0, heads: 3, rounds: 2, confirmed: 5, blocking: 3 }]);
  assert.deepEqual(j.rounds, { prs: 1, meanRounds: 2, capShare: 0, blockingPerRound: 1.5 });
  const report = judgesReport(j).join('\n');
  assert.match(report, /#9 reviews=0 heads=3 rounds=2 confirmed=5 blocking=3/);
  assert.match(report, /1 PRs with a judge or adversary, mean 2 rounds, 0\.0 % hit the 3-round cap/);
  assert.deepEqual(judges({ runs: [], handoffs: [] }).rounds, { prs: 0, meanRounds: 0, capShare: 0, blockingPerRound: 0 }, 'nothing does not divide by zero');
});

test('rounds and blocking findings per PR, as the guard counts them', async () => {
  const j = judges(await readJudges(range));
  assert.deepEqual(j.prs, [
    { repo: CAFE, pr: '3', reviews: 1, heads: 1 },
    { repo: CAFE, pr: '4', reviews: 1, heads: 1 },
    { repo: SHOP, pr: '7', reviews: 2, heads: 2, rounds: 1, confirmed: 2, blocking: 1 },
  ]);
  assert.deepEqual(j.rounds, { prs: 1, meanRounds: 1, capShare: 0, blockingPerRound: 1 });
});

test('minutes from a builder turn that names a PR to the next judge on that PR', async () => {
  const data = await readJudges(range);
  assert.deepEqual(data.handoffs.map(h => `${h.repo} #${h.pr}`), [`${SHOP} #7`, `${SHOP} #7`]);
  assert.deepEqual(judges(data).handoff, {
    count: 2,
    medianMinutes: 7.5,
    rows: [{ repo: SHOP, pr: '7', minutes: 5 }, { repo: SHOP, pr: '7', minutes: 10 }],
  });
});

test('PR open-to-merge minutes come from gh in each given dir, never without one', () => {
  const asked = [];
  const gh = (cwd, args) => {
    asked.push([cwd, args.slice(0, 4).join(' ')]);
    return [{ number: 7, createdAt: '2026-11-24T10:05:00Z', mergedAt: '2026-11-24T12:05:00Z' }];
  };
  const dir = path.resolve('/home/u/work/shop');
  const merges = mergeMinutes({ dirs: [dir], since: '2026-11-21', until: '2026-11-25', home: path.resolve('/home/u'), gh });
  assert.deepEqual(asked, [[dir, 'pr list --state merged']]);
  assert.deepEqual(merges, { count: 1, medianMinutes: 120, rows: [{ repo: SHOP, pr: '7', minutes: 120 }] });
  assert.deepEqual(githubDirs(['--github', '/a', '--json', '--github', '/b']), { dirs: ['/a', '/b'], rest: ['--json'] });
  assert.throws(() => githubDirs(['--github']), /--github needs a repo dir/);
  assert.throws(() => githubDirs(['--github', '--json']), /--github needs a repo dir/);
});

test('the repo label is the project folder without the home dir or a worktree suffix', () => {
  assert.equal(repoLabel('-home-u-work-shop', '/home/u'), SHOP);
  assert.equal(repoLabel('-home-u-work-shop--claude-worktrees-agent-1', '/home/u'), SHOP);
  assert.equal(repoLabel('-home-u', '/home/u'), '~');
  assert.equal(repoLabel('C--work-shop', '/home/u'), 'C--work-shop');
});

test('a range with no judges reports zeros', async () => {
  const j = judges(await readJudges({ ...range, since: '2026-11-26', until: '2026-11-27' }));
  assert.equal(j.runs, 0);
  assert.deepEqual(j.findings, { total: 0, runsWithFindings: 0, followedByNewHead: 0, followedShare: 0 });
  assert.equal(j.handoff.medianMinutes, null);
});

test('the CLI prints the judges after the stop tables and puts them in --json', () => {
  const cli = (...args) => execFileSync(process.execPath, [script, '--since', range.since, '--until', range.until, ...args, fixture], { encoding: 'utf8' });
  const text = cli();
  assert.match(text, /^Judges: 6 runs, 1 without a result line$/m);
  assert.match(text, /^ {2}reviewer {2}FAIL 2, PASS 1, PASS\+NOTES 1$/m);
  assert.match(text, /^ {2}FAIL causes: 1 could not run the proof, 1 finding$/m);
  assert.match(text, /^ {2}Findings: 9 in 6 runs, 4 runs with findings, 2 \(50\.0 %\) followed by a judge run on a new head$/m);
  assert.match(text, /^ {2}Builder hand-off to judge: 2 hand-offs, median 7\.5 min$/m);
  assert.match(text, /#7 reviews=2 heads=2 rounds=1 confirmed=2 blocking=1$/m);
  assert.doesNotMatch(text, /PR opened to merged/);
  const json = JSON.parse(cli('--json'));
  assert.equal(json.judges.runs, 6);
  assert.equal(json.judges.withoutResult, 1);
  assert.equal(json.judges.merges, null);
  const bad = spawnSync(process.execPath, [script, '--github'], { encoding: 'utf8' });
  assert.match(bad.stderr, /--github needs a repo dir/);
});

test('#252: a bstack:judge run is counted under judge with the result the hook posts', () => {
  const block = value => `${'`'.repeat(3)}json bstack-findings\n${JSON.stringify(value)}\n${'`'.repeat(3)}\n`;
  const line = result => `${['bstack', 'judge'].join('-')}: ${result} pr=7 sha=${'c'.repeat(40)}`;
  const regression = { id: 'F1', title: 'x', reproduction: 'y', base: 'pass', head: 'fail', blocks: 'regression' };
  const run = text => judgeRun({ repo: SHOP, kind: 'judge', startedAt: 1, text });
  assert.deepEqual(['judge', 'FAIL', 1, 1], ['judge', 'outcome', 'findings', 'blocking'].map(k => run(`${block([regression])}${line('PASS')}`)[k]));
  assert.deepEqual([run(`${block({ findings: [], missing: 'a phone' })}${line('PASS')}`).outcome, run(`${block({ findings: [], missing: 'a phone' })}${line('PASS')}`).cause], ['UNPROVEN', 'proof']);
  assert.equal(run(`${block([])}${line('PASS')}`).outcome, 'PASS');
});

const said = (at, ...content) => ({ type: 'assistant', timestamp: at, message: { role: 'assistant', content } });
const handedBack = message => ({ type: 'tool_use', id: 'toolu_1', name: 'SubagentHandback', input: { message } });
const handbackAnswer = at => ({ type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Report delivered to your caller.' }] }] } });

test('#580: a judge verdict counts when it is only in the report handed back, and a run without one counts apart', async () => {
  const dir = tempFolder('bstack-judges-handback-');
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const subagents = path.join(dir, 'projects', '-home-u-work-x', 's1', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  const report = (result, pr) => ({ type: 'text', text: `**${result}**\n\n${['bstack', 'judge'].join('-')}: ${result} pr=${pr} sha=${'a'.repeat(40)}` });
  const transcripts = {
    text: [said('2026-11-22T10:00:00Z', report('PASS', 1))],
    handedBack: [
      said('2026-11-22T11:00:00Z', { type: 'text', text: 'Reading the diff.' }),
      said('2026-11-22T11:30:00Z', { type: 'thinking', thinking: '' }, handedBack(report('FAIL', 2).text)),
      handbackAnswer('2026-11-22T11:30:05Z'),
    ],
    none: [said('2026-11-22T12:00:00Z', { type: 'text', text: 'Still reading the diff.' })],
  };
  for (const [name, lines] of Object.entries(transcripts)) {
    fs.writeFileSync(path.join(subagents, `agent-${name}.jsonl`), lines.map(o => `${JSON.stringify(o)}\n`).join(''));
    fs.writeFileSync(path.join(subagents, `agent-${name}.meta.json`), JSON.stringify({ agentType: 'bstack:judge' }));
  }
  const data = await readJudges({ configDirs: [dir], since: '2026-11-21', until: '2026-11-25', home: '/home/u' });
  assert.deepEqual(data.runs.map(r => `#${r.pr} ${r.result}`), ['#1 PASS', '#2 FAIL']);
  assert.equal(data.withoutResult, 1);
  const j = judges(data);
  assert.deepEqual([j.byJudge.judge, j.withoutResult], [{ PASS: 1, FAIL: 1 }, 1]);
  assert.match(judgesReport(j).join('\n'), /^Judges: 2 runs, 1 without a result line$/m);
});

test('#580: a builder hand-off that names its PR in the report handed back counts', () => {
  const lines = [
    { type: 'user', timestamp: '2026-11-22T10:00:00Z', message: { role: 'user', content: 'Build #12.' } },
    said('2026-11-22T10:40:00Z', handedBack('Done: PR 9 is open.')),
    handbackAnswer('2026-11-22T10:40:05Z'),
  ];
  assert.deepEqual(handoffs('r', lines), [{ repo: 'r', pr: '9', at: Date.parse('2026-11-22T10:40:00Z') }]);
});

test('#238: only bstack agents count: acme:judge, acme:reviewer and acme:worker transcripts are not read', async () => {
  const dir = tempFolder('bstack-judges-kind-');
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const subagents = path.join(dir, 'projects', '-home-u-work-x', 's1', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  const say = (at, text) => JSON.stringify({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const agents = { 'bstack:judge': 'judge', 'acme:judge': 'judge', judge: 'judge', 'acme:reviewer': 'verdict', 'acme:worker': null, 'bstack:worker': null };
  for (const [i, [type, kind]] of Object.entries(agents).entries()) {
    const at = `2026-11-22T1${i}:00:00Z`;
    const text = kind === 'judge' ? `**FAIL**\n\nbstack-judge: FAIL pr=${i} sha=${'a'.repeat(40)}` : kind ? `**FAIL**\n\nbstack-verdict: FAIL pr=${i} sha=${'a'.repeat(40)}` : `Done, PR ${i} is open.`;
    fs.writeFileSync(path.join(subagents, `agent-${i}.jsonl`), `${say(at, text)}\n`);
    fs.writeFileSync(path.join(subagents, `agent-${i}.meta.json`), JSON.stringify({ agentType: type }));
  }
  const { runs, handoffs } = await readJudges({ configDirs: [dir], since: '2026-11-21', until: '2026-11-25', home: '/home/u' });
  assert.deepEqual(runs.map(r => `${r.judge} #${r.pr}`), ['judge #0', 'judge #2']);
  assert.deepEqual(handoffs.map(h => h.pr), ['5']);
});
