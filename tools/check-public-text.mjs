#!/usr/bin/env node
// Scans the titles, bodies and comments of every issue and pull request in a GitHub repo for
// private names. The names live outside the repo; a hit prints where it is and the index of the
// pattern, never the text or the pattern, because this repo's CI logs are public.
//   node tools/check-public-text.mjs [--repo owner/name] [--names file] [--require-list]
// Names: --names file, else $BSTACK_PRIVATE_NAMES, else ~/.config/bstack/private-names.txt;
// one case-insensitive regex per line. Exit 0 clean or no list, 1 on hits, 2 on a bad list;
// with --require-list no list, or one with no pattern, is also 2.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_NAMES_FILE = path.join(os.homedir(), '.config', 'bstack', 'private-names.txt');

export function namesSource({ namesFile, env = process.env, defaultFile = DEFAULT_NAMES_FILE }) {
  if (namesFile) return { origin: namesFile, text: fs.readFileSync(namesFile, 'utf8') };
  if (env.BSTACK_PRIVATE_NAMES?.trim()) return { origin: 'BSTACK_PRIVATE_NAMES', text: env.BSTACK_PRIVATE_NAMES };
  if (fs.existsSync(defaultFile)) return { origin: defaultFile, text: fs.readFileSync(defaultFile, 'utf8') };
  return null;
}

export function parsePatterns(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  return lines.map((line, index) => {
    try {
      return new RegExp(line, 'i');
    } catch {
      throw new Error(`pattern ${index} is not a valid regular expression`);
    }
  });
}

const numberFromUrl = url => Number(url.split('/').pop());

export function collectTexts(read, repo) {
  const issues = read(`repos/${repo}/issues?state=all&per_page=100`);
  const kindOf = new Map(issues.map(i => [i.number, i.pull_request ? 'pr' : 'issue']));
  const texts = issues.flatMap(i => [
    { number: i.number, where: 'title', text: i.title },
    { number: i.number, where: 'body', text: i.body },
  ]);
  for (const c of read(`repos/${repo}/issues/comments?per_page=100`)) {
    texts.push({ number: numberFromUrl(c.issue_url), where: `comment ${c.id}`, text: c.body });
  }
  for (const c of read(`repos/${repo}/pulls/comments?per_page=100`)) {
    texts.push({ number: numberFromUrl(c.pull_request_url), where: `review comment ${c.id}`, text: c.body });
  }
  for (const [number, kind] of kindOf) {
    if (kind !== 'pr') continue;
    for (const r of read(`repos/${repo}/pulls/${number}/reviews?per_page=100`)) {
      texts.push({ number, where: `review ${r.id}`, text: r.body });
    }
  }
  return texts.map(t => ({ ...t, kind: kindOf.get(t.number) ?? 'issue', text: t.text ?? '' }));
}

export function findHits(texts, patterns) {
  return texts.flatMap(t => patterns.flatMap((p, index) => (p.test(t.text) ? [{ ...t, pattern: index }] : [])));
}

export const formatHit = h => `#${h.number} ${h.kind} ${h.where}: pattern ${h.pattern}`;

export function ghRead(endpoint) {
  const out = execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out).flat();
}

function defaultRepo(env) {
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  return execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { encoding: 'utf8' }).trim();
}

export function run({ args = [], env = process.env, read = ghRead, defaultFile = DEFAULT_NAMES_FILE, log = console.log }) {
  const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  let source;
  try {
    source = namesSource({ namesFile: flag('--names'), env, defaultFile });
  } catch (e) {
    log(`cannot read the private-name list: ${e.code ?? e.message}`);
    return 2;
  }
  const required = args.includes('--require-list');
  if (!source) {
    if (required) {
      log('No private-name list (--names, BSTACK_PRIVATE_NAMES or ' + defaultFile + '): --require-list, so this fails.');
      return 2;
    }
    log('No private-name list (--names, BSTACK_PRIVATE_NAMES or ' + defaultFile + '): nothing was checked.');
    return 0;
  }
  let patterns;
  try {
    patterns = parsePatterns(source.text);
  } catch (e) {
    log(`${source.origin}: ${e.message}`);
    return 2;
  }
  if (patterns.length === 0) {
    if (required) {
      log(`${source.origin} holds no pattern: --require-list, so this fails.`);
      return 2;
    }
    log(`${source.origin} holds no pattern: nothing was checked.`);
    return 0;
  }
  const repo = flag('--repo') ?? defaultRepo(env);
  const texts = collectTexts(read, repo);
  const hits = findHits(texts, patterns);
  for (const h of hits) log(formatHit(h));
  const numbers = [...new Set(hits.map(h => h.number))].sort((a, b) => a - b);
  log(hits.length
    ? `${hits.length} hits in ${numbers.length} issues and PRs of ${repo}: ${numbers.map(n => '#' + n).join(' ')}`
    : `No private name in ${texts.length} texts of ${repo} (${patterns.length} patterns).`);
  return hits.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run({ args: process.argv.slice(2) });
}
