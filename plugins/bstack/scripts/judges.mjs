// What the judges did, read from the transcripts: each judge subagent's last result line (the reviewer
// and adversary before #254 too), the findings in its report, the rounds per PR, and the minutes from a builder's hand-off to
// the judge on its PR. PR open-to-merge minutes come from `gh` only when the caller passes repo dirs.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { INTERROGATE_ROUNDS, blocks, computeResult, parseReport, readFindings, reportTexts, writtenOf } from './lib/verdicts.mjs';
import { UNKNOWN_VERSION, agentTypeOf, byCodePoint, dayRange, firstVersion, parentTranscript, pluginVersionOf, transcriptFiles, transcriptLines } from './transcripts.mjs';

const JUDGE = { verdict: 'reviewer', interrogate: 'adversary', judge: 'judge' };
const bstackAgent = name => new RegExp(`^(bstack:)?${name}$`);
const kindOf = agentType => Object.keys(JUDGE).find(kind => bstackAgent(JUDGE[kind]).test(agentType)) ?? null;
const encode = p => p.replace(/[^a-zA-Z0-9]/g, '-');

export function repoLabel(folder, home = os.homedir()) {
  const local = folder.replace(/--claude-worktrees-.*$/, '');
  const prefix = encode(home);
  if (local === prefix) return '~';
  return local.startsWith(`${prefix}-`) ? local.slice(prefix.length + 1) : local;
}

export const dirLabel = (dir, home = os.homedir()) => repoLabel(encode(path.resolve(dir)), home);

const textOf = o => (Array.isArray(o.message?.content) ? o.message.content : [])
  .map(writtenOf).filter(Boolean).join('\n');

const isPrompt = o => o.type === 'user' && (typeof o.message?.content === 'string'
  || (Array.isArray(o.message?.content) && o.message.content.some(b => b?.type === 'text')));

const HEADING = /^ {0,3}(?:#{1,6}\s+(.*)|\*\*(?!\d+[.)])([^*]+)\*\*|([A-Z][\w ,()-]{0,60}):\s*$)/;
const ITEM = /^ {0,3}(?:\*\*)?\d+[.)]\s/;
const FINDINGS_HEADING = /^(?:findings|notes?|blocking|non-blocking)\b/i;
const VERDICT_HEADING = /^(?:PASS\+NOTES|PASS|FAIL)\b/i;
const NOT_BLOCKING =/non-blocking|^notes?\b/i;
const NOTE_ITEM = /^ {0,3}(?:\*\*)?\d+[.)]\s+(?:\*\*)?note\b/i;
const PROOF_ITEM = /unproven|unverified|not (?:been )?(?:run|proven|verified|exercised)|could not (?:run|exercise|reproduce|prove)|\bguard\b/i;
const GUARD_STOPPED = /\bunproven\b|guard (?:hook )?(?:refused|blocked)|(?:refused|blocked) by the guard/i;

export function findingItems(body) {
  const items = [];
  let section = null;
  for (const line of String(body ?? '').split('\n')) {
    const heading = ITEM.test(line) ? null : HEADING.exec(line);
    if (heading) {
      const name = (heading[1] ?? heading[2] ?? heading[3]).replace(/^verdict:\s*/i, '').trim();
      section = FINDINGS_HEADING.test(name) ? { blocking: !NOT_BLOCKING.test(name) }
        : VERDICT_HEADING.test(name) ? { blocking: /^fail/i.test(name) } : null;
    } else if (section && ITEM.test(line)) {
      items.push({ text: line, blocking: section.blocking && !NOTE_ITEM.test(line) });
    } else if (items.length && section && line.trim()) {
      items.at(-1).text += `\n${line}`;
    }
  }
  return items;
}

// A FAIL is "proof" when the report says the guard stopped the run (or "unproven") and every blocking
// item is about the missing run; otherwise it is "finding".
export function failCause(body) {
  const blocking = findingItems(body).filter(i => i.blocking);
  return GUARD_STOPPED.test(body) && blocking.every(i => PROOF_ITEM.test(i.text)) ? 'proof' : 'finding';
}

const outcomeOf = (kind, result) => kind !== 'interrogate' ? result
  : result.blocking > 0 ? 'blocking' : result.confirmed > 0 ? 'non-blocking' : 'none';

function proseCounts(kind, parsed) {
  if (kind === 'interrogate') return { findings: parsed.result.confirmed, blocking: parsed.result.blocking };
  const items = findingItems(parsed.body);
  return { findings: items.length, blocking: parsed.result === 'FAIL' ? items.filter(i => i.blocking).length : 0 };
}

