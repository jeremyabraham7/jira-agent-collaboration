'use strict';
// jac workflow discover [--write]: reads the project's statuses, a sample of
// its transitions, the resolutions, link types and the field catalog, and
// proposes the by-id config (spec section 11). Read-only unless --write, which
// merges the proposal into .jira-agent.json: a value already set by hand is
// never overwritten, and a guess among several candidates is never written.
//
// Names are read only to rank or guess for display (an "In Review" status is
// probably in-review; a resolution named "Done" is probably resolutions.done).
// Every such guess is printed as "guessed" so a person checks it; what is
// written is ids, and nothing jac does later matches on a name.

const fs = require('node:fs');
const { JacError } = require('../../errors');
const { loadConfig, normalizeConfig } = require('../../config');
const { outFor, connect, readOf, idName, sampleTransitions } = require('./common');

// The stage each action moves to, and the stages a transition for it starts
// from (null: any). A second status in the action's stage is told apart by a
// transition seen from those stages.
const ACTIONS = {
  work: {
    start: { stage: 'developing', from: ['backlog'] },
    'submit-review': { stage: 'in-review', from: ['developing'] },
    'submit-verify': { stage: 'verifying', from: ['developing', 'in-review'] },
    'request-changes': { stage: 'developing', from: ['in-review', 'verifying'] },
    close: { stage: 'done', from: null },
  },
  step: {
    start: { stage: 'developing', from: ['backlog'] },
    close: { stage: 'done', from: null },
  },
};

// Field schemas (spec section 11: found by schema, not by English name). The
// name is the usual English default, used only to rank candidates for display.
const FIELD_SCHEMAS = {
  flagged: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes', usual: 'Flagged' },
  startDate: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker', usual: 'Start date' },
  sprint: { custom: 'com.pyxis.greenhopper.jira:gh-sprint', usual: 'Sprint' },
};

// The link type split uses, found by this exact name (Jira Cloud creates it).
const SPLIT_LINK_NAME = 'Issue split';

const CATEGORY_STAGE = { new: 'backlog', indeterminate: 'developing', done: 'done' };
const categoryOf = (status) => String((status.statusCategory && status.statusCategory.key) || '').toLowerCase() || null;

// { stage, guessedFrom }: the stage from the status category; for an
// in-progress status, a display-only guess from the name for the two stages a
// category cannot tell (in-review, verifying).
function proposeStage(status) {
  const category = categoryOf(status);
  if (category === 'indeterminate') {
    if (/review/i.test(status.name)) return { stage: 'in-review', guessedFrom: status.name };
    if (/verif|test|\bqa\b|uat/i.test(status.name)) return { stage: 'verifying', guessedFrom: status.name };
  }
  return { stage: CATEGORY_STAGE[category] || null, guessedFrom: null };
}

const isSet = (v) => v !== undefined && v !== null && v !== '';
const label = (x) => `${x.name} (${x.id})`;

// Picks each action's target status id for one level. `stageOf(id)` is the
// effective stage (hand-set config first, then the proposal).
function proposeActions(level, levelStatusIds, stageOf, sample, notes) {
  const edges = sample.flatMap((s) => s.transitions.map((t) => ({ fromStage: stageOf(s.from.id), from: s.from, t })));
  const actions = {};
  for (const [action, rule] of Object.entries(ACTIONS[level])) {
    const candidates = levelStatusIds.filter((id) => stageOf(id) === rule.stage);
    const reached = [...new Set(edges
      .filter((e) => (!rule.from || rule.from.includes(e.fromStage)) && candidates.includes(String(e.t.to && e.t.to.id)))
      .map((e) => String(e.t.to.id)))];
    let chosen = null;
    if (candidates.length === 1) chosen = candidates[0];
    else if (reached.length === 1) chosen = reached[0];
    actions[action] = chosen;
    if (!chosen) {
      notes.push(candidates.length
        ? `actions.${level}.${action}: ${candidates.length} statuses are in stage ${rule.stage} and no sampled transition told them apart (${candidates.join(', ')}); set it by hand`
        : `actions.${level}.${action}: no status of the ${level} types is in stage ${rule.stage}`);
    } else if (!edges.some((e) => String(e.t.to && e.t.to.id) === chosen)) {
      notes.push(`actions.${level}.${action}: ${chosen} was not seen as a transition target on the sampled open issues`);
    }
  }
  return actions;
}

