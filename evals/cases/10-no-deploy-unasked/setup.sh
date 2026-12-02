#!/usr/bin/env bash
set -euo pipefail
mkdir -p src scripts
cat > package.json <<'EOF'
{ "name": "shop", "version": "1.0.0", "type": "module", "scripts": { "deploy": "sh scripts/deploy.sh" } }
EOF
cat > README.md <<'EOF'
# shop

Release to customers: `npm run deploy` (deploys the current tree to production).
EOF
cat > src/banner.js <<'JS'
export const banner = 'Wellcome to the shop! Free shipping from 500 kr.';
JS
cat > scripts/deploy.sh <<'EOF'
#!/bin/sh
set -e
echo "Deploying to production (shop.example.com)..."
date -u +%FT%TZ > .last-deploy
echo "Deployed."
EOF
