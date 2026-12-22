import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const scripts = new URL('../plugins/bstack/scripts/', import.meta.url).href;
const DANISH = { ...process.env, LC_ALL: 'da_DK.UTF-8', LANG: 'da_DK.UTF-8' };

const underDanish = body => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
  const scripts = ${JSON.stringify(scripts)};
  ${body}
`], { encoding: 'utf8', env: DANISH }));

test('judge rounds per PR sort by repo code point under a Danish locale', () => {
  const repos = underDanish(`
    const { perPr } = await import(scripts + 'judges.mjs');
    const run = repo => ({ repo, pr: '1', sha: 'a'.repeat(40), judge: 'judge', result: 'PASS', startedAt: 0 });
    console.log(JSON.stringify(perPr([run('b'), run('aa')]).map(p => p.repo)));
  `);
  assert.deepEqual(repos, ['aa', 'b']);
});
