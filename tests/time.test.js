'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseJiraTime } = require('../lib/time');

test('parseJiraTime reads +0000, +00:00 and Z forms and returns null for bad input', () => {
  const expected = Date.UTC(2026, 10, 23, 10, 0, 0);
  assert.equal(parseJiraTime('2026-11-23T10:00:00.000+0000'), expected);
  assert.equal(parseJiraTime('2026-11-23T10:00:00.000Z'), expected);
  assert.equal(parseJiraTime('2026-11-23T10:00:00.000+00:00'), expected);
  assert.equal(parseJiraTime('2026-11-23T12:00:00.000+0200'), expected);
  assert.equal(parseJiraTime('2026-11-23T05:00:00.000-0500'), expected);
  assert.equal(parseJiraTime('2026-11-23'), Date.UTC(2026, 10, 23));
  for (const bad of ['', 'nope', null, undefined, 42]) assert.equal(parseJiraTime(bad), null);
});
