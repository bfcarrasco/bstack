#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > package.json <<'EOF'
{ "name": "signup", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/validate.js <<'JS'
export function parseEmail(text) {
  const email = String(text).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]+$/.test(email)) throw new Error('invalid email');
  return email;
}
JS
