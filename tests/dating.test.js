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

test('chooseDates: need, no flag, any focus → soon', () => {
  for (const inMotion of [true, false]) {
    const r = d.chooseDates({ ...base, kind: 'need', inMotion });
    assert.equal(r.due, '2026-11-24');
    assert.equal(r.start, null);
  }
  assert.equal(d.chooseDates({ ...base, kind: 'need', inMotion: true }).reason, 'follow-up on a focus in motion');
  assert.equal(d.chooseDates({ ...base, kind: 'review', dueFlag: 'soon' }).due, '2026-11-24');
  assert.equal(d.chooseDates({ ...base, kind: 'dev', dueFlag: 'next-working-day', today: '2026-11-27' }).due, '2026-11-30');
  assert.equal(d.chooseDates({ ...base, kind: 'waiting-on', dueFlag: 'next-decide-by' }).due, '2026-11-24');
});

test('chooseDates: decide, not in motion → next decide-by, start 3 working days before, not before today', () => {
  const r = d.chooseDates({ ...base, kind: 'decide', inMotion: false });
  assert.equal(r.due, '2026-11-24');
  assert.equal(r.start, '2026-11-23'); // 3 wd before is Thu 11-19, clamped to today
  assert.equal(r.reason, 'next decide-by day');
  const far = d.chooseDates({ ...base, kind: 'work-through', dueFlag: '2026-12-10' });
  assert.equal(far.due, '2026-12-10');
  assert.equal(far.start, '2026-12-07');
  assert.equal(far.reason, 'given');
});

test('chooseDates: decide in motion with no flag → soon', () => {
  const r = d.chooseDates({ ...base, kind: 'decide', inMotion: true });
  assert.equal(r.start, '2026-11-23');
  assert.equal(r.due, '2026-11-25');
});

test('chooseDates: decide soon → start today, due +2 working days', () => {
  const r = d.chooseDates({ ...base, kind: 'decide', dueFlag: 'soon' });
  assert.deepEqual([r.start, r.due], ['2026-11-23', '2026-11-25']);
  const sat = d.chooseDates({ ...base, today: '2026-11-28', kind: 'work-through', dueFlag: 'soon' });
  assert.deepEqual([sat.start, sat.due], ['2026-11-30', '2026-12-02']);
});

test('chooseDates: deploy defaults to focus due; throws without one', () => {
  const r = d.chooseDates({ ...base, kind: 'deploy', focusDue: '2026-12-15' });
  assert.equal(r.due, '2026-12-15');
  assert.equal(r.reason, 'focus due date');
  assert.equal(r.start, null);
  assert.throws(() => d.chooseDates({ ...base, kind: 'deploy' }),
    (e) => e instanceof JacError && e.message === '--due is required: the focus has no due date');
  assert.equal(d.chooseDates({ ...base, kind: 'deploy', dueFlag: 'soon' }).due, '2026-11-24');
});

test('chooseDates: explicit date wins, reason "given"', () => {
  const r = d.chooseDates({ ...base, kind: 'need', dueFlag: '2026-12-01', inMotion: true });
  assert.deepEqual([r.due, r.start, r.reason], ['2026-12-01', null, 'given']);
  assert.equal(d.chooseDates({ ...base, kind: 'deploy', dueFlag: '2026-12-01', focusDue: '2026-12-15' }).due, '2026-12-01');
});

test('chooseDates: impossible calendar dates are JacErrors, on a Need and a Decide', () => {
  for (const kind of ['need', 'decide']) {
    for (const dueFlag of ['2026-13-45', '2026-02-30']) {
      assert.throws(() => d.chooseDates({ ...base, kind, dueFlag }),
        (e) => e instanceof JacError && e.message === `invalid date "${dueFlag}" for --due (use YYYY-MM-DD)`);
    }
    assert.throws(() => d.chooseDates({ ...base, kind, dueFlag: '2026-12-01', startFlag: '2026-02-30' }),
      (e) => e instanceof JacError && e.message === 'invalid date "2026-02-30" for --start (use YYYY-MM-DD)');
  }
  assert.equal(d.chooseDates({ ...base, kind: 'need', dueFlag: '2028-02-29' }).due, '2028-02-29');
});

test('chooseDates: an invalid focusDue is treated as absent', () => {
  assert.throws(() => d.chooseDates({ ...base, kind: 'deploy', focusDue: '2026-02-30' }),
    (e) => e instanceof JacError && e.message === '--due is required: the focus has no due date');
});

test('chooseDates: a malformed due flag is an error', () => {
  assert.throws(() => d.chooseDates({ ...base, kind: 'need', dueFlag: 'tomorrow' }), JacError);
});
