// A train in a process of its own, for the test that kills it: it claims main and then waits.
import { claimTrain } from '../plugins/bstack/scripts/lib/train.mjs';
import { gitIn } from './train-github.mjs';

const { held } = claimTrain(gitIn(process.argv[2]), 'main', { machine: 'killed', token: 'k' });
process.stdout.write(`${held}\n`);
setTimeout(() => {}, 20000);