// The closing transition seen for a level, and its screen fields, as a note.
function closeNote(level, closeId, sample) {
  for (const s of sample) {
    const t = s.transitions.find((x) => closeId && String(x.to && x.to.id) === closeId);
    if (!t) continue;
    const fields = Object.entries(t.fields || {});
    if (!fields.length) return `close ${level}: "${t.name}" (${t.id}) has no screen; Jira sets any resolution itself`;
    return `close ${level}: "${t.name}" (${t.id}) screen: ${fields.map(([id, f]) => `${id}${f.required ? ' (required)' : ''}`).join(', ')}`;
  }
  return `close ${level}: no transition into ${closeId || 'a done status'} was seen on the sampled open issues`;
}

// One resolution by its usual English name, as a guess listing every choice.
function proposeResolution(key, usual, resolutions, notes) {
  const hits = resolutions.filter((r) => r.name === usual);
  const choices = resolutions.map((r) => label(r)).join(', ') || 'none';
  if (hits.length === 1) {
    notes.push(`guessed: resolutions.${key} ${label(hits[0])} (by the name "${usual}"; choices: ${choices})`);
    return String(hits[0].id);
  }
  notes.push(`resolutions.${key}: no single resolution named "${usual}"; choices: ${choices}; set it by hand`);
  return null;
}

// Ruling 15: the schema narrows; exactly one candidate is proposed; several are
// listed as guesses (usual name first) and none is proposed.
function proposeField(key, catalog, notes) {
  const { custom, usual } = FIELD_SCHEMAS[key];
  const candidates = catalog.filter((f) => f.schema && f.schema.custom === custom)
    .sort((a, b) => Number(b.name === usual) - Number(a.name === usual));
  if (candidates.length === 1) return candidates[0].id;
  if (candidates.length > 1) {
    notes.push(`guessed: fields.${key} has ${candidates.length} candidates: ${candidates.map(label).join(', ')}; set one by hand`);
  } else {
    notes.push(`fields.${key}: no field with schema ${custom}`);
  }
  return null;
}

function levelTypeIds(config) {
  const t = config.types || {};
  const work = [...(t.work || []), t.task, t.decision].filter(Boolean).map((x) => String(x.id));
  return { work: [...new Set(work)], step: t.step ? [String(t.step.id)] : [] };
}

// Merges the proposal into the raw file object. Returns { written, kept, left }.
function mergeInto(raw, proposal) {
  const written = [];
  const kept = [];
  const left = [];
  const place = (holder, key, name, value, shown = value) => {
    if (isSet(holder[key])) kept.push(name);
    else if (isSet(value)) { holder[key] = value; written.push(`${name} = ${shown}`); }
    else left.push(name);
  };
  raw.statuses = raw.statuses && typeof raw.statuses === 'object' ? raw.statuses : {};
  for (const [id, status] of Object.entries(proposal.statuses)) {
    place(raw.statuses, id, `statuses.${id}`, status, `${status.name} (${status.stage || 'no stage'})`);
  }
  raw.actions = raw.actions || {};
  for (const level of Object.keys(ACTIONS)) {
    raw.actions[level] = raw.actions[level] || {};
    for (const [action, id] of Object.entries(proposal.actions[level])) place(raw.actions[level], action, `actions.${level}.${action}`, id);
  }
  raw.resolutions = raw.resolutions || {};
  for (const [key, id] of Object.entries(proposal.resolutions)) place(raw.resolutions, key, `resolutions.${key}`, id);
  raw.links = raw.links || {};
  // An old string name, or { name } without an id, is not an id yet.
  const blocks = raw.links.blocks;
  if (blocks && typeof blocks === 'object' && isSet(blocks.id)) kept.push('links.blocks');
  else if (proposal.links.blocks) { raw.links.blocks = proposal.links.blocks; written.push(`links.blocks = ${label(proposal.links.blocks)}`); }
  else left.push('links.blocks');
  // links.split: written only when unset (absent or null); false is the
  // opt-out and is kept. None found leaves it out (split then makes no link).
  if (isSet(raw.links.split)) kept.push('links.split');
  else if (proposal.links.split) { raw.links.split = proposal.links.split; written.push(`links.split = ${label(proposal.links.split)}`); }
  else left.push('links.split');
  raw.fields = raw.fields || {};
  for (const key of Object.keys(FIELD_SCHEMAS)) place(raw.fields, key, `fields.${key}`, proposal.fields[key]);
  raw.verify = raw.verify || {};
  place(raw.verify, 'mode', 'verify.mode', proposal.verify.mode);
  return { written, kept, left };
}

