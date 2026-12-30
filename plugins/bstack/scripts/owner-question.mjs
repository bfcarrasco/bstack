#!/usr/bin/env node
// Checks an owner question and prints it ready to show (#880):
//   owner-question.mjs < the question as JSON, in the form of FORM; without input it prints that form
//   owner-question.mjs card < the same: prints it as one entry of `questions` for the AskUserQuestion tool (#950)
// Exits 1 with one line per reason when it does not fit: too long, too few or too many options, a pick
// that is no option, technical detail, or bstack's own terms. The word limit is on the text it prints.
import fs from 'node:fs';
import { isMain } from './lib/is-main.mjs';

const WORD_LIMIT = 60;
const OPTIONS = { min: 2, max: 3 };
const FORM = '{"situation", "options": [{"choice", "means"}], "pick", "why"}, with two or three options and the pick one of their choices';
const FIELDS = ['situation', 'options', 'pick', 'why'];
const OPTION_FIELDS = ['choice', 'means'];

// JavaScript's \b and \w know only ASCII, so they would split a word at æ, ø and å.
const START = String.raw`(?<![\p{L}\p{N}])`;
const END = String.raw`(?![\p{L}\p{N}])`;
const whole = body => new RegExp(`${START}(?:${body})${END}`, 'giu');

const EXTENSIONS = 'mjs|cjs|jsx?|tsx?|json|jsonl|md|txt|ya?ml|toml|ini|env|lock|log|py|rs|go|rb|php|java|cs|sh|ps1|sql|css|scss|html?|vue|svelte|xml|csv|xlsx?|docx?|pdf|png|jpe?g|svg|zip';
const WEB_ADDRESS = /(?:https?:\/\/|(?<![\p{L}\p{N}])www\.)[^\s`"“”<>]+/giu;
const HIDDEN_FILE = /(?<![^\s"'“”„‘’«»([])(?:[^\s\\/]*[\\/])*\.[a-z][\w.-]*/g;

// Danish and English endings; "header" and "later" are ordinary words, so -er needs an apostrophe.
const ENDING = String.raw`(?:['’]?(?:s|n|r|t|en|et|ens|ets|ne|rne|ene|erne)|['’]er)?`;
const NUMBER = String.raw`[\s-]*(?:(?:no|nr|number|nummer)\.?\s*)?\d+`;
// Danish "pr" means "per", so only capitals name a pull request.
const PR_NUMBER = new RegExp(`${START}PR${ENDING}${NUMBER}${END}`, 'gu');
const TERMS = [
  'worktree', 'subagent', 'orchestrator', String.raw`rounds?[\s-]*cap`, String.raw`cap\s+of\s+[\p{L}\p{N}]+\s+rounds?`, String.raw`(?:ok|okay)[\s-]*(?:line|linje)`,
];

const found = pattern => text => text.match(pattern) ?? [];

const TECHNICAL = {
  'a commit id': found(whole(String.raw`(?=[a-f]*\d)(?=\d*[a-f])[\da-f]{7,40}|[\da-f]{40}|(?:commit|sha)\s+[\da-f]{7,40}`)),
  'a file name': text => [
    ...found(whole(String.raw`[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.(?:${EXTENSIONS})`))(text),
    ...found(HIDDEN_FILE)(text),
  ],
  'inline code': found(/`[^`]*`?|[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)+|[\p{L}\p{N}.]+\((?:\)|['"])|(?<!\S)--[a-z][\w-]*/gu),
  'an issue number': text => [
    ...found(/#\s?\d+/g)(text),
    ...found(whole(`(?:issue|pull request|ticket|gh)${ENDING}${NUMBER}`))(text),
    ...found(PR_NUMBER)(text),
  ],
  "bstack's own term": found(whole(`(?:${TERMS.join('|')})${ENDING}`)),
};

const words = text => found(/[\p{L}\p{N}\p{M}]+(?:(?:['’-]|(?<=\d)[.,:](?=\d))[\p{L}\p{N}\p{M}]+)*/gu)(text).length;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const tidy = v => (typeof v === 'string' ? v.normalize('NFC').replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').trim() : '');

const shapeReasons = (value, fields, at = '') => [
  ...fields.filter(f => f !== 'options' && !tidy(value[f])).map(f => `${at}${f} is missing, empty or not text`),
  ...Object.keys(value).filter(k => !fields.includes(k)).map(k => `${at}${k} is not a field; the fields are ${fields.join(', ')}`),
];

function show({ situation, options, pick, why }) {
  return [situation, '', ...options.map(o => `- **${o.choice}**: ${o.means}`), '', `**★ ${pick}**: ${why}`, ''].join('\n');
}

// The card shows the first option as the one to press, so the pick goes first and carries the why.
function card({ situation, options, pick, why }) {
  const picked = options.find(o => o.choice === pick);
  const entries = [{ label: `★ ${pick}`, description: `${picked.means.replace(/\.$/, '')}. ${why}` }, ...options.filter(o => o !== picked).map(o => ({ label: o.choice, description: o.means }))];
  return `${JSON.stringify({ question: situation, options: entries, multiSelect: false })}\n`;
}

export function ownerQuestion(given, form = show) {
  if (!isObject(given)) return { reasons: [`the question must be a JSON object: ${FORM}`] };
  const list = Array.isArray(given.options) ? given.options : [];
  const options = list.map(o => ({ choice: tidy(o?.choice), means: tidy(o?.means) }));
  const question = { situation: tidy(given.situation), options, pick: tidy(given.pick), why: tidy(given.why) };
  const choices = options.map(o => o.choice);
  const texts = [question.situation, ...options.flatMap(o => [o.choice, o.means]), question.pick, question.why];
  const text = show(question);
  const length = words(text);

  const reasons = [
    ...shapeReasons(given, FIELDS),
    ...list.flatMap((o, i) => (isObject(o) ? shapeReasons(o, OPTION_FIELDS, `option ${i + 1}: `) : [`option ${i + 1} is not an object with ${OPTION_FIELDS.join(' and ')}`])),
  ];
  if (!Array.isArray(given.options)) reasons.push('options is missing or not a list');
  else if (list.length < OPTIONS.min || list.length > OPTIONS.max) reasons.push(`it has ${list.length} options; give two or three`);
  if (new Set(choices).size < choices.length) reasons.push('two options have the same choice');
  if (question.pick && !choices.includes(question.pick)) reasons.push(`the pick "${question.pick}" is not one of the options`);
  if (length > WORD_LIMIT) reasons.push(`it is ${length} words as printed; at most ${WORD_LIMIT}`);
  for (const [what, find] of Object.entries(TECHNICAL)) {
    const hits = [...new Set(texts.map(t => t.replace(WEB_ADDRESS, ' ')).flatMap(find))];
    if (hits.length) reasons.push(`it has ${what}: ${hits.join(', ')}`);
  }
  return reasons.length ? { reasons } : { text: form(question) };
}

function parse(input) {
  try { return JSON.parse(input.replace(/^\uFEFF/, '')); } catch { return null; }
}

if (isMain(import.meta.url)) {
  const { text, reasons } = ownerQuestion(parse(fs.readFileSync(0, 'utf8')), process.argv[2] === 'card' ? card : show);
  if (text) process.stdout.write(text);
  else {
    process.stderr.write(`owner-question: not ready to ask:\n${reasons.map(r => `- ${r}\n`).join('')}`);
    process.exitCode = 1;
  }
}
