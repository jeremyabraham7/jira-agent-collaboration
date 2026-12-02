'use strict';
// Waits: an issue waiting on a change request is a Jira remote link whose
// globalId is `jac-wait:<url>` and whose relationship is `waits on` (spec
// section 6). The globalId makes the link jac's and makes adding it idempotent;
// any other remote link on the issue is not a wait. jac never writes to the
// code host: the change request is only read, to check it and to title the link.

const WAIT_PREFIX = 'jac-wait:';
const RELATIONSHIP = 'waits on';

const waitGlobalId = (url) => `${WAIT_PREFIX}${url}`;

// The issue's waits, in Jira's order: [{ id, url, title }].
async function listWaits(ctx, key) {
  const links = await ctx.jira.listRemoteLinks(key);
  return links
    .filter((l) => typeof l.globalId === 'string' && l.globalId.startsWith(WAIT_PREFIX))
    .map((l) => ({ id: l.id, url: l.url, title: l.title }));
}

// Adds (or refreshes) the wait for a change request from the code host, titled
// `<label>: <title>` (`PR #57: API change`), or for a plain { url, title }.
// Returns upsertRemoteLink's { id, created }.
async function addWait(ctx, key, target) {
  const title = target.id === undefined ? target.title : `${ctx.codeHost.label(target.id)}: ${target.title}`;
  return ctx.jira.upsertRemoteLink(key, { globalId: waitGlobalId(target.url), url: target.url, title, relationship: RELATIONSHIP });
}

const removeWait = (ctx, key, id) => ctx.jira.deleteRemoteLink(key, id);

module.exports = { WAIT_PREFIX, waitGlobalId, listWaits, addWait, removeWait };
