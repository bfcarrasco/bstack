#!/usr/bin/env node
// The guard's decisions for any agent: reads one JSON request on stdin, prints one JSON result.
// Usage: node decide.mjs <guard.check|merge.check|judge.mayStart|agent.plan> < request.json
//   guard.check     { kind: 'shell', command, dialect, cwd, timeoutMs, background, backgroundOption } | { kind: 'write', path } | { kind: 'mcp', tool, input }
//   merge.check     { pr, repo, cwd }
//   judge.mayStart  { agent, task, cwd } or { agent, pr, repo, cwd }
//   agent.plan      { agent, task, model, cwd } -> { model?, task? }
// The checks answer { decision: 'allow' } or { decision: 'deny', reason }.
import { ENTRY_POINTS } from './guard.mjs';
import { isMain } from './lib/is-main.mjs';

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
