'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../../lib/cli/main');
const { mapLimit } = require('../../lib/commands/open-loops');
const { boardEnv, loadFixture } = require('../helpers');

const issue = (seed, key) => seed.issues.find((i) => i.key === key);

async function jac(argv, opts) {
  const env = boardEnv(opts);
  const code = await run(argv, env.deps);
  return { code, env, ...env.io.text() };
}

test("open-loops shows only others' comments after my last one", async () => {
  const { code, stdout, stderr } = await jac(['open-loops'], {
    mutate: (seed) => {
      // TEAM-3: alex's last word is 2026-11-22 10:00, so only the later comment counts.
      issue(seed, 'TEAM-3').comments.push({ author: 'acc-sam', body: 'Flag\nfirst is fine.', created: '2026-11-22T15:30:00.000Z' });
    },
  });
  assert.equal(code, 0, stderr);
  assert.equal(stdout, [
    `TEAM-5 2026-11-21 10:00 UTC Sam Okafor: ${issue(loadFixture('team-board'), 'TEAM-5').comments[0].body}`,
    'TEAM-3 2026-11-22 15:30 UTC Sam Okafor: Flag first is fine.',
    '',
  ].join('\n'));
});

test('open-loops falls back to --days when I never commented, truncates, and takes --for', async () => {
  const long = 'x'.repeat(300);
  const mutate = (seed) => { issue(seed, 'TEAM-5').comments.push({ author: 'acc-sam', body: long, created: '2026-11-22T13:05:00.000Z' }); };
  const recent = await jac(['open-loops', '--days', '1'], { mutate });
  assert.equal(recent.stdout, `TEAM-5 2026-11-22 13:05 UTC Sam Okafor: ${'x'.repeat(200)}\n`);

  // sam wrote everything on TEAM-5 himself, and watches TEAM-3 where his last word is 2026-11-21 10:00.
  const sam = await jac(['open-loops', '--for', 'sam', '--days', '30'], {
    mutate: (seed) => { mutate(seed); issue(seed, 'TEAM-3').watchers.push('acc-sam'); },
  });
  assert.ok(!sam.stdout.includes('TEAM-5 '));
  assert.ok(!sam.stdout.includes('Pat Quinn'), 'Pat commented before sam last spoke');
  assert.match(sam.stdout, /TEAM-3 2026-11-22 10:00 UTC Alex Rivera: Updates \(Alex Rivera\) - 2026-11-20: Form wired/);
  assert.match(sam.stdout, /TEAM-3 2026-11-22 10:00 UTC Alex Rivera: Can we ship the form behind a flag first\?/);
});

test('open-loops --json lists the same entries', async () => {
  const { stdout } = await jac(['open-loops', '--json']);
  const data = JSON.parse(stdout);
  assert.equal(data.length, 1);
  assert.equal(data[0].key, 'TEAM-5');
  assert.equal(data[0].author, 'Sam Okafor');
  assert.equal(data[0].time, '2026-11-21T10:00:00.000Z');
});

test('open-loops says so when nothing is new', async () => {
  const { stdout } = await jac(['open-loops', '--days', '0']);
  assert.equal(stdout, 'No open loops.\n');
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
