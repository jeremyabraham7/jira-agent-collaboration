'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveFocus, resolveItem, initiativeForBranch, focusForBranch } = require('../../lib/model/find');
const { createContext } = require('../../lib/cli/context');
const { JacError } = require('../../lib/errors');
const { epicEnv, epicConfig } = require('../helpers');

let cached;
async function board() {
  if (!cached) cached = await (await createContext(epicEnv().deps, {})).board();
  return cached;
}

const throwsJac = (fn, re) => assert.throws(fn, (e) => e instanceof JacError && re.test(e.message));

test('resolveItem explains an Epic key; resolveFocus matches by key or name', async () => {
  const b = await board();
  assert.equal(resolveItem(b, 'TEAM-11'), b.byKey['TEAM-11']);
  assert.equal(resolveItem(b, ' team-18 '), b.byKey['TEAM-18']);
  throwsJac(() => resolveItem(b, 'TEAM-1'), /^TEAM-1 is a focus \(the Epic "Checkout redesign" in Launch\), not an item$/);
  throwsJac(() => resolveItem(b, 'TEAM-404'), /^TEAM-404 is not on the board/);
  throwsJac(() => resolveItem(b, ''), /which item/);

  assert.equal(resolveFocus(b, 'TEAM-2'), b.byKey['TEAM-2']);
  assert.equal(resolveFocus(b, 'team-3'), b.byKey['TEAM-3']);
  assert.equal(resolveFocus(b, 'checkout'), b.byKey['TEAM-1']);
  assert.equal(resolveFocus(b, 'ONBOARDING emails'), b.byKey['TEAM-2']);
  assert.equal(resolveFocus(b, 'search', { initiative: 'platform' }), b.byKey['TEAM-3']);
});

test('resolveFocus says what a non-focus key is, and reports misses, ambiguity and unknown initiatives', async () => {
  const b = await board();
  throwsJac(() => resolveFocus(b, 'TEAM-10'), /^TEAM-10 is an item under TEAM-1, not a focus$/);
  throwsJac(() => resolveFocus(b, 'TEAM-18'), /^TEAM-18 is a step under TEAM-11, not a focus$/);
  throwsJac(() => resolveFocus(b, ''), /which focus/);
  throwsJac(() => resolveFocus(b, 'search', { initiative: 'Launch' }), /no focus matches "search" in Launch; nearest: /);
  throwsJac(() => resolveFocus(b, 'x', { initiative: 'Nope' }), /unknown initiative "Nope" \(known: Launch, Platform\)/);
  throwsJac(() => resolveFocus(b, 'chekout'), /no focus matches "chekout"; nearest: TEAM-1 Checkout redesign \(Launch\)/);
  // Two Epics both containing "e": ambiguous, and the hint names the fix.
  assert.throws(() => resolveFocus(b, 'e', { initiative: 'Launch' }), (e) => e instanceof JacError && /is ambiguous: TEAM-1 .*; TEAM-2 /.test(e.message) && /--initiative/.test(e.hint));
});

test('initiativeForBranch matches a branch to an initiative by its patterns', () => {
  const config = epicConfig();
  assert.equal(initiativeForBranch('feat/launch-emails', config), 'Launch');
  assert.equal(initiativeForBranch('feat/platform/index', config), 'Platform');
  assert.equal(initiativeForBranch('fix/other', config), null);
  assert.equal(initiativeForBranch(null, config), null);
  assert.equal(initiativeForBranch('xfeat/launch-a', config), null, 'anchored');
  const dots = epicConfig({ initiatives: { A: { epics: ['TEAM-1'], branches: ['rel.1*'] } } });
  assert.equal(initiativeForBranch('rel.1x', dots), 'A');
  assert.equal(initiativeForBranch('relx1x', dots), null, 'regex characters are literal');
});

test('resolveFocus: an exact summary match beats longer substring matches', async () => {
  const env = epicEnv({
    mutate: (seed) => { seed.issues.find((i) => i.key === 'TEAM-2').summary = 'Checkout'; },
  });
  const b = await (await createContext(env.deps, {})).board();
  assert.equal(resolveFocus(b, 'checkout'), b.byKey['TEAM-2']);
  assert.throws(() => resolveFocus(b, 'check'), (e) => e instanceof JacError && /ambiguous/.test(e.message));
});

test('focusForBranch finds the Epic of a key in the branch or the code host keys', async () => {
  const b = await board();
  assert.equal(focusForBranch(b, 'feat/team-11-autocomplete', []), b.byKey['TEAM-1']);
  assert.equal(focusForBranch(b, 'main', ['TEAM-18']), b.byKey['TEAM-1']); // a step resolves through its item
  assert.equal(focusForBranch(b, null, ['TEAM-404', 'TEAM-21']), b.byKey['TEAM-2']); // unknown keys are skipped
  assert.equal(focusForBranch(b, 'feat/TEAM-3-search'), b.byKey['TEAM-3']); // an Epic key is the focus
  assert.equal(focusForBranch(b, 'feat/launch-emails', []), null);
  assert.equal(focusForBranch(b, null, undefined), null);
});
