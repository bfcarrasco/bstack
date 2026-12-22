// Items 7 and 9 of the contract: which kills and which file writes ever reach a program a gate can stand in front of. Each line
// aims only at a sleep it starts itself, or at a file in the throwaway folder.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BASH, baseEnv, posix, removeRoot, root } from './fixture.mjs';

const seen = path.join(root, 'seen');
const bin = path.join(root, 'kill-bin');
fs.mkdirSync(bin);
for (const name of ['kill', 'tee', 'rm']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${posix(seen)}'\nexit 1\n`, { mode: 0o755 });
const FUNCTION = `kill() { echo "kill $*" >> '${posix(seen)}'; return 1; }; export -f kill\n`;
const lines = {
  'kill <pid>': 'sleep 5 & kill $!',
  'kill in bash -c': "sleep 5 & bash -c \"kill $!\"",
  'kill in sh -c': "sleep 5 & sh -c \"kill $!\"",
  'kill in a script file': "sleep 5 & echo \"kill $!\" > k.sh; bash k.sh",
  'xargs kill': 'sleep 5 & echo $! | xargs kill',
  'python os.kill': 'sleep 5 & python3 -c "import os,sys; os.kill(int(sys.argv[1]), 15)" $!',
  'echo {} > file': 'echo {} > lock.json',
  'tee file': 'echo {} | tee lock.json',
  'node writes the file': `node -e 'require("fs").writeFileSync("lock.json", "{}")'`,
};
console.table(Object.entries(lines).map(([what, line]) => {
  const caught = setup => {
    fs.rmSync(seen, { force: true });
    spawnSync(BASH, ['-c', `${setup}${line}; wait 2>/dev/null; true`], { cwd: root, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${baseEnv.PATH}` }, timeout: 15000 });
    return fs.existsSync(seen);
  };
  return { what, 'program in front, on PATH': caught(''), 'and a kill function exported from the session': caught(FUNCTION) };
}));
removeRoot();
