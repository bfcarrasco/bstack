// What land takes away after a merge (#596): the branch on GitHub, the worktree and the local branch, each only while its tip is
// the head that was merged, or one that `holds` says has no work the merge lacks; and the worktrees its judges left (#871). Each
// step first looks at what is left, so it can run again after a stop anywhere.
import { mergeInChain } from './carry.mjs';
import { firstLine } from './pending.mjs';

const attempt = read => { try { return read(); } catch { return null; } };
const short = sha => sha.slice(0, 7);

export function chainOf(git, base, head) {
  const commits = git(['rev-list', '--parents', `${base}..${head}`]).split(/\r?\n/).filter(Boolean).map(line => line.split(' '));
  return mergeInChain(commits.map(([sha, ...parents]) => ({ sha, parents })), head);
}

// Whether a tip holds nothing the merged head lacks but merges of the base branch as git makes them by itself. Another
// session can merge a PR while its own lane merges the base branch in.
export function addsOnlyBase(git, base, merged, tip) {
  const asGitMerges = sha => git(['merge-tree', '--write-tree', '--no-messages', `${sha}^1`, `${sha}^2`]).trim() === git(['rev-parse', `${sha}^{tree}`]).trim();
  try {
    const chain = chainOf(git, base, tip);
    return chain.includes(merged) && chain.slice(0, chain.indexOf(merged)).every(asGitMerges);
  } catch { return false; }
}

// The main checkout comes first.
export function worktreesOf(git) {
  return git(['worktree', 'list', '--porcelain']).split(/\r?\n\r?\n/).filter(block => block.trim()).map((block, i) => ({
    path: /^worktree (.+)$/m.exec(block)[1].trim(),
    head: /^HEAD (.+)$/m.exec(block)?.[1].trim() ?? null,
    branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1].trim() ?? null,
    locked: /^locked\b ?(.*)$/m.exec(block)?.[1].trim() ?? null,
    main: i === 0,
  }));
}

