'use strict';
// Markdown subset <-> Atlassian Document Format. Pure: no I/O.
// Supported: paragraphs, hard breaks, "- " lists, [text](url), **bold**, `code`,
// @alias mentions and change request references.
//
// mdToAdf(md, { people, linkRef }): `people` is config.people (for @alias);
// `linkRef(token) -> url | null` decides whether a reference-shaped token links
// and where (lib/cli/context.js refLinker builds it from the code host). The
// tokens offered are `PR #12` / `MR !12` / `PR owner/repo#12` (a noun, a space,
// a reference), `owner/repo#12` / `group/sub/app!12`, and a bare `#12` / `!12`,
// each standing alone: not inside a word, a URL, an email or a path. Without a
// linkRef, or when it returns null or throws, the token stays plain text.

// Alternatives, in order: link, bold, code, @alias (with its leading char, so
// emails like a@b are not mentions), change request reference. Link text is
// consumed whole, so a reference inside a link is never linked a second time.
const TOKEN = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|`([^`]+)`|(^|[^\w@])@([\w-]+)|(?<![\w@/.:#!-])((?:(?:PR|MR) )?(?:[\w.-]+(?:\/[\w.-]+)+)?[#!]\d+)(?![\w/])/g;

function refUrl(linkRef, token) {
  if (typeof linkRef !== 'function') return null;
  try {
    return linkRef(token) || null;
  } catch {
    return null;
  }
}

function text(value, marks) {
  const node = { type: 'text', text: value };
  if (marks.length) node.marks = marks;
  return node;
}

function inlineNodes(src, opts, marks = []) {
  const { people = {}, linkRef } = opts;
  const nodes = [];
  let last = 0;
  const pushText = (s) => { if (s) nodes.push(text(s, marks)); };
  for (const m of src.matchAll(TOKEN)) {
    const [whole, linkText, href, bold, code, lead, alias, ref] = m;
    if (alias !== undefined && !Object.hasOwn(people, alias)) continue;
    const refHref = ref !== undefined ? refUrl(linkRef, ref) : null;
    if (ref !== undefined && !refHref) continue;
    pushText(src.slice(last, m.index + (alias !== undefined ? lead.length : 0)));
    last = m.index + whole.length;
    if (href !== undefined) {
      nodes.push(text(linkText, [...marks, { type: 'link', attrs: { href } }]));
    } else if (bold !== undefined) {
      nodes.push(...inlineNodes(bold, opts, [...marks, { type: 'strong' }]));
    } else if (code !== undefined) {
      // ADF forbids combining the code mark with any other mark.
      nodes.push(text(code, [{ type: 'code' }]));
    } else if (alias !== undefined) {
      const p = people[alias];
      nodes.push({ type: 'mention', attrs: { id: p.accountId, text: `@${p.name}` } });
    } else {
      nodes.push(text(whole, [...marks, { type: 'link', attrs: { href: refHref } }]));
    }
  }
  pushText(src.slice(last));
  return nodes;
}

function paragraph(lines, opts) {
  const content = [];
  lines.forEach((line, i) => {
    if (i > 0) content.push({ type: 'hardBreak' });
    content.push(...inlineNodes(line, opts));
  });
  return { type: 'paragraph', content };
}

function mdToAdf(md, opts = {}) {
  const content = [];
  const blocks = String(md || '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/);
  for (const block of blocks) {
    let para = [];
    let list = null;
    const flushPara = () => { if (para.length) content.push(paragraph(para, opts)); para = []; };
    const flushList = () => { if (list) content.push(list); list = null; };
    for (const line of block.split('\n').filter((l) => l.trim() !== '')) {
      const item = /^\s*- (.*)$/.exec(line);
      if (item) {
        flushPara();
        list = list || { type: 'bulletList', content: [] };
        list.content.push({ type: 'listItem', content: [paragraph([item[1]], opts)] });
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara();
    flushList();
  }
  return { version: 1, type: 'doc', content };
}

const kids = (node) => (Array.isArray(node.content) ? node.content : []);

// Smart links: what the Jira editor turns a pasted URL into.
const CARDS = new Set(['inlineCard', 'blockCard', 'embedCard']);
const cardUrl = (node) => (node.attrs && (node.attrs.url || (node.attrs.data && node.attrs.data.url))) || '';

function inlineText(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'hardBreak') return '\n';
  if (CARDS.has(node.type)) return cardUrl(node);
  if (node.type === 'mention') return (node.attrs && node.attrs.text) || '';
  if (node.type === 'text') {
    const link = (node.marks || []).find((m) => m.type === 'link');
    const href = link && link.attrs && link.attrs.href;
    return href && href !== node.text ? `${node.text} (${href})` : node.text || '';
  }
  return blockText(node);
}

function blockText(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    return kids(node).map((li) => `- ${blockText(li)}`).join('\n');
  }
  if (node.type === 'text' || node.type === 'mention' || node.type === 'hardBreak' || CARDS.has(node.type)) return inlineText(node);
  const children = kids(node);
  if (node.type === 'paragraph' || node.type === 'heading') return children.map(inlineText).join('');
  // doc, listItem and unknown containers: keep the children's text.
  return children.map(blockText).filter((s) => s !== '').join('\n\n');
}

function adfToText(doc) {
  if (!doc || typeof doc !== 'object') return '';
  return blockText(doc);
}

// ---- editing an existing document ------------------------------------------
// A rewrite of a comment never goes through adfToText: that rendering drops
// media, tables, smart links and formatting. This returns a new document
// holding the original nodes (same objects) plus one new node.

const emptyDoc = () => ({ version: 1, type: 'doc', content: [] });
const isDoc = (doc) => Boolean(doc) && typeof doc === 'object' && Array.isArray(doc.content);

// `listItem` appended to the document's last node when that is a bullet list,
// else in a new bullet list at the end.
function appendListItem(doc, listItem) {
  const base = isDoc(doc) ? doc : emptyDoc();
  const last = base.content[base.content.length - 1];
  if (last && last.type === 'bulletList' && Array.isArray(last.content)) {
    return { ...base, content: [...base.content.slice(0, -1), { ...last, content: [...last.content, listItem] }] };
  }
  return { ...base, content: [...base.content, { type: 'bulletList', content: [listItem] }] };
}

module.exports = { mdToAdf, adfToText, appendListItem };
