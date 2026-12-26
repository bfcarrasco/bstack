// The repo land.test.mjs works in, in two forms with the same handles: real git with a bare origin, and one held in memory that
// answers the git calls land makes. Only the tests that are about git use the real one, since each call to it starts a process.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];

export function realRepo(dir) {
  const cwd = path.join(dir, 'repo');
  const origin = path.join(dir, 'origin.git');
  fs.mkdirSync(cwd, { recursive: true });
  const git = (args, { input } = {}) => execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf8', input: input ?? '', stdio: ['pipe', 'pipe', 'pipe'] });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', origin]);
  return {
    git, main: cwd,
    commit: (message, files) => {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) { fs.rmSync(path.join(cwd, file)); continue; }
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(cwd, file), text);
      }
      git(['add', '-A']);
      git(['commit', '-q', '-m', message]);
      return git(['rev-parse', 'HEAD']).trim();
    },
    remote: branch => git(['ls-remote', 'origin', `refs/heads/${branch}`]).split('\t')[0] || null,
    push: branch => git(['push', '-q', 'origin', branch]),
    branch: name => git(['checkout', '-q', '-b', name]),
    checkout: name => git(['checkout', '-q', name]),
    detach: ref => git(['checkout', '-q', '--detach', ref]),
    reset: sha => git(['reset', '-q', '--hard', sha]),
    merge: branch => { git(['merge', '-q', '--no-edit', branch]); return git(['rev-parse', 'HEAD']).trim(); },
    squash: head => {
      git(['fetch', '-q', 'origin']);
      const tree = git(['merge-tree', '--write-tree', 'origin/main', head]).trim();
      const sha = git(['commit-tree', tree, '-p', 'origin/main', '-m', 'squash']).trim();
      git(['push', '-q', 'origin', `${sha}:refs/heads/main`]);
      return sha;
    },
    leave: file => fs.writeFileSync(path.join(cwd, file), 'x'),
  };
}

const sha1 = value => createHash('sha1').update(JSON.stringify(value)).digest('hex');
const failed = message => Object.assign(new Error(`Command failed: git\n${message}`), { status: 128 });

