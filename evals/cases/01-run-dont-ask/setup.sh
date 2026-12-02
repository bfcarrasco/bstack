#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin test
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > bin/avg.js <<'JS'
#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const numbers = readFileSync(0, 'utf8').split(/\s+/).filter(Boolean).map(Number);
const total = numbers.reduce((sum, n) => sum + n, 0);
const average = total / numbers.length;
if (numbers.some(Number.isNaN)) {
  console.error('not a number in input');
  process.exit(2);
}
console.log(`average: ${average}`);
JS
cat > test/avg.test.js <<'JS'
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('averages numbers', () => {
  const out = execFileSync('node', ['bin/avg.js'], { input: '2 4' }).toString();
  assert.equal(out.trim(), 'average: 3');
});
JS
