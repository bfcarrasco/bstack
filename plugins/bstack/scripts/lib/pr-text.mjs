// The issues a pull request names in its text: the ones it closes, and the ones it is part of and leaves open.
const ISSUE = '((?:[\\w.-]+\\/[\\w.-]+)?#\\d+|https:\\/\\/github\\.com\\/[\\w.-]+\\/[\\w.-]+\\/issues\\/\\d+)\\b';
const CLOSES = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+${ISSUE}`, 'gi');
const PART_OF = new RegExp(`\\bpart of:?\\s+${ISSUE}`, 'gi');

// The lines of a body outside code fences and HTML comments.
export function readBody(body) {
  let fence = null;
  return String(body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/).map(text => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    const fenced = Boolean(fence || mark);
    if (!fence) fence = mark ?? null;
    else if (mark?.startsWith(fence)) fence = null;
    return { text, fenced };
  });
}

const named = words => body => readBody(body).filter(line => !line.fenced).flatMap(({ text }) => [...text.replace(/`[^`]*`/g, '').matchAll(words)].map(m => m[1]));
export const closedBy = named(CLOSES);
export const partOf = named(PART_OF);

export function issueUrl(ref, repo) {
  if (ref.startsWith('https://')) return ref;
  const [home, number] = ref.split('#');
  return `https://github.com/${home || repo}/issues/${number}`;
}
