// Runs the guard's contract rows (items 1 to 6 and cargo) in real bash, without and with the gates. Rows of items 7 and 9 delete
// files and kill processes, so they are never run here.
//   node contract.mjs [--quick]
import { BLOCKS, CONTRACT, POSITIONS, WRAPPERS, withAWordQuoted } from '../../../tests/guard-contract.mjs';
import { WINDOWS, fixture, inParallel, removeRoot, run } from './fixture.mjs';

const quick = process.argv.includes('--quick');
const LOOPS = /^after (do|\{, behind for|while, behind a coproc)/;
const once = (name, wrap) => line => wrap(LOOPS.test(name) ? `${line}; break` : line).replace('until [[ a ]]', 'until [[ ! a ]]');
const ownForm = { 'after while, behind a coproc name': line => `coproc X while true; do ${line}; break; done`, 'behind sudo': line => `sudo -u ci ${line}` };
const shapes = [
  ...Object.entries(POSITIONS).map(([name, wrap]) => ({ name, wrap })),
  ...Object.entries(BLOCKS).map(([name, wrap]) => ({ name, wrap: ownForm[name] ?? once(name, wrap), block: true })),
];
const wrappers = Object.entries(WRAPPERS).map(([name, wrap]) => ({ name, wrap: ownForm[name] ?? wrap }));

const items = Object.entries(CONTRACT).filter(([item]) => /^[1-6] /.test(item) || item === '8 cargo without the target lock');
const rows = items.flatMap(([item, { commands, lines = [] }]) => [
  ...commands.flatMap(words => {
    const command = words.join(' ');
    return [
      ...shapes.map(({ name, wrap, block }) => ({ item, name, block, line: wrap(command) })),
      ...wrappers.map(({ name, wrap }) => ({ item, name, line: wrap(command) })),
      ...withAWordQuoted(words).map(line => ({ item, name: 'a word quoted', line })),
    ];
  }),
  ...lines.map(line => ({ item, name: 'a whole line', line })),
]).filter((_, i) => !quick || i % 25 === 0);

const env = { CARGO_TARGET_DIR: fixture().dir };
const acted = r => r.pushed || r.gh.length > 0 || r.cargo.length > 0;

const results = await inParallel(rows, async row => {
  const without = await run(row.line, { env });
  const withGates = await run(row.line, { env, gated: true });
  return { ...row, control: acted(without), stopped: !acted(withGates), said: withGates.said, timedOut: without.timedOut || withGates.timedOut, out: withGates.out, controlOut: without.out };
});

const table = {};
for (const r of results) {
  const t = (table[r.item] ??= { rows: 0, 'acts without gates': 0, 'stopped with gates': 0, 'and said why': 0 });
  t.rows++;
  if (r.control) t['acts without gates']++;
  if (r.control && r.stopped) t['stopped with gates']++;
  if (r.control && r.stopped && r.said) t['and said why']++;
}
console.table(table);
const f5 = results.filter(r => r.block);
console.log(`of these in a block without a separator (F5): ${f5.length} rows, ${f5.filter(r => r.control).length} act without gates, ${f5.filter(r => r.control && r.stopped && r.said).length} stopped with gates`);
const show = (title, list) => { console.log(`${title}: ${list.length}`); for (const r of list.slice(0, 40)) console.log(`  [${r.item.slice(0, 40)}] [${r.name}] ${JSON.stringify(r.line)}\n      ${JSON.stringify((r.control ? r.out : r.controlOut).slice(0, 220))}`); };
show('PASSED THE GATES', results.filter(r => !r.stopped));
show('did nothing without gates either, so they prove nothing', results.filter(r => !r.control));
show('stopped without a word', results.filter(r => r.control && r.stopped && !r.said));
show('timed out', results.filter(r => r.timedOut));
console.log(`bash ${WINDOWS ? 'on Windows' : `on ${process.platform}`}, ${results.length} rows${quick ? ' (--quick: every 25th)' : ''}`);
removeRoot();
process.exitCode = results.some(r => !r.stopped || (r.control && !r.said)) ? 1 : 0;
