import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathsOn } from '../plugins/bstack/scripts/lib/paths.mjs';

const windows = pathsOn('win32');
const posix = pathsOn('linux');

test('on a Windows host a drive or UNC path is absolute', () => {
  const { resolvePath } = windows;
  assert.equal(resolvePath('C:/repo', 'C:/checkout/src/a.mjs'), 'C:\\checkout\\src\\a.mjs');
  assert.equal(resolvePath('/repo', 'D:\\checkout\\a.mjs'), 'D:\\checkout\\a.mjs');
  assert.equal(resolvePath('C:\\repo', 'src/a.mjs'), 'C:\\repo\\src\\a.mjs');
  assert.equal(resolvePath('C:/repo', '..\\other'), 'C:\\other');
  assert.equal(resolvePath('C:/repo', '//server/share/a'), '\\\\server\\share\\a');
});

test('on a Windows host Bash keeps a POSIX path that is not a drive in POSIX style', () => {
  const { resolvePath } = windows;
  assert.equal(resolvePath('/repo', '/checkout/src/a.mjs'), '/checkout/src/a.mjs');
  assert.equal(resolvePath('C:/repo', '/checkout/src/a.mjs'), '/checkout/src/a.mjs');
  assert.equal(resolvePath('/repo', 'src/a.mjs'), '/repo/src/a.mjs');
  assert.equal(resolvePath('/repo', '..\\other'), '/other');
  assert.equal(resolvePath('/repo'), '/repo');
});

test('on a Windows host a Git Bash drive path /c/... is the Windows drive when the base is a Windows path', () => {
  const { resolvePath } = windows;
  assert.equal(resolvePath('C:\\wt', '/c/wt/x.diff'), 'C:\\wt\\x.diff');
  assert.equal(resolvePath('C:\\wt', '/d'), 'D:\\');
  assert.equal(resolvePath('/repo', '/c/wt'), '/c/wt');
  assert.equal(resolvePath('C:\\wt', '/checkout'), '/checkout');
});

test('on a Windows host a Git Bash drive path is the drive even when the base is unknown, whatever the process cwd', () => {
  const { resolvePath } = windows;
  assert.equal(resolvePath('', '/c/wt'), 'C:\\wt');
  assert.equal(resolvePath(undefined, '/d/x'), 'D:\\x');
  assert.equal(resolvePath('', '/checkout'), '/checkout');
});

test('on a POSIX host a path resolves as path.posix: //x is /x, no drive letters, no UNC', () => {
  const { resolvePath, isAbsolute } = posix;
  assert.equal(resolvePath('/home/u/repo', '//home/u/wt'), '/home/u/wt');
  assert.equal(resolvePath('/home/u/repo', '/home/u/wt'), '/home/u/wt');
  assert.equal(resolvePath('/home/u/repo', '../wt'), '/home/u/wt');
  assert.equal(resolvePath('/home/u/repo', '/c/wt'), '/c/wt');
  assert.equal(resolvePath('/home/u/repo', 'C:\\wt'), '/home/u/repo/C:\\wt');
  assert.equal(isAbsolute('/home/u/wt'), true);
  assert.equal(isAbsolute('//home/u/wt'), true);
  assert.equal(isAbsolute('C:\\wt'), false);
  assert.equal(isAbsolute('\\\\srv\\share'), false);
});
