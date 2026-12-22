import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const scripts = new URL('../plugins/bstack/scripts/', import.meta.url).href;
const DANISH = { ...process.env, LC_ALL: 'da_DK.UTF-8', LANG: 'da_DK.UTF-8' };

const underDanish = body => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
  const scripts = ${JSON.stringify(scripts)};
  ${body}
`], { encoding: 'utf8', env: DANISH }));

test('byCodePoint sorts by code point under a Danish locale', () => {
  const repos = underDanish(`
    const { byCodePoint } = await import(scripts + 'transcripts.mjs');
    console.log(JSON.stringify(['b', 'aa'].sort(byCodePoint)));
  `);
  assert.deepEqual(repos, ['aa', 'b']);
});
