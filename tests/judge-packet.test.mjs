// #598: the judge's first command prints all it needs about the PR in one answer, with the head checked out.
import { tempFolder } from './temp.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_PACKET_CHARS, main, realDeps } from '../plugins/bstack/scripts/judge-packet.mjs';
import { commentBody } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, commentRead, isAccountRead, isStatusRead, resultStatuses } from './github-statuses.mjs';

const PR5 = 'https://github.com/o/r/pull/5';
const CREDENTIALS = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const repo = fs.realpathSync(tempFolder('bstack-packet-test-'));
after(() => fs.rmSync(repo, { recursive: true, force: true }));
const gitIn = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const git = (...args) => gitIn(repo, ...args);
const commit = files => {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), content);
  }
  git('add', '-A');
  git(...CREDENTIALS, 'commit', '-q', '-m', 'x');
  return git('rev-parse', 'HEAD');
};
git('init', '-q', '-b', 'main');
git('config', 'core.autocrlf', 'false');
const BASE = commit({ 'app.py': 'x = 1\n', 'tests/test_app.py': 'def test_a():\n    assert 1\n' });
const FIRST = commit({ 'app.py': 'x = 2\n' });
const HEAD = commit({ 'app.py': 'x = 3\n', 'logo.png': Buffer.from([0, 1, 2, 0]), 'tests/test_app.py': 'import pytest\n@pytest.mark.skip\ndef test_a():\n    assert 1\n' });
const HUGE = commit({ 'app.py': `${'y = 1\n'.repeat(MAX_PACKET_CHARS / 5)}` });
const own = fs.realpathSync(tempFolder('bstack-judge-tree-'));
git('worktree', 'add', '-q', '--detach', own, BASE);

const issueUrl = (number, where = 'o/r') => `https://github.com/${where}/issues/${number}`;
const issue = (number, where, comments = []) => ({ number, url: issueUrl(number, where), title: `Issue ${number}`, state: 'OPEN', body: `- [ ] criterion of ${where ?? 'o/r'}#${number}`, comments });
const FINDING = { id: 'F1', title: 'Empty cart crashes', reproduction: 'node cart.mjs', base: 'pass', head: 'fail', blocks: 'regression' };
const judgedWith = (findings, sha, at, id) => ({
  id, createdAt: at,
  body: commentBody({ tier: 1, result: 'FAIL', blocking: 1 }, sha, `Broken.\n\n\`\`\`json bstack-findings\n${JSON.stringify(findings)}\n\`\`\``),
});

// GitHub for PR 5 of o/r, whose head moves to `to` right before the call that starts with `movesAt`.
function github({ head = HEAD, to, movesAt, closes = [], issues = closes, body = 'Closes nothing', rollup = [], comments = [], fails = () => null } = {}) {
  let current = head;
  return (cwd, args) => {
    const line = args.join(' ');
    if (movesAt && line.startsWith(movesAt)) current = to;
    const failure = fails(line);
    if (failure) throw new Error(`Command failed: gh ${line}\n${failure}`);
    const diff = () => `${git('diff', '--src-prefix=a/', '--dst-prefix=b/', `${BASE}...${current}`)}\n`;
    if (line.startsWith('pr view')) {
      return JSON.stringify({ number: 5, url: PR5, title: 'feat: x', state: 'OPEN', headRefName: 'feat/x', headRefOid: current, baseRefName: 'main', baseRefOid: BASE, body, changedFiles: 3, closingIssuesReferences: closes.map(({ number, url }) => ({ number, url })), statusCheckRollup: rollup });
    }
    const at = /repos\/o\/r\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(line);
    if (at) return `${git('diff', '--src-prefix=a/', '--dst-prefix=b/', `${BASE}...${at[1]}`)}\n`;
    if (line === 'pr checkout 5 -R o/r --detach') { gitIn(cwd, 'checkout', '-q', '--detach', current); return ''; }
    if (line === `pr diff ${PR5}`) return diff();
    if (line.includes('repos/o/r/pulls/5/files')) {
      return git('diff', '--numstat', `${BASE}...${current}`).split('\n').map(l => l.split('\t')).map(([a, d, p]) => JSON.stringify({ path: p, from: null, status: 'modified', additions: Number(a) || 0, deletions: Number(d) || 0 })).join('\n');
    }
    if (line.startsWith('issue view')) {
      const found = issues.find(i => i.url === args[2]);
      if (!found) throw new Error(`Command failed: gh ${line}\nGraphQL: Could not resolve to a Repository with the name 'p/q'. (repository)`);
      return JSON.stringify(found);
    }
    if (isStatusRead(args)) return resultStatuses(comments, PR5, args);
    if (isAccountRead(args)) return ACCOUNT;
    const comment = comments.find(c => line.includes(`issues/comments/${c.id} `));
    if (comment) return commentRead(comment);
    throw new Error(`unexpected gh ${line}`);
  };
}

