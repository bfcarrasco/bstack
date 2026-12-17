// A bare git repo as the origin, with pull refs as GitHub keeps them, and the gh answers a merge train asks
// for: each PR has green checks and a judge PASS on its head unless told otherwise.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, isAccountRead, isStatusRead, resultStatuses } from './github-statuses.mjs';
import { GREEN } from './fast-lane-github.mjs';

export const REPO = 'o/r';
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
export const gitIn = cwd => (args, { input, env } = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', input: input ?? '', stdio: ['pipe', 'pipe', 'pipe'], env: { ...ENV, ...env } });
const urlOf = number => `https://github.com/${REPO}/pull/${number}`;
const notFound = () => { throw new Error('gh: Not Found (HTTP 404)'); };
const field = (args, name) => args.find(a => String(a).startsWith(`${name}=`))?.slice(name.length + 1);

const CHECK = `import fs from 'node:fs';
const files = fs.readdirSync('.');
fs.appendFileSync(process.env.TRAIN_RUNS, files.filter(f => f.endsWith('.txt')).join(' ') + '\\n');
if (files.includes('broken.txt')) { console.log('lots of output'); console.error('Error: broken.txt is here'); process.exit(3); }
`;

const BASE_FILES = { 'base.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n', 'check.mjs': CHECK, '.github/bstack-checks-fast.txt': 'node check.mjs\n', '.github/bstack-checks.txt': 'exit 9\n' };
const removed = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function writerIn(author) {
  const git = gitIn(author);
  return list => {
    for (const [name, text] of Object.entries(list)) {
      const file = path.join(author, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (text === null) fs.rmSync(file); else fs.writeFileSync(file, text);
    }
    git(['add', '-A']);
    git(['commit', '-q', '--allow-empty', '-m', 'change']);
    return git(['rev-parse', 'HEAD']).trim();
  };
}

// The repo every world starts as, built once per test file: on Windows each git call is slow.
let template;
function startingRepo() {
  if (template) return template;
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-train-template-'));
  process.on('exit', () => removed(template));
  gitIn(template)(['init', '-q', '--bare', '-b', 'main', 'origin.git']);
  gitIn(template)(['init', '-q', '-b', 'main', 'author']);
  const author = path.join(template, 'author');
  writerIn(author)(BASE_FILES);
  gitIn(author)(['remote', 'add', 'origin', '../origin.git']);
  gitIn(author)(['push', '-q', 'origin', 'main']);
  return template;
}

export function world(t, { files } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bstack-train-test-'));
  t.after(() => removed(dir));
  fs.cpSync(startingRepo(), dir, { recursive: true });
  const origin = path.join(dir, 'origin.git');
  const author = path.join(dir, 'author');
  const git = gitIn(author);
  const write = writerIn(author);
  if (files) {
    write(files);
    git(['push', '-q', 'origin', 'main']);
  }

  const state = { prs: new Map(), statuses: [], runs: path.join(dir, 'runs.txt') };
  let handed = 0;
  const w = {
    dir, origin, state, git: gitIn(author), at: gitIn(origin),
    ran: () => (fs.existsSync(state.runs) ? fs.readFileSync(state.runs, 'utf8').trim().split('\n') : []),
    open(number, change, { marked = true, rollup = [GREEN], verdict = 'PASS', ...rest } = {}) {
      git(['checkout', '-q', '-B', `pr-${number}`, 'main']);
      const head = write(change);
      git(['push', '-q', '-f', 'origin', `HEAD:refs/pull/${number}/head`]);
      const comments = verdict ? [{ body: commentBody('judge', { result: verdict, tier: 1, ...(verdict === 'FAIL' ? { blocking: 1 } : {}) }, head, 'report'), createdAt: '2026-12-16T10:00:00Z', author: { login: ACCOUNT } }] : [];
      state.prs.set(number, { number, url: urlOf(number), title: `feat: change ${number}`, baseRefName: 'main', state: 'OPEN', isDraft: false, rollup, comments, marks: [], labels: [], ...rest });
      if (marked) w.mark(number);
      return head;
    },
    push(number, change) {
      git(['checkout', '-q', `pr-${number}`]);
      const head = write(change);
      git(['push', '-q', 'origin', `HEAD:refs/pull/${number}/head`]);
      return head;
    },
    mark(number) {
      const pr = state.prs.get(number);
      pr.labels = ['merge-train'];
      pr.marks.push({ createdAt: new Date(Date.UTC(2026, 11, 17, 0, handed++)).toISOString(), label: { name: 'merge-train' } });
    },
    headOf: number => w.at(['rev-parse', `refs/pull/${number}/head`]).trim(),
    tree: rev => w.at(['rev-parse', `${rev}^{tree}`]).trim(),
    refs: () => w.at(['for-each-ref', '--format=%(refname)', 'refs/bstack']).split('\n').filter(Boolean),
    recordOf: status => JSON.parse(w.at(['show', '-s', '--format=%B', status.target_url.split('/').at(-1)])),
    clone(name) {
      const to = path.join(dir, name);
      gitIn(dir)(['clone', '-q', origin, to]);
      return gitIn(to);
    },
  };

  w.gh = args => {
    const endpoint = args.find(a => String(a).startsWith('repos/')) ?? '';
    if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: REPO, defaultBranchRef: { name: 'main' } });
    if (isAccountRead(args)) return ACCOUNT;
    if (endpoint === `repos/${REPO}`) return REPO;
    if (args[0] === 'pr') {
      const number = Number(args[2].split('/').at(-1));
      const pr = state.prs.get(number);
      if (args[1] === 'diff') return w.at(['diff', `main...refs/pull/${number}/head`]);
      return JSON.stringify({ ...pr, headRefOid: w.headOf(number), statusCheckRollup: pr.rollup, labels: pr.labels.map(name => ({ name })) });
    }
    if (isStatusRead(args) && field(args, 'number')) {
      const pr = state.prs.get(Number(field(args, 'number')));
      return resultStatuses(pr.comments, pr.url);
    }
    if (isStatusRead(args)) {
      return [...state.prs.values()].filter(p => p.state === 'OPEN' && p.baseRefName === field(args, 'base') && p.labels.includes(field(args, 'label')))
        .map(p => JSON.stringify({ number: p.number, headRefOid: w.headOf(p.number), timelineItems: { nodes: p.marks } })).join('\n');
    }
    const labels = /\/issues\/(\d+)\/labels/.exec(endpoint);
    if (labels) {
      if (args.includes('DELETE')) state.prs.get(Number(labels[1])).labels = [];
      else w.mark(Number(labels[1]));
      return '[]';
    }
    const status = /\/statuses\/([0-9a-f]{40})$/.exec(endpoint);
    if (status) {
      state.onStatus?.(status[1]);
      state.statuses.push({ sha: status[1], ...Object.fromEntries(['state', 'context', 'description', 'target_url'].map(k => [k, field(args, k)])) });
      return '{}';
    }
    const commits = /\/pulls\/(\d+)\/commits/.exec(endpoint);
    if (commits) return w.at(['rev-list', '--parents', '--reverse', `main..refs/pull/${commits[1]}/head`]);
    const compare = /\/compare\/(.+)\.\.\.([0-9a-f]{40})$/.exec(endpoint);
    if (compare) return w.at(['diff', `${compare[1]}...${compare[2]}`]);
    return notFound();
  };
  w.deps = (git, over = {}) => ({
    gh: w.gh, git, env: { ...ENV, TRAIN_RUNS: state.runs }, now: () => Date.now(), machine: 'machine-a', worktrees: path.join(dir, 'trains'), log: () => {}, ...over,
  });
  return w;
}
