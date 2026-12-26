// When a result judged on an older head of a PR also holds for its current head: every commit in
// between is a merge of the base branch, and the PR's own diff is the same on both heads.
import { createHash } from 'node:crypto';
import { isMigration, parseDiff } from '../risk-tier.mjs';

export const GITHUB_COMMIT_LIST_LIMIT = 250;
export const PLAIN_BRANCH = /^[\w.-]+(\/[\w.-]+)*$/;

// A second parent that is not a PR commit is on the base branch.
export function mergeInChain(commits, head) {
  const bySha = new Map(commits.map(c => [c.sha, c]));
  const chain = [head];
  for (let c = bySha.get(head); c?.parents.length === 2 && !bySha.has(c.parents[1]) && bySha.has(c.parents[0]); c = bySha.get(c.parents[0])) {
    chain.push(c.parents[0]);
  }
  return chain;
}

// The PR's commits, read from GitHub. Throws when the list cannot be read, or may be cut off (cutOff on
// the error: no retry helps).
export function prCommits(api, repo, number) {
  if (!repo) throw new Error('the repository of the PR is unknown');
  const rows = api(['--paginate', `repos/${repo}/pulls/${number}/commits?per_page=100`, '--jq', '.[] | [.sha] + [.parents[].sha] | join(" ")'])
    .split(/\r?\n/).filter(Boolean).map(line => line.trim().split(/\s+/));
  if (rows.length >= GITHUB_COMMIT_LIST_LIMIT) throw Object.assign(new Error(`the PR has ${rows.length} commits, and GitHub lists at most ${GITHUB_COMMIT_LIST_LIMIT}`), { cutOff: true });
  return rows.map(([sha, ...parents]) => ({ sha, parents }));
}

export const prMergeInChain = (api, repo, number, head) => mergeInChain(prCommits(api, repo, number), head);

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@.*$/s;
const MOVES_WITH_BASE = /^(index |similarity index |dissimilarity index )/;
const BINARY = /^(Binary files |GIT binary patch)/;

function fileBlocks(diff) {
  const blocks = [];
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) blocks.push([]);
    if (line) blocks.at(-1)?.push(line);
  }
  return blocks;
}

function fileShape(lines, isDocs) {
  const [file] = parseDiff(lines.join('\n'));
  const firstHunk = lines.findIndex(l => l.startsWith('@@'));
  const header = firstHunk < 0 ? lines : lines.slice(0, firstHunk);
  const hunks = firstHunk < 0 ? [] : lines.slice(firstHunk);
  const docs = [file.path, file.oldPath].filter(Boolean).every(isDocs);
  const compared = docs
    ? hunks.filter(l => l.startsWith('+') || l.startsWith('-'))
    : [...header.filter(l => !MOVES_WITH_BASE.test(l)), ...hunks.map(l => l.replace(HUNK_HEADER, '@@'))];
  return {
    path: file.path,
    binary: lines.some(l => BINARY.test(l)),
    key: [file.oldPath ?? file.path, file.path, ...compared].join('\n'),
  };
}

const fingerprintOf = files => `sha256:${createHash('sha256').update(files.map(f => f.key).join('\n\0\n')).digest('hex')}`;

// Docs files (isDocs: tier 0 paths) compare by their added and removed lines, other files by every
// line except index lines and hunk headers.
export function sameChange(judgedDiff, headDiff, isDocs) {
  const judged = fileBlocks(judgedDiff).map(lines => fileShape(lines, isDocs));
  const head = fileBlocks(headDiff).map(lines => fileShape(lines, isDocs));
  const judgedKeys = new Map(judged.map(f => [f.path, f.key]));
  const headKeys = new Map(head.map(f => [f.path, f.key]));
  const binary = [...new Set([...judged, ...head].filter(f => f.binary).map(f => f.path))];
  const changed = [...new Set([...judgedKeys.keys(), ...headKeys.keys()])].filter(p => judgedKeys.get(p) !== headKeys.get(p));
  const fingerprints = { judged: fingerprintOf(judged), head: fingerprintOf(head) };
  const same = head.length > 0 && !binary.length && !changed.length && fingerprints.judged === fingerprints.head;
  return { same, binary, changed, fingerprint: fingerprints.head };
}

// GitHub lists at most this many files of a comparison.
export const COMPARED_FILES_LIMIT = 300;
const PACKAGE_FILE = new RegExp(`(^|/)(${[
  'package(-lock)?\\.json', 'npm-shrinkwrap\\.json', 'pnpm-(lock|workspace)\\.yaml', 'yarn\\.lock', 'bun\\.lockb?', 'deno\\.(jsonc?|lock)',
  'Cargo\\.(toml|lock)', 'go\\.(mod|sum|work|work\\.sum)', 'Gemfile(\\.lock)?', '[^/]+\\.gemspec', 'composer\\.(json|lock)',
  'pyproject\\.toml', '(uv|poetry|pdm)\\.lock', 'Pipfile(\\.lock)?', 'setup\\.(py|cfg)', 'requirements[^/]*\\.(txt|in)', 'requirements/[^/]+\\.(txt|in)',
  'pom\\.xml', '(build|settings)\\.gradle(\\.kts)?', 'gradle\\.lockfile', 'libs\\.versions\\.toml', '[^/]+\\.(cs|fs|vb)proj', 'Directory\\.(Build|Packages)\\.props', 'packages\\.lock\\.json',
  'mix\\.(exs|lock)', 'pubspec\\.(yaml|lock)', 'Package\\.(swift|resolved)', 'flake\\.(nix|lock)',
].join('|')})$`);

// Why the base branch has to be merged into a PR that lacks commits of it, or null: `own` and `theirs` are the paths the PR and
// the base branch changed since they parted, a renamed file under both names.
export function whyMergeBase(own, theirs) {
  if (theirs.length >= COMPARED_FILES_LIMIT) return `it changed ${COMPARED_FILES_LIMIT} files or more, and GitHub lists no more than that`;
  const mine = new Set(own);
  const both = theirs.find(p => mine.has(p));
  if (both) return `it changed ${both}, which the PR also changes`;
  const packages = theirs.find(p => PACKAGE_FILE.test(p));
  if (packages) return `it changed ${packages}, a lockfile or manifest`;
  const migration = own.some(isMigration) && theirs.find(isMigration);
  return migration ? `it changed ${migration}, and the PR also has a migration` : null;
}
