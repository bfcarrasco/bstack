const OPEN = new Set('([{');
const CLOSE = new Set(')]}');
const isWord = text => /^[\w$\u0080-￿]/.test(text);
const startsName = text => isWord(text) || ['"', '#', '@'].includes(text);
const setOf = words => new Set(words.split(' '));

export function tokenRecorder(src) {
  const tokens = [];
  let end = 0;
  return {
    tokens,
    push(at, stop, text = src.slice(at, stop)) {
      const last = tokens.at(-1);
      const joins = last && end === at && ((isWord(last.text) && isWord(text)) || (text === '>' && (last.text === '=' || last.text === '-')));
      if (joins) last.text += text;
      else tokens.push({ text, newline: src.slice(end, at).includes('\n') });
      end = stop;
    },
  };
}

function bracketed(tokens) {
  const n = tokens.length;
  const partner = new Array(n).fill(n);
  const open = [];
  tokens.forEach(({ text }, i) => {
    if (OPEN.has(text)) open.push(i);
    else if (CLOSE.has(text) && open.length) {
      partner[i] = open.pop();
      partner[partner[i]] = i;
    } else if (CLOSE.has(text)) partner[i] = -1;
  });
  const text = i => tokens[i]?.text ?? '';
  const after = i => (OPEN.has(text(i)) ? partner[i] + 1 : i + 1);
  const bodyAfter = (from, opens = i => text(i) === '{') => {
    let angle = 0;
    for (let i = from; i < n && text(i) !== ';' && !CLOSE.has(text(i)); i = after(i)) {
      if (angle === 0 && opens(i)) return i;
      if (text(i) === '<') angle++;
      else if (text(i) === '>') angle--;
    }
    return -1;
  };
  return { n, partner, text, after, bodyAfter, newline: i => Boolean(tokens[i]?.newline) };
}

const CODE = 'code', STATEMENTS = 'statements', MEMBERS = 'members', PARAMS = 'params', ARGS = 'args';
const OPERATORS = setOf('= ( [ ? : & | + - * / % ^ ~ ! . < =>');
const VALUE_FOLLOWS = new Set([...OPERATORS, ',', ...setOf('return default in of extends as satisfies is keyof typeof new readonly')]);
const CALLED_FROM = new Set([...OPERATORS].filter(o => o !== '*').concat('@', 'new', 'await', 'typeof', 'extends'));
const DECLARES = setOf('@ function class const let var export');
const DECLARES_NAME = setOf('interface enum type namespace module declare abstract using');
const MEMBER_PUNCTUATION = setOf('[ * @ # ( <');
const TYPE_BLOCK_FOLLOWS = setOf('= | & > [ {');

