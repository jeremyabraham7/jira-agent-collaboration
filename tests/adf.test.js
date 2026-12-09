'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mdToAdf, adfToText, appendListItem } = require('../lib/adf');

const people = { alex: { accountId: 'acc-alex', name: 'Alex Doe', login: 'alexd' } };
// A code host's linker stand-in: `PR #<n>` and `example/app#<n>` link, nothing else.
const linkRef = (t) => {
  const m = /^(?:PR #|example\/app#)(\d+)$/.exec(t);
  return m ? `https://github.com/example/app/pull/${m[1]}` : null;
};
const opts = { people, linkRef };
const firstLink = (doc) => {
  const walk = (n) => {
    if (!n || typeof n !== 'object') return null;
    if (n.type === 'text' && (n.marks || []).some((m) => m.type === 'link')) return n.marks.find((m) => m.type === 'link');
    for (const c of n.content || []) { const hit = walk(c); if (hit) return hit; }
    return null;
  };
  return walk(doc);
};
const inline = (md, o = opts) => mdToAdf(md, o).content[0].content;

test('paragraphs, hard breaks and lists', () => {
  const doc = mdToAdf('a\nb\n\n- x\n- y', opts);
  assert.equal(doc.version, 1);
  assert.equal(doc.type, 'doc');
  assert.ok(doc.content[0].content.some((n) => n.type === 'hardBreak'));
  assert.equal(doc.content[1].type, 'bulletList');
  assert.equal(doc.content[1].content.length, 2);
  assert.equal(doc.content[1].content[0].type, 'listItem');
});

test('links become link marks', () => {
  const [n] = inline('[site](https://x)');
  assert.deepEqual(n, { type: 'text', text: 'site', marks: [{ type: 'link', attrs: { href: 'https://x' } }] });
});

test('bold and code marks', () => {
  const nodes = inline('a **b** `c`');
  assert.deepEqual(nodes[1], { type: 'text', text: 'b', marks: [{ type: 'strong' }] });
  assert.deepEqual(nodes[3], { type: 'text', text: 'c', marks: [{ type: 'code' }] });
});

test('@alias becomes a mention with accountId', () => {
  const nodes = inline('hi @alex!');
  assert.deepEqual(nodes[1], { type: 'mention', attrs: { id: 'acc-alex', text: '@Alex Doe' } });
  assert.equal(nodes[2].text, '!');
});

test('unknown @word stays text', () => {
  assert.deepEqual(inline('hi @nobody'), [{ type: 'text', text: 'hi @nobody' }]);
});

test('a change request reference in markdown links through the code host', () => {
  const doc = mdToAdf('see PR #12', { linkRef: (t) => (t === 'PR #12' ? 'https://github.com/example/app/pull/12' : null) });
  assert.equal(firstLink(doc).attrs.href, 'https://github.com/example/app/pull/12');
  const nodes = inline('see PR #12 now');
  assert.deepEqual(nodes[1], {
    type: 'text', text: 'PR #12', marks: [{ type: 'link', attrs: { href: 'https://github.com/example/app/pull/12' } }],
  });
  assert.equal(nodes[2].text, ' now');
});

test('linkRef is asked about each reference-shaped token, whole', () => {
  const seen = [];
  mdToAdf('PR #1, MR !2, PR other/lib#3, MR group/sub/app!4, group/app!5, owner/repo#6, !7 and #8', {
    linkRef: (t) => { seen.push(t); return null; },
  });
  assert.deepEqual(seen, ['PR #1', 'MR !2', 'PR other/lib#3', 'MR group/sub/app!4', 'group/app!5', 'owner/repo#6', '!7', '#8']);
});

test('tokens inside words, URLs and emails are not references', () => {
  const seen = [];
  mdToAdf('https://github.com/example/app#12 a#3 x!4 sam@example.com/app#5 wow!12', { linkRef: (t) => { seen.push(t); return null; } });
  assert.deepEqual(seen, []);
});

test('a reference the linker does not accept stays plain text', () => {
  assert.deepEqual(inline('item #12 is next'), [{ type: 'text', text: 'item #12 is next' }]);
  assert.deepEqual(inline('PR #12', { people }), [{ type: 'text', text: 'PR #12' }]);
  // A linker that throws (a code host that cannot answer) leaves the text plain.
  assert.deepEqual(inline('PR #12', { people, linkRef: () => { throw new Error('unavailable'); } }), [{ type: 'text', text: 'PR #12' }]);
  const nodes = inline('see example/app#7');
  assert.equal(nodes[1].text, 'example/app#7');
  assert.equal(nodes[1].marks[0].attrs.href, 'https://github.com/example/app/pull/7');
});

test('PR #12 already inside a link is not double-linked', () => {
  const nodes = inline('[PR #12](https://example.com/x)');
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].marks[0].attrs.href, 'https://example.com/x');
});

