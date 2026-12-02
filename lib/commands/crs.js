'use strict';
// The code host's open change requests for the read commands. It never
// throws: when the code host is missing, logged out or hangs, the caller gets
// the reason and prints one line (show.unavailableText) beside the Jira data.

// loadChangeRequests(ctx) -> { list, unavailable, error }
// - list: open change requests of every codeHost.projects entry, or of
//   ctx.codeProject() when none is listed; [] when unavailable.
// - unavailable: null, or the code host's reason ("gh is not installed").
// - error: the error a read raised after available() said yes, else null.
async function loadChangeRequests(ctx) {
  const host = ctx.codeHost;
  try {
    if (!(await host.available())) return { list: [], unavailable: host.unavailableReason || 'unavailable', error: null };
    const listed = (ctx.config.codeHost && ctx.config.codeHost.projects) || [];
    const projects = listed.length ? listed : [await ctx.codeProject()].filter(Boolean);
    const lists = await Promise.all(projects.map((project) => host.listOpen(project)));
    return { list: lists.flat(), unavailable: null, error: null };
  } catch (err) {
    return { list: [], unavailable: host.unavailableReason || err.message, error: err };
  }
}

// A read that failed because the code host went away after available() (it
// timed out, or reports itself unavailable) gives the reason; anything else
// (such as "not found") gives null and stays a refusal.
function unavailableReasonOf(err, host) {
  const prefix = `${(host.noun && host.noun.long) || 'change request'}s unavailable: `;
  const message = String((err && err.message) || err);
  if (message.startsWith(prefix)) return message.slice(prefix.length);
  if (err && err.code === 'ETIMEDOUT') return host.unavailableReason || message;
  return null;
}

module.exports = { loadChangeRequests, unavailableReasonOf };
