'use strict';

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// The stage a Jira status belongs to, per config.stages; null when unmapped.
function stageOf(statusName, config) {
  if (!statusName) return null;
  const stages = (config && config.stages) || {};
  return Object.keys(stages).find((stage) => (stages[stage] || []).some((s) => same(s, statusName))) || null;
}

// A transition whose name equals the configured action value, else one whose
// target status does (both case-insensitive).
function pickTransition(transitions, actionValue) {
  if (!actionValue) return null;
  const list = transitions || [];
  return list.find((t) => same(t.name, actionValue))
    || list.find((t) => t.to && same(t.to.name, actionValue))
    || null;
}

async function currentStatus(jira, key) {
  if (typeof jira.getIssue !== 'function') return 'unknown';
  try {
    const issue = await jira.getIssue(key, { fields: ['status'] });
    return (issue && issue.fields && issue.fields.status && issue.fields.status.name) || 'unknown';
  } catch (e) {
    return 'unknown';
  }
}

// Finds the transition for `action` ("start", "close", ...) at `level`
// ("item" or "focus") on `key`. Never throws for a missing transition:
// returns { transition: null, error } so callers can pre-flight several.
async function resolveAction(jira, key, level, action, config) {
  const value = config && config.actions && config.actions[level] && config.actions[level][action];
  if (!value) return { transition: null, error: `actions.${level}.${action} is not set in .jira-agent.json` };
  const transitions = await jira.getTransitions(key);
  const transition = pickTransition(transitions, value);
  if (transition) return { transition };
  const status = await currentStatus(jira, key);
  const available = transitions.map((t) => t.name).join(', ') || 'none';
  return { transition: null, error: `"${action}" is not available on ${key} from "${status}" (available: ${available})` };
}

module.exports = { stageOf, pickTransition, resolveAction };
