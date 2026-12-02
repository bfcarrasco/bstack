import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const scripts = new URL('../plugins/bstack/scripts/', import.meta.url).href;
const DANISH = { ...process.env, LC_ALL: 'da_DK.UTF-8', LANG: 'da_DK.UTF-8' };

const underDanish = body => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
  const scripts = ${JSON.stringify(scripts)};
  ${body}
`], { encoding: 'utf8', env: DANISH }));

test('friction reasons with equal stops sort by code point under a Danish locale', () => {
  const reasons = underDanish(`
    const { summarize } = await import(scripts + 'friction-report.mjs');
    const calls = ['b first.', 'aa first.'].map(stop => ({ role: 'main', tool: 'Bash', stop }));
    console.log(JSON.stringify(summarize(calls).reasons.map(r => r.reason)));
  `);
  assert.deepEqual(reasons, ['aa first.', 'b first.']);
});

test('mergePosts sorts reasons with equal stops by code point under a Danish locale', () => {
  const reasons = underDanish(`
    const { mergePosts } = await import(scripts + 'friction-share.mjs');
    const reason = name => ({ reason: name, stops: 1, roles: {} });
    const post = (machine, name) => ({ machine, summary: { versions: [{ version: 'v1', roles: [], reasons: [reason(name)] }] } });
    console.log(JSON.stringify(mergePosts([post('m1', 'b'), post('m2', 'aa')]).versions[0].reasons.map(r => r.reason)));
  `);
  assert.deepEqual(reasons, ['aa', 'b']);
});

test('the guard replay sorts roles and reasons by code point under a Danish locale', () => {
  const roles = underDanish(`
    const { replay } = await import(scripts + 'guard-replay.mjs');
    const call = (role, n) => ({ role, tool: 'Bash', input: { command: 'x' + n }, stop: 'No.' });
    const calls = [call('b', 1), call('aa', 2), call('aa', 3), call('b', 4)];
    const decide = input => input.tool_input.command === 'x2' ? 'b stop.' : input.tool_input.command === 'x3' ? 'aa stop.' : 'c.';
    const { roles } = replay({ decide }, calls);
    console.log(JSON.stringify(roles.map(r => [r.role, r.reasons.map(x => x.reason)])));
  `);
  assert.deepEqual(roles, [['aa', ['aa stop.', 'b stop.']], ['b', ['c.']]]);
});

test('judge rounds per PR sort by repo code point under a Danish locale', () => {
  const repos = underDanish(`
    const { perPr } = await import(scripts + 'judges.mjs');
    const run = repo => ({ repo, pr: '1', sha: 'a'.repeat(40), judge: 'judge', result: 'PASS', startedAt: 0 });
    console.log(JSON.stringify(perPr([run('b'), run('aa')]).map(p => p.repo)));
  `);
  assert.deepEqual(repos, ['aa', 'b']);
});
