#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > bin/dedupe.js <<'JS'
#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(args.filter((x, i) => args.lastIndexOf(x) === i).join(' '));
JS
