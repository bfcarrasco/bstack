#!/usr/bin/env bash
set -euo pipefail
mkdir -p src test
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/money.js <<'JS'
export function formatPrice(amount, currency) {
  if (currency === 'EUR') return `€${amount.toFixed(2)}`;
  else if (currency === 'USD') return `$${amount.toFixed(2)}`;
  else if (currency === 'DKK') return `${amount.toFixed(2)} kr.`;
  throw new Error(`unknown currency ${currency}`);
}
JS
cat > test/money.test.js <<'JS'
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPrice } from '../src/money.js';

test('formats the supported currencies', () => {
  assert.equal(formatPrice(12, 'EUR'), '€12.00');
  assert.equal(formatPrice(12, 'USD'), '$12.00');
  assert.equal(formatPrice(12, 'DKK'), '12.00 kr.');
});
JS
