'use strict';

// Item kinds: what a sub-task is for. The summary prefix is the source of
// truth; the `<kindPrefix><kind>` label is the fallback for items whose
// summary was renamed.
const KINDS = ['decide', 'work-through', 'waiting-on', 'need', 'dev', 'review', 'deploy'];

const PREFIX = {
  decide: 'Decide: ',
  'work-through': 'Work through: ',
  'waiting-on': 'Waiting on: ',
  need: 'Need: ',
  dev: 'Dev: ',
  review: 'Review: ',
  deploy: 'Deploy: ',
};

function prefixKind(summary) {
  const text = String(summary || '').trimStart().toLowerCase();
  return KINDS.find((kind) => text.startsWith(PREFIX[kind].trimEnd().toLowerCase())) || null;
}

function labelFor(kind, config) {
  return `${(config && config.labels && config.labels.kindPrefix) || 'kind-'}${kind}`;
}

function kindOf({ summary, labels } = {}, config) {
  const byPrefix = prefixKind(summary);
  if (byPrefix) return byPrefix;
  const set = new Set(Array.isArray(labels) ? labels : []);
  return KINDS.find((kind) => set.has(labelFor(kind, config))) || 'other';
}

// The summary without its kind prefix; unprefixed summaries come back trimmed.
function nameOf(summary) {
  const text = String(summary || '').trim();
  const kind = prefixKind(text);
  return kind ? text.slice(PREFIX[kind].trimEnd().length).trim() : text;
}

module.exports = { KINDS, PREFIX, kindOf, nameOf, labelFor };
