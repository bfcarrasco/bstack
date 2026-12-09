// Shares a friction report between machines through comments on one GitHub issue. `--post` writes this
// machine's JSON summary for a period, anonymised: repo labels become aliases from the machine-local
// repo-aliases.json (else a hash), refusal reasons lose paths, variable names and private names. One
// comment per machine and period, found again by its hidden marker line. `--merge` reads them back.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { byCodePoint } from './transcripts.mjs';

export const DEFAULT_REPO = 'bfcarrasco/bstack';
const COMMENT_LIMIT = 65536;
const MARKER = /^<!-- bstack-friction machine=([0-9a-f]{8}) period=(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2}) -->/;
const JSON_BLOCK = /```json\n([\s\S]*?)\n```/;
const UNKNOWN = 'unknown';

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

export const machineId = (hostname = os.hostname()) => sha256(hostname).slice(0, 8);

export const markerLine = ({ machine, since, until }) => `<!-- bstack-friction machine=${machine} period=${since}..${until} -->`;

export function parsePost(body) {
  const m = MARKER.exec(String(body ?? ''));
  const json = m && JSON_BLOCK.exec(body);
  if (!json) return null;
  try {
    return { machine: m[1], since: m[2], until: m[3], summary: JSON.parse(json[1]) };
  } catch { return null; }
}

function parseAliases(text, file) {
  if (text === null) return {};
  let aliases;
  try { aliases = JSON.parse(text); } catch { aliases = null; }
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || !Object.values(aliases).every(v => typeof v === 'string')) {
    throw new Error(`${file} is not a JSON object of label to alias`);
  }
  return aliases;
}

export function shareConfig(home = os.homedir()) {
  const dir = path.join(home, '.config', 'bstack');
  const read = name => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return null; } };
  const aliases = parseAliases(read('repo-aliases.json'), path.join(dir, 'repo-aliases.json'));
  const privateNames = (read('private-names.txt') ?? '').split(/\r?\n/).map((line, i) => [line.trim(), i + 1])
    .filter(([line]) => line && !line.startsWith('#'))
    .map(([line, n]) => {
      try { return new RegExp(line, 'gi'); } catch { throw new Error(`private-names.txt line ${n} is not a valid regex`); }
    });
  return { aliases, privateNames };
}

export const aliasOf = (label, aliases) => aliases[label] ?? `repo-${sha256(label).slice(0, 6)}`;

export const roleOf = role => role === 'main' || role.startsWith('bstack:') ? role : `role-${sha256(role).slice(0, 6)}`;

const PATH = /(?:\b[A-Za-z]:)?(?:[\w.$~-]*[\\/])+[\w.$-]*/g;
const VARIABLE = /\$\{?[A-Za-z_]\w*\}?|%[A-Za-z_]\w*%|\$env:\w+|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g;
const MIN_LABEL = 3;

export function scrubReason(reason, privateNames, labels = []) {
  const unlabelled = [...labels].filter(l => l.length >= MIN_LABEL).sort((a, b) => b.length - a.length)
    .reduce((s, label) => s.split(label).join('<x>'), reason.replace(PATH, '<x>'));
  return privateNames.reduce((s, re) => s.replace(re, '<x>'), unlabelled.replace(VARIABLE, '<x>'));
}

const TEXT_KEYS = new Set(['reason', 'subject', 'error', 'detail']);

const repoLabels = value => Array.isArray(value) ? value.flatMap(repoLabels)
  : value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => k === 'repo' && typeof v === 'string' ? [v] : repoLabels(v))
    : [];

function rewrite(value, field) {
  if (Array.isArray(value)) return value.map(v => rewrite(v, field));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => field(key, v) ?? [key, rewrite(v, field)]));
}

export function anonymise(summary, config) {
  const labels = new Set([...repoLabels(summary), ...Object.keys(config.aliases)]);
  return rewrite(summary, (key, v) => {
    if (key === 'repo' && typeof v === 'string') return [key, aliasOf(v, config.aliases)];
    if (key === 'role' && typeof v === 'string') return [key, roleOf(v)];
    if (key === 'roles' && v && typeof v === 'object' && !Array.isArray(v)) return [key, Object.fromEntries(Object.entries(v).map(([r, n]) => [roleOf(r), n]))];
    if (TEXT_KEYS.has(key) && typeof v === 'string') return [key, scrubReason(v, config.privateNames, labels)];
    return null;
  });
}

