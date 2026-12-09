'use strict';
// Watchers are best-effort. Adding someone else needs the "Manage watcher
// list" project permission and listing needs "View voters and watchers"; on
// many permission schemes only project admins have them. The issue the watcher
// was for already exists by then, so a refusal warns and the command goes on
// (a hard failure there invites a re-run and a duplicate item).

const { JiraError } = require('./errors');

// 401/403 are permission answers; Jira also answers 400 for some of them
// (a user who cannot see the issue, for one).
const isPermissionError = (err) => err instanceof JiraError && [400, 401, 403].includes(err.status);

// Adds `person` ({ accountId, name }) as a watcher of `key`. Returns true when
// added, false when Jira refused it for permissions (warned). Anything else
// (network, 5xx) is thrown for the caller's partial-progress report.
async function addWatcherBestEffort(ctx, key, person) {
  try {
    await ctx.jira.addWatcher(key, person.accountId);
    return true;
  } catch (err) {
    if (!isPermissionError(err)) throw err;
    ctx.warn(`could not add ${person.name} as a watcher of ${key} (Jira ${err.status}: ${err.message}); adding others needs the "Manage watcher list" permission — @mention them in a comment so they are notified`);
    return false;
  }
}

// True or false when the watcher list can be read; null when Jira refused it
// for permissions.
async function isWatching(ctx, key, accountId) {
  try {
    return (await ctx.jira.listWatchers(key)).includes(accountId);
  } catch (err) {
    if (isPermissionError(err)) return null;
    throw err;
  }
}

module.exports = { addWatcherBestEffort, isWatching, isPermissionError };