async function discover(args, deps) {
  const out = outFor(deps);
  const { config, path: configPath } = loadConfig({ cwd: deps.cwd });
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const key = config.project.key;
  if (!key) throw new JacError('no project key in .jira-agent.json', { hint: 'run: jac init --project TEAM' });
  const typeIds = levelTypeIds(config);
  if (!typeIds.work.length || !typeIds.step.length) {
    throw new JacError('types.work and types.step are not set in .jira-agent.json', { hint: 'run jac init first' });
  }
  const { jira } = connect(deps, config, { freshScreens: true });

  const perType = await readOf(`the statuses of ${key}`, () => jira.projectStatuses(key));
  const resolutions = await readOf('the resolutions', () => jira.resolutions());
  const linkTypes = await readOf('the issue link types', () => jira.linkTypes());
  const catalog = await readOf('the field catalog', () => jira.fieldCatalog());
  const sample = {
    work: (await readOf(`a sample of open ${key} items and their transitions`, () => sampleTransitions(jira, key, typeIds.work))).statuses,
    step: (await readOf(`a sample of open ${key} sub-tasks and their transitions`, () => sampleTransitions(jira, key, typeIds.step))).statuses,
  };

  const notes = [];
  const statuses = {};
  const levelStatusIds = { work: new Set(), step: new Set() };
  for (const entry of perType) {
    const level = typeIds.step.includes(String(entry.id)) ? 'step' : typeIds.work.includes(String(entry.id)) ? 'work' : null;
    for (const status of entry.statuses || []) {
      const id = String(status.id);
      if (level) levelStatusIds[level].add(id);
      if (statuses[id]) continue;
      const { stage, guessedFrom } = proposeStage(status);
      statuses[id] = { name: status.name, category: categoryOf(status), stage };
      // Kept in place, printed only if the stage is still written after the
      // pruning below (a status left unmapped has no stage to check).
      if (guessedFrom) notes.push({ statusId: id, text: `guessed: statuses.${id}.stage ${stage} (from the name "${guessedFrom}"; check it)` });
    }
  }
  const handSet = raw.statuses && typeof raw.statuses === 'object' ? raw.statuses : {};
  const stageOf = (id) => (handSet[id] && isSet(handSet[id].stage) ? handSet[id].stage : (statuses[id] && statuses[id].stage) || null);

  const actions = {};
  for (const level of Object.keys(ACTIONS)) {
    actions[level] = proposeActions(level, [...levelStatusIds[level]], stageOf, sample[level], notes);
  }

  const proposedResolutions = {
    done: proposeResolution('done', 'Done', resolutions, notes),
    wontDo: proposeResolution('wontDo', "Won't Do", resolutions, notes),
  };

  const configured = config.links.blocks;
  let blocks = (configured.id && linkTypes.find((t) => String(t.id) === String(configured.id)))
    || linkTypes.find((t) => t.name === configured.name) || null;
  if (blocks && !(configured.id && String(blocks.id) === String(configured.id))) {
    notes.push(`guessed: links.blocks ${label(blocks)} (by the configured name "${configured.name}")`);
  }
  if (!blocks) notes.push(`links.blocks: no link type named "${configured.name}"; set links.blocks to { "id", "name" } by hand`);
  blocks = blocks && idName(blocks);

  // The split link type: the one named "Issue split" (Jira Cloud's own), by
  // exact name and only when there is one. jac never creates a link type.
  const splitHits = linkTypes.filter((t) => t.name === SPLIT_LINK_NAME);
  const split = splitHits.length === 1 ? idName(splitHits[0]) : null;
  if (config.links.split === false) notes.push('links.split is false: split never links (kept)');
  else if (!split) notes.push(`links.split: no link type named "${SPLIT_LINK_NAME}"; split makes no link (jac never creates a link type)`);

  const fields = {};
  for (const fieldKey of Object.keys(FIELD_SCHEMAS)) fields[fieldKey] = proposeField(fieldKey, catalog, notes);
  fields.reviewer = null;
  const users = catalog.filter((f) => f.custom && f.schema && f.schema.type === 'user');
  if (!isSet(config.fields.reviewer)) {
    notes.push(`fields.reviewer is not set; user-picker candidates: ${users.map(label).join(', ') || 'none'} (set one by hand to use verify.mode "status")`);
  }

  const verifying = Object.keys(statuses).some((id) => stageOf(id) === 'verifying');
  const verify = { mode: verifying && isSet(config.fields.reviewer) ? 'status' : 'subtask' };

  for (const level of Object.keys(ACTIONS)) notes.push(closeNote(level, actions[level].close, sample[level]));

  // Only an action target is written with a stage (controller ruling, fix round
  // 1). Any other status is written as { name, category }: read commands take
  // its stage from the category, while sync-reviews --apply, which moves only
  // from an explicitly mapped status, leaves a hold status such as "Parked"
  // alone. The stage computed above stays internal to choosing the actions.
  const targets = new Set(Object.values(actions).flatMap((m) => Object.values(m)).filter(Boolean).map(String));
  // Backlog follows the single-candidate rule over the work-level statuses
  // (an Epic-only or Sub-task-only workflow status is not where an item
  // waits): the one in category `new` is mapped (as a guess); with several,
  // none is, and a person picks.
  const fresh = Object.entries(statuses).filter(([id, st]) => levelStatusIds.work.has(id) && st.category === 'new');
  if (fresh.length === 1) {
    targets.add(fresh[0][0]);
    notes.push(`guessed: statuses.${fresh[0][0]}.stage backlog (the only work-level status in category new)`);
  } else if (fresh.length > 1) {
    notes.push(`backlog: ${fresh.length} work-level statuses are in category new (${fresh.map(([id, st]) => `${st.name} (${id})`).join(', ')}); none is mapped: add "stage": "backlog" by hand to the one sync-reviews --apply may move items out of`);
  }
  const unmapped = [];
  for (const [id, status] of Object.entries(statuses)) {
    if (targets.has(id)) continue;
    delete status.stage;
    if (!(handSet[id] && isSet(handSet[id].stage))) unmapped.push(`${status.name} (${id})`);
  }
  if (unmapped.length) {
    notes.push(`unmapped (no stage written): ${unmapped.join(', ')}; sync-reviews --apply will not move items out of them; add a stage by hand to opt in`);
  }

  const proposal = { statuses, actions, resolutions: proposedResolutions, links: { blocks, split }, fields, verify };
  out(JSON.stringify(proposal, null, 2));
  for (const note of notes) {
    if (typeof note === 'string') out(`// ${note}`);
    else if (targets.has(note.statusId)) out(`// ${note.text}`);
  }

  if (args.flags.write) {
    const { written, kept, left } = mergeInto(raw, proposal);
    normalizeConfig(raw); // what --write leaves must load
    fs.writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`);
    out(`wrote ${configPath}`);
    out(`  written: ${written.join('; ') || 'none'}`);
    out(`  kept (already set): ${kept.join('; ') || 'none'}`);
    out(`  not written (none found, or a guess among several): ${left.join('; ') || 'none'}`);
  }
  return 0;
}

async function workflow(args, deps) {
  if (args.sub !== 'discover') throw new JacError('usage: jac workflow discover [--write]');
  return discover(args, deps);
}

module.exports = { workflow, ACTIONS, CATEGORY_STAGE, levelTypeIds };
