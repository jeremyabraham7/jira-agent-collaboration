'use strict';
// The one comment `jac split` posts on the original item, built and
// recognized in one place (as review-comments.js does for code review):
//
//   Split into TEAM-23 (Wallet buttons) and TEAM-24 (Saved cards)[, to be done
//   in that order after TEAM-10]. [TEAM-10 is now "<new summary>".] [Assigned to @<person>.]
//
// It is sent as an ADF document built here, not as markdown: the summaries
// and the new title are untrusted text, so they go in plain text nodes and
// can never become a mention, a link or bold. The one mention is a node jac
// adds itself, for a person other than the original's assignee.
//
// Recognition (parseSplit, the one parse) reads the comment's text as
// listComments gives it back, by position from its start: `Split into `, one
// or more `<KEY> (<summary>)` joined by `, ` or ` and `, the optional order
// clause, `.`, then the optional rename sentence. jac writes a summary's own
// parentheses as square brackets and a title's double quotes as single
// quotes, so no summary can close an entry early or add a key or a clause,
// and no title can end its sentence early. A remark that quotes a split
// comment further in is not one. review-comments.js asks isSplitComment so a
// split comment is never read as a hand-off, a part or a hand-back, whatever
// the summaries say.

const SPLIT_PHRASE = 'Split into ';
const KEY = '[A-Z][A-Z0-9_]*-\\d+';
const ENTRY = `(${KEY}) \\(([^()]*)\\)`;
// The whole comment, by position: the head and its entries (a summary holds
// no parenthesis, so an entry always ends at its own `)`), the end of the
// list, then the optional order clause, then `.`, then the optional rename
// sentence (a title holds no double quote). Nothing inside an entry can be
// read as a clause, and nothing inside a title can end it early.
const SPLIT = new RegExp(
  `^${SPLIT_PHRASE}(${ENTRY}(?:(?:, | and )${ENTRY})*)`
  + `(?:, to be done in that order after (${KEY}))?\\.`
  + `(?: (${KEY}) is now "([^"\\n]*)"\\.)?`,
);
const ENTRIES = new RegExp(ENTRY, 'g');

// A summary as it is written inside the comment's parentheses: one line, its
// own parentheses as square brackets.
const inParens = (summary) => String(summary).replace(/\s+/g, ' ').trim().replace(/\(/g, '[').replace(/\)/g, ']');
// A title as it is written inside the rename sentence's double quotes: one
// line, its own double quotes as single quotes.
const inQuotes = (title) => String(title).replace(/\s+/g, ' ').trim().replace(/"/g, "'");

// `a`, `a and b`, `a, b and c`.
const andList = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

// The comment's text without the mention. `pieces` = [{ key, summary }] in order.
function splitCommentText({ originalKey, pieces, inOrder = false, retitle = null }) {
  const list = andList(pieces.map((p) => `${p.key} (${inParens(p.summary)})`));
  let text = `${SPLIT_PHRASE}${list}${inOrder ? `, to be done in that order after ${originalKey}` : ''}.`;
  if (retitle) text += ` ${originalKey} is now "${inQuotes(retitle)}".`;
  return text;
}

// The comment as an ADF document; `mention` = { accountId, name } or null.
function splitCommentDoc(parts, mention = null) {
  const content = [{ type: 'text', text: splitCommentText(parts) }];
  if (mention) {
    content.push(
      { type: 'text', text: ' Assigned to ' },
      { type: 'mention', attrs: { id: mention.accountId, text: `@${mention.name}` } },
      { type: 'text', text: '.' },
    );
  }
  return { version: 1, type: 'doc', content: [{ type: 'paragraph', content }] };
}

// The one parse: { entries: [{ key, summary }], orderAfter, renamed: { key,
// title } | null }, or null when the comment is not a split comment.
function parseSplit(comment) {
  const m = SPLIT.exec(String((comment && comment.text) || ''));
  if (!m) return null;
  const entries = [...m[1].matchAll(ENTRIES)].map((e) => ({ key: e[1], summary: e[2] }));
  const orderAfter = m[6] || null;
  const renamed = m[7] ? { key: m[7], title: m[8] } : null;
  return { entries, orderAfter, renamed };
}

// The items a split comment names, [{ key, summary }] (the summary as the
// comment has it), or null when the comment is not a split comment.
function splitEntries(comment) {
  const parsed = parseSplit(comment);
  return parsed ? parsed.entries : null;
}

const isSplitComment = (comment) => parseSplit(comment) !== null;

// The title a split comment records for `originalKey` (as written: see
// inQuotes), or null.
function splitRetitle(comment, originalKey) {
  const parsed = parseSplit(comment);
  return parsed && parsed.renamed && parsed.renamed.key === originalKey ? parsed.renamed.title : null;
}

// What a split comment records for `originalKey`: { keys (in order),
// inOrder, retitle (or null) }, or null when it is not a split comment.
function splitRecord(comment, originalKey) {
  const parsed = parseSplit(comment);
  if (!parsed) return null;
  return {
    keys: parsed.entries.map((e) => e.key),
    inOrder: parsed.orderAfter === originalKey,
    retitle: parsed.renamed && parsed.renamed.key === originalKey ? parsed.renamed.title : null,
  };
}

module.exports = {
  SPLIT_PHRASE, parseSplit, splitRecord, inParens, inQuotes, splitCommentText, splitCommentDoc, splitEntries, splitRetitle, isSplitComment,
};
