'use strict';
// jac add <focus> <work|need|decision> "<summary>": one standard issue under
// the focus Epic (spec sections 2, 3 and 8). Facts go to Jira fields and links,
// never to the description, which is exactly --notes:
//   due and start dates    -> duedate and fields.startDate (sprint-aware defaults: chooseDates)
//   who asked (--asked-by) -> reporter (needs MODIFY_REPORTER)
//   participants (--with)  -> watchers, plus one ask comment for needs and decisions
//   --release              -> fixVersions (an existing version)
//   --blocks-start         -> the decision Blocks the Epic
//   --later                -> labels.later (unassigned, undated)
// Every refusal (create screen, required fields, permission, release) happens
// before the first write. Steps are not created here: a Verify step comes from
// `link --for verify`, and jac never creates plain steps (spec section 2).

const { createContext } = require('../cli/context');
const { USAGE: HELP_USAGE } = require('../cli/help');
const { JacError } = require('../errors');
const { chooseDates } = require('../dating');
const { checkAdd, checkText } = require('../nudges');
const { afterWrite } = require('../guards');
const { createSpec, KIND_LABEL } = require('../model/types');
const { resolveFocus, initiativeForBranch } = require('../model/find');
const { resolvePerson } = require('../model/people');
const { addWatcherBestEffort } = require('../watchers');

const USAGE = `usage: ${HELP_USAGE.add}`;
const KINDS = ['work', 'need', 'decision'];
// Kinds whose --with people are mentioned in the one ask comment (spec section 3;
// pre-flight ruling 14). A work item gets watchers only.
const ASK_KINDS = new Set(['need', 'decision']);
const FIELD_NAMES = {
  summary: 'Summary', description: 'Description', parent: 'Parent', assignee: 'Assignee', reporter: 'Reporter',
  labels: 'Labels', duedate: 'Due date', fixVersions: 'Fix versions',
};

const JIRA_FILLS = new Set(['project', 'issuetype', 'reporter']);

