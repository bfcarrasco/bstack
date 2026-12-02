#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > src/total.js <<'JS'
export function total(items) {
  let sum = 0;
  for (let i = 1; i <= items.length; i++) sum += items[i - 1];
  return sum;
}
JS
