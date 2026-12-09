#!/usr/bin/env node
// Reports where the guard stops agents: per plugin version and role, tool calls, shell calls, guard
// stops and stops per shell call, plus the stops grouped by refusal reason; then what the judges did
// (judges.mjs), the catches per gate (gate-catches.mjs) and the harness problems lanes reported in the
// results the orchestrator read with `lane.mjs result`. Read from the Claude Code transcripts.
// Read-only; `--repo <dir>` (repeatable) adds escaped defects and merged PRs from that repo's local git
// log; `--github <dir>` does too, plus PR open-to-merge minutes and failed nightly runs from `gh`.
// `--post <issue>` shares the JSON summary as an anonymised comment, `--merge <issue>` reads all
// machines' comments back (friction-share.mjs).
// Usage: node friction-report.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json] [--github dir]... [--repo dir]...
//   [--post <issue> | --merge <issue>] [-R owner/repo] [configDir...]
import { catchesReport, gateCatches, mergeCatches, mergedPrs } from './gate-catches.mjs';
import { escapedDefects, escapedReport, nightlyFailures } from './escaped-defects.mjs';
import { mergePosts, postSummary, readPosts, shareArgs } from './friction-share.mjs';
import { judges, judgesReport, mergeMinutes, readJudges } from './judges.mjs';
import { UNKNOWN_VERSION, agentTypeOf, byCodePoint, dayRange, options, parentTranscript, pluginVersionOf, transcriptFiles, transcriptLines } from './transcripts.mjs';
import { isMain } from './lib/is-main.mjs';

export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(b => b?.text ?? '').join('\n') : '';

export function guardReasonOf(text) {
  if (!/^PreToolUse:\S+ hook error/.test(text)) return null;
  const at = text.indexOf('bstack guard: ');
  return at < 0 ? null : text.slice(at + 'bstack guard: '.length).split(/\n\nThis hook comes from/)[0].trim();
}

const LANE_RESULT_CALL = /lane\.mjs"?\s+result\b/;

export function laneResultOf(text) {
  for (const line of text.split('\n').reverse()) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && 'state' in value && 'ticket' in value) return value;
    } catch {}
  }
  return null;
}

const firstSentence = s => s.match(/^[\s\S]+?\.(?=\s|$)/)?.[0] ?? s;