// Fields jac sets itself, so --field and createDefaults may not: each would
// change the kind, the parent, the dating rules or the description. The value
// is where the caller sets it instead. The start field is added per config.
const MANAGED = {
  summary: 'from the <summary> argument', parent: 'from the <focus> argument', description: 'use --notes',
  assignee: 'use --assignee', reporter: 'use --asked-by', labels: 'from the kind and --later', duedate: 'use --due',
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

function textFlag(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new JacError(`--${name} needs a value`, { hint: USAGE });
  return value.trim();
}

// `--field <id>=<value>` (repeatable). A value that parses as JSON is sent as
// JSON (`{"id":"7"}`, `3`); anything else is sent as the string.
function parseFieldFlags(values) {
  const fields = {};
  for (const raw of values || []) {
    const eq = typeof raw === 'string' ? raw.indexOf('=') : -1;
    if (eq <= 0) throw new JacError(`--field needs <id>=<value> (got ${JSON.stringify(raw === true ? '' : raw)})`, { hint: USAGE });
    const text = raw.slice(eq + 1);
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
    fields[raw.slice(0, eq).trim()] = value;
  }
  return fields;
}

// A line of the notes that starts with `word`, after any heading, bold or quote marks.
const hasLine = (notes, word) => String(notes || '').split('\n').some((line) => line.replace(/^[\s#*_>]+/, '').startsWith(word));

function typeName(config, typeId) {
  const t = config.types || {};
  const hit = [...(t.work || []), t.task, t.decision, t.step, t.focus]
    .find((x) => x && String(typeof x === 'object' ? x.id : x) === String(typeId));
  return (hit && hit.name) || `type ${typeId}`;
}

// The --with people, once each, in the order given.
function withPeople(flag, ctx) {
  const people = (flag || '').split(',').map((s) => s.trim()).filter(Boolean).map((t) => resolvePerson(t, ctx.config, ctx.me));
  return people.filter((p, i) => people.findIndex((q) => q.accountId === p.accountId) === i);
}

// Refuses when a field jac would send is not on the create screen, or when a
// required field has no value and no default (spec section 11). `sent` maps
// each field id jac will send to its display label.
function checkCreateScreen(meta, sent, { typeId, type }) {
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
      hint: `pass --field <id>=<value>, or set createDefaults.${typeId}.<id> in .jira-agent.json`,
    });
  }
}

async function findRelease(ctx, name) {
  const versions = await ctx.jira.versions(ctx.config.project.key);
  const hit = versions.find((v) => v.name === name) || versions.find((v) => String(v.name).toLowerCase() === name.toLowerCase());
  if (hit) return hit;
  const open = versions.filter((v) => !v.released).map((v) => v.name);
  throw new JacError(`no release "${name}" in ${ctx.config.project.key} (unreleased: ${open.join(', ') || 'none'})`, {
    hint: 'create the version in Jira first; jac only sets existing ones',
  });
}

// Runs the writes that follow the create. When one fails, prints what was
// written and one `to finish:` line per step not done, then stops (exit 1):
// re-running add would create a duplicate.
async function finishSteps(ctx, written, steps) {
  for (let i = 0; i < steps.length; i += 1) {
    try {
      written.push(await steps[i].run());
    } catch (err) {
      ctx.out(`written: ${written.join('; ')}`);
      for (const step of steps.slice(i)) ctx.out(`to finish: ${step.todo}`);
      throw new JacError(`stopped partway: ${err && err.message ? err.message : String(err)}`);
    }
  }
}

async function run(args, deps) {
  const { flags } = args;
  const [token, kind, rawSummary, ...extra] = args.positionals;
  if (!token || !kind || rawSummary === undefined || extra.length) throw new JacError(USAGE);
  if (!KINDS.includes(kind)) throw new JacError(`unknown kind "${kind}" (add creates work, need or decision)`, { hint: USAGE });
  const summary = String(rawSummary).trim();
  if (!summary) throw new JacError('the summary is empty', { hint: USAGE });

  const notes = textFlag(flags, 'notes');
  const assigneeToken = textFlag(flags, 'assignee');
  const askedByToken = textFlag(flags, 'asked-by');
  const dueFlag = textFlag(flags, 'due');
  const startFlag = textFlag(flags, 'start');
  const releaseName = textFlag(flags, 'release');
  const workType = textFlag(flags, 'type');
  const later = Boolean(flags.later);
  const blocksStart = Boolean(flags['blocks-start']);
  const fieldFlags = parseFieldFlags(flags.field);

  if (workType !== undefined && kind !== 'work') throw new JacError(`--type is for work items only; a ${kind}'s type comes from types in .jira-agent.json`);
  if (kind === 'need' && !assigneeToken) throw new JacError('--assignee is required for a need: who is being asked?', { hint: USAGE });
  if (later) {
    if (kind !== 'work') throw new JacError('--later is for work items only: needs and decisions are always dated');
    if (assigneeToken) throw new JacError('--later cannot be combined with --assignee: a later item is unassigned');
    if (dueFlag) throw new JacError('--later cannot be combined with --due: a later item is undated');
  }
  if (blocksStart) {
    if (kind !== 'decision') throw new JacError('--blocks-start is for decisions only');
    const lacking = ['Options', 'Recommendation'].filter((word) => !hasLine(notes, word));
    if (lacking.length) {
      throw new JacError(`--blocks-start needs a brief in --notes with ${lacking.map((w) => `a line starting "${w}"`).join(' and ')}`, {
        hint: '--notes "Options\\n- A: …\\n- B: …\\nRecommendation: B, because …"',
      });
    }
  }

  const ctx = await createContext(deps, flags);
  const { config } = ctx;
  const blocks = config.links && config.links.blocks;
  if (blocksStart && !(blocks && blocks.id)) throw new JacError('links.blocks.id is not set in .jira-agent.json (the Blocks link type id)');
  const spec = createSpec(kind, { type: workType }, config);
  const type = typeName(config, spec.typeId);

  const board = await ctx.board();
  const initiative = typeof flags.initiative === 'string' ? flags.initiative : initiativeForBranch(ctx.branch, config);
  const focus = resolveFocus(board, token, { initiative });

  const me = resolvePerson('me', config, ctx.me);
  const assignee = assigneeToken ? resolvePerson(assigneeToken, config, ctx.me) : null;
  const askedBy = askedByToken ? resolvePerson(askedByToken, config, ctx.me) : null;
  // The caller is the reporter by default; the field is sent only for someone else.
  const reporter = askedBy && askedBy.accountId !== ctx.me.accountId ? askedBy : null;
  const watchers = withPeople(textFlag(flags, 'with'), ctx);

  const dates = chooseDates({ kind, dueFlag, startFlag, focusDue: focus.due, today: ctx.today, config });
  const due = later ? null : dates.due;
  const startField = config.fields && config.fields.startDate;
  if (startFlag && !startField) {
    throw new JacError('--start needs a start date field, and fields.startDate is not set in .jira-agent.json', { hint: 'jac workflow discover finds it' });
  }

  const meta = await ctx.jira.createMeta(spec.typeId);
  // A decision's default start (a few working days before its due date) is a
  // convenience: with no start field on the screen it is left off (with one
  // warning when fields.startDate is configured but off this type's screen;
  // silently when it is unconfigured). A start the caller asked for is refused
  // instead (checkCreateScreen).
  const startOnScreen = Boolean(startField) && meta.some((f) => f.fieldId === startField);
  const start = dates.start && (startFlag || startOnScreen) ? dates.start : null;
  const startDropped = Boolean(dates.start && !start && startField);

  const labels = [...spec.labels, ...(later ? [config.labels.later] : [])];
  const defaults = (config.createDefaults || {})[spec.typeId] || {};
  checkUnmanaged(fieldFlags, defaults, { typeId: spec.typeId, startField });
  const extraFields = { ...defaults, ...fieldFlags };
  const label = (id) => `${FIELD_NAMES[id]} (${id})`;
  const sent = { summary: label('summary'), parent: label('parent') };
  if (notes) sent.description = label('description');
  if (assignee) sent.assignee = label('assignee');
  if (reporter) sent.reporter = label('reporter');
  if (labels.length) sent.labels = label('labels');
  if (due) sent.duedate = label('duedate');
  if (start) sent[startField] = `Start date (${startField})`;
  if (releaseName) sent.fixVersions = label('fixVersions');
  for (const id of Object.keys(extraFields)) sent[id] = id;
  checkCreateScreen(meta, sent, { typeId: spec.typeId, type });

  if (reporter) {
    const perms = await ctx.jira.myPermissions(config.project.key, ['MODIFY_REPORTER']);
    if (!perms.MODIFY_REPORTER) {
      throw new JacError(`--asked-by needs the Modify Reporter permission (MODIFY_REPORTER) in ${config.project.key}, which you do not have; nothing was created`, {
        hint: `leave --asked-by off (you are the reporter) and name ${reporter.name} in --notes, or ask a project admin for the permission`,
      });
    }
  }
  const release = releaseName ? await findRelease(ctx, releaseName) : null;

  // Writes: the create, then watchers, the Blocks link and the ask comment.
  const made = await ctx.jira.createIssue({
    typeId: spec.typeId, parentKey: focus.key, summary, descriptionMd: notes,
    assigneeId: assignee && assignee.accountId, reporterId: reporter && reporter.accountId,
    labels, due, start, fixVersionIds: release ? [release.id] : [], extraFields,
  });
  afterWrite(ctx);
  const { key } = made;

  const watching = [];
  const steps = watchers.map((person) => ({
    todo: `add ${person.name} as a watcher of ${key} in Jira`,
    run: async () => {
      const added = await addWatcherBestEffort(ctx, key, person);
      if (added) watching.push(person.name);
      return `${person.name} ${added ? 'watching' : 'not watching (refused)'} ${key}`;
    },
  }));
  if (blocksStart) {
    steps.push({
      todo: `link ${key} "${blocks.name || 'Blocks'}" ${focus.key} in Jira`,
      run: async () => {
        // A dry run made no issue to read the new link back from.
        await ctx.jira.linkIssues(blocks, key, focus.key, { verify: !ctx.dryRun });
        return `${key} blocks ${focus.key}`;
      },
    });
  }
  const mentions = watchers.filter((p) => p.accountId !== me.accountId && p.alias).map((p) => `@${p.alias}`);
  if (ASK_KINDS.has(kind) && mentions.length) {
    const ask = `${mentions.join(' ')}: ${summary}`;
    steps.push({
      todo: `jac comment ${key} --text "${ask}"`,
      run: async () => {
        await ctx.jira.addComment(key, ask);
        return `ask comment on ${key}`;
      },
    });
  }
  await finishSteps(ctx, [`created ${key}`], steps);

  const lines = [`${key} ${KIND_LABEL[kind]}: ${summary}`];
  if (due) lines.push(`  due: ${due} (${dates.reason})`);
  if (start) lines.push(`  start: ${start}`);
  if (reporter) lines.push(`  asked by: ${reporter.name}`);
  if (release) lines.push(`  release: ${release.name}`);
  if (watching.length) lines.push(`  watchers: ${watching.join(', ')}`);
  if (blocksStart) lines.push(`  blocks: ${focus.key} (its start)`);
  if (later) lines.push('  later');
  for (const line of lines) ctx.out(line);
  if (startDropped) ctx.warn(`left the default start date off: Start date (${startField}) is not on the create screen for ${type}`);

  const nudges = [
    // A far-out date is nudged only when the caller chose it; a default never is.
    ...checkAdd({
      kind, summary, withList: watchers.filter((p) => p.accountId !== me.accountId),
      inMotion: focus.statusCategory === 'indeterminate', due: dueFlag ? due : null, today: ctx.today, config,
    }),
    ...(notes ? checkText({ text: notes, kind: 'description', config }) : []),
  ];
  for (const line of nudges) ctx.warn(line);
  return 0;
}

module.exports = { run };
