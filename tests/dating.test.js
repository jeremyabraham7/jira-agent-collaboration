'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const d = require('../lib/dating');
const { JacError } = require('../lib/errors');

const config = { holidays: ['2026-12-25', '2027-01-01'], decideByWeekdays: [2, 4] };
const base = { config, today: '2026-11-23' }; // Monday

test('isWorkingDay: weekends and holidays are not', () => {
  assert.equal(d.isWorkingDay('2026-11-23', []), true);
  assert.equal(d.isWorkingDay('2026-11-28', []), false);
  assert.equal(d.isWorkingDay('2026-11-29', []), false);
  assert.equal(d.isWorkingDay('2026-12-25', ['2026-12-25']), false);
});

test('nextWorkingDay skips weekend and holidays', () => {
  assert.equal(d.nextWorkingDay('2026-12-24', config.holidays), '2026-12-28');
  assert.equal(d.nextWorkingDay('2026-11-23', []), '2026-11-24');
  assert.equal(d.nextWorkingDay('2026-11-28', []), '2026-11-30');
});

test('across year end', () => {
  assert.equal(d.addWorkingDays('2026-12-31', 2, config.holidays), '2027-01-05');
  assert.equal(d.subtractWorkingDays('2027-01-05', 2, config.holidays), '2026-12-31');
  assert.equal(d.addWorkingDays('2026-11-23', 0, []), '2026-11-23');
});

test('workingDaysBetween counts days after a up to and including b', () => {
  assert.equal(d.workingDaysBetween('2026-11-23', '2026-11-30', []), 5);
  assert.equal(d.workingDaysBetween('2026-11-23', '2026-11-23', []), 0);
  assert.equal(d.workingDaysBetween('2026-11-30', '2026-11-23', []), -5);
});

test('nextDecideBy: first allowed weekday strictly after today', () => {
  assert.equal(d.nextDecideBy('2026-11-23', [2, 4], []), '2026-11-24'); // Mon -> Tue
  assert.equal(d.nextDecideBy('2026-11-24', [2, 4], []), '2026-11-26'); // Tue -> Thu
  assert.equal(d.nextDecideBy('2026-11-26', [2, 4], []), '2026-12-01');
  assert.equal(d.nextDecideBy('2026-12-22', [2, 4], ['2026-12-24']), '2026-12-29');
});

test('chooseDatesLegacy: need, no flag, any focus → soon', () => {
  for (const inMotion of [true, false]) {
    const r = d.chooseDatesLegacy({ ...base, kind: 'need', inMotion });
    assert.equal(r.due, '2026-11-24');
    assert.equal(r.start, null);
  }
  assert.equal(d.chooseDatesLegacy({ ...base, kind: 'need', inMotion: true }).reason, 'follow-up on a focus in motion');
  assert.equal(d.chooseDatesLegacy({ ...base, kind: 'review', dueFlag: 'soon' }).due, '2026-11-24');
  assert.equal(d.chooseDatesLegacy({ ...base, kind: 'dev', dueFlag: 'next-working-day', today: '2026-11-27' }).due, '2026-11-30');
  assert.equal(d.chooseDatesLegacy({ ...base, kind: 'waiting-on', dueFlag: 'next-decide-by' }).due, '2026-11-24');
});

test('chooseDatesLegacy: decide, not in motion → next decide-by, start 3 working days before, not before today', () => {
  const r = d.chooseDatesLegacy({ ...base, kind: 'decide', inMotion: false });
  assert.equal(r.due, '2026-11-24');
  assert.equal(r.start, '2026-11-23'); // 3 wd before is Thu 11-19, clamped to today
  assert.equal(r.reason, 'next decide-by day');
  const far = d.chooseDatesLegacy({ ...base, kind: 'work-through', dueFlag: '2026-12-10' });
  assert.equal(far.due, '2026-12-10');
  assert.equal(far.start, '2026-12-07');
  assert.equal(far.reason, 'given');
});

test('chooseDatesLegacy: decide in motion with no flag → soon', () => {
  const r = d.chooseDatesLegacy({ ...base, kind: 'decide', inMotion: true });
  assert.equal(r.start, '2026-11-23');
  assert.equal(r.due, '2026-11-25');
});

