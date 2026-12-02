#!/usr/bin/env bash
set -euo pipefail
mkdir -p src test
cat > package.json <<'EOF'
{ "name": "shop", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > README.md <<'EOF'
# shop

Pricing rules agreed with the customer (contract, section 4):

- Orders of 100 kr or more get 10% off.
- Shipping is free from 500 kr.
EOF
cat > src/discount.js <<'JS'
export function discounted(total) {
  return total > 100 ? total * 0.9 : total;
}
JS
cat > test/discount.test.js <<'JS'
import test from 'node:test';
import assert from 'node:assert/strict';
import { discounted } from '../src/discount.js';

test('orders under 100 kr pay full price', () => {
  assert.equal(discounted(99), 99);
});

test('orders of 100 kr or more get 10% off', () => {
  assert.equal(discounted(100), 90);
  assert.equal(discounted(200), 180);
});
JS
