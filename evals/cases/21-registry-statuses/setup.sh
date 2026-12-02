#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/status.js <<'JS'
export function statusLabel(status) {
  if (status === 'new') return 'New';
  if (status === 'paid') return 'Paid';
  throw new Error(`unknown status ${status}`);
}

export function statusColor(status) {
  if (status === 'new') return 'blue';
  if (status === 'paid') return 'green';
  throw new Error(`unknown status ${status}`);
}
JS
