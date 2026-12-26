// Reads what a Claude Code transcript holds, and the plugin version named in a line of it.
const PLUGIN_VERSION = /plugins[\\/]+cache[\\/]+bstack[\\/]+bstack[\\/]+([0-9a-f]{12})[\\/]/;
export const UNKNOWN_VERSION = 'unknown';
export const pluginVersionOf = line => PLUGIN_VERSION.exec(line)?.[1] ?? null;

// Reports from several machines must sort alike; localeCompare in da-DK puts "aa" after "z".
export const byCodePoint = (a, b) => (a > b) - (a < b);

export const isHandback = block => block?.type === 'tool_use' && block.name === 'SubagentHandback';
const contentOf = entry => (Array.isArray(entry?.message?.content) ? entry.message.content : []);
const writtenOf = block => (block?.type === 'text' ? block.text : isHandback(block) ? block.input?.message : null);

// Everything an agent wrote or handed back in its transcript, newest first. A run that ends with the
// SubagentHandback call has its report only in that call.
export const reportTexts = entries => entries.filter(e => e.type === 'assistant').flatMap(contentOf)
  .map(writtenOf).filter(Boolean).reverse();
