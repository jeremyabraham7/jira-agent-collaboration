'use strict';

// Jira writes times like 2026-11-23T10:00:00.000+0000 (no colon in the offset),
// which Date.parse rejects in some runtimes; the fake writes Z. Returns epoch
// milliseconds, or null for anything unparseable.
function parseJiraTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let text = value.trim();
  if (text.includes('T')) text = text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

// Epoch ms as `2026-11-21 10:00 UTC`: the time jac prints beside a comment.
const utcMinute = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

module.exports = { parseJiraTime, utcMinute };
