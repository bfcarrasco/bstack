// The worktrees of a repo, and whether one has changes of its own.
export const AGENT_TREE = /\/\.claude\/worktrees\/(agent-[^/]+)$/;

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

// The worktree Claude Code makes for an agent lies inside the checkout, and git calls it untracked in a repo that does not ignore
// it (#875). Only a worktree git itself lists is left out; every file is named, so nothing beside it hides in a folder's line.
export function hasChanges(git) {
  const entries = git(['status', '--porcelain', '-z', '--untracked-files=all']).split('\0').filter(Boolean);
  if (!entries.length) return false;
  const top = git(['rev-parse', '--show-toplevel']).trim();
  const agents = new Set(worktreesOf(git).map(tree => tree.path).filter(at => AGENT_TREE.test(at)));
  return entries.some(entry => !(entry.startsWith('?? ') && agents.has(`${top}/${entry.slice(3).replace(/\/$/, '')}`)));
}