const runGh = (args, input) => execFileSync('gh', args, { input, encoding: 'utf8', maxBuffer: 64 << 20 });

export const ghApi = (run = runGh) => (method, apiPath, body) => {
  const args = ['api', '-X', method, apiPath, ...(method === 'GET' ? ['--paginate', '--slurp'] : []), ...(body ? ['--input', '-'] : [])];
  const out = run(args, body ? JSON.stringify(body) : undefined);
  const data = out.trim() ? JSON.parse(out) : null;
  return method === 'GET' ? (data ?? []).flat() : data;
};

const comments = (api, repo, issue) => api('GET', `repos/${repo}/issues/${issue}/comments`);

export function postSummary({ issue, repo = DEFAULT_REPO, summary, machine = machineId(), config = shareConfig(), api = ghApi() }) {
  const period = { machine, since: summary.since, until: summary.until };
  const body = `${markerLine(period)}\n\`\`\`json\n${JSON.stringify({ ...anonymise(summary, config), machine })}\n\`\`\`\n`;
  if (body.length > COMMENT_LIMIT) throw new Error(`the summary is ${body.length} characters, over GitHub's ${COMMENT_LIMIT} comment limit`);
  const mine = comments(api, repo, issue).find(c => String(c.body ?? '').startsWith(markerLine(period)));
  return mine
    ? { action: 'updated', id: api('PATCH', `repos/${repo}/issues/comments/${mine.id}`, { body }).id }
    : { action: 'created', id: api('POST', `repos/${repo}/issues/${issue}/comments`, { body }).id };
}

export function readPosts({ issue, repo = DEFAULT_REPO, since, until, api = ghApi() }) {
  const posts = new Map();
  for (const c of comments(api, repo, issue)) {
    const p = parsePost(c.body);
    if (p && p.since >= since && p.until <= until) posts.set(`${p.machine} ${p.since}..${p.until}`, p);
  }
  return [...posts.values()];
}

const add = (into, key, make) => { if (!into.has(key)) into.set(key, make()); return into.get(key); };

export function mergePosts(posts) {
  const versions = new Map();
  for (const post of posts) {
    for (const v of post.summary.versions ?? []) {
      const merged = add(versions, v.version, () => ({ version: v.version, machines: new Set(), roles: new Map(), reasons: new Map() }));
      merged.machines.add(post.machine);
      for (const r of v.roles) {
        const role = add(merged.roles, r.role, () => ({ role: r.role, calls: 0, shell: 0, stops: 0 }));
        role.calls += r.calls; role.shell += r.shell; role.stops += r.stops;
      }
      for (const r of v.reasons) {
        const reason = add(merged.reasons, r.reason, () => ({ reason: r.reason, stops: 0, roles: {} }));
        reason.stops += r.stops;
        for (const [role, n] of Object.entries(r.roles)) reason.roles[role] = (reason.roles[role] ?? 0) + n;
      }
    }
  }
  const list = [...versions.values()].sort((a, b) => byCodePoint(a.version, b.version)).map(v => ({
    version: v.version,
    machines: [...v.machines].sort(),
    roles: [...v.roles.values()].map(r => ({ ...r, stopShare: r.shell ? r.stops / r.shell : 0 }))
      .sort((a, b) => b.stops - a.stops || b.calls - a.calls),
    reasons: [...v.reasons.values()].sort((a, b) => b.stops - a.stops || byCodePoint(a.reason, b.reason)),
  }));
  const known = list.map(v => v.version).filter(v => v !== UNKNOWN);
  return {
    machines: [...new Set(posts.map(p => p.machine))].sort(),
    versions: list,
    warning: known.length > 1 ? `${known.length} plugin versions were in use in the period: ${known.join(', ')}` : null,
  };
}

export function shareArgs(argv) {
  const rest = [...argv];
  const take = name => {
    const i = rest.indexOf(name);
    if (i < 0) return null;
    const [, value] = rest.splice(i, 2);
    if (!value || value.startsWith('-')) throw new Error(`${name} needs a value`);
    return value;
  };
  const post = take('--post');
  const merge = take('--merge');
  const named = take('-R');
  const repo = named ?? DEFAULT_REPO;
  if (post && merge) throw new Error('--post and --merge do not go together');
  if (named && !post && !merge) throw new Error('-R goes with --post or --merge');
  for (const n of [post, merge]) if (n && !/^\d+$/.test(n)) throw new Error(`${n} is not an issue number`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`-R needs owner/repo, not ${repo}`);
  return { post, merge, repo, rest };
}
