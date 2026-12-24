'use strict';
// The code-review comments jac posts on an item, built and recognized in one
// place so the two cannot drift:
//
//   hand-off  (link --hand-to):        `@<p> please review PR #41: <title> (<url>)`
//   part      (link --hand-to --part): the same, then `. ` and PART_NOTE
//   hand-back (sync-reviews --apply):  `@<owner> Changes requested by <names> on [PR #41](<url>)[; <names> on [PR #45](<url>)]`
//   hand-back (done <item> --changes): `@<owner> Changes requested by <me> on PR #41: <what>`
//
// Recognition reads a comment as listComments gives it back (links as
// `text (href)`, a mention as `@<display name>`). A hand-off is anchored at
// the start of the comment: an optional addressee, then `please review `, the
// change request's name with its URL as the first link, then `: `. A
// hand-back is a first line with `Changes requested by ` and no link before
// it, naming the change requests after it (handBackUrls). A comment that only
// contains the phrase somewhere (a --notify note, another request's title, a
// person's remark) is not a hand-off or a hand-back. The formats are the ones
// jac has written since 0.2.0 (hand-offs) and 0.4.0 (hand-backs); a hand-back
// may name several change requests, separated by `; `.
//
// A hand-off's addressee is a mention (read from the comment's ADF body, whatever
// display name Jira gives it), or, as text, `@<name> ` or `<name> ` for a name
// in `names` (configured people's names and aliases, the item's assignee, the
// comment's author): an owner not in config.people is addressed by display
// name as plain text.
//
// A `jac split` comment (split-comment.js) is none of these, whatever the
// summaries it quotes say: it is checked first.

const { adfToText } = require('../adf');
const { isSplitComment } = require('./split-comment');

// The fixed sentence that ends a `link --part` hand-off comment. It follows the
// change request's URL, so no title text can make a plain hand-off end with it.
const PART_NOTE = 'One part of the item: its status stays as it is.';

const HAND_OFF_PHRASE = 'please review ';
const HAND_BACK_PHRASE = 'Changes requested by ';

// `@alias` (a mention once posted) for a configured person, else their name.
const mention = (person) => (person.alias ? `@${person.alias}` : person.name);

// ---- build ------------------------------------------------------------------

function handOffText(reviewer, change, { part = false } = {}) {
  const text = `${mention(reviewer)} ${HAND_OFF_PHRASE}${change.label}: ${change.title} (${change.url})`;
  return part ? `${text}. ${PART_NOTE}` : text;
}

// `segments` = [{ by, label, url }], one per change request asking changes.
function handBackText(addressee, segments) {
  return `${addressee}${HAND_BACK_PHRASE}${segments.map((s) => `${s.by} on [${s.label}](${s.url})`).join('; ')}`;
}

// done --changes: `on <label>` when the one open change request is known.
function handBackByHandText(addressee, me, { on = null, changes, note = null }) {
  return `${addressee}${HAND_BACK_PHRASE}${me}${on ? ` on ${on}` : ''}: ${changes}${note ? ` ${note}` : ''}`;
}

// ---- recognize --------------------------------------------------------------

const sameUrl = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// The first inline node of the comment's ADF body, when it is a mention.
function leadingMention(body) {
  const first = body && Array.isArray(body.content) ? body.content[0] : null;
  const node = first && Array.isArray(first.content) ? first.content[0] : null;
  return node && node.type === 'mention' ? adfToText({ type: 'doc', content: [{ type: 'paragraph', content: [node] }] }) : null;
}

