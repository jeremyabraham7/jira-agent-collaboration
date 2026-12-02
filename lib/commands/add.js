'use strict';
// jac add <focus> --kind K --name "…": create a prefixed, labeled, dated item
// under a focus. Dates come from chooseDatesLegacy; nudges go to stderr.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { chooseDatesLegacy } = require('../dating');
const { checkAdd, checkText } = require('../nudges');
const { assertTopLevelAllowed, afterWrite } = require('../guards');
const { KINDS, PREFIX, labelFor } = require('../model/kinds');
const { buildDescriptionMd } = require('../model/meta');
const { resolvePerson } = require('../model/people');
const { initiativeForBranch, resolveFocus, isInMotion } = require('../model/initiative');
const { requireFlag, myName } = require('./lookup');
const { guarded } = require('./pr/progress');
const { addWatcherBestEffort } = require('../watchers');

const USAGE = 'usage: jac add <focus> --kind <kind> --name "…" [--due …] [--start …] [--assignee p] [--with a,b] [--notes "…"]';
const WITH_KINDS = new Set(['decide', 'work-through']);

function optionalFlag(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new JacError(`--${name} needs a value`, { hint: USAGE });
  return value.trim();
}

// `--with` people plus the caller, once each, in that order.
function withPeople(flag, ctx) {
  const people = (flag || '').split(',').map((s) => s.trim()).filter(Boolean).map((t) => resolvePerson(t, ctx.config, ctx.me));
  people.push(resolvePerson('me', ctx.config, ctx.me));
  return people.filter((p, i) => people.findIndex((q) => q.accountId === p.accountId) === i);
}

async function run(args, deps) {
  const { flags } = args;
  const token = args.positionals[0];
  if (!token) throw new JacError(USAGE);
  const kind = requireFlag(flags, 'kind', USAGE);
  if (!KINDS.includes(kind)) throw new JacError(`unknown kind "${kind}" (kinds: ${KINDS.join(', ')})`);
  const name = requireFlag(flags, 'name', USAGE);
  const notes = optionalFlag(flags, 'notes');
  const assigneeToken = optionalFlag(flags, 'assignee');
  if (kind === 'need' && !assigneeToken) throw new JacError('--assignee is required for a Need: who is being asked?', { hint: USAGE });
  if (kind === 'need' && !notes) throw new JacError('--notes is required for a Need: what exactly is being asked?', { hint: USAGE });

  const ctx = await createContext(deps, flags);
  const { config } = ctx;
  const snapshot = await ctx.snapshot();
  const target = snapshot.byKey[token.toUpperCase()];
  if (target && !Array.isArray(target.items)) {
    // An initiative Epic or an item: items go under focuses only.
    assertTopLevelAllowed(target, ctx);
    throw new JacError(`${target.key} is not a focus; items go under a focus`);
  }
  const initiative = typeof flags.initiative === 'string' ? flags.initiative : initiativeForBranch(ctx.branch, config);
  const focus = resolveFocus(snapshot, token, { initiative });

  const assignee = assigneeToken ? resolvePerson(assigneeToken, config, ctx.me) : null;
  const people = WITH_KINDS.has(kind) ? withPeople(optionalFlag(flags, 'with'), ctx) : [];
  if (!WITH_KINDS.has(kind) && flags.with !== undefined) ctx.warn('--with is only used for decide and work through items; ignored');

  const inMotion = isInMotion(focus, config);
  const dates = chooseDatesLegacy({
    kind, dueFlag: optionalFlag(flags, 'due'), startFlag: optionalFlag(flags, 'start'),
    inMotion, focusDue: focus.due, today: ctx.today, config,
  });

  // The create screen decides where dates can live; what it lacks goes in the description.
  const typeName = config.hierarchy.item;
  const screen = (await ctx.jira.createMeta(config.issueTypeIds[typeName])).map((f) => f.fieldId);
  const meta = { with: people.map((p) => p.name) };
  if (kind === 'need') meta.askedBy = { name: myName(ctx), date: ctx.today };
  const extraFields = {};
  let due = dates.due;
  if (due && !screen.includes('duedate')) {
    meta.due = due;
    due = null;
    ctx.warn('the due date field is not on the create screen for this issue type; wrote a "Due:" line in the description instead');
  }
  const startField = config.fields.startDate;
  if (dates.start) {
    if (startField && screen.includes(startField)) extraFields[startField] = dates.start;
    else meta.opens = dates.start;
  }

  const descriptionMd = buildDescriptionMd({ meta, summaryLines: notes ? [notes] : [] });
  const summary = `${PREFIX[kind]}${name}`;
  // The item exists once createIssue returns: the cache goes at once, and a
  // later failure reports what was written and how to finish (no re-run, which
  // would create a duplicate). Watcher refusals only warn (../watchers.js).
  let made = null;
  let watched = 0;
  await guarded(ctx, () => people.slice(watched).map((p) => `add ${p.name} as a watcher of ${made.key} in Jira (or @mention them in a comment)`), async (progress) => {
    made = await progress.step((m) => `created ${m.key}`, () => ctx.jira.createIssue({
      typeName, parentKey: focus.key, summary, descriptionMd,
      assigneeId: assignee && assignee.accountId, labels: [labelFor(kind, config)], due, extraFields,
    }));
    afterWrite(ctx);
    for (; watched < people.length; watched += 1) {
      const person = people[watched];
      await progress.step((added) => `${person.name} ${added ? 'watching' : 'not watching (refused)'} ${made.key}`, () => addWatcherBestEffort(ctx, made.key, person));
    }
  });

  ctx.out(`created ${made.key} ${summary} — due ${dates.due || 'none'} (${dates.reason})`);
  const nudges = [
    ...checkAdd({ kind, name, withList: people.filter((p) => p.accountId !== ctx.me.accountId), inMotion, due: dates.due, today: ctx.today, config }),
    ...(notes ? checkText({ text: notes, kind: 'description', config }) : []),
  ];
  for (const line of nudges) ctx.warn(line);
  return 0;
}

module.exports = { run };
