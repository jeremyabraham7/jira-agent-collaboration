'use strict';
// Create-screen checks shared by every command that creates an issue (add, and
// link's Verify steps): run before the first write, so a field Jira would
// refuse is named and nothing is created.

const { JacError } = require('../errors');

const JIRA_FILLS = new Set(['project', 'issuetype', 'reporter']);

// Fields jac sets itself, so --field and createDefaults may not: each would
// change the kind, the parent, the dating rules or the description. The value
// is where the caller sets it instead. The start field is added per config.
const MANAGED = {
  summary: 'from the <summary> argument', parent: 'from the <focus> argument', description: 'use --notes',
  assignee: 'use --assignee', reporter: 'use --asked-by', labels: 'from the kind, --later and scope.label', duedate: 'use --due',
  fixVersions: 'use --release', project: 'from .jira-agent.json', issuetype: 'from the kind and --type',
};

// Refuses a --field or createDefaults entry for a field jac manages.
function checkUnmanaged(fieldFlags, defaults, { typeId, startField }) {
  const managed = startField ? { ...MANAGED, [startField]: 'use --start' } : MANAGED;
  const sources = [
    ...Object.keys(fieldFlags).map((id) => [`--field ${id}`, id]),
    ...Object.keys(defaults).map((id) => [`createDefaults.${typeId}.${id}`, id]),
  ];
  for (const [source, id] of sources) {
    if (Object.hasOwn(managed, id)) throw new JacError(`${source}: jac sets ${id} itself (${managed[id]})`);
  }
}

// Refuses when a field jac would send is not on the create screen, or when a
// required field has no value and no default (spec section 11). `sent` maps
// each field id jac will send to its display label. `fieldFlag` says whether
// the command takes --field (add does; link's Verify step does not).
function checkCreateScreen(meta, sent, { typeId, type, fieldFlag = true }) {
  const onScreen = new Set(meta.map((f) => f.fieldId));
  const off = Object.keys(sent).filter((id) => !onScreen.has(id)).map((id) => sent[id]);
  if (off.length) {
    throw new JacError(`${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} not on the create screen for ${type}`, {
      hint: 'add the field to the issue type\'s create screen in Jira, or leave the option off',
    });
  }
  // project and issuetype are always sent. A create screen often lists reporter
  // as required with no default, yet Jira fills it with the caller when it is
  // omitted (unverified on a live site), so it never counts as missing.
  const missing = meta.filter((f) => f.required && !f.hasDefaultValue && !Object.hasOwn(sent, f.fieldId)
    && !JIRA_FILLS.has(f.fieldId));
  if (missing.length) {
    const named = missing.map((f) => `${f.name || f.fieldId} (${f.fieldId})`).join(', ');
    throw new JacError(`cannot create a ${type}: required field${missing.length === 1 ? '' : 's'} with no value: ${named}`, {
      hint: `${fieldFlag ? 'pass --field <id>=<value>, or ' : ''}set createDefaults.${typeId}.<id> in .jira-agent.json`,
    });
  }
}

module.exports = { checkCreateScreen, checkUnmanaged, MANAGED };