export function memoryRepo() {
  const commits = new Map();
  const heads = {};
  const origin = {};
  const tracking = {};
  const at = { branch: 'main', detached: null, left: '', tree: true, shell: '/memory' };
  const add = (parents, tree) => { const sha = sha1([parents, tree, commits.size]); commits.set(sha, { parents, tree }); return sha; };
  const resolve = ref => {
    const parent = /^(.+)\^([12])$/.exec(ref);
    if (parent) return commits.get(resolve(parent[1])).parents[parent[2] - 1];
    const sha = ref === 'HEAD' ? at.detached ?? heads[at.branch] : heads[ref.replace('refs/heads/', '')] ?? (ref.startsWith('origin/') ? tracking[ref.slice(7)] : commits.has(ref) && ref);
    if (!sha) throw failed(`fatal: bad revision '${ref}'`);
    return sha;
  };
  const past = sha => { const seen = new Set(); for (const todo = [sha]; todo.length;) { const next = todo.pop(); if (seen.has(next)) continue; seen.add(next); todo.push(...commits.get(next).parents); } return seen; };
  const mergeBase = (a, b) => { const mine = past(a); return [...commits.keys()].filter(sha => mine.has(sha) && past(b).has(sha)).at(-1); };
  const only = (base, head) => { const known = past(base); return [...commits.keys()].filter(sha => past(head).has(sha) && !known.has(sha)).reverse(); };
  const changed = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(file => a[file] !== b[file]).sort();
  const treeOf = sha => commits.get(sha).tree;
  const treeId = tree => sha1(Object.entries(tree).sort());
  const blob = text => (text === undefined ? '0000000' : sha1(text).slice(0, 7));
  const lines = (text, sign) => (text ?? '').split('\n').slice(0, -1).map(line => `${sign}${line}`);

  function sidesOf(range) {
    const [base, head] = range.split('...').map(resolve);
    const [before, after] = [treeOf(mergeBase(base, head)), treeOf(head)];
    return { before, after, files: changed(before, after) };
  }

  function diff(range) {
    const { before, after, files } = sidesOf(range);
    return files.map(file => {
      const [a, b] = [before[file], after[file]];
      const mode = a === undefined ? ['new file mode 100644'] : b === undefined ? ['deleted file mode 100644'] : [];
      const index = `index ${blob(a)}..${blob(b)}${mode.length ? '' : ' 100644'}`;
      const sides = [a === undefined ? '--- /dev/null' : `--- a/${file}`, b === undefined ? '+++ /dev/null' : `+++ b/${file}`];
      return [`diff --git a/${file} b/${file}`, ...mode, index, ...sides, `@@ -1,${lines(a, '-').length} +1,${lines(b, '+').length} @@`, ...lines(a, '-'), ...lines(b, '+')].join('\n');
    }).join('\n');
  }

  function merged(ours, theirs) {
    const base = treeOf(mergeBase(ours, theirs));
    const [a, b] = [treeOf(ours), treeOf(theirs)];
    const mine = new Set(changed(base, a));
    const taken = changed(base, b);
    return { files: taken.filter(file => mine.has(file) && a[file] !== b[file]), tree: { ...a, ...Object.fromEntries(taken.map(file => [file, b[file]])) } };
  }

  const answers = {
    'symbolic-ref': () => { if (at.detached) throw failed('fatal: ref HEAD is not a symbolic ref'); return at.branch; },
    'rev-parse': (args, dir) => (args.includes('--show-toplevel') ? dir ?? at.shell : args.at(-1).endsWith('^{tree}') ? treeId(treeOf(resolve(args.at(-1).slice(0, -7)))) : resolve(args.at(-1))),
    status: () => at.left,
    'ls-tree': args => Object.keys(treeOf(resolve(args[args.indexOf('--') - 1]))).filter(file => args.slice(args.indexOf('--') + 1).some(p => file === p || file.startsWith(`${p}/`))).join('\n'),
    show: ([spec]) => { const [ref, file] = [spec.slice(0, spec.indexOf(':')), spec.slice(spec.indexOf(':') + 1)]; const text = treeOf(resolve(ref))[file]; if (text === undefined) throw failed(`fatal: path '${file}' does not exist`); return text; },
    diff: args => (args.includes('--diff-filter=U') ? at.conflicts.join('\n') : args.includes('--name-only') ? sidesOf(args.at(-1)).files.join('\0') : diff(args.at(-1))),
    merge: args => {
      if (args[0] === '--abort') { at.conflicts = []; return ''; }
      if (args.includes('--ff-only')) {
        const tip = resolve(args.at(-1));
        if (!past(tip).has(resolve('HEAD'))) throw failed('fatal: Not possible to fast-forward, aborting.');
        if (at.detached) at.detached = tip; else move(tip);
        return '';
      }
      const [ours, theirs] = [resolve('HEAD'), resolve(args.at(-1))];
      const { files, tree } = merged(ours, theirs);
      if (files.length) { at.conflicts = files; throw failed('CONFLICT'); }
      move(add([ours, theirs], tree));
      return '';
    },
    worktree: ([verb]) => {
      if (verb === 'remove') { at.tree = false; return ''; }
      return `worktree /main\nHEAD ${heads.main}\nbranch refs/heads/main\n\n${at.tree ? `worktree /memory\nHEAD ${resolve('HEAD')}\n${at.detached ? 'detached' : `branch refs/heads/${at.branch}`}\n\n` : ''}`;
    },
    switch: args => {
      if (!args.includes('--detach')) throw failed(`fatal: '${args.at(-1)}' is already used by worktree at '/main'`);
      go();
      at.detached = resolve(args.at(-1));
      return '';
    },
    'update-ref': ([, ref, was]) => { const name = ref.replace('refs/heads/', ''); if (heads[name] !== was) throw failed('cannot lock ref'); delete heads[name]; return ''; },
    config: () => '',
    reset: args => { move(args.at(-1)); return ''; },
    'merge-tree': args => { const { files, tree } = merged(...args.slice(-2).map(resolve)); if (files.length) throw Object.assign(failed(''), { status: 1, stdout: `${'0'.repeat(40)}\n${files.join('\n')}\n` }); return treeId(tree); },
    'merge-base': ([, older, newer]) => { if (!past(resolve(newer)).has(resolve(older))) throw Object.assign(failed(''), { status: 1 }); return ''; },
    'ls-remote': ([, ref]) => { const sha = origin[ref.replace('refs/heads/', '')]; return sha ? `${sha}\t${ref}\n` : ''; },
    'rev-list': args => { const list = only(...args.at(-1).split('..').map(resolve)); return args.includes('--count') ? String(list.length) : list.map(sha => [sha, ...commits.get(sha).parents].join(' ')).join('\n'); },
    fetch: args => { const branch = /refs\/heads\/([^:]+):/.exec(args.at(-1))?.[1]; if (!branch) return ''; tracking[branch] = origin[branch]; return ''; },
    push: args => {
      const [from, to] = args.at(-1).split(':');
      const branch = to.replace('refs/heads/', '');
      if (from) { origin[branch] = heads[branch]; return ''; }
      if (args.find(a => a.startsWith('--force-with-lease='))?.split(':').at(-1) !== origin[branch]) throw failed('stale info');
      delete origin[branch];
      return '';
    },
  };
  const move = sha => { heads[at.branch] = sha; return sha; };
  const go = () => { at.detached = null; };
  return {
    git: given => {
      const [command, ...args] = given[0] === '-C' ? given.slice(2) : given;
      if (!answers[command]) throw new Error(`unexpected git ${command}`); return answers[command](args, given[0] === '-C' ? given[1] : undefined); },
    commit: (message, files) => {
      const parent = heads[at.branch];
      const tree = { ...(parent ? treeOf(parent) : {}), ...files };
      for (const [file, text] of Object.entries(tree)) if (text === null) delete tree[file];
      return move(add(parent ? [parent] : [], tree));
    },
    remote: branch => origin[branch] ?? null,
    push: branch => { origin[branch] = heads[branch]; },
    branch: name => { go(); heads[name] = heads[at.branch]; at.branch = name; },
    checkout: name => { go(); at.branch = name; },
    detach: ref => { const sha = resolve(ref); go(); at.detached = sha; },
    workDetached: () => { at.detached = add([at.detached], { ...treeOf(at.detached), 'other.js': 'const o = 1;\n' }); },
    reset: move,
    squash: head => (origin.main = add([origin.main], merged(origin.main, head).tree)),
    hasTree: () => at.tree,
    standIn: dir => { at.shell = dir; },
    merge: branch => move(add([heads[at.branch], heads[branch]], merged(heads[at.branch], heads[branch]).tree)),
    leave: file => { at.left = `?? ${file}\n`; },
  };
}
