// The change record of a pull request (#958): the part `## Change` of its text, which land writes as the body of the squash
// commit. One or two sentences of effect, then the lines `Why:` and `Audience: user|internal`; land adds `Spec:` and `Closes:`.
export const RECORD_LIMIT = 400;
export const AUDIENCES = ['user', 'internal'];

const HEADING = /^#{1,6}\s+(.*?)\s*#*\s*$/;
const FIELD = /^(Why|Audience|Spec|Closes):\s*(.*)$/i;
const FORM = 'a part `## Change` with one or two sentences on what changes for the user, then the lines `Why: <the reason>` and `Audience: user` or `Audience: internal`';
const oneLine = parts => parts.join(' ').replace(/\s+/g, ' ').trim();

// `lines` are the lines of the PR text outside code fences and HTML comments.
export function changeRecord(lines) {
  const from = lines.findIndex(line => /^change$/i.test(HEADING.exec(line)?.[1] ?? ''));
  if (from < 0) return { problems: [`the PR text has no change record: add ${FORM}`] };
  const rest = lines.slice(from + 1);
  const end = rest.findIndex(line => HEADING.test(line));
  const parts = { effect: [] };
  let into = 'effect';
  for (const line of end < 0 ? rest : rest.slice(0, end)) {
    const [, name, value] = FIELD.exec(line.trim()) ?? [];
    if (name) into = name.toLowerCase();
    (parts[into] ??= []).push(name ? value : line);
  }
  const [effect, why, audience] = [parts.effect, parts.why ?? [], parts.audience ?? []].map(oneLine);
  const text = `${effect}\n\nWhy: ${why}\nAudience: ${audience}`;
  const problems = [
    ...(effect ? [] : ['the change record does not say what changes: write one or two sentences under `## Change`']),
    ...(why ? [] : ['the change record has no `Why: <the reason>` line']),
    ...(AUDIENCES.includes(audience) ? [] : [audience ? `the change record has \`Audience: ${audience}\`: write \`Audience: user\` when users see the change, else \`Audience: internal\`` : 'the change record has no `Audience: user` or `Audience: internal` line']),
    ...(text.length > RECORD_LIMIT ? [`the change record is ${text.length} characters and the limit is ${RECORD_LIMIT}: say the effect and the reason shorter; the proof stays in the PR text`] : []),
  ];
  return problems.length ? { problems } : { text, problems };
}

// The body of the squash commit: the record, then the spec of the closed tickets and the tickets themselves.
export function commitBody(record, { specs = [], closes = [] } = {}) {
  const listed = (name, refs) => (refs.length ? [`${name}: ${[...new Set(refs)].join(', ')}`] : []);
  return [record, ...listed('Spec', specs), ...listed('Closes', closes)].join('\n');
}
