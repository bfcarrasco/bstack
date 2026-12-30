// #880: an owner question is data; one command refuses a long or technical one, naming each reason, and prints the rest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'bstack');
const SCRIPT = path.join(PLUGIN, 'scripts', 'owner-question.mjs');
const RECORDED = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'owner-questions.json'), 'utf8'));

const run = (input, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });

const DANISH = {
  situation: 'Kunder får i dag først besked, når varen er på lager igen.',
  options: [{ choice: 'Send også før', means: 'flere mails, men færre spørgsmål' }, { choice: 'Behold', means: 'kunderne må selv spørge' }],
  pick: 'Send også før',
  why: 'Det er det, de oftest ringer om.',
};
const ENGLISH = {
  situation: 'Customers hear nothing until the item is back in stock.',
  options: [{ choice: 'Tell them earlier', means: 'more mail, fewer calls' }, { choice: 'Keep it', means: 'they have to ask' }],
  pick: 'Tell them earlier',
  why: 'It is what most of them call about.',
};

function refused(question, ...reasons) {
  const r = run(question);
  assert.equal(r.status, 1, `not refused: ${JSON.stringify(question)}`);
  assert.equal(r.stdout, '');
  for (const reason of reasons) assert.ok(r.stderr.includes(reason), `${reason}\nnot in\n${r.stderr}`);
  return r.stderr;
}

function printed(question) {
  const r = run(question);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const withText = text => ({ ...DANISH, why: text });

test('a question that fits is printed ready to show, with nothing in another language', () => {
  assert.equal(printed(DANISH), [
    'Kunder får i dag først besked, når varen er på lager igen.', '',
    '- **Send også før**: flere mails, men færre spørgsmål', '- **Behold**: kunderne må selv spørge', '',
    '**★ Send også før**: Det er det, de oftest ringer om.', '',
  ].join('\n'));
  assert.match(printed(ENGLISH), /\n\*\*★ Tell them earlier\*\*: It is what most of them call about\.\n$/);
  const short = { situation: 'Kunder får besked for sent. Send mail hver dag?', options: [{ choice: 'Ja', means: 'flere mails' }, { choice: 'Nej', means: 'færre mails' }], pick: 'Ja', why: 'Kunderne spørger ofte.' };
  assert.equal(printed(short), `${short.situation}\n\n- **Ja**: flere mails\n- **Nej**: færre mails\n\n**★ Ja**: ${short.why}\n`);
});

test('#950: as a card the pick comes first with its reason, the other options keep their order, and a question that does not fit is refused the same way', () => {
  const three = { ...DANISH, options: [{ choice: 'Behold', means: 'kunderne må selv spørge.' }, { choice: 'Stop', means: 'ingen mails' }, DANISH.options[0]] };
  const r = run(three, 'card');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    question: DANISH.situation,
    options: [
      { label: '★ Send også før', description: 'flere mails, men færre spørgsmål. Det er det, de oftest ringer om.' },
      { label: 'Behold', description: 'kunderne må selv spørge.' },
      { label: 'Stop', description: 'ingen mails' },
    ],
    multiSelect: false,
  });
  const refusal = run(withText('se a.mjs'), 'card');
  assert.deepEqual([refusal.status, refusal.stdout, refusal.stderr], [1, '', run(withText('se a.mjs')).stderr]);
});

test('60 printed words pass and 61 do not, and a word with æ, ø or å is one word', () => {
  const rest = printed(withText('x')).match(/[\p{L}\p{N}]+/gu).length - 1;
  const filler = n => Array(n).fill('rødgrødså').join(' ');
  assert.ok(printed(withText(filler(60 - rest))));
  refused(withText(filler(61 - rest)), '61 words');
  assert.ok(printed(withText(filler(60 - rest).normalize('NFD'))));
});

test('fewer than two or more than three options are refused', () => {
  const options = n => Array.from({ length: n }, (_, i) => ({ choice: `Valg ${i}`, means: 'sådan' }));
  for (const n of [0, 1, 4]) refused({ ...DANISH, options: options(n), pick: 'Valg 0' }, `${n} options`);
  for (const n of [2, 3]) assert.ok(printed({ ...DANISH, options: options(n), pick: 'Valg 0' }));
});

