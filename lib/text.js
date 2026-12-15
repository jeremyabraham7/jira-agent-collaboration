'use strict';
// Text other people wrote (comments read back from Jira, display names), as
// jac prints it. The one place that shortens such text or prints it in full:
//
// - clean(): what may reach a terminal. ANSI escape sequences and control
//   characters are dropped (a comment could otherwise move the cursor, clear
//   the screen or retitle the window), and so are bidi overrides; newlines
//   and tabs stay, and a carriage return, NEL, U+2028 or U+2029 becomes a
//   newline (so it is indented like any other line, and a line cannot
//   overwrite itself). JSON output
//   does not go through here: JSON.stringify escapes control characters.
// - shortLine(): one line, cut at `max` characters, a cut always saying so:
//   `… (200 of 1,340 characters)`. Callers that cut print once, after the
//   list, the `jac comments <key>` command that shows the text in full.
// - textLines(): the text in full, line breaks kept, every line after the
//   first indented under the head line, so a comment line can never pass for
//   jac's own output (a forged `Task read through:` or `advice:` line). With
//   `max`, a cut ends with a line giving both counts and the command to read
//   the rest.
//
// Characters are counted by code point, so a cut never splits a surrogate
// pair (an emoji stays whole or goes whole).

// Comment text on one line (focus, open-loops) stops here.
const COMMENT_LINE_CHARS = 200;

// ESC-introduced sequences: OSC (ESC ]) and DCS/SOS/PM/APC (ESC P, X, ^, _)
// up to their terminator (BEL or ST) or the line end; CSI (ESC [) with its
// parameters and final byte; any other ESC with its intermediates and final.
const ESCAPES = /\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b\n]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/g;
// C0 controls but tab and newline, DEL, and C1 controls (8-bit CSI included);
// bidi embedding, override and isolate controls (U+202A-202E, U+2066-2069),
// which can make a line read in an order other than the one it has. Joiners
// (U+200C, U+200D) and the LRM/RLM marks (U+200E, U+200F) stay: real text
// needs them.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

const clean = (text) => String(text === undefined || text === null ? '' : text)
  // CR, CRLF, NEL and the Unicode line and paragraph separators are line breaks.
  .replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n')
  .replace(ESCAPES, '')
  .replace(CONTROLS, '');

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// Untrusted text as one clean line, never cut (a person's display name).
const cleanLine = (text) => oneLine(clean(text));

// 1340 -> `1,340`, whatever the runtime's locale data.
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// The first `max` characters (code points) of `text`: { text, cut, total }.
function cutChars(text, max) {
  const chars = Array.from(String(text));
  if (chars.length <= max) return { text: String(text), cut: false, total: chars.length };
  return { text: chars.slice(0, max).join(''), cut: true, total: chars.length };
}

// Untrusted text as one clean line, at most `max` characters, else marked:
// { text: `<first max>… (<max> of <total> characters)`, cut: true }.
function shortLine(text, max = COMMENT_LINE_CHARS) {
  const r = cutChars(cleanLine(text), max);
  if (!r.cut) return { text: r.text, cut: false };
  return { text: `${r.text}… (${thousands(max)} of ${thousands(r.total)} characters)`, cut: true };
}

// Untrusted text in full as printed lines: `head` + its first line, the rest
// each prefixed with `indent` (blank lines stay blank). With `max`, at most
// that many characters, then `<indent>… (<max> of <total> characters; read
// the rest: <readMore>)`.
function textLines(head, text, { indent = '  ', max = Infinity, readMore = '' } = {}) {
  const whole = clean(text).replace(/\s+$/, '').replace(/^\s*\n/, '');
  const r = Number.isFinite(max) ? cutChars(whole, max) : { text: whole, cut: false };
  const [first, ...rest] = r.text.split('\n').map((l) => l.trimEnd());
  const lines = [`${head}${first || ''}`.trimEnd(), ...rest.map((l) => (l ? `${indent}${l}` : ''))];
  if (r.cut) lines.push(`${indent}… (${thousands(max)} of ${thousands(r.total)} characters; read the rest: ${readMore})`);
  return lines;
}

module.exports = {
  COMMENT_LINE_CHARS, clean, oneLine, cleanLine, thousands, cutChars, shortLine, textLines,
};
