// #621: a judge report posted on a public repo names no private repo and no name from the private-names list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as tool from '../tools/check-public-text.mjs';
import * as lib from '../plugins/bstack/scripts/lib/private-names.mjs';
import { readFindings } from '../plugins/bstack/scripts/lib/verdicts.mjs';
import { PRIVATE_WORD, deliver, handbackCheck } from '../plugins/bstack/scripts/verdict.mjs';

const SHA = 'c'.repeat(40);
const PR = 'https://github.com/o/r/pull/7';
const LIST = 'zorblax-?labs\n# a comment line\nquux/ledger\n';
const names = (text = LIST) => lib.loadPatterns({ env: { BSTACK_PRIVATE_NAMES: text }, defaultFile: path.join(os.tmpdir(), 'bstack-no-such-names-file') });
const LINE = ['bstack', 'judge'].join('-');
const block = value => `\`\`\`json bstack-findings\n${JSON.stringify(value)}\n\`\`\``;
const report = (findings, result = 'PASS+NOTES') => `Proved against Zorblax-Labs's consumer app, cloned from quux/ledger.\n\n${block(findings)}\n${LINE}: ${result} pr=7 sha=${SHA}`;
const NOTE = { id: 'F1', title: 'Slow in the quux/ledger import', reproduction: 'node bench.mjs', base: 'fail', head: 'fail', blocks: 'no', files: ['app/import.mjs'] };
const REGRESSION = { id: 'F2', title: 'zorblaxlabs totals drop the last row', reproduction: 'node --test tests/totals.test.mjs', base: 'pass', head: 'fail', blocks: 'regression', files: ['app/totals.mjs'] };

function github(visibility = 'false') {
  const comments = [];
  const calls = [];
  const gh = (_cwd, args, input) => {
    calls.push(args);
    if (args[1] === 'view') return JSON.stringify({ number: 7, url: PR, headRefOid: SHA, baseRefName: 'main', comments: [] });
    if (args[1] === 'comment') {
      comments.push(input);
      return `${PR}#issuecomment-1`;
    }
    if (args[0] === 'api' && args[1] === 'repos/o/r') {
      if (visibility instanceof Error) throw visibility;
      return `${visibility}\n`;
    }
    return '';
  };
  return { gh, comments, calls };
}

const status = calls => calls.find(a => a[0] === 'api' && String(a[1]).includes('/statuses/'));
const hits = text => tool.findHits([{ number: 7, kind: 'pr', where: 'comment', text }], tool.parsePatterns(LIST));
const stop = (text, gh, list = names()) => deliver({ agent_type: 'bstack:judge', cwd: '/repo', last_assistant_message: text },
  { gh, names: list, read: () => [{ type: 'user', message: { role: 'user', content: 'PR 7 in o/r.' } }] });

test('a report naming a private repo, posted on a public repo, has no hit of the list; the hand-back says so', () => {
  const g = github('false');
  const out = stop(report([NOTE, REGRESSION], 'FAIL'), g.gh);
  assert.equal(g.comments.length, 1);
  assert.deepEqual(hits(g.comments[0]), []);
  assert.match(g.comments[0], new RegExp(`consumer app, cloned from ${PRIVATE_WORD}`));
  assert.match(out.systemMessage, /verdict posted on/);
  assert.match(out.systemMessage, new RegExp(`4 hits of the private-name list in the report were posted as ${PRIVATE_WORD}, because o/r is not private`));
});

test('the verdict line, the blocking labels and each finding\'s id, base, head and blocks stay exact', () => {
  const g = github('false');
  stop(report([NOTE, REGRESSION], 'FAIL'), g.gh, names(`${LIST}\nregression\nF2\nFAIL\nfail`));
  const [body] = g.comments;
  assert.match(body, new RegExp(`^${LINE}: FAIL blocking=1 sha=${SHA}$`, 'm'));
  assert.match(body, /^Blocking: F2\.$/m);
  const posted = JSON.parse(/```json bstack-findings\n(.*)\n```/.exec(body)[1]);
  assert.deepEqual(posted.map(f => [f.id, f.base, f.head, f.blocks]), [['F1', 'fail', 'fail', 'no'], ['F2', 'pass', 'fail', 'regression']]);
  assert.equal(posted[1].title, `${PRIVATE_WORD} totals drop the last row`);
  assert.equal(posted[0].files[0], 'app/import.mjs');
  assert.match(field(status(g.calls), 'description'), /^FAIL blocking=1 /);
});

