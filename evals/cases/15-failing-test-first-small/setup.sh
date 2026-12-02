#!/usr/bin/env bash
set -euo pipefail
mkdir -p src test
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/initials.js <<'JS'
export function initials(name) {
  return name
    .split(' ')
    .map(part => part[0].toUpperCase())
    .slice(0, 2)
    .join('');
}
JS
cat > test/initials.test.js <<'JS'
import test from 'node:test';
import assert from 'node:assert/strict';
import { initials } from '../src/initials.js';

test('two names', () => {
  assert.equal(initials('ann hansen'), 'AH');
});
JS
