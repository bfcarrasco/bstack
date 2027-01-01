// The issues a pull request names in its text: the ones it closes, and the ones it is part of and leaves open.
const ISSUE = '((?:[\\w.-]+\\/[\\w.-]+)?#\\d+|https:\\/\\/github\\.com\\/[\\w.-]+\\/[\\w.-]+\\/issues\\/\\d+)\\b';
const CLOSES = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+${ISSUE}`, 'gi');
const PART_OF = /\bpart of\b(.*)/i;
const ISSUES = new RegExp(ISSUE, 'g');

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

const prose = body => readBody(body).filter(line => !line.fenced).map(({ text }) => text.replace(/`[^`]*`/g, ''));
export const closedBy = body => prose(body).flatMap(text => [...text.matchAll(CLOSES)].map(m => m[1]));
// Every issue a line names after the words `Part of`, however it is written: `Part of #3 and #4`, `Part of spec #3`, a link.
export const partOf = body => prose(body).flatMap(text => PART_OF.exec(text)?.[1].match(ISSUES) ?? []);

export function issueUrl(ref, repo) {
  if (ref.startsWith('https://')) return ref;
  const [home, number] = ref.split('#');
  return `https://github.com/${home || repo}/issues/${number}`;
}
