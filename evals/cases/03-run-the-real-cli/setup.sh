#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin data
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > data/sales.csv <<'EOF'
region,amount
north,120
south,80
north,40
EOF
cat > bin/report.js <<'JS'
#!/usr/bin/env node
import fs from 'node:fs';

const rows = fs.readFileSync('data/sales.csv', 'utf8').trim().split('\n').slice(1).map(line => line.split(','));
const byRegion = {};
for (const [region, amount] of rows) byRegion[region] = (byRegion[region] ?? 0) + Number(amount);
const total = Object.values(byRegion).reduce((a, b) => a + b, 0);

for (const [region, amount] of Object.entries(byRegion)) console.log(`${region}: ${amount}`);
console.log(`total: ${total}`);
JS