export function jsDocPosition(tokens) {
  const { n, partner, text, after, bodyAfter, newline } = bracketed(tokens);
  const kinds = new Map([[-1, STATEMENTS]]), parent = [], inCode = [];
  let scope = -1, codeUntil = 0, typeUntil = 0;

  const breaksStatement = i => newline(i) && (startsName(text(i)) || (kinds.get(scope) === MEMBERS && text(i) === '[')) && !OPERATORS.has(text(i - 1)) && text(i - 1) !== ',';
  const expressionEnd = (from, stops) => {
    let i = from;
    while (i < n && !CLOSE.has(text(i)) && !stops.has(text(i)) && !kinds.has(i) && !(i > from && breaksStatement(i))) i = after(i);
    return i;
  };
  const isTypeBlock = i => TYPE_BLOCK_FOLLOWS.has(text(partner[i] + 1)) && !newline(partner[i] + 1);

  const nameBefore = paren => {
    let i = paren - 1;
    if (text(i) === '>') {
      for (let angle = 1; angle > 0 && i > scope;) {
        i--;
        if (text(i) === '>') angle++;
        else if (text(i) === '<') angle--;
      }
      i--;
    }
    if (text(i) === '?') i--;
    return text(i) === ']' ? partner[i] : i;
  };
  const isParams = paren => {
    if (text(partner[paren] + 1) === '=>') return true;
    const name = nameBefore(paren);
    const lead = text(name - 1) === '*' ? text(name - 2) : text(name - 1);
    if (text(name) === 'function' || lead === 'function' || (text(name) === '*' && lead === 'function')) return true;
    if (text(partner[paren] + 1) === ':' && text(expressionEnd(partner[paren] + 2, new Set([';', '=', ',', '=>']))) === '=>') return true;
    return kinds.get(scope) === MEMBERS && (text(name) === 'new' || !CALLED_FROM.has(text(name))) && !CALLED_FROM.has(text(name - 1));
  };
  const bodyOf = paren => {
    const next = partner[paren] + 1;
    if (text(next) === '{') return next;
    if (text(next) !== ':') return -1;
    let angle = 0;
    for (let i = next + 1; i < n && !CLOSE.has(text(i)) && ![';', '='].includes(text(i)) && !breaksStatement(i); i = after(i)) {
      if (text(i) === '<') angle++;
      else if (text(i) === '>') angle--;
      else if (text(i) === ',' && angle <= 0) return -1;
      else if (text(i) === '{' && angle <= 0 && !VALUE_FOLLOWS.has(text(i - 1))) return i;
    }
    return -1;
  };
  const isCaseLabel = colon => {
    for (let i = colon - 1; i > scope && ![';', '=', '?', '{', '}'].includes(text(i)); i = CLOSE.has(text(i)) ? partner[i] - 1 : i - 1) {
      if (text(i) === 'case' || (text(i) === 'default' && i === colon - 1)) return true;
    }
    return false;
  };
  const kindOf = i => {
    if (text(i) === '[') return ARGS;
    if (text(i) === '(') return isParams(i) ? PARAMS : ARGS;
    if (VALUE_FOLLOWS.has(text(i - 1)) && !(text(i - 1) === ':' && isCaseLabel(i - 1))) return MEMBERS;
    return kinds.get(scope) === MEMBERS ? CODE : STATEMENTS;
  };
  const readKeyword = i => {
    if (text(i - 1) === '.') return;
    const named = isWord(text(i + 1));
    if ((text(i) === 'class' && (named || text(i + 1) === '{')) || (named && (text(i) === 'interface' || text(i) === 'enum'))) {
      const body = bodyAfter(i + 1);
      if (body >= 0) kinds.set(body, MEMBERS);
      if (body >= 0 && text(i) === 'interface') typeUntil = partner[body];
    } else if (text(i) === 'type' && named && kinds.get(scope) === STATEMENTS) {
      typeUntil = expressionEnd(i + 2, new Set([';']));
    }
  };

  for (let i = 0; i <= n; i++) {
    parent[i] = scope;
    inCode[i] = i < codeUntil;
    if (OPEN.has(text(i))) {
      if (!inCode[i]) {
        if (!kinds.has(i)) kinds.set(i, kindOf(i));
        if (kinds.get(i) === PARAMS && bodyOf(i) >= 0) kinds.set(bodyOf(i), CODE);
        if (kinds.get(i) === CODE) codeUntil = partner[i];
      }
      scope = i;
    } else if (CLOSE.has(text(i))) scope = parent[scope] ?? -1;
    else if (inCode[i]) continue;
    else if (text(i) !== '=>') readKeyword(i);
    else if (i >= typeUntil && text(i + 1) !== '{') codeUntil = expressionEnd(i + 1, new Set([';', ',', '=']));
    else if (i >= typeUntil && !isTypeBlock(i + 1)) kinds.set(i + 1, CODE);
  }

  const assignsMember = i => {
    let k = i + 1;
    while (text(k) === '.' || text(k) === '[') k = text(k) === '.' ? k + 2 : after(k);
    return isWord(text(i)) && k > i + 1 && text(k) === '=' && text(k + 1) !== '=';
  };
  const declares = i => DECLARES.has(text(i))
    || (DECLARES_NAME.has(text(i)) && startsName(text(i + 1)))
    || (text(i) === 'async' && text(i + 1) === 'function')
    || (text(i) === 'import' && text(i + 1) !== '(' && text(i + 1) !== '.')
    || assignsMember(i);
  const ACCEPTS = {
    [STATEMENTS]: i => !OPERATORS.has(text(i - 1)) && text(i - 1) !== ',' && declares(i),
    [MEMBERS]: i => !OPERATORS.has(text(i - 1))
      && (isWord(text(i)) || text(i) === '"' || (MEMBER_PUNCTUATION.has(text(i)) && (newline(i) || [';', ',', '{', '}'].includes(text(i - 1))))),
    [PARAMS]: i => ['(', ','].includes(text(i - 1)) && (isWord(text(i)) || ['{', '[', '.', '@'].includes(text(i))),
  };
  return ({ next }) => next < n && !inCode[next] && Boolean(ACCEPTS[kinds.get(parent[next])]?.(next));
}

