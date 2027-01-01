#!/usr/bin/env node
// The batch that judges what the fast lane merged without a verdict. GitHub is its only memory: a merged
// PR labelled `fast-lane` and not `fast-lane-judged` waits.
//   waiting [-R owner/repo]                        the PRs waiting, oldest merge first, each with its merge
//                                                  commit and the issues already filed against it; also what
//                                                  a deploy would put live before anyone judged it
//   file <report> [-R owner/repo] [--dry-run]      one issue per blocking finding of the batch judge's report,
//                                                  then the label on each PR judged; --dry-run only checks it
//   schedule [-R owner/repo]                       the T3 Code schedule for a repo its default branch marks internal
// Output is JSON on stdout. Exit 1 with the problems on stderr when gh fails or the report cannot be filed as
// it stands; nothing is written for a report with a problem. A run that stopped is run again as it was.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { byCodePoint } from './transcripts.mjs';
import { EXPOSURE, exposureOf } from './risk-tier.mjs';
import { ensureLabels } from './tracker.mjs';
import { withoutMachinePaths } from './verdict.mjs';
import { readBasePolicy } from './lib/base-policy.mjs';
import { isMain } from './lib/is-main.mjs';
import { FAST_LANE, FAST_LANE_JUDGED } from './lib/merge-gate.mjs';
import { OUTCOME_VALUES, blocks, readFindings, tooLong } from './lib/verdicts.mjs';

const FINDING_LABELS = ['bug', 'ready-for-agent'];
// Not gh pr list: with a label it asks the search index, which misses a PR merged seconds ago.
const MERGED_QUERY = `query($owner:String!,$name:String!,$base:String!,$label:String!,$endCursor:String){repository(owner:$owner,name:$name){pullRequests(states:MERGED,baseRefName:$base,labels:[$label],first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{number title url mergedAt mergeCommit{oid} labels(first:100){nodes{name}}}}}}`;

const jsonLines = text => String(text).split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
const INTRODUCED_BY = /^Introduced-by:\s*#(\d+)\s*$/gim;
export const introducedBy = body => [...String(body ?? '').matchAll(INTRODUCED_BY)].map(m => Number(m[1]));

function repoInfo(gh, repo) {
  const { nameWithOwner, defaultBranchRef } = JSON.parse(gh(['repo', 'view', ...(repo ? [repo] : []), '--json', 'nameWithOwner,defaultBranchRef']));
  return { repo: nameWithOwner, branch: defaultBranchRef.name };
}

// Read from the issues API, not the search index, which can lag behind an issue a stopped run just filed.
function filedIssues(gh, repo, since) {
  return jsonLines(gh(['api', '--paginate', `repos/${repo}/issues?state=all&per_page=100&since=${since}`,
    '--jq', '.[] | select(.pull_request | not) | {number, title, url: .html_url, body}']));
}