// The comment's text after its addressee, or the whole text when it has none.
function afterAddressee(comment, names) {
  const text = String(comment.text || '');
  const lead = leadingMention(comment.body);
  if (lead && text.startsWith(`${lead} `)) return text.slice(lead.length + 1);
  const known = [...new Set([...(names || []), comment.authorName].filter(Boolean).map(String))]
    .sort((a, b) => b.length - a.length);
  for (const name of known) {
    for (const prefix of [`@${name} `, `${name} `]) if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

// A change request's name as jac writes it, read back with its link:
// `PR #41 (<url>)`, `PR example/app#41 (<url>)`, `MR !12 (<url>)`.
const NAMED = '(?:PR|MR) [^\\s:()]+ \\((\\S+?)\\)';
// A hand-off: the name, then `: ` and the title (every hand-off jac has
// written since 0.2.0, with or without a title, plain or part).
const HAND_OFF = new RegExp(`^${HAND_OFF_PHRASE}${NAMED}: `);
const NAMED_ALL = new RegExp(NAMED, 'g');

// { url, kind } when the comment is a code-review hand-off ('part' or
// 'plain'), else null.
function handOffOf(comment, names) {
  if (isSplitComment(comment)) return null;
  const m = HAND_OFF.exec(afterAddressee(comment, names));
  if (!m) return null;
  return { url: m[1], kind: String(comment.text || '').trimEnd().endsWith(PART_NOTE) ? 'part' : 'plain' };
}

// 'part', 'plain' or null: whether the comment is a code-review hand-off of
// the change request at `url`, and which kind.
function handOffKind(comment, url, names) {
  const found = handOffOf(comment, names);
  return found && sameUrl(found.url, url) ? found.kind : null;
}

// How many different change requests the item's comments hand off as parts
// (link --part), counted by URL.
function partRequestCount(comments, names) {
  const urls = comments.map((c) => handOffOf(c, names)).filter((h) => h && h.kind === 'part').map((h) => h.url.toLowerCase());
  return new Set(urls).size;
}

// The URLs a hand-back comment names, in order ([] when it is not one). It
// depends on no name: the first line has `Changes requested by ` with no link
// before it (whatever addressee, renamed or reassigned since, or none), and
// every change request named after it on that line counts (whatever the
// reviewers' names hold, `;` included). Taking too much here only means no
// move (the printed command); missing one would repeat a move.
function handBackUrls(comment) {
  if (isSplitComment(comment)) return [];
  const line = String(comment.text || '').split('\n')[0];
  const at = line.indexOf(HAND_BACK_PHRASE);
  if (at < 0 || line.slice(0, at).includes('://')) return [];
  return [...line.slice(at + HAND_BACK_PHRASE.length).matchAll(NAMED_ALL)].map((m) => m[1]);
}

// The hand-off comments of the change request at `url` of one kind, newest
// first, back to the newest one of the other kind or the newest hand-back
// naming that request (comments in created order): the hand-offs of the
// current round (several reviewers on one request). A hand-back ends a round,
// so the next round's hand-off is never taken for one made before it.
function latestRunOf(comments, url, names, kind) {
  const run = [];
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    if (handBackUrls(comments[i]).some((u) => sameUrl(u, url))) break;
    const found = handOffKind(comments[i], url, names);
    if (!found) continue;
    if (found !== kind) break;
    run.push(comments[i]);
  }
  return run;
}

// The latest hand-off comment of the change request at `url` (comments in
// created order), or null.
function latestHandOff(comments, url, names) {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const kind = handOffKind(comments[i], url, names);
    if (kind) return { comment: comments[i], kind, index: i };
  }
  return null;
}

// Repeat rule (sync-reviews): the change request was handed back (a hand-back
// naming its URL) and not handed over again since (no later hand-off of it,
// plain or part).
function alreadyHandedBack(comments, url, names) {
  let back = -1;
  comments.forEach((c, i) => { if (handBackUrls(c).some((u) => sameUrl(u, url))) back = i; });
  const off = latestHandOff(comments, url, names);
  return back >= 0 && back > (off ? off.index : -1);
}

// The names an addressee may be written with on `item`'s comments: each
// configured person's name and alias (an `@alias` Jira did not turn into a
// mention stays as typed), and the item's assignee's display name.
function addresseeNames(config, item) {
  const people = Object.entries((config && config.people) || {}).flatMap(([alias, p]) => [alias, p && p.name]);
  return [...people, item && item.assignee && item.assignee.displayName].filter(Boolean);
}

module.exports = {
  PART_NOTE, mention, handOffText, handBackText, handBackByHandText,
  handOffKind, handBackUrls, latestHandOff, latestRunOf, alreadyHandedBack, addresseeNames, partRequestCount,
};
