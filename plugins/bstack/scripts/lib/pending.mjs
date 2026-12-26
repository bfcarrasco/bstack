// What the scripts share about GitHub: which errors pass by themselves, and the repo a PR URL names.
const TRANSIENT = /ETIMEDOUT|timed? ?out|timeout|dial tcp|connectex|connection (reset|refused)|forcibly closed|broken pipe|wsarecv|wsasend|network|no such host|\bEOF\b|TLS handshake|HTTP 50[0234]|error connecting to|check your internet connection|githubstatus\.com|rate limit/i;
const ghOutput = e => String(e?.message ?? e).replace(/^Command failed:[^\n]*\n?/, '');
export const transient = e => e?.code === 'ETIMEDOUT' || TRANSIENT.test(ghOutput(e).replace(/[\w.-]+\/[\w.-]+/g, ''));
export const firstLine = e => ghOutput(e).trim().split('\n')[0];

export const repoOfUrl = url => /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/i.exec(String(url ?? ''))?.[1] ?? null;
