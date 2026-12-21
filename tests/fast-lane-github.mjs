// A fake GitHub with one open PR that is ready for the fast lane unless told otherwise: green checks, a
// successful browser check, a fresh base and no judge result. It keeps the PR's labels and what is written.
import { decide } from '../plugins/bstack/scripts/guard.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, FREE_LOCK, isAccountRead, isBaseRead, isStatusRead, resultStatuses } from './github-statuses.mjs';

export const HEAD = 'a'.repeat(40);
export const EARLIER = 'c'.repeat(40);
export const URL_5 = 'https://github.com/o/r/pull/5';
export const CSS_DIFF = 'diff --git a/app/static/app.css b/app/static/app.css\nindex 1234567..89abcde 100644\n--- a/app/static/app.css\n+++ b/app/static/app.css\n@@ -1 +1 @@\n-a\n+b\n';
export const GREEN = { __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' };
export const browser = state => ({ __typename: 'StatusContext', context: 'bstack/browser', state });
export const judge = (result, sha = HEAD) => ({ body: commentBody('judge', { result, tier: 1, ...(result === 'FAIL' ? { blocking: 1 } : {}), ...(result === 'UNPROVEN' ? { missing: 'a phone' } : {}) }, sha, 'report'), createdAt: '2026-12-16T10:00:00Z', author: { login: ACCOUNT } });

const notFound = () => { throw new Error('gh: Not Found (HTTP 404)'); };
export const down = () => { throw new Error('HTTP 502: bad gateway'); };
const answer = value => (typeof value === 'function' ? value() : value);

export function laneGithub({
  diff = CSS_DIFF, exposure = 'internal\n', riskPaths = notFound, rollup = [GREEN, browser('SUCCESS')], behind = 0, base = 'main', defaultBranch = 'main',
  comments = [], statuses = comments, labels = [], onLabel, onUnlabel, onStatus, readFile = notFound, commits = [EARLIER, HEAD], pending,
} = {}) {
  const state = { labels: [...labels], writes: [], policyRefs: [] };
  const named = () => JSON.stringify(state.labels);
  const gh = (_cwd, args) => {
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ number: 5, url: URL_5, headRefOid: HEAD, baseRefName: base, state: 'OPEN', statusCheckRollup: rollup, comments, labels: state.labels.map(name => ({ name })) });
    if (args[0] === 'pr' && args[1] === 'diff') return answer(diff);
    if (isAccountRead(args)) return ACCOUNT;
    if (isStatusRead(args)) return resultStatuses(statuses, URL_5);
    if (isBaseRead(args)) return `${behind}\t${'f'.repeat(40)}\n`;
    const endpoint = args.find(a => String(a).startsWith('repos/')) ?? '';
    const policy = /^repos\/o\/r\/contents\/(\.github\/[\w.-]+)\?ref=(.+)$/.exec(endpoint);
    if (policy && policy[2] !== HEAD) {
      state.policyRefs.push(policy[2]);
      return answer({ '.github/bstack-exposure.txt': exposure, '.github/risk-paths.txt': riskPaths }[policy[1]] ?? notFound);
    }
    const file = /^repos\/o\/r\/contents\/(.+)\?ref=(.+)$/.exec(endpoint);
    if (file) return readFile(decodeURIComponent(file[1]));
    if (endpoint === 'repos/o/r') return args.includes('.default_branch') ? `${answer(defaultBranch)}\n` : 'o/r';
    if (endpoint === 'repos/o/r/issues/5/labels') {
      onLabel?.();
      state.labels.push(args.find(a => a.startsWith('labels[]=')).slice('labels[]='.length));
      state.writes.push(`label ${state.labels.at(-1)}`);
      return named();
    }
    const unlabel = args.includes('DELETE') && /^repos\/o\/r\/issues\/5\/labels\/(.+)$/.exec(endpoint);
    if (unlabel) {
      onUnlabel?.();
      state.labels = state.labels.filter(l => l !== unlabel[1]);
      state.writes.push(`unlabel ${unlabel[1]}`);
      return named();
    }
    if (endpoint === `repos/o/r/statuses/${HEAD}`) {
      onStatus?.();
      state.writes.push(args.filter(a => /^(?:state|context|description)=/.test(a)).join(' '));
      return '{}';
    }
    if (/\/pulls\/5\/commits/.test(endpoint)) return commits.map((c, i) => `${c} ${i ? commits[i - 1] : 'e'.repeat(40)}`).join('\n');
    if (/\/compare\/main\.\.\.[0-9a-f]{40}$/.test(endpoint)) return answer(diff);
    return notFound();
  };
  const host = { platform: 'linux', env: {}, tmpdir: () => '/tmp' };
  const deps = { host, gh, git: () => { throw new Error('no git'); }, mergeLock: FREE_LOCK, readFile: () => null, postComment: () => {}, postStatus: () => {}, pending: pending ?? { list: () => [], remove: () => {} } };
  return { deps, state };
}

export const mergeByShell = ({ deps }) => decide({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5 -R o/r --squash --delete-branch' }, cwd: '/repo' }, deps);
