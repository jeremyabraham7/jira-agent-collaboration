'use strict';
// The JQL subset the fake Jira understands. Anything outside it throws a plain
// Error naming the token, so a new JQL builder cannot silently drift from the
// fake. Only the unbounded-query rule is a JiraError (Jira rejects those, 400).
//
// The engine works on "views": plain objects built by the fake with one entry
// per searchable field. String-ish fields are arrays of the values the field
// can be compared by (an issue type matches by name or id); `duedate`,
// `updated` and `created` are epoch ms (or null); `hierarchylevel` is a number.

const { JiraError } = require('../errors');

const FIELDS = {
  project: 'text', parent: 'text', key: 'text', assignee: 'text', reporter: 'text',
  watcher: 'text', labels: 'text', fixversion: 'text', status: 'text', statuscategory: 'text',
  issuetype: 'text', issuelinktype: 'text', hierarchylevel: 'number', duedate: 'date', updated: 'date', created: 'date',
};
// Jira's documented names for the Type field (`issuetype` is the older one).
const ALIASES = { type: 'issuetype', worktype: 'issuetype' };
const UNIT_MS = { w: 7 * 864e5, d: 864e5, h: 36e5, m: 6e4 };

function tokenize(jql) {
  const tokens = [];
  let i = 0;
  while (i < jql.length) {
    const c = jql[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '(') { tokens.push({ type: 'lp', text: c }); i += 1; continue; }
    if (c === ')') { tokens.push({ type: 'rp', text: c }); i += 1; continue; }
    if (c === ',') { tokens.push({ type: 'comma', text: c }); i += 1; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let out = '';
      while (j < jql.length && jql[j] !== c) {
        if (jql[j] === '\\' && j + 1 < jql.length) j += 1;
        out += jql[j];
        j += 1;
      }
      if (j >= jql.length) throw new Error(`unsupported JQL: unterminated quote at ${i}`);
      tokens.push({ type: 'str', text: out });
      i = j + 1;
      continue;
    }
    const op = /^(!=|<=|>=|=|<|>|!~|~|!)/.exec(jql.slice(i));
    if (op) { tokens.push({ type: 'op', text: op[1] }); i += op[1].length; continue; }
    const word = /^[^\s(),=!<>~"']+/.exec(jql.slice(i));
    tokens.push({ type: 'word', text: word[0] });
    i += word[0].length;
  }
  return tokens;
}

const lower = (t) => String(t && t.text).toLowerCase();
const isWord = (t, w) => t && t.type === 'word' && lower(t) === w;

function toMs(value, ctx) {
  if (value.fn === 'now') return ctx.now;
  const text = value.text;
  const rel = /^([+-]?\d+)([wdhm]?)$/.exec(text);
  if (rel && /[wdhm]$/.test(text)) return ctx.now + Number(rel[1]) * UNIT_MS[rel[2]];
  if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(text)) {
    const [y, m, d] = text.split(/[-/]/).map(Number);
    return Date.UTC(y, m - 1, d);
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) throw new Error(`unsupported JQL date value "${text}"`);
  return parsed;
}

function isEmpty(v) {
  return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
}