export function waiting(gh, named) {
  const { repo, branch } = repoInfo(gh, named);
  const [owner, name] = repo.split('/');
  const listed = jsonLines(gh(['api', 'graphql', '--paginate', '--jq', '.data.repository.pullRequests.nodes[] | .labels = .labels.nodes',
    '-f', `query=${MERGED_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `base=${branch}`, '-f', `label=${FAST_LANE}`]));
  const open = listed.filter(p => !p.labels.some(l => l.name === FAST_LANE_JUDGED))
    .sort((a, b) => byCodePoint(a.mergedAt, b.mergedAt) || a.number - b.number);
  const issues = open.length ? filedIssues(gh, repo, open[0].mergedAt) : [];
  const prs = open.map(({ number, title, url, mergedAt, mergeCommit }) => ({
    number, title, url, mergedAt, mergeCommit: mergeCommit.oid,
    filed: issues.filter(i => introducedBy(i.body).includes(number)),
  }));
  return { repo, branch, prs };
}

// The report is a judge's: prose, then one `json bstack-findings` block, then one result line per PR.
const RESULT_LINE = /^`?bstack-batch:\s*(JUDGED|UNPROVEN)\s+pr=#?(\d+)\s+sha=([0-9a-f]{40})(?:\s+missing=(.+?))?`?\s*$/gim;

// What a finding that blocks must also show, beyond what readFindings checks. `base` is the commit before
// the PR's merge commit, `merge` the merge commit itself, `head` the default branch's tip.
function blockingProblems(f, filed, report) {
  const problems = [];
  if (!String(f.harm ?? '').trim()) problems.push('harm must say what goes wrong for whom');
  if (f.blocks !== 'weakened-check') {
    if (!OUTCOME_VALUES.includes(f.merge)) problems.push(`merge must be one of ${OUTCOME_VALUES.join(', ')}`);
    else if (f.merge === 'pass') problems.push(`the reproduction passes on the merge commit of #${f.pr}, so another PR introduced it: name that one`);
    if ([f.base, f.merge, f.head].includes('not run')) problems.push('run the reproduction before the merge commit, on it and on the tip, or make it a note and its PR UNPROVEN');
  }
  const numbers = filed.map(i => i.number);
  const asked = filed.some(i => !String(i.body).includes(report));
  if (asked && f.issue === undefined) problems.push(`#${f.pr} already has ${numbers.map(n => `#${n}`).join(', ')}: set issue to the one that is this defect, or to null for a new defect`);
  if (f.issue != null && !numbers.includes(f.issue)) problems.push(`issue ${f.issue} is not filed against #${f.pr}`);
  return problems.map(p => `${f.id}: ${p}.`);
}

const fixedSince = f => f.head === 'pass';

// { tip, results, findings, problems }: the blocking findings to file, or what is wrong with the report.
export function readReport(text, prs) {
  const body = String(text ?? '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const lines = [...body.matchAll(RESULT_LINE)].map(m => ({ result: m[1].toUpperCase(), pr: Number(m[2]), sha: m[3].toLowerCase(), missing: m[4] }));
  const problems = [];
  if (!lines.length) problems.push('There is no result line: bstack-batch: <JUDGED|UNPROVEN> pr=<number> sha=<40-character tip> [missing=<what>].');
  if (new Set(lines.map(l => l.sha)).size > 1) problems.push('The result lines name more than one tip.');
  if (new Set(lines.map(l => l.pr)).size < lines.length) problems.push('A PR has more than one result line.');
  for (const l of lines) if (l.result === 'UNPROVEN' && !l.missing) problems.push(`#${l.pr}: UNPROVEN needs missing=<the tool, device or access the proof needs>.`);
  const read = readFindings(body.replace(RESULT_LINE, '').trim());
  if (read.error) return { problems: [...problems, read.error] };
  const long = tooLong(body.replace(RESULT_LINE, ''), read.findings.length, lines.length);
  if (long) problems.push(long.join(' '));
  const report = reportId(body);
  const blocking = read.findings.filter(f => blocks({ ...f, reason: undefined }) && !fixedSince(f));
  for (const f of read.findings) if (!lines.some(l => l.pr === f.pr)) problems.push(`${f.id}: pr must be the number of a PR with a result line.`);
  for (const f of blocking) problems.push(...blockingProblems(f, prs.find(p => p.number === f.pr)?.filed ?? [], report));
  return { tip: lines[0]?.sha, results: lines, findings: blocking, report, problems };
}

const reportId = text => `report=${createHash('sha256').update(text.trim()).digest('hex').slice(0, 16)}`;
const marker = (f, report) => `<!-- bstack-batch pr=${f.pr} finding=${f.id} ${report} -->`;

function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(m => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

const SHOWN = {
  pass: f => `It passes on the commit before #${f.pr} and fails on the merge commit of #${f.pr}`,
  fail: f => `It fails on the merge commit of #${f.pr}, and already failed before it`,
};

export function issueBody(f, { tip, branch, report }) {
  const shown = f.blocks === 'weakened-check' ? `#${f.pr} weakened this check` : SHOWN[f.base](f);
  const parts = [
    `## What goes wrong\n${f.harm.trim()}`,
    f.criterion ? `It breaks this criterion of #${f.pr}:\n${f.criterion.trim().replace(/^/gm, '> ')}` : null,
    `## Reproduction\n${fenced(f.reproduction.trim())}`,
    `${shown}; seen on \`${branch}\` at ${tip}.`,
    f.files?.length ? `Files: ${f.files.map(p => `\`${p}\``).join(', ')}` : null,
    `## Acceptance criteria\n- [ ] The reproduction above passes.`,
    `Introduced-by: #${f.pr}`,
    marker(f, report),
  ];
  return withoutMachinePaths(parts.filter(Boolean).join('\n\n'));
}

function fileFinding(gh, f, filed, context) {
  const known = f.issue != null ? filed.find(i => i.number === f.issue) : filed.find(i => String(i.body).includes(marker(f, context.report)));
  if (known) return { pr: f.pr, id: f.id, issue: known.url, already: true };
  if (context.dryRun) return { pr: f.pr, id: f.id, title: f.title };
  const url = gh(['issue', 'create', '-R', context.repo, '--title', withoutMachinePaths(f.title).trim(), '--body-file', '-', ...FINDING_LABELS.flatMap(l => ['--label', l])], issueBody(f, context)).trim();
  return { pr: f.pr, id: f.id, issue: url };
}

// A PR is labelled only after all its findings are issues, so a run that stops leaves it waiting.
export function fileReport(gh, text, { repo: named, dryRun = false } = {}) {
  const { repo, branch, prs } = waiting(gh, named);
  const { tip, results = [], findings = [], report, problems } = readReport(text, prs);
  if (problems.length) throw new Error(`the report was not filed:\n${problems.map(p => `- ${p}`).join('\n')}`);
  const listed = new Map(prs.map(p => [p.number, p]));
  const out = {
    repo, tip, issues: [], judged: [],
    unproven: results.filter(r => r.result === 'UNPROVEN' && listed.has(r.pr)).map(r => ({ pr: r.pr, missing: r.missing })),
    notWaiting: results.filter(r => !listed.has(r.pr)).map(r => r.pr),
    left: prs.filter(p => !results.some(r => r.pr === p.number)).map(p => p.number),
  };
  if (!dryRun && results.some(r => listed.has(r.pr))) ensureLabels(gh, repo);
  for (const { number, filed } of prs.filter(p => results.some(r => r.pr === p.number))) {
    for (const f of findings.filter(x => x.pr === number)) out.issues.push(fileFinding(gh, f, filed, { repo, branch, tip, report, dryRun }));
    if (out.unproven.some(u => u.pr === number)) continue;
    if (!dryRun) gh(['api', '-X', 'POST', `repos/${repo}/issues/${number}/labels`, '-f', `labels[]=${FAST_LANE_JUDGED}`]);
    out.judged.push(number);
  }
  return { ...(dryRun ? { dryRun } : {}), ...out };
}

export function scheduleFor(gh, named) {
  const { repo, branch } = repoInfo(gh, named);
  if (exposureOf(readBasePolicy(gh, repo, branch, EXPOSURE)) !== 'internal') return { repo, create: false, reason: `${branch} does not mark the repo internal in ${EXPOSURE}` };
  return {
    repo,
    create: true,
    task: {
      title: `Fast lane batch: ${repo}`,
      prompt: `Load the bstack:mode skill and follow its fast-lane-batch playbook for ${repo}.`,
      schedule: { type: 'fixed_time', timeOfDay: '11:30', weekdays: [1, 2, 3, 4, 5] },
      bindToCurrentThread: false,
      freshSession: true,
    },
  };
}

const USAGE = 'usage: fast-lane-batch.mjs waiting [-R owner/repo] | file <report> [-R owner/repo] [--dry-run] | schedule [-R owner/repo]';

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const out = { command, repo: null, dryRun: false, report: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-R' || a === '--repo') {
      out.repo = rest[++i];
      if (!out.repo || out.repo.startsWith('-')) throw new Error(`${a} needs owner/repo`);
    } else if (a === '--dry-run' && command === 'file') out.dryRun = true;
    else if (a.startsWith('-') || command !== 'file' || out.report) throw new Error(USAGE);
    else out.report = a;
  }
  if (!['waiting', 'file', 'schedule'].includes(command) || (command === 'file' && !out.report)) throw new Error(USAGE);
  return out;
}

const realGh = (args, input = '') => execFileSync('gh', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 64 << 20 });

function main() {
  const { command, repo, dryRun, report } = parseArgs(process.argv.slice(2));
  const run = {
    waiting: () => waiting(realGh, repo),
    file: () => fileReport(realGh, fs.readFileSync(report, 'utf8'), { repo, dryRun }),
    schedule: () => scheduleFor(realGh, repo),
  };
  process.stdout.write(`${JSON.stringify(run[command](), null, 2)}\n`);
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) {
    process.stderr.write(`fast-lane-batch: ${String(e.stderr || e.message || e).trim()}\n`);
    process.exitCode = 1;
  }
}
