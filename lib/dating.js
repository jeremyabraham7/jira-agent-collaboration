'use strict';

// Working-day arithmetic and the `add` dating table. Dates are 'YYYY-MM-DD'
// strings; all math is done in UTC so the local timezone never shifts a day.

const { JacError } = require('./errors');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;

const toMs = (date) => Date.parse(`${date}T00:00:00Z`);
const fromMs = (ms) => new Date(ms).toISOString().slice(0, 10);
const shift = (date, days) => fromMs(toMs(date) + days * DAY_MS);
const weekday = (date) => new Date(toMs(date)).getUTCDay(); // 0 = Sunday

function isWorkingDay(date, holidays = []) {
  const wd = weekday(date);
  return wd !== 0 && wd !== 6 && !holidays.includes(date);
}

// Steps `n` working days in `dir` (+1 / -1); a non-working start still counts
// only the working days it passes.
function step(date, n, dir, holidays) {
  let current = date;
  let left = n;
  while (left > 0) {
    current = shift(current, dir);
    if (isWorkingDay(current, holidays)) left -= 1;
  }
  return current;
}

const nextWorkingDay = (date, holidays) => step(date, 1, 1, holidays);
const addWorkingDays = (date, n, holidays) => step(date, n, 1, holidays);
const subtractWorkingDays = (date, n, holidays) => step(date, n, -1, holidays);

// Working days after `a` up to and including `b`; negative when b is before a.
function workingDaysBetween(a, b, holidays) {
  if (toMs(b) < toMs(a)) return -workingDaysBetween(b, a, holidays);
  let count = 0;
  for (let cur = shift(a, 1); toMs(cur) <= toMs(b); cur = shift(cur, 1)) {
    if (isWorkingDay(cur, holidays)) count += 1;
  }
  return count;
}

// First date strictly after `today` that is a working day on one of `weekdays`.
function nextDecideBy(today, weekdays, holidays) {
  if (!weekdays || weekdays.length === 0) return nextWorkingDay(today, holidays);
  let cur = today;
  for (let i = 0; i < 366; i += 1) {
    cur = shift(cur, 1);
    if (weekdays.includes(weekday(cur)) && isWorkingDay(cur, holidays)) return cur;
  }
  return nextWorkingDay(today, holidays);
}

const BATCHED = new Set(['decide', 'work-through']);

// Shape is not enough: 2026-02-30 must be rejected, so round-trip the date.
function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const ms = toMs(value);
  return !Number.isNaN(ms) && fromMs(ms) === value;
}

function chooseDates({ kind, dueFlag, startFlag, inMotion, focusDue, today, config }) {
  const holidays = config.holidays || [];
  if (DATE_RE.test(dueFlag || '') && !isValidDate(dueFlag)) {
    throw new JacError(`invalid date "${dueFlag}" for --due (use YYYY-MM-DD)`);
  }
  if (startFlag && !isValidDate(startFlag)) {
    throw new JacError(`invalid date "${startFlag}" for --start (use YYYY-MM-DD)`);
  }
  if (focusDue && !isValidDate(focusDue)) focusDue = null;
  const weekdays = config.decideByWeekdays;
  const batched = BATCHED.has(kind);
  let flag = dueFlag;
  let reason;

  if (flag === undefined || flag === null) {
    if (kind === 'deploy') {
      if (!focusDue) throw new JacError('--due is required: the focus has no due date');
      return { due: focusDue, start: startFlag || null, reason: 'focus due date' };
    }
    if (inMotion) { flag = 'soon'; reason = 'follow-up on a focus in motion'; }
    else if (batched) { flag = 'next-decide-by'; reason = 'next decide-by day'; }
    else { flag = 'soon'; reason = 'next working day'; }
  }
  if (flag === 'next-working-day') flag = 'soon';

  if (DATE_RE.test(flag)) {
    return { due: flag, start: startFor(flag, startFlag), reason: 'given' };
  }
  if (flag === 'soon') {
    if (batched) {
      const start = isWorkingDay(today, holidays) ? today : nextWorkingDay(today, holidays);
      return { due: addWorkingDays(start, 2, holidays), start: startFlag || start, reason: reason || 'soon' };
    }
    return { due: nextWorkingDay(today, holidays), start: startFlag || null, reason: reason || 'soon' };
  }
  if (flag === 'next-decide-by') {
    const due = nextDecideBy(today, weekdays, holidays);
    return { due, start: startFor(due, startFlag), reason: reason || 'next decide-by day' };
  }
  throw new JacError(`--due must be YYYY-MM-DD, soon, next-working-day or next-decide-by (got "${flag}")`);

  // Decide / Work through start 3 working days before due, never before today.
  function startFor(due, explicit) {
    if (explicit) return explicit;
    if (!batched) return null;
    const early = subtractWorkingDays(due, 3, holidays);
    return toMs(early) < toMs(today) ? today : early;
  }
}

module.exports = {
  isWorkingDay, nextWorkingDay, addWorkingDays, subtractWorkingDays,
  workingDaysBetween, nextDecideBy, chooseDates,
};
