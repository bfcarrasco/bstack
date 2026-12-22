import { BROWSER_CONTEXT, ghFirstLine, headState, postBlocker } from '../../scripts/lib/checks-context.mjs';
import { repoOfUrl } from '../../scripts/lib/pending.mjs';

const DESCRIPTION_MAX = 140;
const COMMENT_MAX = 60000;
const NO_RESULT = 'no result: a page did not load or the run did not finish';

const counted = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

const isOverflow = finding => finding.check === 'overflow';
const overflowPlace = ({ path, width }) => JSON.stringify([path, width]);
const overflowSize = ({ scrollWidth, clientWidth }) => scrollWidth - clientWidth;

export function newFindings(findings, baseFindings) {
  const baseSizes = new Map(baseFindings.filter(isOverflow).map(f => [overflowPlace(f), overflowSize(f)]));
  const unclaimed = Map.groupBy(baseFindings.filter(f => !isOverflow(f)).flatMap(f => f.keys), key => key);
  const isWider = f => overflowSize(f) > (baseSizes.get(overflowPlace(f)) ?? 0);
  const isAdded = f => f.keys.filter(key => !unclaimed.get(key)?.pop()).length > 0;
  return findings.filter(f => (isOverflow(f) ? isWider(f) : isAdded(f)));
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

function withLandings(pages, redirects = []) {
  const landings = new Map(redirects.map(({ path, landed }) => [path, landed]));
  return pages.map(page => (landings.has(page) ? `${page} (lands on ${landings.get(page)})` : page));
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
  let outcome;
  try {
    const report = await inspected(inspectHead, inspectBase);
    const added = report.newFindings.length;
    print({ ...report, findings: withoutKeys(report.findings), newFindings: withoutKeys(report.newFindings) });
    exitCode = added ? 1 : 0;
    outcome = { state: added ? 'failure' : 'success', summary: `${counted(pages.length, 'page')} checked, ${counted(added, 'new finding')}`, pages: withLandings(pages, report.redirects) };
  } catch (error) {
    warn(error.message);
    outcome = { state: 'failure', summary: error.summary ?? NO_RESULT, pages };
  }

  const after = look();
  const moved = after.head !== before.head && 'the head changed during the run';
  const reason = moved || postBlocker(after);
  if (reason) return notPosted(reason);
  try {
    post({ ...outcome, pr: after.pr, head: after.head }, gh);
  } catch (error) {
    return notPosted(ghFirstLine(error));
  }
  warn(`${BROWSER_CONTEXT} posted: ${outcome.state} on #${after.pr.number} at ${after.head}`);
  return exitCode;
}