function judge(options, args = ['5', '-R', 'o/r'], cwd = own) {
  const out = [];
  const err = [];
  const code = main(args, { gh: github(options), git: realDeps.git }, { cwd, log: t => out.push(t), error: t => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const section = (out, title) => out.split(/^===== /m).find(s => s.startsWith(title))?.split('\n').slice(1).join('\n').trim();

test('one command checks out the head detached and prints the PR, files, diff, checks and weakened checks', () => {
  gitIn(own, 'checkout', '-q', '-B', 'worktree-agent-1', BASE);
  const rollup = [{ __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'StatusContext', context: 'bstack/checks', state: 'SUCCESS' }, { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: '' }];
  const { code, out, err } = judge({ rollup, body: 'The ask.' });
  assert.equal(code, 0, err);
  assert.equal(gitIn(own, 'rev-parse', 'HEAD'), HEAD);
  assert.equal(gitIn(own, 'branch', '--show-current'), '', 'detached');
  const pr = section(out, 'PR 5: feat: x');
  for (const part of [PR5, `head ${HEAD}`, `base ${BASE} (main)`]) assert.ok(pr.includes(part), part);
  assert.equal(section(out, 'PR body'), 'The ask.');
  assert.match(section(out, 'Closes'), /^no issue: the Request/);
  assert.match(section(out, 'Checks on the head'), /^failed: tests\ntests: FAILURE\nbstack\/checks: SUCCESS\nlint: IN_PROGRESS$/);
  assert.match(section(out, 'Weakened checks'), /^test skipped: tests\/test_app\.py$/);
  assert.match(section(out, 'Findings of earlier rounds'), /^none/);
  assert.match(section(out, 'Changed files (3)'), /app\.py \(\+1 -1\)\nmodified logo\.png \(binary, 4 bytes\)/);
  assert.match(section(out, 'Diff'), /\+x = 3[\s\S]*Binary files \/dev\/null and b\/logo\.png differ/);
});

test('every closed issue is printed with its body and comments, also from another repo; one that cannot be read is named', () => {
  const other = issue(8, 'p/q');
  const closes = [issue(1, 'o/r', [{ author: { login: 'ann' }, createdAt: '2026-01-01T00:00:00Z', body: 'Decided: no header.' }]), issue(2), other];
  const { out } = judge({ closes });
  assert.match(section(out, `Closes ${issueUrl(1)} (OPEN)`), /criterion of o\/r#1/);
  assert.match(section(out, `Comments on ${issueUrl(1)}`), /ann, 2026[^\n]*\nDecided: no header\./);
  assert.match(section(out, `Closes ${issueUrl(2)}`), /criterion of o\/r#2/);
  assert.match(section(out, `Closes ${issueUrl(8, 'p/q')}`), /criterion of p\/q#8/);
  const hidden = judge({ closes, issues: closes.slice(0, 2) });
  assert.equal(hidden.code, 0);
  assert.match(section(hidden.out, `Closes ${issueUrl(8, 'p/q')}`), /^could not be read: GraphQL: Could not resolve/);
});

test('#961: every issue the PR text names as Part of is printed too, once, and not one named in a code fence', () => {
  const issues = [issue(1), issue(3), issue(8, 'p/q')];
  const body = `Part of #3\nPart of: p/q#8, part of ${issueUrl(3)} and Part of #1\n\n\`\`\`\nPart of #7\n\`\`\`\nCloses #1`;
  const { code, out, err } = judge({ closes: issues.slice(0, 1), issues, body });
  assert.equal(code, 0, err);
  assert.match(section(out, `Closes ${issueUrl(1)} (OPEN)`), /criterion of o\/r#1/);
  assert.match(section(out, `Part of ${issueUrl(3)} (OPEN): Issue 3`), /criterion of o\/r#3/);
  assert.match(section(out, `Part of ${issueUrl(8, 'p/q')} (OPEN)`), /criterion of p\/q#8/);
  assert.deepEqual(out.match(/^===== (?:Closes|Part of) \S+/gm), [`===== Closes ${issueUrl(1)}`, `===== Part of ${issueUrl(3)}`, `===== Part of ${issueUrl(8, 'p/q')}`]);
  assert.doesNotMatch(out, /no issue: the Request/);
  const hidden = judge({ issues: [], body: 'Part of #3' });
  assert.equal(hidden.code, 0);
  assert.match(section(hidden.out, `Part of ${issueUrl(3)}`), /^could not be read/);
});

test('#961: an issue named after Part of is printed however it is written, and the prose "part of" names none', () => {
  const issues = [issue(3), issue(4)];
  const printed = body => judge({ issues, body }).out.match(/^===== Part of \S+/gm)?.map(l => l.split('/').at(-1)) ?? [];
  assert.deepEqual(printed('Part of #3 and #4'), ['3', '4']);
  assert.deepEqual(printed('Part of spec #3'), ['3']);
  assert.deepEqual(printed(`Part of [#3](${issueUrl(3)})`), ['3']);
  assert.deepEqual(printed('Part of `#3`.\nThis is part of the work.\n#4 is another matter.'), []);
});

test('#961: beside a Part of issue the Request in the PR body still counts', () => {
  const { out } = judge({ issues: [{ ...issue(3), body: 'no criteria' }], body: '## Request\nThe ask.\n\nPart of #3' });
  assert.equal(section(out, 'Closes'), 'no issue: the Request in the PR body is the contract, with what it claims of each issue it is part of');
  assert.equal(section(out, `Part of ${issueUrl(3)} (OPEN)`), 'no criteria');
});

test('#961: a criterion edited on the ticket after the PR was opened is the one the packet prints', () => {
  const ticket = issue(1);
  const body = `${issueUrl(1)}\n\nCloses #1`;
  assert.match(section(judge({ closes: [ticket], body }).out, `Closes ${issueUrl(1)}`), /^- \[ \] criterion of o\/r#1$/);
  const edited = { ...ticket, body: '- [ ] the list shows 20 orders' };
  const { out } = judge({ closes: [edited], body });
  assert.equal(section(out, `Closes ${issueUrl(1)}`), '- [ ] the list shows 20 orders');
  assert.doesNotMatch(out, /criterion of o\/r#1/);
});

test('a head that moves while the packet is read prints no packet; one that moved since the last packet is named', () => {
  for (const movesAt of ['pr checkout', 'pr diff', 'api graphql']) {
    const moved = judge({ head: FIRST, to: HEAD, movesAt });
    assert.equal(moved.code, 1);
    assert.equal(moved.out, '');
    assert.ok(moved.err.includes(`the head moved from ${FIRST} to ${HEAD}`), moved.err);
  }
  assert.equal(judge({ head: FIRST }).code, 0);
  const next = judge({ head: HEAD });
  assert.ok(next.out.includes(`The head moved since the last packet here, which was for ${FIRST}`));
  assert.doesNotMatch(next.out, /x = 2/);
  assert.doesNotMatch(judge({ head: HEAD }).out, /head moved/);
});

test('GitHub not answering, at any call, prints no packet and says so', () => {
  const closes = [issue(1)];
  const comments = [judgedWith([FINDING], FIRST, '2026-01-01T00:00:00Z', 71)];
  for (const call of ['pr view', 'pr checkout', 'pr diff', 'api --paginate repos', 'issue view', 'api graphql', 'api user', 'api repos/o/r/issues/comments/']) {
    const { code, out, err } = judge({ closes, comments, fails: line => line.startsWith(call) && 'dial tcp: connection refused' });
    assert.deepEqual([code, out], [1, ''], call);
    assert.match(err, /GitHub did not answer \(dial tcp: connection refused\): run the same command again/, call);
  }
});

const DUPLICATE = { ...FINDING, id: 'F2', title: 'Duplicate orders', reproduction: 'node orders.mjs' };

test('#901: the packet names every open finding to run again, what the PR changed since the last judged head, and the next free number', () => {
  const comments = [judgedWith([FINDING], BASE, '2026-01-01T00:00:00Z', 71), judgedWith([{ ...FINDING, head: 'pass', blocks: 'no' }, DUPLICATE], FIRST, '2026-01-02T00:00:00Z', 72)];
  const [lead, changed, ...findings] = section(judge({ comments }).out, 'Findings of earlier rounds').split('\n');
  assert.equal(lead, `last judged head ${FIRST}; run every finding with "open":true again and report it under its id; number new findings from F3`);
  assert.equal(changed, `changed in the PR since then: app.py, logo.png, tests/test_app.py (git diff ${FIRST} ${HEAD} -- <file>)`);
  assert.deepEqual(findings.map(l => JSON.parse(l)).map(f => [f.id, f.open, f.reproduction]), [['F1', false, 'node cart.mjs'], ['F2', true, 'node orders.mjs']]);
});

test('#901: a second judge on the same version gets the findings of the first', () => {
  const [lead, changed, finding] = section(judge({ comments: [judgedWith([FINDING], HEAD, '2026-01-01T00:00:00Z', 73)] }).out, 'Findings of earlier rounds').split('\n');
  assert.match(lead, new RegExp(`^last judged head ${HEAD}; .*number new findings from F2$`));
  assert.equal(changed, 'changed in the PR since then: nothing, it is the same head');
  assert.deepEqual([JSON.parse(finding).id, JSON.parse(finding).open], ['F1', true]);
});

test('what does not fit in one answer goes to a file the packet names: the diff first, then the longest text', () => {
  const closes = [{ ...issue(1), body: 'b'.repeat(MAX_PACKET_CHARS) }];
  const { out, code } = judge({ head: HUGE, closes });
  assert.equal(code, 0);
  assert.ok(out.length <= MAX_PACKET_CHARS, String(out.length));
  const fileOf = title => fs.readFileSync(/read the file: (.+)$/.exec(section(out, title))[1], 'utf8');
  assert.match(fileOf('Diff'), /^diff --git a\/app\.py/);
  assert.equal(fileOf(`Closes ${issueUrl(1)}`), closes[0].body);
  assert.equal(section(out, 'PR body'), 'Closes nothing');
  assert.equal(gitIn(own, 'status', '--porcelain'), '', 'the files lie outside the working tree');
});

test('a diff GitHub finds too large is read from the checkout', () => {
  const { code, out } = judge({ fails: line => line.startsWith('pr diff') && 'could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000)' });
  assert.equal(code, 0);
  assert.match(section(out, 'Diff'), /\+x = 3/);
});

test('a checkout git refuses prints no packet and the line that says why', () => {
  const { code, out, err } = judge({ fails: line => line.startsWith('pr checkout') && 'From https://github.com/o/r\n * branch refs/pull/5/head -> FETCH_HEAD\nerror: Your local changes to the following files would be overwritten by checkout:\n\tapp.py' });
  assert.deepEqual([code, out], [1, '']);
  assert.match(err, /: error: Your local changes to the following files would be overwritten/);
});

test('the packet checks out nothing in the main worktree or the builder\'s, and a reproduction on base in its own leaves the builder as it was (#587)', () => {
  const builder = fs.realpathSync(tempFolder('bstack-builder-tree-'));
  git('worktree', 'add', '-q', '-b', 'feat/x', builder, HEAD);
  const state = tree => [['rev-parse', 'HEAD'], ['branch', '--show-current'], ['status', '--porcelain']].map(args => gitIn(tree, ...args));
  const [builderBefore, mainBefore] = [state(builder), state(repo)];
  const ownTree = `judge in a worktree of your own (git worktree add --detach <dir> ${FIRST}) and run this command there`;
  for (const [cwd, why] of [[builder, `this worktree has feat/x, the PR's branch, checked out, so it is its builder's: ${ownTree}`], [repo, `this is the repository's main worktree, which no judge created: ${ownTree}`]]) {
    const refused = judge({ head: FIRST }, undefined, cwd);
    assert.deepEqual([refused.code, refused.out], [1, '']);
    assert.ok(refused.err.endsWith(why), refused.err);
  }
  assert.deepEqual([state(builder), state(repo)], [builderBefore, mainBefore]);

  assert.equal(judge({ head: HEAD }).code, 0);
  gitIn(own, 'checkout', BASE, '--', 'app.py');
  assert.equal(fs.readFileSync(path.join(own, 'app.py'), 'utf8'), 'x = 1\n');
  assert.deepEqual(state(builder), builderBefore);
  assert.equal(fs.readFileSync(path.join(builder, 'app.py'), 'utf8'), 'x = 3\n');
  gitIn(own, 'checkout', 'HEAD', '--', 'app.py');
  git('worktree', 'remove', '--force', builder);
  git('branch', '-D', 'feat/x');
});

test('a call without a PR number and a repo is refused', () => {
  for (const args of [[], ['5'], ['5', '-R', 'r'], ['x', '-R', 'o/r']]) assert.deepEqual([judge({}, args).code, judge({}, args).out], [2, '']);
});

test('#881: the packet asks whether a policy change loosens a check, and asks nothing on another PR', () => {
  git('checkout', '-q', '-b', 'policy', BASE);
  const head = commit({ '.github/risk-paths.txt': 'app.py\n' });
  git('checkout', '-q', 'main');
  assert.match(judge({ head }).out, /===== Does it loosen a check\?\n.*"loosens"/);
  assert.doesNotMatch(judge({}).out, /loosen/);
});