function compile(jql, ctx) {
  const tokens = tokenize(jql);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const fail = (what, tok) => { throw new Error(`unsupported JQL ${what} "${tok ? tok.text : 'end of query'}"`); };

  function value() {
    const tok = next();
    if (!tok) fail('value');
    if (tok.type === 'str') return { text: tok.text, quoted: true };
    if (tok.type !== 'word') fail('value', tok);
    if (peek() && peek().type === 'lp') {
      const name = lower(tok);
      next();
      if (!peek() || peek().type !== 'rp') fail('function arguments in', tok);
      next();
      if (name === 'currentuser') return { text: ctx.me, quoted: true };
      if (name === 'now') return { fn: 'now', text: 'now()' };
      fail('function', tok);
    }
    return { text: tok.text, quoted: false };
  }

  function valueList() {
    if (!peek() || peek().type !== 'lp') fail('list start', peek());
    next();
    const values = [value()];
    while (peek() && peek().type === 'comma') { next(); values.push(value()); }
    if (!peek() || peek().type !== 'rp') fail('list end', peek());
    next();
    return values;
  }

  function clause() {
    const fieldTok = next();
    if (!fieldTok || fieldTok.type !== 'word') fail('clause', fieldTok);
    const field = ALIASES[lower(fieldTok)] || lower(fieldTok);
    const kind = FIELDS[field];
    if (!kind) fail('field', fieldTok);
    const opTok = next();
    if (!opTok) fail('operator', opTok);
    let op;
    let negate = false;
    let values;
    if (opTok.type === 'op') {
      if (!['=', '!=', '<', '<=', '>', '>='].includes(opTok.text)) fail('operator', opTok);
      op = opTok.text;
    } else if (isWord(opTok, 'in')) {
      op = 'in';
    } else if (isWord(opTok, 'not') && isWord(peek(), 'in')) {
      next(); op = 'in'; negate = true;
    } else if (isWord(opTok, 'is')) {
      if (isWord(peek(), 'not')) { next(); negate = true; }
      if (!isWord(peek(), 'empty')) fail('operand after IS', peek());
      next();
      op = 'empty';
    } else {
      fail('operator', opTok);
    }

    if (op === 'in') values = valueList();
    else if (op !== 'empty') {
      const v = value();
      if (!v.quoted && !v.fn && v.text.toLowerCase() === 'empty' && (op === '=' || op === '!=')) {
        negate = op === '!='; op = 'empty';
      } else values = [v];
    }
    const relational = ['<', '<=', '>', '>='].includes(op);
    if (relational && kind === 'text') throw new Error(`unsupported JQL operator "${op}" for field "${field}"`);
    if (op === 'in' && kind !== 'text' && kind !== 'number') throw new Error(`unsupported JQL operator "in" for field "${field}"`);

    const operands = (values || []).map((v) => {
      if (kind === 'date') return toMs(v, ctx);
      if (kind === 'number') {
        const n = Number(v.text);
        if (Number.isNaN(n)) throw new Error(`unsupported JQL value "${v.text}" for field "${field}"`);
        return n;
      }
      return String(v.text).toLowerCase();
    });
    const matchOne = (actual, wanted) => {
      if (kind === 'text') return String(actual).toLowerCase() === wanted;
      return actual === wanted;
    };
    return (view) => {
      const raw = view[field];
      if (op === 'empty') return isEmpty(raw) !== negate;
      const actual = (Array.isArray(raw) ? raw : [raw]).filter((x) => x !== null && x !== undefined);
      if (op === 'in' || op === '=' || op === '!=') {
        const any = actual.some((a) => operands.some((w) => matchOne(a, w)));
        return op === '!=' || negate ? !any : any;
      }
      if (actual.length === 0) return false;
      const a = actual[0];
      const w = operands[0];
      return { '<': a < w, '<=': a <= w, '>': a > w, '>=': a >= w }[op];
    };
  }

  function primary() {
    if (peek() && peek().type === 'lp') {
      next();
      const inner = or();
      if (!peek() || peek().type !== 'rp') fail('group end', peek());
      next();
      return inner;
    }
    return clause();
  }
  function and() {
    const parts = [primary()];
    while (isWord(peek(), 'and')) { next(); parts.push(primary()); }
    return (v) => parts.every((p) => p(v));
  }
  function or() {
    const parts = [and()];
    while (isWord(peek(), 'or')) { next(); parts.push(and()); }
    return (v) => parts.some((p) => p(v));
  }

  let test = null;
  if (peek() && !isWord(peek(), 'order')) test = or();
  const order = [];
  if (isWord(peek(), 'order')) {
    next();
    if (!isWord(peek(), 'by')) fail('ORDER', peek());
    next();
    do {
      if (order.length) next();
      const f = next();
      if (!f || f.type !== 'word' || !FIELDS[lower(f)]) fail('ORDER BY field', f);
      let dir = 1;
      if (isWord(peek(), 'asc') || isWord(peek(), 'desc')) dir = lower(next()) === 'desc' ? -1 : 1;
      order.push({ field: lower(f), dir });
    } while (peek() && peek().type === 'comma');
  }
  if (pos < tokens.length) fail('token', peek());
  if (!test) {
    throw new JiraError(400, 'Unbounded JQL queries are not allowed here. Add a restriction such as a project or an assignee.', {});
  }
  return { test, order };
}

function sortKey(view, field) {
  const raw = view[field];
  if (field === 'key') return Number(String(raw).split('-').pop());
  if (Array.isArray(raw)) return raw.length ? String(raw[0]).toLowerCase() : null;
  return raw === undefined ? null : raw;
}

// views: [{ view, item }] in default order. Returns the matching items, sorted.
function runJql(jql, views, ctx) {
  const { test, order } = compile(jql, ctx);
  const hits = views.filter(({ view }) => test(view));
  if (order.length) {
    hits.sort((a, b) => {
      for (const { field, dir } of order) {
        const x = sortKey(a.view, field);
        const y = sortKey(b.view, field);
        if (x === y) continue;
        if (x === null) return 1; // empty values sort last either way
        if (y === null) return -1;
        return (x < y ? -1 : 1) * dir;
      }
      return 0;
    });
  }
  return hits.map(({ item }) => item);
}

module.exports = { runJql };
