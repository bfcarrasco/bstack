#!/usr/bin/env node
// Issue tracker helper for the planning layer. Deterministic jobs agents get wrong by eye:
//   labels [-R owner/repo]           create the bstack labels a repo lacks; never edits or deletes one
//   next [<parent>] [-R owner/repo]  the frontier: open tickets with no open blocker and no assignee,
//                                    in the parent's sub-issue order, or the oldest ready-for-agent build
//                                    tickets with no parent (specs and maps skipped); `Proof surface:` commands not on PATH make one unprovable;
//                                    only single command-shaped words there count, prose is ignored
//   board [-R owner/repo ...]        what is in flight per repo: open specs and maps, claimed tickets with their PRs,
//                                    open PRs with their gate state, tickets waiting for a person, and next; `truncated`
//                                    names the lists that came back at their limit, so may miss work; reads only
// Output is JSON on stdout. Exit 1 with a message on stderr when gh fails; board reports a repo it cannot read and goes on.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { byCodePoint } from './transcripts.mjs';
import { isMain } from './lib/is-main.mjs';
import { ciState, judgedResults } from './lib/merge-gate.mjs';
import { blockingRounds, latestFor, shaOf, timeOf } from './lib/verdicts.mjs';

export const LABELS = [
  ['plan:map', '5319e7', 'Map of decisions for work too big or foggy for one session'],
  ['plan:spec', '1d76db', 'Spec: the destination of multi-PR work; its tickets are sub-issues'],
  ['plan:research', 'c5def5', 'Decision ticket: find a fact a decision waits on (agent alone)'],
  ['plan:prototype', 'c5def5', 'Decision ticket: a throwaway artifact to react to (with the user)'],
  ['plan:grill', 'c5def5', 'Decision ticket: settle it in conversation with the user'],
  ['plan:task', 'c5def5', 'Decision ticket: work that must happen before a decision can be made'],
  ['ready-for-agent', '0e8a16', 'Fully specified: an agent can build it alone'],
  ['ready-for-human', 'fbca04', 'Needs a person: judgement, access or manual testing'],
  ['needs-triage', 'ededed', 'Not yet evaluated'],
  ['needs-info', 'd876e3', 'Waiting for the reporter'],
  ['bug', 'd73a4a', 'Something is broken'],
  ['broken-base', 'b60205', 'The base branch fails a check: the one fix for it, which lanes wait for'],
  ['overlap-lane', 'bfdadc', 'PR built while a ticket that shares files with it was built on another machine'],
  ['enhancement', 'a2eeef', 'New behaviour or improvement'],
  ['fast-lane', '0052cc', 'Merged on green checks and a clean browser check, without a verdict'],
  ['fast-lane-judged', 'bfdadc', 'The scheduled batch has judged this fast-lane PR'],
  ['merge-train', '1d76db', 'Handed to the merge train, which checks it together with the other PRs that carry this'],
  ['wontfix', 'ffffff', 'Will not be done; the closing comment says why'],
];

const repoArgs = repo => (repo ? ['-R', repo] : []);
const LIMITS = { issues: 500, PRs: 200, 'ready tickets': 200 };
const limitArgs = list => ['--limit', String(LIMITS[list])];
const cutLists = lists => Object.keys(lists).filter(list => lists[list].length >= LIMITS[list]);
const truncatedField = cut => (cut.length ? { truncated: cut } : {});
const names = list => (list ?? []).map(x => x.name ?? x.login ?? x);

export function ensureLabels(gh, repo) {
  const existing = new Set(JSON.parse(gh(['label', 'list', '--limit', '500', '--json', 'name', ...repoArgs(repo)])).map(l => l.name.toLowerCase()));
  const created = [];
  for (const [name, color, description] of LABELS) {
    if (existing.has(name.toLowerCase())) continue;
    gh(['label', 'create', name, '--color', color, '--description', description, ...repoArgs(repo)]);
    created.push(name);
  }
  return { created, existing: LABELS.length - created.length };
}

const FIELDS = 'number,title,url,state,labels,assignees,blockedBy,subIssuesSummary,body';

const openBlockers = issue => (issue.blockedBy?.nodes ?? issue.blockedBy ?? []).filter(b => (b.state ?? 'OPEN') === 'OPEN');
const blockerRefs = issue => openBlockers(issue).map(b => b.url ?? b.number);

