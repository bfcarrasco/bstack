// The machine-local list of private names: one case-insensitive regex per line, from a --names file,
// else $BSTACK_PRIVATE_NAMES, else ~/.config/bstack/private-names.txt. The names never live in a repo.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_NAMES_FILE = path.join(os.homedir(), '.config', 'bstack', 'private-names.txt');

export function namesSource({ namesFile, env = process.env, defaultFile = DEFAULT_NAMES_FILE }) {
  if (namesFile) return { origin: namesFile, text: fs.readFileSync(namesFile, 'utf8') };
  if (env.BSTACK_PRIVATE_NAMES?.trim()) return { origin: 'BSTACK_PRIVATE_NAMES', text: env.BSTACK_PRIVATE_NAMES };
  if (fs.existsSync(defaultFile)) return { origin: defaultFile, text: fs.readFileSync(defaultFile, 'utf8') };
  return null;
}

const patternLines = text => text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));

export function parsePatterns(text) {
  return patternLines(text).map((line, index) => {
    try {
      return new RegExp(line, 'i');
    } catch {
      throw new Error(`pattern ${index} is not a valid regular expression`);
    }
  });
}

// Every valid pattern of the list, and the indexes of those that are not valid regexes, for a caller
// that must check what it can rather than stop.
export function loadPatterns({ env = process.env, defaultFile = DEFAULT_NAMES_FILE } = {}) {
  let source;
  try {
    source = namesSource({ env, defaultFile });
  } catch (e) {
    return { patterns: [], invalid: [], unreadable: e.code ?? e.message };
  }
  const patterns = [];
  const invalid = [];
  patternLines(source?.text ?? '').forEach((line, index) => {
    try {
      patterns.push(new RegExp(line, 'i'));
    } catch {
      invalid.push(index);
    }
  });
  return { patterns, invalid };
}
