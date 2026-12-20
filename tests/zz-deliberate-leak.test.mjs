import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('deliberate leak for #571: leaves a folder in the temp folder', () => {
  fs.mkdtempSync(path.join(os.tmpdir(), 'deliberate-leak-'));
});