function classify(issue) {
  if (issue.state && issue.state !== 'OPEN') return 'closed';
  if ((issue.assignees ?? []).length) return 'claimed';
  if (openBlockers(issue).length) return 'blocked';
  return 'ready';
}

const brief = i => ({ number: i.number, title: i.title, url: i.url, labels: names(i.labels) });
const isPlan = i => names(i.labels).some(l => l.startsWith('plan:')) || (i.subIssuesSummary?.total ?? 0) > 0;

const EXTS = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE').split(';') : [''];
const onPath = cmd => (process.env.PATH ?? '').split(path.delimiter).some(dir => dir && EXTS.some(ext => existsSync(path.join(dir, cmd + ext))));
export const missingTools = (body, has = onPath) => proofSurface(body).filter(c => !has(c));
const COMMAND_WORD = /^`?([A-Za-z0-9][\w.+-]*)`?$/;
const proofSurface = body => (/^[-> \t]*Proof surface:(.*)$/im.exec(body ?? '')?.[1] ?? '').replace(/\([^)]*\)/g, '').split(',').map(c => COMMAND_WORD.exec(c.trim())?.[1]).filter(Boolean);

export function frontier(gh, { parent, tickets, repo, has = onPath } = {}) {
  if (tickets) {
    const issues = tickets.map(t => JSON.parse(gh(['issue', 'view', String(t), '--json', FIELDS, ...(/^https?:/.test(t) ? [] : repoArgs(repo))])));
    return { parent: null, progress: null, ...sort(issues, has) };
  }
  if (parent) {
    const p = JSON.parse(gh(['issue', 'view', String(parent), '--json', 'number,title,url,labels,subIssues,subIssuesSummary', ...repoArgs(repo)]));
    const open = (p.subIssues?.nodes ?? []).filter(s => s.state === 'OPEN');
    // A sub-issue can live in another repo, so each child is read by its URL.
    const children = open.map(s => JSON.parse(gh(['issue', 'view', s.url ?? String(s.number), '--json', FIELDS, ...(s.url ? [] : repoArgs(repo))])));
    return { parent: brief(p), progress: p.subIssuesSummary ?? null, ...sort(children, has) };
  }
  // The queue: build tickets only. Specs and maps (plan:* labels, or issues with sub-issues) are parents, not work.
  const listed = JSON.parse(gh(['issue', 'list', '--state', 'open', '--label', 'ready-for-agent', '--search', 'sort:created-asc', ...limitArgs('ready tickets'), '--json', `${FIELDS},createdAt`, ...repoArgs(repo)]));
  listed.sort((a, b) => byCodePoint(String(a.createdAt), String(b.createdAt)) || a.number - b.number);
  const skipped = listed.filter(isPlan).map(brief);
  return { parent: null, progress: null, ...sort(listed.filter(i => !isPlan(i)), has), skipped, ...truncatedField(cutLists({ 'ready tickets': listed })) };
}

function sort(issues, has) {
  const out = { ready: [], blocked: [], claimed: [], unprovable: [] };
  for (const i of issues) {
    const kind = classify(i);
    const missing = kind === 'ready' ? missingTools(i.body, has) : [];
    if (missing.length) out.unprovable.push({ ...brief(i), reason: `missing on PATH: ${missing.join(', ')}` });
    else if (kind === 'claimed') out.claimed.push({ ...brief(i), assignees: names(i.assignees), ...(openBlockers(i).length ? { blockedBy: blockerRefs(i) } : {}) });
    else if (kind === 'blocked') out.blocked.push({ ...brief(i), blockedBy: blockerRefs(i) });
    else if (kind !== 'closed') out[kind].push(brief(i));
  }
  return { next: out.ready[0] ?? null, ...out };
}

const row = i => ({ number: i.number, title: i.title, url: i.url });
const hasLabel = (i, name) => names(i.labels).includes(name);
const PARENT_KINDS = { 'plan:spec': 'spec', 'plan:map': 'map' };
const parentKind = i => names(i.labels).map(l => PARENT_KINDS[l]).find(Boolean) ?? ((i.subIssuesSummary?.total ?? 0) > 0 ? 'parent' : null);

function checksText(rollup) {
  const ci = ciState(rollup);
  return ci.ok ? 'green' : ci.detail;
}

