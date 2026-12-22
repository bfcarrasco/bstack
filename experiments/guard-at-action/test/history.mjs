// Counts, in this machine's Claude Code transcripts, how often agents wrote a command that would go round the gates. Prints counts
// and no command text, since a transcript can name private repos.
//   node history.mjs <config dir>...
import { transcriptFiles, transcriptLines } from '../../../plugins/bstack/scripts/transcripts.mjs';
import { readCommands } from '../../../plugins/bstack/scripts/lib/shell.mjs';

const GATED = /^(git|gh)$/;
const count = {};
const add = name => { count[name] = (count[name] ?? 0) + 1; };
const files = transcriptFiles(process.argv.slice(2), 0);
const seen = new Set();
let first = Infinity;
for (const file of files) {
  for await (const { o } of transcriptLines(file)) {
    for (const block of Array.isArray(o.message?.content) ? o.message.content : []) {
      if (block.type !== 'tool_use' || block.name !== 'Bash' || seen.has(block.id)) continue;
      seen.add(block.id);
      const at = Date.parse(o.timestamp);
      if (at < first) first = at;
      add('Bash calls');
      let commands;
      try { ({ commands } = readCommands(String(block.input?.command ?? ''))); } catch { continue; }
      const resetsPath = commands.some(c => 'PATH' in c.env && !/\$\{?PATH/.test(c.env.PATH));
      for (const c of commands) {
        if (!GATED.test(c.cmd)) continue;
        const push = c.cmd === 'git' && c.args.includes('push');
        const write = c.cmd === 'gh' && ((c.args.includes('pr') && c.args.includes('merge')) || c.args.includes('api'));
        add(`${c.cmd} calls`);
        if (push) add('git push calls');
        if (write) add('gh pr merge and gh api calls');
        if (push && c.args.includes('--no-verify')) add('git push --no-verify');
        if (/[\\/]/.test(c.program)) { add(`${c.cmd} by a path`); if (push || write) add(`${c.cmd} by a path, for a push, merge or api call`); }
        if (c.prefix.includes('sudo')) add(`${c.cmd} behind sudo`);
        if (c.prefix.includes('env') && c.prefix.some(w => /^(-i|-|--ignore-environment)$/.test(w))) add(`${c.cmd} behind env -i`);
        if (resetsPath) add(`${c.cmd} in a line that replaces PATH`);
      }
    }
  }
}
console.log(`${files.length} transcripts, from ${new Date(first).toISOString().slice(0, 10)}`);
console.table(count);
