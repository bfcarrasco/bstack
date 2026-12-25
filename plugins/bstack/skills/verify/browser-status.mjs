#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { BROWSER_CONTEXT, ghFirstLine, headState, postBlocker } from '../../scripts/lib/checks-context.mjs';
import { isMain } from '../../scripts/lib/is-main.mjs';
import { repoOfUrl } from '../../scripts/lib/pending.mjs';

const DESCRIPTION_MAX = 140;
const COMMENT_MAX = 60000;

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

const withoutKeys = findings => findings.map(({ keys, ...shown }) => shown);

export function recordBrowserCheck({ pr, sha, head, base }, { git, gh, print, warn }) {
  const notPosted = reason => {
    warn(`${BROWSER_CONTEXT} not posted: ${reason}`);
    return 2;
  };
  const state = headState({ pr }, { git, gh });
  const reason = state.head === sha ? postBlocker(state) : `the pages were measured at ${sha}, and HEAD is ${state.head}`;
  if (reason) return notPosted(reason);

  const added = newFindings(head.findings, base?.findings ?? []);
  print({ findings: withoutKeys(head.findings), newFindings: withoutKeys(added) });
  const outcome = { state: added.length ? 'failure' : 'success', summary: `${counted(head.pages.length, 'page')} checked, ${counted(added.length, 'new finding')}`, pages: head.pages };
  try {
    post({ ...outcome, pr: state.pr, head: sha }, gh);
  } catch (error) {
    return notPosted(ghFirstLine(error));
  }
  warn(`${BROWSER_CONTEXT} posted: ${outcome.state} on #${state.pr.number} at ${sha}`);
  return added.length ? 1 : 0;
}

const USAGE = 'usage: node browser-status.mjs --pr <number> --sha <commit the head was measured at> --head <result.json>... [--base <result.json>]...';

const isText = value => typeof value === 'string' && value !== '';
const isPath = value => isText(value) && value.startsWith('/');
const isSize = value => Number.isInteger(value) && value > 0;

const WIDTHS = [375, 768, 1280];
const LOOPBACK = /^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/;
const serverOf = origin => {
  const url = new URL(origin);
  return [LOOPBACK.test(url.hostname) ? 'loopback' : url.hostname, url.port || url.protocol].join();
};

const isMeasured = finding => (isOverflow(finding)
  ? [finding.width, finding.scrollWidth, finding.clientWidth].every(isSize)
  : isText(finding?.check) && Array.isArray(finding.keys) && finding.keys.length > 0 && finding.keys.every(isText));

function readResult(file) {
  const refuse = why => { throw new Error(`${file} is no result of browser-check.js: ${why}`); };
  let result;
  try {
    result = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    refuse(error.message);
  }
  if (!Array.isArray(result?.pages) || !result.pages.length || !result.pages.every(isPath)) refuse('`pages` names no page');
  if (!URL.canParse(result.origin)) refuse('`origin` is missing');
  if (!Array.isArray(result.widths) || !result.widths.length || !result.widths.every(isSize)) refuse('`widths` names no width');
  if (typeof result.statics !== 'boolean') refuse('`statics` is missing');
  if (!Array.isArray(result.findings)) refuse('`findings` is missing');
  const unmeasured = result.findings.find(finding => !finding || !result.pages.includes(finding.path) || !isMeasured(finding));
  if (unmeasured !== undefined) refuse(`a finding lacks its page, its size or its keys (run the check with { keys: true }): ${JSON.stringify(unmeasured)}`);
  return result;
}

function readResults(files) {
  const results = files.map(readResult);
  const servers = [...new Set(results.map(r => serverOf(r.origin)))];
  if (servers.length > 1) throw new Error(`the results of one side come from several servers: ${servers.join(' and ')}`);
  const pages = [...new Set(results.flatMap(r => r.pages))];
  for (const page of pages) {
    const ofPage = results.filter(r => r.pages.includes(page));
    const missing = WIDTHS.filter(width => !ofPage.some(r => r.widths.includes(width)));
    if (missing.length) throw new Error(`${page} was not measured at ${missing.join(', ')} px`);
    if (ofPage.filter(r => r.statics).length !== 1) throw new Error(`${page} needs exactly one result with { statics: true }, the default`);
  }
  return { server: servers[0], pages, findings: results.flatMap(r => r.findings) };
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { pr: { type: 'string' }, sha: { type: 'string' }, head: { type: 'string', multiple: true }, base: { type: 'string', multiple: true } } });
  if (!/^[1-9]\d*$/.test(values.pr ?? '') || !/^[0-9a-f]{40}$/.test(values.sha ?? '') || !values.head) throw new Error(USAGE);
  const head = readResults(values.head);
  const base = values.base && readResults(values.base);
  if (base?.server === head.server) throw new Error('--base is the same server as the one under test');
  const run = command => args => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return recordBrowserCheck({ pr: values.pr, sha: values.sha, head, base }, {
    git: run('git'),
    gh: run('gh'),
    print: report => console.log(JSON.stringify(report, null, 2)),
    warn: line => console.error(line),
  });
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
