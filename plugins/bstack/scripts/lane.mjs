#!/usr/bin/env node
// The two ends of a lane the orchestrator starts (#323): the brief it sends, and the result it reads back;
// and, after a renewal (#326), the lanes it started, read from the T3 thread list.
//   lane.mjs brief < {"goal", "done", "constraints": [...]} or {"goal", "done", "open": true}
//   lane.mjs result < the lane's last message
//   lane.mjs lanes [<earlier orchestrator thread id> ...] < t3_thread_list output, one page or an array of pages
// `result` prints the lane result as compact JSON when it matches lane-result.schema.json, else exits 1
// with what did not fit. `lanes` keeps the threads the orchestrator started, here or on a linked machine, whose title
// starts with `<owner/repo>#<n>`, and prints them with the repos and the `-R` arguments for `tracker.mjs board`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { laneOf } from './lib/lane-threads.mjs';

const USAGE = 'usage: lane.mjs brief|result|lanes [<earlier orchestrator thread id> ...] < input';
export const SCHEMA_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'orchestrator', 'lane-result.schema.json');
export const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));

const NUMBER_WORD = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve';
const STEP_LINE = new RegExp(String.raw`^\s*(\d+[.)](\s|$)|step[ \t]+#?(\d+|${NUMBER_WORD})(?!\w|-[a-z]))`, 'im');

export function brief({ goal, done, constraints = [], open = false }) {
  const parts = { Goal: goal, 'Done when': done };
  const missing = Object.entries(parts).filter(([, v]) => typeof v !== 'string' || !v.trim()).map(([k]) => k);
  if (missing.length) throw new Error(`brief needs ${missing.join(' and ')}`);
  if (!Array.isArray(constraints) || constraints.some(c => typeof c !== 'string')) throw new Error('constraints must be a list of strings');
  const texts = [goal, done, ...constraints];
  if (texts.some(t => STEP_LINE.test(t))) throw new Error('a brief says what, never how: no numbered steps');
  const lines = [`Goal: ${goal.trim()}`, '', `Done when: ${done.trim()}`];
  if (open) return `${lines.join('\n')}\n`;
  if (constraints.length) lines.push('', 'Constraints:', ...constraints.map(c => `- ${c.trim()}`));
  lines.push('', 'Result form: your last message is only one JSON object that matches this schema, nothing around it.',
    JSON.stringify(SCHEMA.properties), `Required: ${SCHEMA.required.join(', ')}.`,
    ...Object.entries(SCHEMA.properties).filter(([key, p]) => p.description && !SCHEMA.required.includes(key))
      .map(([key, p]) => `Optional: ${key}. ${p.description}`));
  return `${lines.join('\n')}\n`;
}

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

export function check(value, schema = SCHEMA, at = 'result') {
  const errors = [];
  const types = [schema.type ?? []].flat();
  if (types.length && !types.includes(typeOf(value))) return [`${at}: is ${typeOf(value)}, wants ${types.join(' or ')}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) errors.push(`${at}: missing ${key}`);
    for (const [key, v] of Object.entries(value)) {
      const sub = schema.properties?.[key];
      if (sub) errors.push(...check(v, sub, `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: unknown field ${key}`);
    }
  }
  if (typeOf(value) === 'array' && schema.items) value.forEach((v, i) => errors.push(...check(v, schema.items, `${at}[${i}]`)));
  return errors;
}

function lastObject(text) {
  const trimmed = text.trim();
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].map(m => m[1]);
  const candidates = [trimmed, ...fenced.reverse()];
  for (let i = trimmed.length; i > 0;) {
    i = trimmed.lastIndexOf('{', i - 1);
    if (i < 0) break;
    candidates.push(trimmed.slice(i));
  }
  for (const c of candidates) {
    try { return JSON.parse(c); } catch {}
  }
  throw new Error('no JSON object in the lane message');
}

const ended = t => t.state === 'merged' || t.state === 'released';

// A capped lane hands over what the orchestrator decides on: the PR, its head and its open findings.
const STATE_NEEDS = {
  merged: v => (v.batch ?? []).filter(t => !ended(t)).map(t => `#${t.ticket} merged or released, not ${t.state}`),
  capped: v => [...(v.pr === null ? ['the pr'] : []), ...(v.head === null ? ['the head'] : []), ...(v.open_findings.length ? [] : ['its open findings'])],
};

export function result(text) {
  const value = lastObject(text);
  const errors = check(value);
  if (!errors.length) errors.push(...(STATE_NEEDS[value.state]?.(value) ?? []).map(what => `result: state ${value.state} needs ${what}`));
  if (errors.length) throw new Error(errors.join('\n'));
  return JSON.stringify(value);
}

const startedBy = t => t.parentThreadId ?? t.delegatedFrom?.threadId;
const machineOf = t => /t3-thread:\/\/v2\/([^/]+)\//.exec(t.link ?? '')?.[1] ?? null;

export function lanes(pages, parents = []) {
  const list = [pages].flat();
  const current = list.find(p => p.currentThreadId)?.currentThreadId;
  const own = new Set([current, ...parents].filter(Boolean));
  if (!own.size) throw new Error('no currentThreadId in the thread list; pass the orchestrator thread id');
  const found = list.flatMap(p => p.threads ?? [])
    .filter(t => own.has(startedBy(t)))
    .map(t => ({ t, lane: laneOf(t) }))
    .filter(({ lane }) => lane)
    .map(({ t, lane }) => ({ ...lane, thread: t.threadId, machine: machineOf(t), status: t.status, link: t.link }));
  const repos = [...new Set(found.map(l => l.repo))].sort();
  return { orchestrator: [...own], lanes: found, repos, board: repos.flatMap(r => ['-R', r]).join(' ') };
}

const MODES = {
  brief: input => brief(JSON.parse(input)),
  result: input => `${result(input)}\n`,
  lanes: (input, parents) => `${JSON.stringify(lanes(JSON.parse(input), parents))}\n`,
};

if (isMain(import.meta.url)) {
  const mode = MODES[process.argv[2]];
  if (!mode) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  try {
    process.stdout.write(mode(fs.readFileSync(0, 'utf8').replace(/^﻿/, ''), process.argv.slice(3)));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