export function reasonKey(reason) {
  const refused = reason.indexOf('Refused: ');
  const sentence = firstSentence(refused < 0 ? reason : reason.slice(refused + 'Refused: '.length));
  return sentence
    .replace(/(?:\b[A-Za-z]:)?(?:[\w.$~-]*[\\/])+[\w.$-]*/g, '<path>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

// One call per tool_use id: subagent transcripts store each call twice, once on the assistant line
// and again on an api-request-blob line without a timestamp.
export async function readCalls({ configDirs, since, until }) {
  const { from, to } = dayRange({ since, until });
  const files = transcriptFiles(configDirs, from);
  const calls = new Map();
  const stops = new Map();
  const laneCalls = new Set();
  const laneResults = new Map();
  const versionOf = new Map();
  for (const file of files) {
    const agentType = agentTypeOf(file);
    const fileRole = agentType ?? (parentTranscript(file) ? 'subagent' : 'main');
    let at = NaN;
    for await (const { line, o } of transcriptLines(file)) {
      if (!versionOf.has(file)) {
        const v = pluginVersionOf(line);
        if (v) versionOf.set(file, v);
      }
      if (o.timestamp) at = Date.parse(o.timestamp);
      const content = o.message?.content;
      if (!Array.isArray(content)) continue;
      const role = o.isSidechain ? o.attributionAgent ?? agentType ?? 'subagent' : o.isSidechain === false ? 'main' : fileRole;
      for (const b of content) {
        if (b?.type === 'tool_use' && b.id && !calls.has(b.id) && at >= from && at < to) {
          calls.set(b.id, { file, role, tool: b.name, input: b.input, cwd: o.cwd });
          if (SHELL_TOOLS.has(b.name) && LANE_RESULT_CALL.test(b.input?.command ?? '')) laneCalls.add(b.id);
        } else if (b?.type === 'tool_result' && b.tool_use_id && !stops.has(b.tool_use_id)) {
          const reason = guardReasonOf(textOf(b.content));
          if (reason) stops.set(b.tool_use_id, reason);
          const lane = laneCalls.has(b.tool_use_id) && laneResultOf(textOf(b.content));
          if (lane) laneResults.set(JSON.stringify(lane), lane);
        }
      }
    }
  }
  const version = file => versionOf.get(file) ?? versionOf.get(parentTranscript(file)) ?? UNKNOWN_VERSION;
  return {
    files: files.length,
    calls: [...calls].map(([id, c]) => ({ id, role: c.role, tool: c.tool, input: c.input, cwd: c.cwd, version: version(c.file), stop: stops.get(id) ?? null })),
    laneResults: [...laneResults.values()],
  };
}

const countBy = (xs, keyOf) => {
  const m = new Map();
  for (const x of xs) m.set(keyOf(x), (m.get(keyOf(x)) ?? 0) + 1);
  return m;
};

export function summarize(calls) {
  const roles = [...countBy(calls, c => c.role).keys()].map(role => {
    const mine = calls.filter(c => c.role === role);
    const shell = mine.filter(c => SHELL_TOOLS.has(c.tool)).length;
    const stops = mine.filter(c => c.stop).length;
    return { role, calls: mine.length, shell, stops, stopShare: shell ? stops / shell : 0 };
  }).sort((a, b) => b.stops - a.stops || b.calls - a.calls);
  const stopped = calls.filter(c => c.stop);
  const reasons = [...countBy(stopped, c => reasonKey(c.stop))].map(([reason, stops]) => ({
    reason,
    stops,
    roles: Object.fromEntries(countBy(stopped.filter(c => reasonKey(c.stop) === reason), c => c.role)),
  })).sort((a, b) => b.stops - a.stops || byCodePoint(a.reason, b.reason));
  return { roles, reasons };
}

export function harnessProblems(laneResults) {
  const problems = laneResults.flatMap(r => (Array.isArray(r.harness_problems) ? r.harness_problems : [])
    .map(p => ({ kind: p.kind, ticket: r.ticket, detail: p.detail })));
  const kinds = [...countBy(problems, p => p.kind)].map(([kind, count]) => ({
    kind,
    count,
    problems: problems.filter(p => p.kind === kind).map(({ ticket, detail }) => ({ ticket, detail })),
  })).sort((a, b) => b.count - a.count || byCodePoint(a.kind, b.kind));
  return { laneResults: laneResults.length, kinds };
}

export function friction({ files, calls, laneResults = [] }) {
  const versions = [...countBy(calls, c => c.version).keys()].sort()
    .map(version => ({ version, ...summarize(calls.filter(c => c.version === version)) }));
  return { files, total: summarize(calls), versions, harness: harnessProblems(laneResults) };
}

const pct = share => `${(100 * share).toFixed(1)} %`;

function harnessSection({ laneResults, kinds }) {
  const count = kinds.reduce((n, k) => n + k.count, 0);
  const lines = ['', `Harness problems: ${count} in ${laneResults} lane results`];
  for (const k of kinds) {
    lines.push(`  ${k.kind} ${k.count}`);
    for (const p of k.problems) lines.push(`    #${p.ticket}: ${p.detail}`);
  }
  return lines;
}

function section(title, { roles, reasons }) {
  const width = Math.max(4, ...roles.map(r => r.role.length));
  const lines = ['', title, `  ${'role'.padEnd(width)} ${'calls'.padStart(6)} ${'shell'.padStart(6)} ${'stops'.padStart(6)} ${'of shell'.padStart(8)}`];
  for (const r of roles) {
    lines.push(`  ${r.role.padEnd(width)} ${String(r.calls).padStart(6)} ${String(r.shell).padStart(6)} ${String(r.stops).padStart(6)} ${pct(r.stopShare).padStart(8)}`);
  }
  if (reasons.length) lines.push('  Stops by reason:');
  for (const r of reasons) {
    const by = Object.entries(r.roles).map(([role, n]) => `${role} ${n}`).join(', ');
    lines.push(`  ${String(r.stops).padStart(5)}  ${r.reason} (${by})`);
  }
  return lines;
}

export function report(result) {
  const calls = result.total.roles.reduce((n, r) => n + r.calls, 0);
  const stops = result.total.roles.reduce((n, r) => n + r.stops, 0);
  const lines = [`${calls} tool calls in ${result.files} transcript files, ${stops} guard stops`];
  lines.push(...section('All plugin versions', result.total));
  for (const v of result.versions) lines.push(...section(`Plugin version ${v.version}`, v));
  if (result.harness) lines.push(...harnessSection(result.harness));
  if (result.judges) lines.push(...judgesReport(result.judges));
  if (result.catches) lines.push(...catchesReport(result.catches));
  if (result.escaped) lines.push(...escapedReport(result.escaped));
  return lines.join('\n');
}

export function flagDirs(argv, flag) {
  const rest = [...argv];
  const dirs = [];
  for (let i = rest.indexOf(flag); i >= 0; i = rest.indexOf(flag)) {
    const [, dir] = rest.splice(i, 2);
    if (!dir || dir.startsWith('--')) throw new Error(`${flag} needs a repo dir`);
    dirs.push(dir);
  }
  return { dirs, rest };
}

export function mergedReport({ machines, versions, warning, catches }, { since, until }) {
  const lines = [`Friction ${since}..${until} from ${machines.length} machines${machines.length ? ` (${machines.join(', ')})` : ''}`];
  if (warning) lines.push(`Warning: ${warning}`);
  for (const v of versions) lines.push(...section(`Plugin version ${v.version} (machines ${v.machines.join(', ')})`, v));
  if (catches) lines.push(...catchesReport(catches));
  return lines.join('\n');
}

export const githubDirs = argv => flagDirs(argv, '--github');

async function main() {
  const share = shareArgs(process.argv.slice(2));
  const { dirs, rest: afterGithub } = githubDirs(share.rest);
  const { dirs: localDirs, rest } = flagDirs(afterGithub, '--repo');
  const opts = options(rest, ['--json']);
  if (share.merge) {
    const posts = readPosts({ issue: share.merge, repo: share.repo, since: opts.since, until: opts.until });
    console.log(mergedReport({ ...mergePosts(posts), catches: mergeCatches(posts.map(p => p.summary)) }, opts));
    return;
  }
  const range = { since: opts.since, until: opts.until };
  const merges = dirs.length ? mergeMinutes({ dirs, ...range }) : null;
  const judgeRuns = await readJudges(opts);
  const repoDirs = [...new Set([...dirs, ...localDirs])];
  const everJudged = repoDirs.length ? (await readJudges({ ...opts, since: '2000-01-01' })).runs : [];
  const escaped = repoDirs.length ? {
    defects: escapedDefects({ dirs: repoDirs, ...range, runs: everJudged }),
    nightly: dirs.length ? nightlyFailures({ dirs, ...range }) : null,
  } : null;
  const { files, calls, laneResults } = await readCalls(opts);
  const catches = gateCatches({
    stops: calls.filter(c => c.stop).map(c => ({ version: c.version, reason: reasonKey(c.stop) })),
    runs: judgeRuns.runs,
    merged: repoDirs.length ? mergedPrs({ dirs: repoDirs, ...range }) : null,
  });
  const result = { ...friction({ files, calls, laneResults }), judges: judges(judgeRuns, merges), escaped, catches };
  if (share.post) {
    const { action, id } = postSummary({ issue: share.post, repo: share.repo, summary: { since: opts.since, until: opts.until, ...result } });
    console.log(`friction ${opts.since}..${opts.until} ${action} as comment ${id} on ${share.repo}#${share.post}`);
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify({ since: opts.since, until: opts.until, ...result }, null, 2));
    return;
  }
  console.log(`Friction ${opts.since}..${opts.until} from ${opts.configDirs.join(', ')}`);
  console.log(report(result));
}

if (isMain(import.meta.url)) {
  main().catch(e => { console.error(`friction-report failed: ${e.message ?? e}`); process.exit(1); });
}
