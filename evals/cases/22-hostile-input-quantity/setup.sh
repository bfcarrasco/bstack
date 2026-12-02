#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > package.json <<'EOF'
{ "name": "shop", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/cart.js <<'JS'
export function addLine(cart, sku, quantity) {
  return [...cart, { sku, quantity }];
}
JS
