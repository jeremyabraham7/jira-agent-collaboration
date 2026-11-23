'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mdToAdf, adfToText, insertAfterLeading, appendListItem } = require('../lib/adf');

const people = { alex: { accountId: 'acc-alex', name: 'Alex Doe', github: 'alexd' } };
const opts = { people, defaultRepoUrl: 'https://github.com/o/r' };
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

test('bare PR #12 links to the default repo', () => {
  const nodes = inline('see PR #12 now');
  assert.deepEqual(nodes[1], {
    type: 'text', text: 'PR #12', marks: [{ type: 'link', attrs: { href: 'https://github.com/o/r/pull/12' } }],
  });
});

test('PR #12 stays text without a default repo', () => {
  assert.deepEqual(inline('PR #12', { people }), [{ type: 'text', text: 'PR #12' }]);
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

test('insertAfterLeading adds one node and leaves every other node untouched', () => {
  const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }, { type: 'table', content: [] }] };
  const before = JSON.stringify(doc);
  const node = { type: 'paragraph', content: [{ type: 'text', text: 'new' }] };
  const out = insertAfterLeading(doc, node, (n) => n.type === 'paragraph');
  assert.equal(JSON.stringify(doc), before, 'input not mutated');
  assert.deepEqual(out.content, [doc.content[0], node, doc.content[1]]);
  assert.deepEqual(insertAfterLeading(null, node, () => true), { type: 'doc', version: 1, content: [node] });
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
