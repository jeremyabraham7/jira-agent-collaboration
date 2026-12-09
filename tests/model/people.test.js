'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolvePerson, personLabel } = require('../../lib/model/people');
const { JacError } = require('../../lib/errors');

const config = { people: {
  alex: { accountId: 'a-1', name: 'Alex Doe', login: 'alexd' },
  sam: { accountId: 's-2', name: 'Sam Roe', login: 'samr' },
} };
const me = { accountId: 's-2', displayName: 'Sam Roe (Jira)' };

test('resolvePerson by alias, name, me and accountId', () => {
  const alex = { alias: 'alex', accountId: 'a-1', name: 'Alex Doe', login: 'alexd' };
  assert.deepEqual(resolvePerson('alex', config, me), alex);
  assert.deepEqual(resolvePerson('ALEX DOE', config, me), alex);
  assert.deepEqual(resolvePerson('a-1', config, me), alex);
  assert.equal(resolvePerson('me', config, me).alias, 'sam');
  // a caller who is not in the config
  assert.deepEqual(resolvePerson('me', config, { accountId: 'x-9', displayName: 'Pat' }),
    { alias: null, accountId: 'x-9', name: 'Pat', login: null });
  assert.throws(() => resolvePerson('zed', config, me),
    (e) => e instanceof JacError && /zed/.test(e.message) && /alex, sam/.test(e.message));
});

test('resolvePerson reads the code-host login; a person without one has login null', () => {
  const mixed = { people: {
    alex: { accountId: 'a-1', name: 'Alex Doe', login: 'alex-r' },
    lee: { accountId: 'l-4', name: 'Lee Poe' },
  } };
  assert.deepEqual(resolvePerson('alex', mixed, me), { alias: 'alex', accountId: 'a-1', name: 'Alex Doe', login: 'alex-r' });
  assert.equal(resolvePerson('lee', mixed, me).login, null);
  assert.equal('github' in resolvePerson('lee', mixed, me), false);
});

test('personLabel falls back to Jira displayName for unknown accounts', () => {
  assert.equal(personLabel({ accountId: 'a-1', displayName: 'Alex (Jira)' }, config), 'Alex Doe');
  assert.equal(personLabel({ accountId: 'zz', displayName: 'Pat Lee' }, config), 'Pat Lee');
  assert.equal(personLabel({ accountId: 'zz' }, config), 'unassigned');
  assert.equal(personLabel(null, config), 'unassigned');
  assert.equal(personLabel({ accountId: 'zz', displayName: 'Pat' }, {}), 'Pat');
});
