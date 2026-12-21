// The lean profile (#601) is a second Claude config dir and T3 provider instance beside the normal one, which may be
// logged in to another account (#638), both named after it with this suffix, so either is found from the other on any machine.
const LEAN = '-lean';

export const isLean = name => name.endsWith(LEAN) && name.length > LEAN.length;
export const normalOf = name => (isLean(name) ? name.slice(0, -LEAN.length) : name);
export const leanOf = name => `${normalOf(name)}${LEAN}`;