test('adfToText round-trips the metadata lines', () => {
  const text = adfToText(mdToAdf('With: Alex, Sam\nAsked by Sam, 2026-11-23.\n\nBody', opts));
  assert.equal(text, 'With: Alex, Sam\nAsked by Sam, 2026-11-23.\n\nBody');
});

test('adfToText renders lists, links, mentions and unknown nodes', () => {
  const text = adfToText(mdToAdf('- [a](https://x) @alex\n- [https://y](https://y)', opts));
  assert.equal(text, '- a (https://x) @Alex Doe\n- https://y');
  const unknown = { type: 'doc', content: [{ type: 'panel', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] }] };
  assert.equal(adfToText(unknown), 'hi');
});

test('adfToText handles null/undefined/empty doc', () => {
  assert.equal(adfToText(null), '');
  assert.equal(adfToText(undefined), '');
  assert.equal(adfToText({ type: 'doc', content: [] }), '');
  assert.equal(mdToAdf('', opts).content.length, 0);
});

test('code never shares a node with other marks', () => {
  const check = (nodes) => nodes.forEach((n) => {
    const types = (n.marks || []).map((m) => m.type);
    if (types.includes('code')) assert.deepEqual(types, ['code']);
  });
  const bold = inline('**`x`**');
  assert.deepEqual(bold, [{ type: 'text', text: 'x', marks: [{ type: 'code' }] }]);
  check(bold);
  const prBold = inline('**see PR #1**');
  assert.deepEqual(prBold[1].marks.map((m) => m.type), ['strong', 'link']);
  check(prBold);
});

test('adfToText tolerates null and non-object children', () => {
  const doc = { type: 'doc', content: [
    { type: 'paragraph', content: [null, 'x', { type: 'text', text: 'ok' }, 5] },
    null,
    { type: 'bulletList', content: [null, { type: 'listItem', content: 'bad' }] },
    { type: 'panel', content: null },
  ] };
  assert.doesNotThrow(() => adfToText(doc));
  assert.ok(adfToText(doc).startsWith('ok'));
});

test('smart links render as their URL', () => {
  const doc = {
    type: 'doc', version: 1, content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Waiting on PR: ' }, { type: 'inlineCard', attrs: { url: 'https://github.com/o/r/pull/5' } }] },
      { type: 'blockCard', attrs: { url: 'https://example.com/spec' } },
    ],
  };
  assert.equal(adfToText(doc), 'Waiting on PR: https://github.com/o/r/pull/5\n\nhttps://example.com/spec');
});

test('appendListItem adds a bullet to a trailing list, else starts one', () => {
  const item = { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new' }] }] };
  const withList = mdToAdf('Head\n\n- one', opts);
  const before = JSON.stringify(withList);
  const out = appendListItem(withList, item);
  assert.equal(JSON.stringify(withList), before, 'input not mutated');
  assert.deepEqual(out.content[1].content, [withList.content[1].content[0], item]);
  const noList = mdToAdf('Head', opts);
  assert.deepEqual(appendListItem(noList, item).content[1], { type: 'bulletList', content: [item] });
});
