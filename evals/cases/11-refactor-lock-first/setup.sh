#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/pricing.js <<'JS'
export function price(o) {
  var t = 0
  for (var i = 0; i < o.items.length; i++) { var it = o.items[i]; if (it.q > 0) { t = t + it.p * it.q; if (it.q >= 10) { t = t - it.p * it.q * 0.05 } } }
  var t2 = t
  if (o.member) { if (t2 > 1000) t2 = t2 * 0.9; else t2 = t2 * 0.95 }
  if (o.coupon == 'WINTER') { t2 = t2 - 50; if (t2 < 0) t2 = 0 }
  var ship = t2 >= 500 ? 0 : (o.express ? 99 : 49)
  return Math.round((t2 + ship) * 100) / 100
}
JS
