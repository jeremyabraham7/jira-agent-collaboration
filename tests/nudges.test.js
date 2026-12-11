'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const n = require('../lib/nudges');

const config = {
  holidays: [],
  nudges: { commentChars: 700, descriptionChars: 1500, duplicateMinutes: 30, duplicateMinChars: 80, farOutWorkingDays: 5 },
};
function memoryStore(initial = []) {
  return { entries: initial, read() { return this.entries; }, write(e) { this.entries = e; } };
}

test('checkText: long comment and long description', () => {
  assert.deepEqual(n.checkText({ text: 'short', kind: 'comment', config }), []);
  const c = n.checkText({ text: 'x'.repeat(812), kind: 'comment', config });
  assert.equal(c.length, 1);
  assert.match(c[0], /^long comment \(812 chars\)/);
  assert.equal(n.checkText({ text: 'x'.repeat(700), kind: 'comment', config }).length, 0);
  assert.equal(n.checkText({ text: 'x'.repeat(1400), kind: 'description', config }).length, 0);
  assert.match(n.checkText({ text: 'x'.repeat(1501), kind: 'description', config })[0], /^long description \(1501 chars\)/);
});

test('checkDuplicate: same text on another issue within 30 minutes', () => {
  const store = memoryStore();
  const text = 'y'.repeat(100);
  const t0 = Date.parse('2026-11-23T10:00:00Z');
  assert.deepEqual(n.checkDuplicate({ text, key: 'TEAM-1', config, store, now: t0 }), []);
  const hit = n.checkDuplicate({ text: `  ${text}\n`, key: 'TEAM-2', config, store, now: t0 + 10 * 60000 });
  assert.equal(hit.length, 1);
  assert.match(hit[0], /TEAM-1/);
  // same issue is not a duplicate; short text ignored; old entries expire
  assert.deepEqual(n.checkDuplicate({ text, key: 'TEAM-5', config, store: memoryStore([{ hash: require('node:crypto').createHash('sha256').update(text).digest('hex'), key: 'TEAM-5', at: t0 }]), now: t0 + 1000 }), []);
  assert.deepEqual(n.checkDuplicate({ text: 'short', key: 'TEAM-3', config, store, now: t0 }), []);
  assert.deepEqual(n.checkDuplicate({ text, key: 'TEAM-9', config, store, now: t0 + 2 * 3600000 }), []);
  assert.ok(store.entries.every((e) => e.at > t0 + 3600000), 'old entries pruned');
});

test('fileStore tolerates missing and corrupt files, and round-trips', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jac-nudge-'));
  const file = path.join(dir, 'posted.json');
  const store = n.fileStore(file);
  assert.deepEqual(store.read(), []);
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(store.read(), []);
  store.write([{ hash: 'a', key: 'TEAM-1', at: 1 }]);
  assert.deepEqual(store.read(), [{ hash: 'a', key: 'TEAM-1', at: 1 }]);
  fs.rmSync(dir, { recursive: true });
});

const add = (o) => n.checkAdd({
  kind: 'need', summary: 'Confirm the copy', withList: [], inMotion: false, due: null, today: '2026-11-23', config, ...o,
});

test('checkAdd: a need that reads like a handover', () => {
  assert.deepEqual(add({}), []);
  assert.deepEqual(add({ summary: 'Deliver the report' }),
    ['this need reads like a handover — a need is a small ask; hand over real work as a work item']);
  assert.equal(add({ summary: 'design and implement the form' }).length, 1);
  assert.equal(add({ summary: 'Ship it' }).length, 1);
  assert.deepEqual(add({ kind: 'work', summary: 'Build the thing' }), []);
  assert.deepEqual(add({ kind: 'decision', summary: 'Build or buy', withList: ['sam'] }).filter((m) => /handover/.test(m)), []);
  assert.deepEqual(add({ summary: 'Builder notes' }), []);
});

test('checkAdd: a decision without --with', () => {
  assert.deepEqual(add({ kind: 'decision', summary: 'Pick a vendor', withList: [] }),
    ['decision without --with — who is it to be decided with?']);
  assert.equal(add({ kind: 'decision', summary: 'Pick a vendor', withList: undefined }).length, 1);
  assert.deepEqual(add({ kind: 'decision', summary: 'Pick a vendor', withList: ['sam'] }), []);
  assert.deepEqual(add({ kind: 'work', summary: 'Pick a vendor', withList: [] }), []);
  assert.deepEqual(add({ kind: 'need', summary: 'Pick a vendor', withList: [] }), []);
});

test('checkAdd: a need that reads like a small call; a decision is a question by nature', () => {
  assert.deepEqual(add({ summary: 'Red?' }),
    ['this need reads like a small call — make it and note it instead of asking']);
  assert.deepEqual(add({ kind: 'decision', summary: 'Red or blue?', withList: ['sam'] }), []);
  assert.equal(add({ summary: 'Red or blue' }).length, 1);
  assert.deepEqual(add({ kind: 'work', summary: 'Red or blue?' }), []);
  assert.deepEqual(add({ summary: 'Order the prints' }), []); // "or" inside a word is not a choice
});

test('checkAdd: far out only for a focus in motion', () => {
  // 2026-12-02 is 7 working days after Monday 2026-11-23
  assert.deepEqual(add({ inMotion: true, due: '2026-12-02' }),
    ['due 7 working days out on a focus in motion — is it that far off?']);
  assert.equal(add({ inMotion: true, due: '2026-11-30' }).length, 0); // exactly 5
  assert.equal(add({ inMotion: false, due: '2026-12-02' }).length, 0);
  assert.equal(add({ inMotion: true, due: null }).length, 0);
  assert.equal(add({ kind: 'work', inMotion: true, due: '2026-12-02' }).length, 1);
});

test('checkAdd: nudges.smallCall false turns the small-call check off', () => {
  const off = { ...config, nudges: { ...config.nudges, smallCall: false } };
  assert.deepEqual(add({ summary: 'Red or blue?', config: off }), []);
  assert.equal(add({ summary: 'Red or blue?', config: { ...config, nudges: { ...config.nudges, smallCall: true } } }).length, 1);
});
