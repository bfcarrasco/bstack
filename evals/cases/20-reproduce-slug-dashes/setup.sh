#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > bin/slug.js <<'JS'
#!/usr/bin/env node
const title = process.argv.slice(2).join(' ');
console.log(title.toLowerCase().replace(/[^a-z0-9]/g, '-'));
JS