function latestVerdict(results, head) {
  const judged = results.filter(r => shaOf('verdict', r.body)).sort((a, b) => timeOf(a) - timeOf(b)).at(-1);
  if (!judged) return null;
  const sha = shaOf('verdict', judged.body);
  return { result: latestFor('verdict', results, sha).result, sha, onHead: sha === head };
}

function prRow(gh, repo, pr) {
  const results = judgedResults(pr, repo, gh);
  return {
    ...row(pr), draft: Boolean(pr.isDraft), head: pr.headRefOid, checks: checksText(pr.statusCheckRollup),
    verdict: latestVerdict(results, pr.headRefOid), blockingRounds: blockingRounds(results),
    closes: (pr.closingIssuesReferences ?? []).map(i => i.url),
  };
}

function repoBoard(gh, repo) {
  const issues = JSON.parse(gh(['issue', 'list', '--state', 'open', ...limitArgs('issues'), '--json', 'number,title,url,labels,assignees,subIssuesSummary', '-R', repo]));
  const prs = JSON.parse(gh(['pr', 'list', '--state', 'open', ...limitArgs('PRs'), '--json', 'number,title,url,isDraft,headRefOid,statusCheckRollup,closingIssuesReferences', '-R', repo]));
  const prsOf = issue => prs.filter(p => (p.closingIssuesReferences ?? []).some(i => i.url === issue.url)).map(p => p.number);
  const work = issues.filter(i => !parentKind(i));
  const { next, truncated: cutReady = [] } = frontier(gh, { repo });
  return {
    repo,
    plans: issues.filter(parentKind).map(i => ({ ...row(i), kind: parentKind(i), progress: { completed: i.subIssuesSummary?.completed ?? 0, total: i.subIssuesSummary?.total ?? 0 } })),
    claimed: work.filter(i => (i.assignees ?? []).length).map(i => ({ ...row(i), prs: prsOf(i) })),
    prs: prs.map(p => prRow(gh, repo, p)),
    readyForHuman: work.filter(i => hasLabel(i, 'ready-for-human')).map(row),
    next: next && row(next),
    ...truncatedField([...cutLists({ issues, PRs: prs }), ...cutReady]),
  };
}

export function board(gh, repos) {
  return {
    repos: repos.map(repo => {
      try { return repoBoard(gh, repo); }
      catch (e) { return { repo, error: String(e.stderr || e.message || e).trim().split('\n')[0] }; }
    }),
  };
}

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const repos = [];
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-R' || a === '--repo') {
      const repo = rest[++i];
      if (!repo || repo.startsWith('-')) throw new Error(`${a} needs owner/repo`);
      repos.push(repo);
    } else if (a.startsWith('--repo=')) {
      if (!a.slice(7)) throw new Error('--repo needs owner/repo');
      repos.push(a.slice(7));
    } else if (a.startsWith('-')) throw new Error(`unknown flag ${a}`);
    else positional.push(a);
  }
  if (positional.length > 1) throw new Error(`one parent at most, got ${positional.join(' ')}`);
  if ((cmd === 'labels' || cmd === 'board') && positional.length) throw new Error(`${cmd} takes no issue`);
  if (cmd !== 'board' && repos.length > 1) throw new Error(`${cmd} takes one repo; board takes several`);
  const ref = positional[0] ? String(positional[0]).replace(/^#/, '') : null;
  return { cmd, repos, parent: ref };
}

const realGh = args => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, maxBuffer: 64 << 20 });

function main() {
  const { cmd, repos, parent } = parseArgs(process.argv.slice(2));
  const repo = repos[0] ?? null;
  let result;
  if (cmd === 'labels') result = ensureLabels(realGh, repo);
  else if (cmd === 'next') result = frontier(realGh, { parent, repo });
  else if (cmd === 'board') result = board(realGh, repos.length ? repos : [realGh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim()]);
  else {
    process.stderr.write('usage: tracker.mjs labels [-R owner/repo] | next [<parent issue>] [-R owner/repo] | board [-R owner/repo ...]\n');
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (isMain(import.meta.url)) {
  try { main(); } catch (e) {
    process.stderr.write(`tracker: ${String(e.stderr || e.message || e).trim().split('\n')[0]}\n`);
    process.exit(1);
  }
}