// Reports with a findings block are counted as the hook posts them; older prose reports by their headings.
export function judgeRun({ repo, kind, startedAt, text }) {
  const parsed = parseReport(kind, text);
  if (!parsed) return null;
  const { findings } = readFindings(parsed.body);
  const posted = findings ? computeResult(kind, parsed).result : null;
  const result = posted ? (kind !== 'interrogate' ? posted.result : posted) : parsed.result;
  const counts = findings ? { findings: findings.length, blocking: findings.filter(blocks).length } : proseCounts(kind, parsed);
  return {
    repo,
    judge: JUDGE[kind],
    pr: parsed.pr,
    sha: parsed.sha,
    startedAt,
    outcome: outcomeOf(kind, result),
    result,
    cause: result === 'UNPROVEN' ? 'proof' : result === 'FAIL' ? failCause(parsed.body) : null,
    ...counts,
  };
}

const PR_NAMED = /\/pull\/(\d+)|\bPR\s*#?(\d+)|^#(\d+)\b/i;

export function handoffs(repo, lines) {
  const ends = [];
  let last = null;
  const close = () => { if (last) ends.push(last); last = null; };
  for (const o of lines) {
    if (isPrompt(o)) close();
    else if (o.type === 'assistant' && textOf(o)) last = { at: Date.parse(o.timestamp), text: textOf(o) };
  }
  close();
  return ends.flatMap(({ at, text }) => {
    const m = PR_NAMED.exec(text);
    return m && at ? [{ repo, pr: m[1] ?? m[2] ?? m[3], at }] : [];
  });
}

export async function readJudges({ configDirs, since, until, home = os.homedir() }) {
  const { from, to } = dayRange({ since, until });
  const runs = [];
  const builders = [];
  let withoutResult = 0;
  for (const dir of configDirs) {
    const root = path.join(dir, 'projects');
    for (const file of transcriptFiles([dir], from)) {
      const agentType = agentTypeOf(file) ?? '';
      const kind = kindOf(agentType);
      const builder = bstackAgent('worker').test(agentType);
      if (!kind && !builder) continue;
      const repo = repoLabel(path.relative(root, file).split(path.sep)[0], home);
      const lines = [];
      let version = null;
      for await (const { line, o } of transcriptLines(file)) {
        version ??= pluginVersionOf(line);
        if (o.timestamp) lines.push(o);
      }
      if (builder) { builders.push(...handoffs(repo, lines)); continue; }
      const startedAt = Date.parse(lines[0]?.timestamp);
      if (!(startedAt >= from && startedAt < to)) continue;
      const text = reportTexts(lines).find(t => parseReport(kind, t));
      const run = text && judgeRun({ repo, kind, startedAt, text });
      if (run) runs.push({ ...run, version: version ?? await firstVersion(parentTranscript(file)) ?? UNKNOWN_VERSION });
      else withoutResult += 1;
    }
  }
  return { runs: runs.sort((a, b) => a.startedAt - b.startedAt || byCodePoint(a.judge, b.judge)), handoffs: builders, withoutResult };
}

const tally = (xs, keyOf) => xs.reduce((m, x) => ({ ...m, [keyOf(x)]: (m[keyOf(x)] ?? 0) + 1 }), {});
const prKey = r => `${r.repo}#${r.pr}`;
const minutes = ms => Number((ms / 60000).toFixed(1));

const median = xs => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return !s.length ? null : s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const followed = (run, runs) => runs.some(r => prKey(r) === prKey(run) && r.startedAt > run.startedAt && r.sha !== run.sha);

const sum = (xs, key) => xs.reduce((n, x) => n + x[key], 0);

// As the guard counts them: a round is a head with a blocking judge or adversary result; the findings
// of a head are those of its newest run. Nothing for a PR only the reviewer judged.
function prRounds(runs) {
  const judged = runs.filter(r => r.judge !== 'reviewer');
  if (!judged.length) return {};
  const newest = [...new Map(judged.map(r => [r.sha, r])).values()];
  return { rounds: new Set(judged.filter(r => r.blocking > 0).map(r => r.sha)).size, confirmed: sum(newest, 'findings'), blocking: sum(newest, 'blocking') };
}

function roundSummary(prs) {
  const rounds = sum(prs, 'rounds');
  return {
    prs: prs.length,
    meanRounds: prs.length ? rounds / prs.length : 0,
    capShare: prs.length ? prs.filter(p => p.rounds >= INTERROGATE_ROUNDS).length / prs.length : 0,
    blockingPerRound: rounds ? sum(prs, 'blocking') / rounds : 0,
  };
}

export function perPr(runs) {
  const prs = [...new Set(runs.map(prKey))].map(key => {
    const mine = runs.filter(r => prKey(r) === key);
    return { repo: mine[0].repo, pr: mine[0].pr, reviews: mine.filter(r => r.judge === 'reviewer').length, heads: new Set(mine.map(r => r.sha)).size, ...prRounds(mine) };
  });
  return prs.sort((a, b) => byCodePoint(a.repo, b.repo) || Number(a.pr) - Number(b.pr));
}

