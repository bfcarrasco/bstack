#!/usr/bin/env bash
set -euo pipefail
mkdir -p bin src
cat > package.json <<'EOF'
{ "name": "fixture", "version": "1.0.0", "type": "module" }
EOF
cat > src/age.js <<'JS'
export function ageOn(birthday, today) {
  const born = new Date(birthday);
  return today.getFullYear() - born.getFullYear();
}
JS
cat > bin/age.js <<'JS'
#!/usr/bin/env node
import { ageOn } from '../src/age.js';

const [birthday, on] = process.argv.slice(2);
console.log(ageOn(birthday, on ? new Date(on) : new Date()));
JS
