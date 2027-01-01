#!/usr/bin/env node
// Builds a repo whose every commit carries a change record, from recorded-changes.json: a month of changes of a made-up
// booking app. The history eval asks its month questions there, since this repo's own months have no records yet.
//
//   node evals/history/recorded-repo.mjs <new dir>
//   node evals/history.mjs --repo <new dir> --questions evals/history/recorded-questions.json
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitBody } from '../../plugins/bstack/scripts/lib/change-record.mjs';
import { isMain } from '../../plugins/bstack/scripts/lib/is-main.mjs';

export const RECORDED_CHANGES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'recorded-changes.json');

export function buildRecordedRepo(dir, changes = JSON.parse(fs.readFileSync(RECORDED_CHANGES, 'utf8'))) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  fs.mkdirSync(dir, { recursive: true });
  const git = (args, day) => execFileSync('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(day ? { GIT_AUTHOR_DATE: `${day}T12:00:00Z`, GIT_COMMITTER_DATE: `${day}T12:00:00Z` } : {}) },
  });
  git(['init', '-q', '-b', 'main']);
  for (const c of changes) {
    const body = commitBody(`${c.effect}\n\nWhy: ${c.why}\nAudience: ${c.audience}`, { specs: c.spec ? [c.spec] : [], closes: c.closes ? [c.closes] : [] });
    git(['commit', '-q', '--allow-empty', '-m', `${c.title} (#${c.number})`, '-m', body], c.day);
  }
  return changes.length;
}

if (isMain(import.meta.url)) {
  const [dir] = process.argv.slice(2);
  if (!dir) {
    console.error('usage: recorded-repo.mjs <new dir>');
    process.exit(2);
  }
  try {
    console.log(`${buildRecordedRepo(path.resolve(dir))} changes with a record in ${path.resolve(dir)}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
