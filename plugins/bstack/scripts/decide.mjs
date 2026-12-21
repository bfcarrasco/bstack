#!/usr/bin/env node
// The guard's decisions for any agent: reads one JSON request on stdin, prints one JSON result.
// Usage: node decide.mjs <entry point> < request.json
//   guard.check     { kind: 'shell', command, dialect, cwd, timeoutMs, background, backgroundOption, session?, provider?, call? } | { kind: 'write', path } | { kind: 'mcp', tool, input, cwd, session?, provider?, call? }
//   merge.check     { pr, repo, cwd, session?, provider? }
//   provider: the agent asking, 'antigravity' or omitted for Claude Code (the default); it picks the wording of how to start a judge.
//   judge.mayStart  { agent, task, cwd } or { agent, pr, repo, cwd }
//   agent.plan      { agent, task, model, cwd } -> { model?, task? }
//   verdict.check   { report, repo?, cwd } -> { ok: true, pr, repo, sha, result } or { ok: false, refused, ask }
//   verdict.post    { report, repo?, cwd, by? } -> { posted }, { saved, note }, { already } or { refused, ask }
//   context.text    { scripts, start: 'session' | 'subagent', sharedCargoTarget? } -> { text }
// The checks answer { decision: 'allow' } or { decision: 'deny', reason }.
import { ENTRY_POINTS as GUARD_ENTRY_POINTS } from './guard.mjs';
import { VERDICT_ENTRY_POINTS } from './verdict.mjs';
import { CONTEXT_ENTRY_POINTS } from './context.mjs';
import { isMain } from './lib/is-main.mjs';

const ENTRY_POINTS = { ...GUARD_ENTRY_POINTS, ...VERDICT_ENTRY_POINTS, ...CONTEXT_ENTRY_POINTS };

async function main() {
  const entry = Object.hasOwn(ENTRY_POINTS, process.argv[2] ?? '') ? ENTRY_POINTS[process.argv[2]] : null;
  if (!entry) throw new Error(`usage: decide.mjs <${Object.keys(ENTRY_POINTS).join('|')}> < request.json`);
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const request = JSON.parse(raw || '{}');
  process.stdout.write(`${JSON.stringify(entry.run(request, entry.deps()))}\n`);
}

if (isMain(import.meta.url)) {
  main().catch(e => { process.stderr.write(`bstack decide failed: ${e.message ?? e}\n`); process.exit(1); });
}
