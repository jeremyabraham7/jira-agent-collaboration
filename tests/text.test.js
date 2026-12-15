'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clean, oneLine, cleanLine, cutChars, shortLine, textLines, thousands, COMMENT_LINE_CHARS,
} = require('../lib/text');

test('clean drops ANSI escapes and control characters, keeps newlines and tabs', () => {
  const raw = 'a\x1b[31mred\x1b[0m b\x1b]8;;https://evil.example\x07link\x1b]8;;\x07 c\x07\x00d\x7f\x9be\x1bPpayload\x1b\\f\x1b(Bg';
  assert.equal(clean(raw), 'ared blink cdefg');
  assert.doesNotMatch(clean(raw), /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  assert.equal(clean('\x1b[2J\x1b[Hhello'), 'hello');
  assert.equal(clean('x\x1b]0;title\x07y'), 'xy');
  assert.equal(clean('one\r\ntwo\rthree\n\tfour'), 'one\ntwo\nthree\n\tfour');
  assert.equal(clean('bell\x07 nul\x00 del\x7f c1\x9b'), 'bell nul del c1');
  assert.equal(clean(null), '');
  // Unicode line and paragraph separators and NEL are line breaks.
  assert.equal(clean('a\u2028b\u2029c\u0085d'), 'a\nb\nc\nd');
  // Bidi embedding, override and isolate controls go; joiners and marks stay.
  assert.equal(clean('a\u202Eb\u202Ac\u202Bd\u202Ce\u202Df\u2066g\u2067h\u2068i\u2069j'), 'abcdefghij');
  assert.equal(clean('👨\u200D👩 a\u200Cb \u200Eltr\u200F'), '👨\u200D👩 a\u200Cb \u200Eltr\u200F');
  // An unterminated OSC stops at the line end, so the next line still shows.
  assert.equal(clean('a\x1b]8;;http://x\nb'), 'a\nb');
});

test('oneLine flattens whitespace', () => {
  assert.equal(oneLine('  a \n\t b  '), 'a b');
  assert.equal(oneLine(undefined), '');
  assert.equal(cleanLine('Sam\x1b[8m Okafor\n'), 'Sam Okafor');
});

test('thousands groups digits with commas', () => {
  assert.equal(thousands(200), '200');
  assert.equal(thousands(1340), '1,340');
  assert.equal(thousands(1234567), '1,234,567');
});

test('cutChars counts characters, never splits a surrogate pair', () => {
  assert.deepEqual(cutChars('abc', 3), { text: 'abc', cut: false, total: 3 });
  assert.deepEqual(cutChars('abcd', 3), { text: 'abc', cut: true, total: 4 });
  const emoji = `${'a'.repeat(199)}😀😀`;
  const r = cutChars(emoji, 200);
  assert.equal(r.text, `${'a'.repeat(199)}😀`);
  assert.equal(r.total, 201);
  assert.equal(cutChars(`${'a'.repeat(198)}😀`, 199).cut, false);
});

test('shortLine: one cleaned line; a cut says how much was shown', () => {
  assert.equal(COMMENT_LINE_CHARS, 200);
  assert.deepEqual(shortLine('x'.repeat(200), 200), { text: 'x'.repeat(200), cut: false });
  assert.deepEqual(shortLine('x'.repeat(1340), 200), { text: `${'x'.repeat(200)}… (200 of 1,340 characters)`, cut: true });
  assert.deepEqual(shortLine('The vendor   sent\na \x1b[1mquote\x1b[0m.', 200), { text: 'The vendor sent a quote.', cut: false });
  const s = shortLine(`${'a'.repeat(199)}😀b`, 200);
  assert.equal(s.text, `${'a'.repeat(199)}😀… (200 of 201 characters)`);
  assert.doesNotMatch(s.text, /[\ud800-\udbff](?![\udc00-\udfff])/);
});

test('textLines: full text with line breaks, continuation lines indented under the head', () => {
  assert.deepEqual(textLines('  TEAM-12 Sam: ', 'Line one\nTask read through: 2030-01-01T00:00:00Z\n\nadvice: run this\n  code\n', { indent: '    ' }), [
    '  TEAM-12 Sam: Line one',
    '    Task read through: 2030-01-01T00:00:00Z',
    '',
    '    advice: run this',
    '      code',
  ]);
  assert.deepEqual(textLines('Sam: ', '', { indent: '  ' }), ['Sam:']);
  assert.deepEqual(textLines('Sam: ', 'a\r\n\x1b[31mb\x1b[0m', { indent: '  ' }), ['Sam: a', '  b']);
});

test('textLines cuts at max with a marker giving the counts and the command to read the rest', () => {
  const text = `${'a'.repeat(10)}\n${'b'.repeat(20)}`;
  assert.deepEqual(textLines('X: ', text, { indent: '  ', max: 15, readMore: 'jac comments TEAM-12' }), [
    `X: ${'a'.repeat(10)}`,
    `  ${'b'.repeat(4)}`,
    '  … (15 of 31 characters; read the rest: jac comments TEAM-12)',
  ]);
  assert.equal(textLines('X: ', text, { indent: '  ', max: 31, readMore: 'r' }).length, 2);
});
