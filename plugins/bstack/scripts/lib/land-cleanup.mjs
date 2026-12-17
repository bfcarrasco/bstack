// What land takes away after a merge (#596): the branch on GitHub, the worktree and the local branch, each only while its tip is
// the head that was merged, or one that `holds` says has no work the merge lacks. Each step first looks at what is left, so it
// can run again after a stop anywhere.
import { mergeInChain } from './carry.mjs';
import { firstLine } from './pending.mjs';

const attempt = read => { try { return read(); } catch { return null; } };
const short = sha => sha.slice(0, 7);

export function chainOf(git, base, head) {
  const commits = git(['rev-list', '--parents', `${base}..${head}`]).split(/\r?\n/).filter(Boolean).map(line => line.split(' '));
  return mergeInChain(commits.map(([sha, ...parents]) => ({ sha, parents })), head);
}

// Whether a tip holds nothing the merged head lacks but merges of the base branch as git makes them by itself. A train can
// merge a PR while its own lane is getting a fresh base.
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
    branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1].trim() ?? null,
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

function leaveBranch(tree, baseName, git) {
  if (attempt(() => git(['-C', tree.path, 'switch', '-q', baseName])) === null) git(['-C', tree.path, 'switch', '-q', '--detach', `origin/${baseName}`]);
  attempt(() => git(['-C', tree.path, 'merge', '-q', '--ff-only', `origin/${baseName}`]));
}

// git forgets a worktree also when Windows keeps its folder, because a program still runs in it.
function removeWorktree(tree, main, { git, folder, stopPreview, goTo }) {
  const what = tree.path;
  if (!folder.exists(what)) { git(['-C', main, 'worktree', 'remove', what]); return { what, gone: true }; }
  if (git(['-C', what, 'status', '--porcelain']).trim()) return { what, left: 'it has uncommitted or untracked changes' };
  const running = stopPreview(what);
  if (running) return { what, left: `its preview server could not be stopped: ${running}` };
  goTo(main);
  try { git(['-C', main, 'worktree', 'remove', what]); } catch (e) {
    if (worktreesOf(args => git(['-C', main, ...args])).some(t => t.path === what)) return { what, left: firstLine(e) };
  }
  if (!folder.exists(what)) return { what, removed: true };
  return folder.hasFiles(what) ? { what, left: 'git has removed the worktree, but a program still holds files in the folder: delete the folder once it has ended' } : { what, removed: true, emptyFolder: true };
}

function localBranch({ branch, head, baseName, usedBy, holds }, deps) {
  const { git } = deps;
  const ref = `refs/heads/${branch}`;
  const tip = attempt(() => git(['rev-parse', '--verify', '-q', ref]).trim());
  if (!tip) return [{ what: branch, gone: true }];
  if (tip !== head && !holds?.(tip)) return [{ what: branch, left: `its tip ${short(tip)} is not the merged head ${short(head)}, so it and its worktree stay` }];
  if (usedBy.length) return [{ what: branch, left: `${usedBy.map(n => `#${n}`).join(', ')} is open from the same branch` }];
  const trees = worktreesOf(git);
  const tree = trees.find(t => t.branch === branch);
  const steps = [];
  if (tree?.main) {
    if (git(['-C', tree.path, 'status', '--porcelain']).trim()) return [{ what: branch, left: `${tree.path} has uncommitted or untracked changes` }];
    leaveBranch(tree, baseName, git);
  } else if (tree) {
    steps.push(removeWorktree(tree, trees[0].path, deps));
    if (steps[0].left && worktreesOf(args => git(['-C', trees[0].path, ...args])).some(t => t.branch === branch)) return [...steps, { what: branch, left: 'its worktree is still there' }];
  }
  const inMain = args => git(['-C', trees[0].path, ...args]);
  inMain(['update-ref', '-d', ref, tip]);
  attempt(() => inMain(['config', '--remove-section', `branch.${branch}`]));
  return [...steps, { what: branch, removed: true }];
}

// One step that fails does not keep the next from running. Returns { removed, gone, left: [{ what, why }], emptyFolder? }.
export function cleanUp(merged, deps) {
  const steps = [[`origin/${merged.branch}`, remoteBranch], [merged.branch, localBranch]].flatMap(([what, step]) => {
    try { return step(merged, deps); } catch (e) { return [{ what, left: firstLine(e) }]; }
  });
  const named = kind => steps.filter(s => s[kind]).map(s => s.what);
  const [emptyFolder] = named('emptyFolder');
  return { removed: named('removed'), gone: named('gone'), left: steps.filter(s => s.left).map(s => ({ what: s.what, why: s.left })), ...(emptyFolder ? { emptyFolder } : {}) };
}
