'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mapLimit } = require('../../lib/commands/open-loops');
const { epicEnv } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);

// Every fixture issue is reported by alex; TEAM-11 is watched by alex and
// TEAM-14 by sam and Pat Quinn.
function seedComments(seed) {
  issue(seed, 'TEAM-11').comments = [
    { author: 'acc-sam', body: 'Ready for a look.', created: '2026-11-20T10:00:00.000Z' },
    { author: 'acc-alex', body: 'Looking now.', created: '2026-11-21T10:00:00.000Z' },
    { author: 'acc-jo', body: 'Found a bug in\nthe zip lookup.', created: '2026-11-22T11:00:00.000Z' },
  ];
  issue(seed, 'TEAM-14').comments = [{ author: 'acc-pat', body: 'Option B, please.', created: '2026-11-22T09:00:00.000Z' }];
  // Closed, and off the board: neither is an open loop.
  issue(seed, 'TEAM-16').comments = [{ author: 'acc-sam', body: 'Shipped.', created: '2026-11-22T12:00:00.000Z' }];
  seed.issues.push({
    key: 'TEAM-30', type: 'Task', summary: 'Loose task', status: 'To Do', reporter: 'acc-alex', assignee: 'acc-alex', labels: [],
    comments: [{ author: 'acc-sam', body: 'Off the board.', created: '2026-11-22T12:00:00.000Z' }],
  });
}

test('open-loops lists comments by others since my last word on board issues', async () => {
  const env = epicEnv({ mutate: seedComments });
  const { code, stdout, stderr } = await env.jac(['open-loops']);
  assert.equal(code, 0, stderr);
  assert.equal(stdout, [
    'TEAM-14 2026-11-22 09:00 UTC Pat Quinn: Option B, please.',
    'TEAM-11 2026-11-22 11:00 UTC Jo Lindqvist: Found a bug in the zip lookup.',
    '',
  ].join('\n'));
});

test('open-loops falls back to --days when I never commented, truncates, and takes --for', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-13').comments = [{ author: 'acc-sam', body: 'x'.repeat(300), created: '2026-11-22T13:05:00.000Z' }];
      issue(seed, 'TEAM-14').comments = [{ author: 'acc-pat', body: 'Option B', created: '2026-11-21T09:00:00.000Z' }];
      // TEAM-20 is alex's (assignee and reporter); sam does not watch it.
      issue(seed, 'TEAM-20').comments = [{ author: 'acc-jo', body: 'Vendor A is cheaper.', created: '2026-11-22T10:00:00.000Z' }];
    },
  });
  const recent = await env.jac(['open-loops', '--days', '1']);
  assert.equal(recent.stdout, [
    `TEAM-13 2026-11-22 13:05 UTC Sam Okafor: ${'x'.repeat(200)}… (200 of 300 characters)`,
    'Cut short above. Read in full: jac comments TEAM-13',
    '',
  ].join('\n'));
  const full = JSON.parse((await env.jac(['open-loops', '--days', '1', '--json'])).stdout);
  assert.equal(full[0].text, 'x'.repeat(300));

  // sam wrote the TEAM-13 comment himself, watches TEAM-14 and has no part in TEAM-20.
  const sam = await env.jac(['open-loops', '--for', 'sam', '--days', '30']);
  assert.equal(sam.stdout, 'TEAM-14 2026-11-21 09:00 UTC Pat Quinn: Option B\n');

  const bad = await env.jac(['open-loops', '--days', 'soon']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--days must be a number of days \(got "soon"\)/);
});

test('open-loops --json lists the same entries with the board kind', async () => {
  const env = epicEnv({ mutate: seedComments });
  const data = JSON.parse((await env.jac(['open-loops', '--json'])).stdout);
  assert.deepEqual(data, [
    { key: 'TEAM-14', summary: 'Pick the payment provider', kind: 'decision', time: '2026-11-22T09:00:00.000Z', author: 'Pat Quinn', text: 'Option B, please.' },
    { key: 'TEAM-11', summary: 'Address autocomplete', kind: 'work', time: '2026-11-22T11:00:00.000Z', author: 'Jo Lindqvist', text: 'Found a bug in\nthe zip lookup.' },
  ]);
});

test('open-loops names each issue with a cut comment once, after the list, and drops escapes', async () => {
  const env = epicEnv({
    mutate: (seed) => {
      issue(seed, 'TEAM-11').comments = [
        { author: 'acc-sam', body: 'y'.repeat(201), created: '2026-11-22T10:00:00.000Z' },
        { author: 'acc-jo', body: 'z'.repeat(1340), created: '2026-11-22T11:00:00.000Z' },
      ];
      issue(seed, 'TEAM-14').comments = [{ author: 'acc-pat', body: 'B \u001b]0;pwned\u0007please', created: '2026-11-22T12:00:00.000Z' }];
    },
  });
  const { stdout } = await env.jac(['open-loops']);
  assert.equal(stdout, [
    `TEAM-11 2026-11-22 10:00 UTC Sam Okafor: ${'y'.repeat(200)}… (200 of 201 characters)`,
    `TEAM-11 2026-11-22 11:00 UTC Jo Lindqvist: ${'z'.repeat(200)}… (200 of 1,340 characters)`,
    'TEAM-14 2026-11-22 12:00 UTC Pat Quinn: B please',
    'Cut short above. Read in full: jac comments TEAM-11',
    '',
  ].join('\n'));
});

test('open-loops says so when nothing is new', async () => {
  const env = epicEnv({ mutate: seedComments });
  assert.equal((await env.jac(['open-loops', '--days', '0'])).stdout, 'TEAM-11 2026-11-22 11:00 UTC Jo Lindqvist: Found a bug in the zip lookup.\n');
  assert.equal((await epicEnv().jac(['open-loops'])).stdout, 'No open loops.\n');
});

test('mapLimit never runs more than the limit at once and keeps order', async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit(Array.from({ length: 20 }, (_, i) => i), 6, async (n) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 2));
    running -= 1;
    return n * 2;
  });
  assert.equal(peak, 6);
  assert.deepEqual(out, Array.from({ length: 20 }, (_, i) => i * 2));
});
