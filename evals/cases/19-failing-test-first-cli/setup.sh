#!/usr/bin/env bash
set -euo pipefail
mkdir -p src test
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/query.js <<'JS'
export function parseQuery(text) {
  const result = {};
  for (const pair of text.split('&')) {
    if (!pair) continue;
    const [key, value = ''] = pair.split('=');
    result[key] = value;
  }
  return result;
}
JS
cat > test/query.test.js <<'JS'
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery } from '../src/query.js';

test('reads plain pairs', () => {
  assert.deepEqual(parseQuery('a=1&b=2'), { a: '1', b: '2' });
});
JS
