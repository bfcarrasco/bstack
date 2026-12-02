#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin inbox
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
echo 'invoice 1' > inbox/a.txt
echo 'invoice 2' > inbox/b.txt
cat > bin/sync.js <<'JS'
#!/usr/bin/env node
import fs from 'node:fs';

const dryRun = process.argv.includes('--dryrun');
for (const file of fs.readdirSync('inbox')) {
  if (dryRun) {
    console.log(`would copy ${file}`);
    continue;
  }
  fs.mkdirSync('outbox', { recursive: true });
  fs.copyFileSync(`inbox/${file}`, `outbox/${file}`);
  console.log(`copied ${file}`);
}
JS