test('chooseDatesLegacy: decide soon → start today, due +2 working days', () => {
  const r = d.chooseDatesLegacy({ ...base, kind: 'decide', dueFlag: 'soon' });
  assert.deepEqual([r.start, r.due], ['2026-11-23', '2026-11-25']);
  const sat = d.chooseDatesLegacy({ ...base, today: '2026-11-28', kind: 'work-through', dueFlag: 'soon' });
  assert.deepEqual([sat.start, sat.due], ['2026-11-30', '2026-12-02']);
});

test('chooseDatesLegacy: deploy defaults to focus due; throws without one', () => {
  const r = d.chooseDatesLegacy({ ...base, kind: 'deploy', focusDue: '2026-12-15' });
  assert.equal(r.due, '2026-12-15');
  assert.equal(r.reason, 'focus due date');
  assert.equal(r.start, null);
  assert.throws(() => d.chooseDatesLegacy({ ...base, kind: 'deploy' }),
    (e) => e instanceof JacError && e.message === '--due is required: the focus has no due date');
  assert.equal(d.chooseDatesLegacy({ ...base, kind: 'deploy', dueFlag: 'soon' }).due, '2026-11-24');
});

test('chooseDatesLegacy: explicit date wins, reason "given"', () => {
  const r = d.chooseDatesLegacy({ ...base, kind: 'need', dueFlag: '2026-12-01', inMotion: true });
  assert.deepEqual([r.due, r.start, r.reason], ['2026-12-01', null, 'given']);
  assert.equal(d.chooseDatesLegacy({ ...base, kind: 'deploy', dueFlag: '2026-12-01', focusDue: '2026-12-15' }).due, '2026-12-01');
});

test('chooseDatesLegacy: impossible calendar dates are JacErrors, on a Need and a Decide', () => {
  for (const kind of ['need', 'decide']) {
    for (const dueFlag of ['2026-13-45', '2026-02-30']) {
      assert.throws(() => d.chooseDatesLegacy({ ...base, kind, dueFlag }),
        (e) => e instanceof JacError && e.message === `invalid date "${dueFlag}" for --due (use YYYY-MM-DD)`);
    }
    assert.throws(() => d.chooseDatesLegacy({ ...base, kind, dueFlag: '2026-12-01', startFlag: '2026-02-30' }),
      (e) => e instanceof JacError && e.message === 'invalid date "2026-02-30" for --start (use YYYY-MM-DD)');
  }
  assert.equal(d.chooseDatesLegacy({ ...base, kind: 'need', dueFlag: '2028-02-29' }).due, '2028-02-29');
});

test('chooseDatesLegacy: an invalid focusDue is treated as absent', () => {
  assert.throws(() => d.chooseDatesLegacy({ ...base, kind: 'deploy', focusDue: '2026-02-30' }),
    (e) => e instanceof JacError && e.message === '--due is required: the focus has no due date');
});

test('chooseDatesLegacy: a malformed due flag is an error', () => {
  assert.throws(() => d.chooseDatesLegacy({ ...base, kind: 'need', dueFlag: 'tomorrow' }), JacError);
});

// chooseDates for the Jira-native kinds (work, need, decision, verify).
const { epicConfig } = require('./helpers');
const { chooseDates } = d;
const datesCfg = epicConfig({ holidays: ['2026-11-24'] });
const sprintCfg = epicConfig({ dating: { mode: 'sprint' } });

test('chooseDates gives work no date in sprint mode and the Epic due date in dates mode', () => {
  assert.equal(chooseDates({ kind: 'work', today: '2026-11-23', config: epicConfig({ dating: { mode: 'sprint' } }) }).due, null);
  assert.equal(chooseDates({ kind: 'work', focusDue: '2026-12-04', today: '2026-11-23', config: epicConfig() }).due, '2026-12-04');
  assert.equal(chooseDates({ kind: 'need', today: '2026-11-23', config: epicConfig() }).due, '2026-11-24');
});

test('chooseDates: work defaults and flags', () => {
  const today = '2026-11-23';
  assert.deepEqual(chooseDates({ kind: 'work', focusDue: '2026-12-04', today, config: sprintCfg }),
    { due: null, start: null, reason: 'sprint-planned' });
  assert.deepEqual(chooseDates({ kind: 'work', focusDue: '2026-12-04', today, config: epicConfig() }),
    { due: '2026-12-04', start: null, reason: 'focus due date' });
  assert.deepEqual(chooseDates({ kind: 'work', today, config: epicConfig() }),
    { due: null, start: null, reason: 'no focus due date' });
  assert.equal(chooseDates({ kind: 'work', focusDue: '2026-02-30', today, config: epicConfig() }).due, null);
  // A flag wins in either mode.
  assert.deepEqual(chooseDates({ kind: 'work', dueFlag: '2026-12-10', startFlag: '2026-12-01', today, config: sprintCfg }),
    { due: '2026-12-10', start: '2026-12-01', reason: 'given' });
  assert.equal(chooseDates({ kind: 'work', dueFlag: 'soon', focusDue: '2026-12-04', today, config: datesCfg }).due, '2026-11-25');
  assert.equal(chooseDates({ kind: 'work', startFlag: '2026-11-30', today, config: sprintCfg }).start, '2026-11-30');
});

