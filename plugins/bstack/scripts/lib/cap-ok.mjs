// The orchestrator's OK at the round cap (#327). It is written only when every condition holds; each
// refusal names the condition that failed and what was found.
import { INTERROGATE_ROUNDS, blockingRounds, orchestratorOkBody } from './verdicts.mjs';
import { CAP_RISK_CONDITIONS, ciState, failedConditions, judgedResults, prRisk } from './merge-gate.mjs';
import { postedOn } from './rounds.mjs';
import { firstLine } from './pending.mjs';
import { prCommits } from './carry.mjs';

const FOLLOW_UP = /^(F\d+)=#?(\d+)$/;

export function parseFollowUps(values) {
  const map = new Map();
  for (const v of values) {
    const m = FOLLOW_UP.exec(v);
    if (!m) throw new Error(`--follow-up takes <finding id>=<issue number>, like F2=341, not ${JSON.stringify(v)}`);
    map.set(m[1], Number(m[2]));
  }
  return map;
}

const CONDITIONS = [
  { name: 'the PR is open', fails: f => f.pr.state !== 'OPEN' && `it is ${f.pr.state}` },
  { name: `the rounds reached the cap of ${INTERROGATE_ROUNDS}`, fails: f => f.rounds < INTERROGATE_ROUNDS && `${f.rounds} round(s) had blocking findings` },
  { name: 'the checks are green on the head', fails: f => !f.ci.ok && f.ci.detail },
  ...CAP_RISK_CONDITIONS.map(c => ({ name: c.name, fails: f => c.fails(f.assessed) })),
  { name: 'the judge findings can be read', fails: f => f.findings.unreadable && 'a judge report on an earlier head is not a judge report for its head' },
  {
    name: 'every open blocking finding has a follow-up issue',
    fails: f => {
      const missing = f.findings.open.filter(o => !f.followUps.get(o.id)?.ok);
      return missing.length > 0 && missing.map(o => `${o.id} ${f.followUps.get(o.id)?.why ?? 'has none (--follow-up <id>=<issue>)'}`).join('; ');
    },
  },
  { name: "the script is not running in a checkout of the PR's branch", fails: f => f.checkout },
];

const namesUrl = (body, url) => body.split(url).slice(1).some(rest => !/^\d/.test(rest));

// An open issue in the PR's repo whose body names the PR and the finding.
function followUp(id, number, pr, repo, gh) {
  let issue;
  try { issue = JSON.parse(gh(['issue', 'view', String(number), '-R', repo, '--json', 'number,state,body'])); }
  catch (e) { return { why: `names #${number}, which could not be read (${firstLine(e)})` }; }
  const body = String(issue.body ?? '');
  if (issue.state !== 'OPEN') return { why: `names #${number}, which is ${issue.state}` };
  if (!namesUrl(body, pr.url) || !new RegExp(`\\b${id}\\b`).test(body)) return { why: `names #${number}, whose body does not name ${pr.url} and ${id}` };
  return { ok: true, number };
}

// Where the script runs: a reason when it is a checkout of the PR's branch or of any of its
// commits, else null. Throws when the PR's commits cannot be read.
function checkoutOf(pr, repo, cwd, deps) {
  const read = args => { try { return deps.git(cwd, args).trim(); } catch { return null; } };
  const branch = read(['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = read(['rev-parse', 'HEAD']);
  if (branch && branch === pr.headRefName) return `${cwd} has ${branch} checked out`;
  if (head && head === pr.headRefOid) return `${cwd} is at the PR head ${head.slice(0, 7)}`;
  if (head && prCommits(args => deps.gh(cwd, ['api', ...args]), repo, pr.number).some(c => c.sha === head)) return `${cwd} is at ${head.slice(0, 7)}, a commit of the PR`;
  return null;
}

// { refused: [condition: found] } or { body } with the comment to post. Throws when GitHub does not answer.
export function capOk(selector, repo, cwd, deps, followUpArgs = []) {
  const gh = args => deps.gh(cwd, args);
  const pr = JSON.parse(gh(['pr', 'view', String(selector), '-R', repo, '--json', 'number,url,state,headRefOid,headRefName,baseRefName,statusCheckRollup']));
  const assessed = prRisk(pr, repo, cwd, deps);
  if (assessed.refused) throw new Error(assessed.refused);
  const results = judgedResults(pr, assessed.prRepo, gh);
  const findings = postedOn(pr, assessed.prRepo, gh, null);
  const followUps = new Map([...parseFollowUps(followUpArgs)].map(([id, n]) => [id, followUp(id, n, pr, assessed.prRepo, gh)]));
  const facts = { pr, assessed, findings, followUps, rounds: blockingRounds(results), ci: ciState(pr.statusCheckRollup), checkout: checkoutOf(pr, assessed.prRepo, cwd, deps) };
  const refused = failedConditions(CONDITIONS, facts);
  if (refused.length) return { refused };
  const filed = findings.open.map(o => `${o.id} #${followUps.get(o.id).number}`);
  return {
    body: orchestratorOkBody(pr.headRefOid, [
      `The orchestrator's OK at the round cap for head ${pr.headRefOid}, checked by the cap-ok script:`,
      `- ${facts.rounds} rounds had blocking findings.`,
      `- The checks are green on ${pr.headRefOid.slice(0, 7)}.`,
      `- Risk tier ${assessed.risk.tier}, exposure ${assessed.exposure}; no policy file changes.`,
      `- Follow-up issues for the open findings: ${filed.length ? filed.join(', ') : 'none open'}.`,
    ]),
    pr,
  };
}
