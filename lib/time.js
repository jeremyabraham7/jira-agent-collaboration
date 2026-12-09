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

module.exports = { parseJiraTime };