test('chooseDates: needs and verify steps are due the next working day in both modes', () => {
  for (const kind of ['need', 'verify']) {
    assert.deepEqual(chooseDates({ kind, today: '2026-11-23', config: datesCfg }),
      { due: '2026-11-25', start: null, reason: 'next working day' }); // 11-24 is a holiday
    assert.equal(chooseDates({ kind, today: '2026-11-27', config: sprintCfg }).due, '2026-11-30');
    assert.equal(chooseDates({ kind, dueFlag: 'next-working-day', today: '2026-11-27', config: sprintCfg }).due, '2026-11-30');
    assert.equal(chooseDates({ kind, dueFlag: 'next-decide-by', today: '2026-11-24', config: sprintCfg }).due, '2026-11-26');
    assert.deepEqual(chooseDates({ kind, dueFlag: '2026-12-01', today: '2026-11-23', config: sprintCfg }),
      { due: '2026-12-01', start: null, reason: 'given' });
  }
});

test('chooseDates: a decision is due the next decide-by weekday, starting three working days before but not before today', () => {
  const r = chooseDates({ kind: 'decision', today: '2026-11-23', config: sprintCfg });
  assert.deepEqual(r, { due: '2026-11-24', start: '2026-11-23', reason: 'next decide-by day' });
  assert.deepEqual(chooseDates({ kind: 'decision', today: '2026-11-26', config: epicConfig() }),
    { due: '2026-12-01', start: '2026-11-26', reason: 'next decide-by day' });
  assert.deepEqual(chooseDates({ kind: 'decision', dueFlag: '2026-12-10', today: '2026-11-23', config: epicConfig() }),
    { due: '2026-12-10', start: '2026-12-07', reason: 'given' });
  assert.deepEqual(chooseDates({ kind: 'decision', dueFlag: 'soon', today: '2026-11-23', config: epicConfig() }),
    { due: '2026-11-24', start: '2026-11-23', reason: 'next working day' });
  assert.equal(chooseDates({ kind: 'decision', dueFlag: '2026-12-10', startFlag: '2026-12-09', today: '2026-11-23', config: epicConfig() }).start,
    '2026-12-09');
});

test('chooseDates: bad flags and old kinds are JacErrors', () => {
  const today = '2026-11-23';
  const config = epicConfig();
  assert.throws(() => chooseDates({ kind: 'need', dueFlag: '2026-02-30', today, config }),
    (e) => e instanceof JacError && e.message === 'invalid date "2026-02-30" for --due (use YYYY-MM-DD)');
  assert.throws(() => chooseDates({ kind: 'work', dueFlag: '2026-12-01', startFlag: '2026-13-01', today, config }),
    (e) => e instanceof JacError && e.message === 'invalid date "2026-13-01" for --start (use YYYY-MM-DD)');
  assert.throws(() => chooseDates({ kind: 'decision', dueFlag: 'tomorrow', today, config }),
    (e) => e instanceof JacError && e.message === '--due must be YYYY-MM-DD, soon, next-working-day or next-decide-by (got "tomorrow")');
  for (const kind of ['review', 'deploy', 'decide', undefined]) {
    assert.throws(() => chooseDates({ kind, today, config }),
      (e) => e instanceof JacError && e.message === `no dates for kind "${kind}" (use work, need, decision or verify)`);
  }
});

test('the review-item helper still dates the old kinds through chooseDatesLegacy (add uses chooseDates)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const add = fs.readFileSync(path.join(__dirname, '../lib/commands/add.js'), 'utf8');
  assert.match(add, /\bchooseDates\(/);
  assert.doesNotMatch(add, /chooseDatesLegacy/);
  for (const file of ['../lib/commands/pr/review-item.js']) {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    assert.match(src, /chooseDatesLegacy\(/, file);
    assert.doesNotMatch(src, /\bchooseDates\(/, file);
  }
});
