import { BROWSER_CONTEXT, ghFirstLine, headState, postBlocker } from '../../scripts/lib/checks-context.mjs';
import { repoOfUrl } from '../../scripts/lib/pending.mjs';

const DESCRIPTION_MAX = 140;
const COMMENT_MAX = 60000;
const NO_RESULT = 'no result: a page did not load or the run did not finish';

const counted = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// Each of a finding's keys is one cause of it, as a list of identities from strict to loose: two causes are the same when they agree on one.
export function newFindings(findings, baseFindings) {
  const unclaimed = new Set(baseFindings.flatMap(f => f.keys));
  let unmatched = findings.flatMap(f => f.keys);
  const depth = Math.max(0, ...unmatched.map(cause => cause.length));
  for (let level = 0; level < depth; level++) {
    const byIdentity = Map.groupBy([...unclaimed].filter(cause => level in cause), cause => cause[level]);
    unmatched = unmatched.filter(cause => {
      const same = byIdentity.get(cause[level])?.pop();
      unclaimed.delete(same);
      return !same;
    });
  }
  const added = new Set(unmatched);
  return findings.filter(f => f.keys.some(cause => added.has(cause)));
}

function pageList(pages) {
  let text = pages.join('\n');
  if (text.length > COMMENT_MAX) text = `${text.slice(0, text.lastIndexOf('\n', COMMENT_MAX))}\n(cut to fit a GitHub comment)`;
  return `~~~~\n${text}\n~~~~`;
}

function post({ state, summary, pages, pr, head }, gh) {
  const inline = `${summary}: ${pages.join(' ')}`;
  const fits = inline.length <= DESCRIPTION_MAX;
  const target = fits ? pr.url : gh(['pr', 'comment', pr.url, '--body', `Browser check on ${head}: ${summary}\n\n${pageList(pages)}`]).trim();
  gh(['api', `repos/${repoOfUrl(pr.url)}/statuses/${head}`, '-f', `state=${state}`, '-f', `context=${BROWSER_CONTEXT}`, '-f', `description=${fits ? inline : `${summary}, listed in the linked comment`}`, '-f', `target_url=${target}`]);
}

async function inspected(inspectHead, inspectBase) {
  const report = await inspectHead();
  const base = await inspectBase?.();
  return { ...report, newFindings: newFindings(report.findings, base?.findings ?? []) };
}

const withoutKeys = findings => findings.map(({ keys, ...shown }) => shown);

export async function recordBrowserCheck({ pr, pages, inspectHead, inspectBase }, { git, gh, print, warn }) {
  const look = () => headState({ pr }, { git, gh });
  const notPosted = reason => {
    warn(`${BROWSER_CONTEXT} not posted: ${reason}`);
    return 2;
  };
  const before = look();
  const blocked = postBlocker(before);
  if (blocked) return notPosted(blocked);

  let exitCode = 2;
  let outcome = { state: 'failure', summary: NO_RESULT };
  try {
    const report = await inspected(inspectHead, inspectBase);
    const added = report.newFindings.length;
    print({ ...report, findings: withoutKeys(report.findings), newFindings: withoutKeys(report.newFindings) });
    exitCode = added ? 1 : 0;
    outcome = { state: added ? 'failure' : 'success', summary: `${counted(pages.length, 'page')} checked, ${counted(added, 'new finding')}` };
  } catch (error) {
    warn(error.message);
  }

  const after = look();
  const moved = after.head !== before.head && 'the head changed during the run';
  const reason = moved || postBlocker(after);
  if (reason) return notPosted(reason);
  try {
    post({ ...outcome, pages, pr: after.pr, head: after.head }, gh);
  } catch (error) {
    return notPosted(ghFirstLine(error));
  }
  warn(`${BROWSER_CONTEXT} posted: ${outcome.state} on #${after.pr.number} at ${after.head}`);
  return exitCode;
}
