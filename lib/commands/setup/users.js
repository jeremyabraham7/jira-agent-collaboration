'use strict';
// jac users find <query>: accountIds for the people block. Works before init.

const { JacError } = require('../../errors');
const { loadConfig } = require('../../config');
const { outFor, connect } = require('./common');

async function users(args, deps) {
  if (args.sub !== 'find' || !args.positionals[0]) throw new JacError('usage: jac users find <query>');
  const out = outFor(deps);
  let config = null;
  try { config = loadConfig({ cwd: deps.cwd }).config; } catch { /* users find works before init */ }
  const { jira } = connect(deps, config);
  const found = await jira.findUsers(args.positionals[0]);
  if (!found.length) {
    out('no users found (an empty result can also mean you lack "Browse users and groups")');
    return 0;
  }
  for (const u of found) out([u.accountId, u.displayName, u.emailAddress].filter(Boolean).join('  '));
  return 0;
}

module.exports = { users };