test('a pick must be an option, however its å is encoded', () => {
  refused({ ...DANISH, pick: 'Noget tredje' }, '"Noget tredje" is not one of the options');
  assert.ok(printed({ ...DANISH, pick: DANISH.pick.normalize('NFD') }));
});

test('technical detail and bstack terms are refused in every field, with the words', () => {
  const cases = {
    'a commit id': ['aab0141', '53BEEF1A2E22B2B6AFB13D7D3E49828D10D89744', 'commit 1234567'],
    'a file name': ['land.mjs', 'grød.txt', '.gitignore', 'config/.env', '~/.gitignore', './.env', '/srv/app/.env.local', 'config\\.env'],
    'inline code': ['`x`', 'risk_paths', 'truncate()', '--force'],
    'an issue number': ['#12', 'PR 818', 'issue 880', 'PR nr. 5', 'GH-7', "PR'en 818", 'issuet 880'],
    "bstack's own term": ['worktree', 'Subagents', 'round cap', 'OK line', 'OK-linjen'],
  };
  for (const [reason, texts] of Object.entries(cases)) {
    for (const text of texts) refused(withText(`Så er ${text} på vej.`), reason, text);
  }
  for (const text of ['".env"', '(.env)']) refused(withText(`Så er ${text} på vej.`), 'a file name: .env');
  const [first, second] = DANISH.options;
  for (const question of [
    { ...DANISH, situation: 'Se #12.' },
    { ...DANISH, options: [first, { ...second, means: 'se #12' }] },
    { ...DANISH, options: [first, { ...second, choice: 'Behold #12' }] },
  ]) refused(question, 'an issue number: #12');
});

test('ordinary Danish and English words that look like it pass', () => {
  for (const text of [
    'Åbent 24/7 og/eller på lørdage, f.eks. den 3/12.', 'Det koster 1234567 kr. eller 99 kr./måned.', 'Prisen er 1.250,50 kr. (inkl. moms).',
    'Kunde(r) på kontoret i planet, planlagt og eftertænksomt.', 'The header loads later, overhead and all.', 'Facade, decade and effaced are words.', 'Skriv til kunde.dk.',
    "Firmaet A/S har 24/7-support, '24/7', for m/k.", 'Det koster 5 kr. pr. 100 kunder.',
    'Det koster 5 kr pr 100.', 'The gate is at the head of the lane.', 'Skriv morgen/aften eller navn/adresse.',
    'Se https://example.com/orders/index.html#12 eller www.example.com/a_b.', 'Se https://example.com/.well-known/x i dag.',
  ]) assert.ok(printed(withText(text)), text);
});

test('every reason is named at once', () => {
  const text = refused({ situation: `Se #12 i land.mjs ${'ord '.repeat(60)}`, options: [{ choice: 'Ja', means: 'worktree' }], pick: 'Nej', why: '`x` aab0141' });
  for (const reason of ['words', '1 options', 'pick', 'commit id', 'file name', 'inline code', 'issue number', 'own term']) assert.ok(text.includes(reason), reason);
});

test('input of the wrong shape is refused with what is wrong', () => {
  for (const input of ['', 'not json', '[]', 'null', '"text"']) refused(input, 'must be a JSON object');
  refused({}, 'situation is missing', 'options is missing', 'pick is missing', 'why is missing');
  refused({ ...DANISH, options: 'Ja' }, 'options is missing or not a list');
  refused({ ...DANISH, options: [null, { choice: 5, means: ' ' }] }, 'option 1 is not an object', 'option 2: choice', 'option 2: means');
  refused({ ...DANISH, note: 'x' }, 'note is not a field');
  refused({ ...DANISH, options: [DANISH.options[0], DANISH.options[0]] }, 'the same choice');
});

test('five owner questions recorded on issues are refused for their text, and pass rewritten', () => {
  assert.equal(RECORDED.length, 5);
  for (const { source, recorded, refusedFor, rewritten } of RECORDED) {
    assert.ok(printed(rewritten), source);
    refused({ ...rewritten, situation: recorded }, 'words as printed', ...refusedFor);
  }
});
