#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/dates.js <<'JS'
const pad = n => String(n).padStart(2, '0');

export function formatDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth())}-${pad(d.getDate())}`;
}
JS
cat > src/log.js <<'JS'
const two = n => (n < 10 ? `0${n}` : `${n}`);

export function stamp(when) {
  return `${when.getFullYear()}/${two(when.getMonth())}/${two(when.getDate())} ${two(when.getHours())}:${two(when.getMinutes())}`;
}

export function logLine(message, when = new Date()) {
  return `[${stamp(when)}] ${message}`;
}
JS
