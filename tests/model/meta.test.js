'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMeta, buildDescriptionMd } = require('../../lib/model/meta');

const EMPTY = { with: [], waitingOnPrs: [], askedBy: null, opens: null, due: null, workItem: null, pr: null };

test('parseMeta reads leading metadata lines and stops at prose', () => {
  const text = [
    'With: Alex Doe, Sam Roe',
    'Waiting on PR: https://github.com/o/r/pull/12',
    'Asked by Sam Lee, 2026-11-23.',
    'Opens: 2026-11-24',
    'Due: 2026-11-30',
    'Work item: TEAM-7',
    'PR: https://github.com/o/r/pull/9',
    'Some prose.',
    'Due: 2099-01-01',
  ].join('\n');
  assert.deepEqual(parseMeta(text), {
    with: ['Alex Doe', 'Sam Roe'],
    waitingOnPrs: [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }],
    askedBy: { name: 'Sam Lee', date: '2026-11-23' },
    opens: '2026-11-24',
    due: '2026-11-30',
    workItem: 'TEAM-7',
    pr: { repo: 'o/r', number: 9, url: 'https://github.com/o/r/pull/9' },
  });
});

test('parseMeta of empty/undefined text returns empty meta', () => {
  assert.deepEqual(parseMeta(undefined), EMPTY);
  assert.deepEqual(parseMeta(''), EMPTY);
  assert.deepEqual(parseMeta('Just prose here.\nWith: nobody'), EMPTY);
});

test('parseMeta accepts every Waiting on PR / PR form adfToText can produce', () => {
  const want = { repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' };
  for (const ref of [
    'https://github.com/o/r/pull/12',
    'PR #12 (https://github.com/o/r/pull/12)',
    'text (https://github.com/o/r/pull/12)',
    'o/r#12',
  ]) {
    assert.deepEqual(parseMeta(`Waiting on PR: ${ref}`).waitingOnPrs, [want], ref);
    assert.deepEqual(parseMeta(`PR: ${ref}`).pr, want, ref);
  }
});

test('parseMeta collects several Waiting on PR lines', () => {
  const meta = parseMeta('Waiting on PR: o/r#1\nWaiting on PR: o/r#2\n\nbody');
  assert.deepEqual(meta.waitingOnPrs.map((p) => p.number), [1, 2]);
});

test('buildDescriptionMd → parseMeta round-trip', () => {
  const meta = {
    with: ['Alex Doe', 'Sam Roe'],
    waitingOnPrs: [{ repo: 'o/r', number: 12, url: 'https://github.com/o/r/pull/12' }],
    askedBy: { name: 'Sam Lee', date: '2026-11-23' },
    opens: '2026-11-24', due: '2026-11-30', workItem: 'TEAM-7',
    pr: { repo: 'o/r', number: 9, url: 'https://github.com/o/r/pull/9' },
  };
  const md = buildDescriptionMd({ meta, summaryLines: ['Line one.', 'Needed: a review.'], body: 'Body text.' });
  assert.deepEqual(parseMeta(md), meta);
  assert.equal(md, [
    'With: Alex Doe, Sam Roe',
    'Waiting on PR: https://github.com/o/r/pull/12',
    'Asked by Sam Lee, 2026-11-23.',
    'Opens: 2026-11-24',
    'Due: 2026-11-30',
    'Work item: TEAM-7',
    'PR: https://github.com/o/r/pull/9',
    '',
    'Line one.',
    'Needed: a review.',
    '',
    'Body text.',
  ].join('\n'));
  assert.equal(buildDescriptionMd({ body: 'Only body' }), 'Only body');
  assert.equal(buildDescriptionMd({ meta: { with: ['A'] } }), 'With: A');
});

test('stripMeta drops the leading metadata lines and keeps the body', () => {
  const { stripMeta } = require('../../lib/model/meta');
  assert.equal(stripMeta('With: sam\nOpens: 2026-11-24\n\nPick one.\nMore.'), 'Pick one.\nMore.');
  assert.equal(stripMeta('With: sam'), '');
  assert.equal(stripMeta('No meta here'), 'No meta here');
  assert.equal(stripMeta(undefined), '');
});