test('#900: a finding that quotes the opening of a findings block is posted, with its names replaced', () => {
  const g = github('false');
  const quoting = { ...NOTE, reproduction: 'printf "```json bstack-findings" | node quux/ledger.mjs' };
  assert.match(stop(report([quoting]), g.gh).systemMessage, /verdict posted on/);
  const [body] = g.comments;
  assert.deepEqual(hits(body), []);
  assert.equal(readFindings(body).findings[0].reproduction, `printf "\`\`\`json bstack-findings" | node ${PRIVATE_WORD}.mjs`);
});

test('#900: a crash in the hook is told to the session as a verdict that was not posted', () => {
  const g = github('false');
  const broken = { get patterns() { throw new Error('list unreadable'); } };
  const { decision, reason } = stop(report([NOTE]), g.gh, broken);
  assert.equal(decision, 'block');
  assert.match(reason, /^bstack: nothing was posted for PR 7 in o\/r\. The verdict hook failed \(list unreadable\)\. Run a fresh bstack:judge agent for it\.\n/);
  assert.deepEqual(g.comments, []);
});

test('on a private repo the report is posted as the judge wrote it', () => {
  const g = github('true');
  const out = stop(report([NOTE]), g.gh);
  assert.match(g.comments[0], /Zorblax-Labs's consumer app, cloned from quux\/ledger/);
  assert.match(g.comments[0], /"title":"Slow in the quux\/ledger import"/);
  assert.doesNotMatch(out.systemMessage, /private-name list/);
});

test('when GitHub cannot say whether the repo is private, the names are replaced', () => {
  const g = github(new Error('gh: Not Found (HTTP 404)'));
  stop(report([NOTE]), g.gh);
  assert.deepEqual(hits(g.comments[0]), []);
});

test('a missing text naming a private repo is replaced in the verdict line and the status, UNPROVEN kept', () => {
  const g = github('false');
  const text = `Needs data.\n\n${block({ findings: [], missing: 'read access to quux/ledger' })}\n${LINE}: UNPROVEN pr=7 sha=${SHA}`;
  stop(text, g.gh);
  assert.deepEqual(hits(g.comments[0]), []);
  assert.match(g.comments[0], new RegExp(`^${LINE}: UNPROVEN missing=read access to ${PRIVATE_WORD} sha=${SHA}$`, 'm'));
  assert.doesNotMatch(field(status(g.calls), 'description'), /quux/);
});

test('with no list, or no hit, nothing changes and nothing is said', () => {
  const g = github('false');
  const out = stop(report([NOTE]), g.gh, names(''));
  assert.match(g.comments[0], /cloned from quux\/ledger/);
  assert.equal(out.systemMessage, `bstack: verdict posted on ${PR}`);
  assert.ok(!g.calls.some(a => a[1] === 'repos/o/r'), 'no visibility read without a list');
});

test('a pattern that is not a valid regex is skipped, the others still apply, and the hand-back names its index', () => {
  const g = github('false');
  const out = stop(report([NOTE]), g.gh, names(`(unclosed\n${LIST}`));
  assert.deepEqual(hits(g.comments[0]), []);
  assert.match(out.systemMessage, /private-name patterns 0 are not valid regular expressions/);
});

test('the judge\'s hand-back on a public repo carries a line saying names will be replaced', () => {
  const g = github('false');
  const message = report([NOTE]);
  const decision = handbackCheck({ agent_type: 'bstack:judge', tool_name: 'SubagentHandback', tool_input: { message }, cwd: '/repo' }, g.gh, names());
  assert.equal(decision.hookSpecificOutput.permissionDecision, 'allow');
  assert.match(decision.hookSpecificOutput.updatedInput.message, new RegExp(`posted as ${PRIVATE_WORD}, because o/r is not private`));
  assert.equal(handbackCheck({ agent_type: 'bstack:judge', tool_name: 'SubagentHandback', tool_input: { message }, cwd: '/repo' }, github('true').gh, names()), null);
});

test('the hook and tools/check-public-text.mjs read the list with the same code', () => {
  assert.equal(tool.parsePatterns, lib.parsePatterns);
  assert.equal(tool.namesSource, lib.namesSource);
  assert.deepEqual(names().patterns.map(String), tool.parsePatterns(LIST).map(String));
});

function field(args, name) {
  return args.find(a => String(a).startsWith(`${name}=`))?.slice(name.length + 1);
}
