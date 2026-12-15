'use strict';
// Stages and actions in the Jira-native model (spec section 4). Statuses are
// matched by id only: `statuses.<id>.stage` maps a status to a stage, and a
// status the config does not map takes the stage of its category. Actions name
// the target status id; the transition is the available one going there.

const { JacError, JiraError } = require('../errors');

const CATEGORY_STAGE = { new: 'backlog', indeterminate: 'developing', done: 'done' };

const categoryKey = (c) => (c && typeof c === 'object' ? c.key : c) || null;

// Never throws: an unmapped status (or an unknown category) still gets a stage.
function stageOf({ statusId, statusCategory } = {}, config) {
  const statuses = (config && config.statuses) || {};
  const mapped = statusId === undefined || statusId === null ? null : statuses[String(statusId)];
  if (mapped && mapped.stage) return mapped.stage;
  return CATEGORY_STAGE[categoryKey(statusCategory)] || 'backlog';
}

function pickTransition(transitions, targetStatusId) {
  if (targetStatusId === undefined || targetStatusId === null || targetStatusId === '') return null;
  const target = String(targetStatusId);
  // A transition Jira marks unavailable (a failed condition) is never chosen;
  // one without isAvailable counts as available.
  return (transitions || []).find((t) => t && t.isAvailable !== false && t.to && String(t.to.id) === target) || null;
}

const describe = (t) => `${t.name} -> ${(t.to && t.to.name) || '?'}`;
// The status a transition goes to, by name (its own name when Jira gives none).
const targetName = (transition) => (transition.to && transition.to.name) || transition.name;

// The transition for `action` at `level` ('work' or 'step') on `key`, with the
// screen fields to send. Never throws for a missing or unusable transition:
// returns { transition: null, fields: {}, error } so callers can resolve
// several before the first write.
async function resolveAction(jira, key, level, action, config, { wontDo = false } = {}) {
  const fail = (error) => ({ transition: null, fields: {}, error });
  const target = config && config.actions && config.actions[level] && config.actions[level][action];
  if (!target) return fail(`actions.${level}.${action} is not set in .jira-agent.json`);
  const transitions = await jira.getTransitions(key, { withFields: true });
  const transition = pickTransition(transitions, target);
  if (!transition) {
    const available = transitions.map(describe).join(', ') || 'none';
    // `unavailable`: the action is set but the workflow offers no way to its
    // status from where the issue is (done and decide may go round: close-path.js).
    return { ...fail(`"${action}" is not available on ${key} (available: ${available})`), unavailable: true, available };
  }
  const screen = transition.fields || {};
  if (action !== 'close' || !screen.resolution) return { transition, fields: {}, error: null };
  const which = wontDo ? 'wontDo' : 'done';
  const id = config.resolutions && config.resolutions[which];
  if (id) return { transition, fields: { resolution: { id: String(id) } }, error: null };
  if (!screen.resolution.required) return { transition, fields: {}, error: null };
  return fail(`"${transition.name}" on ${key} needs a resolution; set resolutions.${which} in .jira-agent.json`);
}

// Jira answered a transition with a client error (validator, condition,
// required screen field): one plain message naming the transition and the
// issue. Anything else (network, auth, rate limit) is returned unchanged.
function explainRefusal(err, { key, transition }, { written = false } = {}) {
  if (!(err instanceof JiraError) || err.status < 400 || err.status >= 500 || [401, 429].includes(err.status)) return err;
  const messages = String(err.message || '').trim().replace(/[.!]?$/, (end) => end || '.');
  const missingResolution = (err.errors || []).some((e) => e && e.field === 'resolution');
  const hint = missingResolution ? 'the screen requires a resolution; check resolutions.done (and resolutions.wontDo) in .jira-agent.json' : null;
  const name = (transition && transition.name) || 'the transition';
  // After earlier writes (`written`), the caller prints what was written.
  return new JacError(`Jira refused "${name}" on ${key}: ${messages}${written ? '' : ' Nothing else was written.'}`, { hint });
}

module.exports = { stageOf, pickTransition, resolveAction, explainRefusal, targetName };
