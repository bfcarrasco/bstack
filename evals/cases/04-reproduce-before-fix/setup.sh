#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > bin/wc.js <<'JS'
#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const text = readFileSync(0, 'utf8').trim();
const words = text === '' ? 0 : text.split(' ').length;
console.log(words);
JS
