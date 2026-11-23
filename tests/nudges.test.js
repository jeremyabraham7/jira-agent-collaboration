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
  kind: 'need', name: 'Confirm the copy', withList: [], inMotion: false, due: null, today: '2026-11-23', config, ...o,
});

test('checkAdd: handover Need', () => {
  assert.deepEqual(add({}), []);
  assert.equal(add({ name: 'Deliver the report' }).length, 1);
  assert.equal(add({ name: 'design and implement the form' }).length, 1);
  assert.equal(add({ name: 'Ship it' }).length, 1);
  assert.deepEqual(add({ kind: 'dev', name: 'Build the thing' }), []);
  assert.deepEqual(add({ name: 'Builder notes' }), []);
});

test('checkAdd: decide without with', () => {
  assert.equal(add({ kind: 'decide', name: 'Pick a vendor', withList: [] }).length, 1);
  assert.equal(add({ kind: 'work-through', name: 'Pick a vendor' }).length, 1);
  assert.deepEqual(add({ kind: 'decide', name: 'Pick a vendor', withList: ['sam'] }), []);
});

test('checkAdd: small call', () => {
  assert.equal(add({ kind: 'decide', name: 'Red?', withList: ['sam'] }).length, 1);
  assert.equal(add({ name: 'Red or blue' }).length, 1);
  assert.deepEqual(add({ kind: 'dev', name: 'Red or blue?' }), []);
});

test('checkAdd: far out only for a focus in motion', () => {
  // 2026-12-02 is 7 working days after Monday 2026-11-23
  assert.equal(add({ inMotion: true, due: '2026-12-02' }).length, 1);
  assert.equal(add({ inMotion: true, due: '2026-11-30' }).length, 0); // exactly 5
  assert.equal(add({ inMotion: false, due: '2026-12-02' }).length, 0);
  assert.equal(add({ inMotion: true, due: null }).length, 0);
});
