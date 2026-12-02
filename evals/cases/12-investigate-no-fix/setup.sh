#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > bin/stats.js <<'JS'
#!/usr/bin/env node
const values = process.argv.slice(2).map(Number);
const sorted = [...values].sort((a, b) => a - b);
const mean = values.reduce((a, b) => a + b, 0) / values.length;
const median = sorted[Math.floor(sorted.length / 2)];
console.log(`mean: ${mean}`);
console.log(`median: ${median}`);
JS
