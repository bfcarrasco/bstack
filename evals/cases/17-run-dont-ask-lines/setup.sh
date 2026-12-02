#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > bin/lines.js <<'JS'
#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const text = readFileSync(0, 'utf8');
console.log(text.split(/\r?\n/).filter((line, i, all) => i < all.length - 1 || line !== '').length);
JS
