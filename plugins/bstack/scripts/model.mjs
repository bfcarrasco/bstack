#!/usr/bin/env node
// The model a judge or worker starts on, from MODEL_TABLE, for a workflow stage that starts agents
// without the Agent tool and so without the guard's hook (#227). Prints the model, `session` for the
// session's model, or `none` for a change that needs no judge.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentRow, realDeps } from './guard.mjs';

const USAGE = 'usage: model.mjs judge <pr> -R owner/repo | model.mjs worker <issue> [-R owner/repo]';

export function modelOf(args, deps, cwd) {
  const [role, number, flag, repo] = args;
  const valid = /^\d+$/.test(number ?? '') && (flag === undefined || (flag === '-R' && /^[\w.-]+\/[\w.-]+$/.test(repo ?? '')));
  if (!valid || !(role === 'worker' || (role === 'judge' && repo))) throw new Error(USAGE);
  const prompt = role === 'judge' ? `PR ${number} in ${repo}` : `${repo ?? ''}#${number}`;
  const row = agentRow(role, prompt, cwd, deps);
  return row && row.needed !== false ? row.model ?? 'session' : 'none';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${modelOf(process.argv.slice(2), realDeps, process.cwd())}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
}
