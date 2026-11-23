'use strict';
const { JacError } = require('../errors');

function entries(config) {
  return Object.entries((config && config.people) || {}).map(([alias, p]) => ({
    alias, accountId: p.accountId, name: p.name, github: p.github || null,
  }));
}

// `me` is the caller (a Jira account object); an alias, a full name
// (case-insensitive) or an accountId finds a configured person.
function resolvePerson(token, config, me) {
  const people = entries(config);
  const t = String(token || '').trim();
  const lower = t.toLowerCase();
  if (lower === 'me' && me) {
    return people.find((p) => p.accountId === me.accountId)
      || { alias: null, accountId: me.accountId, name: me.displayName, github: null };
  }
  const found = people.find((p) => p.alias === t)
    || people.find((p) => p.alias.toLowerCase() === lower)
    || people.find((p) => String(p.name || '').toLowerCase() === lower)
    || people.find((p) => p.accountId === t);
  if (found) return found;
  const known = people.map((p) => p.alias).join(', ') || 'none configured';
  throw new JacError(`unknown person "${t}" (known: ${known}, me)`);
}

// Display name for a Jira account: configured name, else Jira's displayName.
function personLabel(account, config) {
  if (!account) return 'unassigned';
  const known = entries(config).find((p) => p.accountId === account.accountId);
  return (known && known.name) || account.displayName || 'unassigned';
}

module.exports = { resolvePerson, personLabel };
