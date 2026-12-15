#!/usr/bin/env node
// The model a judge or worker starts on, from MODEL_TABLE, for a workflow stage that starts agents
// without the Agent tool and so without the guard's hook (#227). Prints the model, `session` for the
// session's model, or `none` for a change that needs no judge. `lane` prints the model and effort a
// lane starts on as JSON (#321); `--failed` counts the ticket's failed lanes on the largest regular model.
// `--provider antigravity` prints `{ provider, model, options }` for a builder or judge there (#404).
import { agentRow, realDeps, ticketFacts } from './guard.mjs';
import { isMain } from './lib/is-main.mjs';
import { PROVIDER_ROWS, rowFor } from './lib/models.mjs';

const USAGE = 'usage: model.mjs judge <pr> -R owner/repo | model.mjs worker <issue> [-R owner/repo]'
  + ' (either with --provider claude|antigravity)'
  + ' | model.mjs lane build|research|mechanical [<issue>] [-R owner/repo] [--failed <n>]';
const REPO = /^[\w.-]+\/[\w.-]+$/;
const COUNT = /^\d+$/;
const SINGLE_USE = ['-R', '--failed'];

export function modelOf(args, deps, cwd) {
  const repeated = SINGLE_USE.find(flag => args.indexOf(flag) !== args.lastIndexOf(flag));
  if (repeated) throw new Error(`${repeated} is repeated\n${USAGE}`);
  if (args[0] === 'lane') return JSON.stringify(laneOf(args.slice(1), deps, cwd));
  const { rest, provider } = providerArg(args);
  const [role, number, flag, repo] = rest;
  const valid = rest.length <= 4 && COUNT.test(number ?? '') && (flag === undefined || (flag === '-R' && REPO.test(repo ?? '')));
  if (!valid || !(role === 'worker' || (role === 'judge' && repo))) throw new Error(USAGE);
  const prompt = role === 'judge' ? `PR ${number} in ${repo}` : `${repo ?? ''}#${number}`;
  const row = agentRow(role, prompt, cwd, deps);
  if (!row || row.needed === false) return 'none';
  if (provider === 'claude') return row.model ?? 'session';
  return JSON.stringify({ provider, ...PROVIDER_ROWS[provider][role] });
}

function providerArg(args) {
  const at = args.indexOf('--provider');
  if (at < 0) return { rest: args, provider: 'claude' };
  const provider = args[at + 1];
  if (provider !== 'claude' && !Object.hasOwn(PROVIDER_ROWS, provider ?? '')) throw new Error(USAGE);
  return { rest: args.toSpliced(at, 2), provider };
}

function laneOf([kind, ...rest], deps, cwd) {
  const { issue, repo, failed } = laneArgs(rest);
  let ticket = {};
  if (issue) {
    try {
      ticket = ticketFacts(issue, repo, cwd, deps);
    } catch (e) {
      throw new Error(`cannot read ticket ${repo ?? ''}#${issue}: ${String(e.message ?? e).split('\n')[0]}\n${USAGE}`);
    }
  }
  const row = rowFor('lane', { kind, failedLanes: failed, ...ticket });
  if (!row) throw new Error(USAGE);
  const model = 'model' in row ? row.model : rowFor('worker', ticket)?.model;
  return { model: model ?? 'session', effort: row.effort };
}

function laneArgs(rest) {
  const out = { failed: 0 };
  for (let i = 0; i < rest.length; i++) {
    const [arg, value] = [rest[i], rest[i + 1]];
    if (arg === '-R' && REPO.test(value ?? '')) { out.repo = value; i++; }
    else if (arg === '--failed' && COUNT.test(value ?? '')) { out.failed = Number(value); i++; }
    else if (COUNT.test(arg) && i === 0) out.issue = arg;
    else throw new Error(USAGE);
  }
  if (out.repo && !out.issue) throw new Error(USAGE);
  return out;
}

if (isMain(import.meta.url)) {
  try {
    process.stdout.write(`${modelOf(process.argv.slice(2), realDeps, process.cwd())}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
}