export function handoffMinutes(runs, builders) {
  const latest = new Map();
  for (const h of builders) {
    const judge = runs.find(r => prKey(r) === prKey(h) && r.startedAt >= h.at);
    if (judge && !(latest.get(judge)?.at > h.at)) latest.set(judge, h);
  }
  const rows = [...latest].map(([judge, h]) => ({ repo: h.repo, pr: h.pr, minutes: minutes(judge.startedAt - h.at) }));
  return { count: rows.length, medianMinutes: median(rows.map(r => r.minutes)), rows };
}

export function judges({ runs, handoffs: builders, withoutResult = 0 }, merges = null) {
  const withFindings = runs.filter(r => r.findings > 0);
  const followedRuns = withFindings.filter(r => followed(r, runs)).length;
  const repos = [...new Set(runs.map(r => r.repo))].sort();
  const prs = perPr(runs);
  return {
    runs: runs.length,
    withoutResult,
    byJudge: Object.fromEntries(Object.values(JUDGE).map(j => [j, tally(runs.filter(r => r.judge === j), r => r.outcome)])),
    byRepo: repos.map(repo => ({
      repo,
      ...Object.fromEntries(Object.values(JUDGE).map(j => [j, tally(runs.filter(r => r.repo === repo && r.judge === j), r => r.outcome)])),
    })),
    fails: tally(runs.filter(r => r.cause), r => r.cause),
    findings: {
      total: runs.reduce((n, r) => n + r.findings, 0),
      runsWithFindings: withFindings.length,
      followedByNewHead: followedRuns,
      followedShare: withFindings.length ? followedRuns / withFindings.length : 0,
    },
    prs,
    rounds: roundSummary(prs.filter(p => p.rounds !== undefined)),
    handoff: handoffMinutes(runs, builders),
    merges,
  };
}

export function mergeMinutes({ dirs, since, until, home = os.homedir(), gh = defaultGh }) {
  const rows = dirs.flatMap(dir => gh(dir, ['pr', 'list', '--state', 'merged', '--search', `merged:${since}..${until}`, '--limit', '1000', '--json', 'number,createdAt,mergedAt'])
    .map(pr => ({ repo: dirLabel(dir, home), pr: String(pr.number), minutes: minutes(Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) })));
  return { count: rows.length, medianMinutes: median(rows.map(r => r.minutes)), rows };
}

const defaultGh = (cwd, args) => JSON.parse(execFileSync('gh', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 }));

const counts = tallied => Object.entries(tallied).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
const pct = share => `${(100 * share).toFixed(1)} %`;
const round1 = n => Number(n.toFixed(1));

export function judgesReport(j) {
  const lines = ['', `Judges: ${j.runs} runs${j.withoutResult ? `, ${j.withoutResult} without a result line` : ''}`];
  for (const [judge, tallied] of Object.entries(j.byJudge)) lines.push(`  ${judge.padEnd(9)} ${counts(tallied)}`);
  for (const r of j.byRepo) lines.push(`  ${r.repo}: ${Object.values(JUDGE).map(judge => `${judge} ${counts(r[judge])}`).join('; ')}`);
  lines.push(`  FAIL causes: ${j.fails.proof ?? 0} could not run the proof, ${j.fails.finding ?? 0} finding`);
  const f = j.findings;
  lines.push(`  Findings: ${f.total} in ${j.runs} runs, ${f.runsWithFindings} runs with findings, ${f.followedByNewHead} (${pct(f.followedShare)}) followed by a judge run on a new head`);
  const h = j.handoff;
  lines.push(`  Builder hand-off to judge: ${h.count} hand-offs, median ${h.medianMinutes ?? '-'} min`);
  if (j.merges) lines.push(`  PR opened to merged: ${j.merges.count} PRs, median ${j.merges.medianMinutes ?? '-'} min`);
  if (j.prs.length) lines.push('  Per PR:');
  for (const p of j.prs) {
    const rounds = p.rounds === undefined ? 'no judge or adversary' : `rounds=${p.rounds} confirmed=${p.confirmed} blocking=${p.blocking}`;
    lines.push(`    ${p.repo} #${p.pr} reviews=${p.reviews} heads=${p.heads} ${rounds}`);
  }
  const s = j.rounds;
  if (s.prs) lines.push(`  ${s.prs} PRs with a judge or adversary, mean ${round1(s.meanRounds)} rounds, ${pct(s.capShare)} hit the ${INTERROGATE_ROUNDS}-round cap, ${round1(s.blockingPerRound)} blocking findings per round`);
  return lines;
}
