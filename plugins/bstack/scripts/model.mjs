#!/usr/bin/env node
// The model a judge starts on, from MODEL_TABLE, for a workflow stage that starts agents without the
// Agent tool and so without the guard's hook (#227). Prints the model, or NO_JUDGE for a change that needs no judge.
import { judgeRow, realDeps } from './guard.mjs';
import { isMain } from './lib/is-main.mjs';

const USAGE = 'usage: model.mjs judge <pr> -R owner/repo';
const REPO = /^[\w.-]+\/[\w.-]+$/;
const NO_JUDGE = 'none: this change needs no judge. Start none and run land';

export function modelOf(args, deps, cwd) {
  if (args.indexOf('-R') !== args.lastIndexOf('-R')) throw new Error(`-R is repeated\n${USAGE}`);
  const [role, number, flag, repo] = args;
  if (args.length !== 4 || role !== 'judge' || !/^\d+$/.test(number) || flag !== '-R' || !REPO.test(repo)) throw new Error(USAGE);
  const row = judgeRow(`PR ${number} in ${repo}`, cwd, deps);
  return row.needed === false ? NO_JUDGE : row.model;
}

if (isMain(import.meta.url)) {
  try {
    process.stdout.write(`${modelOf(process.argv.slice(2), realDeps, process.cwd())}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
}
