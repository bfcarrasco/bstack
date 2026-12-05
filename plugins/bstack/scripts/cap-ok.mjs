#!/usr/bin/env node
// The orchestrator's OK at the round cap (#327): checks the conditions for the PR's head and, when all
// hold, posts the bstack-orchestrator-ok comment the merge gate reads. Run it outside the PR's checkout.
//   cap-ok.mjs <pr> -R owner/repo [--follow-up F2=341 ...]
// Exit 0: posted. Exit 1: refused, one line per failed condition. Exit 2: usage, or GitHub did not answer.
import { realDeps } from './guard.mjs';
import { capOk } from './lib/cap-ok.mjs';
import { isMain } from './lib/is-main.mjs';

const USAGE = 'usage: cap-ok.mjs <pr> -R owner/repo [--follow-up <finding id>=<issue> ...]';
const REPO = /^[\w.-]+\/[\w.-]+$/;
const COUNT = /^\d+$/;

export function capOkArgs(args) {
  const out = { followUps: [] };
  for (let i = 0; i < args.length; i++) {
    const [arg, value] = [args[i], args[i + 1]];
    if (arg === '-R' && REPO.test(value ?? '') && !out.repo) { out.repo = value; i++; }
    else if (arg === '--follow-up' && value) { out.followUps.push(value); i++; }
    else if (COUNT.test(arg) && !out.pr) out.pr = arg;
    else throw new Error(USAGE);
  }
  if (!out.pr || !out.repo) throw new Error(USAGE);
  return out;
}

// Returns { code, out } for the CLI.
export function runCapOk(args, deps, cwd) {
  const { pr, repo, followUps } = capOkArgs(args);
  const checked = capOk(pr, repo, cwd, deps, followUps);
  if (checked.refused) return { code: 1, out: checked.refused.map(r => `refused: ${r}`).join('\n') };
  deps.postComment(cwd, checked.pr.url, checked.body);
  return { code: 0, out: `posted the orchestrator's OK for ${checked.pr.headRefOid} on ${checked.pr.url}` };
}

if (isMain(import.meta.url)) {
  try {
    const { code, out } = runCapOk(process.argv.slice(2), realDeps, process.cwd());
    process.stdout.write(`${out}\n`);
    process.exit(code);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
}