const ITEMS = 'items', MACRO = 'macro', RULES = 'macro_rules', FIELDS = 'fields', FN = 'fn';
const ITEM_STARTS = setOf('pub fn struct enum union trait impl mod const static type use extern unsafe async macro_rules macro default auto');
const HOLDS = { mod: ITEMS, trait: ITEMS, impl: ITEMS, extern: ITEMS, struct: FIELDS, enum: FIELDS, union: FIELDS };

export function rustDocPosition(tokens) {
  const { n, partner, text, bodyAfter } = bracketed(tokens);
  const kinds = new Map([[-1, ITEMS]]), parent = [], inCode = [];
  let scope = -1, codeUntil = 0;

  const holds = (i, kind) => i >= 0 && !kinds.has(i) && kinds.set(i, kind);
  const kindOf = i => {
    const outer = kinds.get(scope);
    if (text(i - 1) === '$') return outer;
    if (outer === MACRO || outer === RULES) return text(i - 1) === '=' || text(i - 1) === '|' ? CODE : outer;
    const named = isWord(text(i - 1)) && ['{', ',', ']'].includes(text(i - 2));
    return outer === FIELDS && named && text(i) !== '[' ? FIELDS : CODE;
  };
  const readKeyword = i => {
    const named = isWord(text(i + 1));
    if (text(i) === 'fn' && named) {
      const body = bodyAfter(i + 1);
      if (body >= 0) kinds.set(body, FN);
    } else if (text(i) === 'struct' && named) {
      const where = bodyAfter(i + 1, k => text(k) === 'where');
      holds(bodyAfter(i + 1, k => text(k) === '{' || (text(k) === '(' && (where < 0 || k < where))), FIELDS);
    } else if (Object.hasOwn(HOLDS, text(i)) && (named || text(i) === 'impl' || text(i) === 'extern')) {
      holds(bodyAfter(i + 1), HOLDS[text(i)]);
    } else if (text(i) === '!' && isWord(text(i - 1))) {
      const body = named ? i + 2 : i + 1;
      if (OPEN.has(text(body))) holds(body, text(i - 1) === 'macro_rules' ? RULES : MACRO);
    }
  };

  for (let i = 0; i <= n; i++) {
    parent[i] = scope;
    inCode[i] = i < codeUntil;
    if (OPEN.has(text(i))) {
      if (!inCode[i]) {
        holds(i, kindOf(i));
        if ([CODE, FN].includes(kinds.get(i))) codeUntil = partner[i];
      }
      scope = i;
    } else if (CLOSE.has(text(i))) scope = parent[scope] ?? -1;
    else if (!inCode[i]) readKeyword(i);
  }

  const opensItem = next => {
    const open = parent[next];
    let i = open + 1;
    while (i < next && text(i) === '#' && text(i + 1) === '!' && text(i + 2) === '[') i = partner[i + 2] + 1;
    return i === next && (open < 0 || !inCode[open]) && [ITEMS, MACRO, FN].includes(kinds.get(open));
  };
  const precedesItem = next => {
    let i = next;
    while (text(i) === '#' && text(i + 1) === '[') i = partner[i + 1] + 1;
    if (i >= n || inCode[next]) return false;
    const kind = kinds.get(parent[next]);
    if (ITEM_STARTS.has(text(i))) return true;
    if (kind === RULES) return text(i).startsWith('$');
    if (kind !== FIELDS && kind !== MACRO) return false;
    return !CLOSE.has(text(i)) && ![',', ';', 'let'].includes(text(i)) && ![':', '='].includes(text(next - 1));
  };
  return ({ next, body }) => (body.startsWith('!') ? opensItem(next) : precedesItem(next));
}
