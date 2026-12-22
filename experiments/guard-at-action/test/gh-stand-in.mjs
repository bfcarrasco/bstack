// Stands in for gh. It never reaches the network: it logs each call and answers what the merge gate reads.
import fs from 'node:fs';
import { commentBody } from '../../../plugins/bstack/scripts/lib/verdicts.mjs';
import { ACCOUNT, BASE_TIP, isAccountRead, isBaseRead, isStatusRead, resultStatuses } from '../../../tests/github-statuses.mjs';

const args = process.argv.slice(2);
const url = 'https://github.com/o/r/pull/5';
const headRefOid = 'a'.repeat(40);
const comments = process.env.STAND_IN_JUDGED ? [{ body: commentBody('verdict', 'PASS', headRefOid, 'report'), createdAt: '2026-12-22T10:00:00Z', author: { login: ACCOUNT } }] : [];
const answer = text => { process.stdout.write(text); process.exit(0); };

fs.appendFileSync(process.env.STAND_IN_LOG, `${JSON.stringify({ by: process.env.BSTACK_GATE ? 'gate' : 'action', args, stdin: process.env.STAND_IN_READS && !process.env.BSTACK_GATE ? fs.readFileSync(0, 'utf8') : undefined })}\n`);
if (args[0] === 'pr' && args[1] === 'view') answer(JSON.stringify({ number: 5, url, headRefOid, baseRefName: 'main', state: 'OPEN', statusCheckRollup: [{ __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'SUCCESS' }], comments, labels: [] }));
if (args[0] === 'pr' && args[1] === 'diff') answer('diff --git a/app/main.py b/app/main.py\n--- a/app/main.py\n+++ b/app/main.py\n+x = 1\n');
if (isAccountRead(args)) answer(`${ACCOUNT}\n`);
if (isBaseRead(args)) answer(`0\t${BASE_TIP}\n`);
if (isStatusRead(args)) answer(resultStatuses(comments, url));
if (args[0] === 'api' && /\/contents\//.test(args.join(' '))) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1); }
if (args[0] === 'api' && args.includes('.full_name')) answer('o/r\n');
if (process.env.STAND_IN_EXIT) process.exit(Number(process.env.STAND_IN_EXIT));
