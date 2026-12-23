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
// Recognition reads the comment's text as listComments gives it back and is
// anchored at its start: `Split into `, then one or more `<KEY> (<summary>)`
// joined by `, ` or ` and `, then `.` or `,`. Inside the parentheses jac
// writes a summary with its own parentheses as square brackets, so no
// summary can close an entry early or add a key. A remark that quotes a split
// comment further in is not one. review-comments.js asks isSplitComment so a
// split comment is never read as a hand-off, a part or a hand-back, whatever
// the summaries say.

const SPLIT_PHRASE = 'Split into ';
const KEY = '[A-Z][A-Z0-9_]*-\\d+';
const ENTRY = `(${KEY}) \\(([^()]*)\\)`;
const SPLIT = new RegExp(`^${SPLIT_PHRASE}${ENTRY}(?:(?:, | and )${ENTRY})*[.,]`);
const ENTRIES = new RegExp(ENTRY, 'g');

// A summary as it is written inside the comment's parentheses: one line, its
// own parentheses as square brackets.
const inParens = (summary) => String(summary).replace(/\s+/g, ' ').trim().replace(/\(/g, '[').replace(/\)/g, ']');

// `a`, `a and b`, `a, b and c`.
const andList = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

// The comment's text without the mention. `pieces` = [{ key, summary }] in order.
function splitCommentText({ originalKey, pieces, inOrder = false, retitle = null }) {
  const list = andList(pieces.map((p) => `${p.key} (${inParens(p.summary)})`));
  let text = `${SPLIT_PHRASE}${list}${inOrder ? `, to be done in that order after ${originalKey}` : ''}.`;
  if (retitle) text += ` ${originalKey} is now "${String(retitle).replace(/\s+/g, ' ').trim()}".`;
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

// The items a split comment names, [{ key, summary }] (the summary as the
// comment has it), or null when the comment is not a split comment.
function splitEntries(comment) {
  const text = String((comment && comment.text) || '');
  const head = SPLIT.exec(text);
  if (!head) return null;
  return [...head[0].matchAll(ENTRIES)].map((m) => ({ key: m[1], summary: m[2] }));
}

const isSplitComment = (comment) => splitEntries(comment) !== null;

// The new title a split comment records for `originalKey`
// (`<KEY> is now "<title>".`), or null.
function splitRetitle(comment, originalKey) {
  if (!isSplitComment(comment)) return null;
  const line = String(comment.text || '').split('\n')[0];
  const m = new RegExp(` ${String(originalKey).replace(/[^A-Za-z0-9_-]/g, '')} is now "(.*)"\\.`).exec(line);
  return m ? m[1] : null;
}

// What a split comment records for `originalKey`: { keys (in order),
// inOrder, retitle (or null) }, or null when it is not a split comment.
function splitRecord(comment, originalKey) {
  const entries = splitEntries(comment);
  if (!entries) return null;
  const text = String(comment.text || '');
  const head = SPLIT.exec(text)[0];
  return {
    keys: entries.map((e) => e.key),
    inOrder: head.endsWith(',') && text.slice(head.length).startsWith(` to be done in that order after ${originalKey}.`),
    retitle: splitRetitle(comment, originalKey),
  };
}

module.exports = { SPLIT_PHRASE, splitRecord, inParens, splitCommentText, splitCommentDoc, splitEntries, splitRetitle, isSplitComment };