function remoteBranch({ branch, head, usedBy, holds }, { git }) {
  const what = `origin/${branch}`;
  const [tip] = git(['ls-remote', 'origin', `refs/heads/${branch}`]).trim().split(/\s+/);
  if (!tip) return [{ what, gone: true }];
  if (tip !== head && !holds?.(tip)) return [{ what, left: `its tip ${short(tip)} is not the merged head ${short(head)}` }];
  if (usedBy.length) return [{ what, left: `${usedBy.map(n => `#${n}`).join(', ')} is open from the same branch` }];
  git(['push', '-q', `--force-with-lease=refs/heads/${branch}:${tip}`, 'origin', `:refs/heads/${branch}`]);
  return [{ what, removed: true }];
}

const dirty = (tree, git) => git(['-C', tree.path, 'status', '--porcelain']).trim() !== '';

function leaveBranch(tree, baseName, git) {
  if (!tree.main || attempt(() => git(['-C', tree.path, 'switch', '-q', baseName])) === null) git(['-C', tree.path, 'switch', '-q', '--detach', `origin/${baseName}`]);
  attempt(() => git(['-C', tree.path, 'merge', '-q', '--ff-only', `origin/${baseName}`]));
}

// git forgets a worktree also when Windows keeps its folder, because a program still runs in it.
function removeWorktree(tree, main, { git, folder, stopPreview, leftovers }) {
  const what = tree.path;
  if (!folder.exists(what)) { git(['-C', main, 'worktree', 'remove', what]); return { what, gone: true }; }
  if (dirty(tree, git)) return { what, left: 'it has uncommitted or untracked changes' };
  const running = stopPreview(what);
  if (running) return { what, left: `its preview server could not be stopped: ${running}` };
  try { git(['-C', main, 'worktree', 'remove', what]); } catch (e) {
    if (worktreesOf(args => git(['-C', main, ...args])).some(t => t.path === what)) return { what, left: firstLine(e) };
  }
  if (!folder.exists(what)) return { what, removed: true };
  if (folder.hasFiles(what)) return { what, left: 'git has removed the worktree, but a program still holds files in the folder: delete the folder once it has ended' };
  leftovers.add(what);
  return { what, removed: true, emptyFolder: true };
}

// The shell keeps the worktree it stands in (#639, #662): its next branch starts there, and a removed folder fails every
// later command of that shell. It waits detached, so the main checkout can still switch to the base branch.
function freeWorktree(tree, main, { baseName, here }, deps) {
  const what = tree.path;
  if (!tree.main && what !== here) return removeWorktree(tree, main, deps);
  if (dirty(tree, deps.git)) return { what, left: 'it has uncommitted or untracked changes' };
  leaveBranch(tree, baseName, deps.git);
  if (tree.main) return {};
  deps.leftovers.add(what);
  return { what, kept: `the shell stands in it, so it waits on origin/${baseName} for the next branch (git switch -c <branch>). Once the session is done with it, run the command`, command: `git -C "${main}" worktree remove "${what}"` };
}

function localBranch(merged, deps) {
  const { branch, head, usedBy, holds } = merged;
  const { git } = deps;
  const ref = `refs/heads/${branch}`;
  const tip = attempt(() => git(['rev-parse', '--verify', '-q', ref]).trim());
  if (!tip) return [{ what: branch, gone: true }];
  if (tip !== head && !holds?.(tip)) return [{ what: branch, left: `its tip ${short(tip)} is not the merged head ${short(head)}, so it and its worktree stay` }];
  if (usedBy.length) return [{ what: branch, left: `${usedBy.map(n => `#${n}`).join(', ')} is open from the same branch` }];
  const trees = worktreesOf(git);
  const main = trees[0].path;
  const steps = trees.filter(t => t.branch === branch).map(tree => freeWorktree(tree, main, merged, deps)).filter(step => step.what);
  const inMain = args => git(['-C', main, ...args]);
  if (worktreesOf(inMain).some(t => t.branch === branch)) return [...steps, { what: branch, left: 'a worktree is still on it' }];
  inMain(['update-ref', '-d', ref, tip]);
  attempt(() => inMain(['config', '--remove-section', `branch.${branch}`]));
  return [...steps, { what: branch, removed: true }];
}

const AGENT_TREE = /\/\.claude\/worktrees\/(agent-[^/]+)$/;

// Whether a commit is the judged head, or on another branch or tag than the agent's own.
const isKept = (git, commit, judged, own) => git(['rev-list', '-1', commit, '--not', judged, `--exclude=${own}`, '--branches', '--tags', '--remotes']).trim() === '';

// Claude Code keeps the worktree and branch it made for a judge, as the judge ends on the PR's commits. A locked one is still in use.
function judgeTree(tree, main, judged, deps) {
  const what = tree.path;
  const git = args => deps.git(['-C', main, ...args]);
  if (tree.locked !== null) return [{ what, left: `it is locked, so its judge may still run${tree.locked ? `: ${tree.locked}` : ''}` }];
  const branch = `worktree-${AGENT_TREE.exec(what)[1]}`;
  const ref = `refs/heads/${branch}`;
  const tip = attempt(() => git(['rev-parse', '--verify', '-q', ref]).trim());
  if (![tree.head, tip].filter(Boolean).every(commit => isKept(git, commit, judged, branch))) return [{ what, left: 'it has a commit that is on no other branch' }];
  const removed = removeWorktree(tree, main, deps);
  if (removed.left || !tip) return [removed];
  git(['update-ref', '-d', ref, tip]);
  return [removed, { what: branch, removed: true }];
}

function judgeTrees({ url, here }, deps) {
  const trees = worktreesOf(deps.git);
  return trees.filter(t => AGENT_TREE.test(t.path) && t.path !== here).flatMap(tree => {
    const packet = attempt(() => deps.judgedIn(tree.path));
    if (packet?.url !== url) return [];
    try { return judgeTree(tree, trees[0].path, packet.head, deps); } catch (e) { return [{ what: tree.path, left: firstLine(e) }]; }
  });
}

// One step that fails does not keep the next from running. Returns { removed, gone, left: [{ what, why }], kept?: [{ what, why,
// command }], emptyFolder? }.
export function cleanUp(merged, deps) {
  const steps = [[`origin/${merged.branch}`, remoteBranch], [merged.branch, localBranch], ['the judges\' worktrees', judgeTrees]].flatMap(([what, step]) => {
    try { return step(merged, deps); } catch (e) { return [{ what, left: firstLine(e) }]; }
  });
  const named = kind => steps.filter(s => s[kind]).map(s => s.what);
  const [emptyFolder] = named('emptyFolder');
  const kept = steps.filter(s => s.kept).map(s => ({ what: s.what, why: s.kept, command: s.command }));
  return { removed: named('removed'), gone: named('gone'), left: steps.filter(s => s.left).map(s => ({ what: s.what, why: s.left })), ...(kept.length ? { kept } : {}), ...(emptyFolder ? { emptyFolder } : {}) };
}
