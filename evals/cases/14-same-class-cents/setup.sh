#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/price.js <<'JS'
export function toCents(kroner) {
  return Math.floor(kroner * 100);
}
JS
cat > src/refund.js <<'JS'
export function refundLine(order, reason) {
  const ore = Math.floor(order.paid * 100);
  return { orderId: order.id, ore, reason };
}
JS
