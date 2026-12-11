'use strict';
// jac init --project <KEY>: writes a v2 .jira-agent.json from the project's
// issue types, its Agile boards, the caller and the git origin remote (spec
// section 11). It only writes that file, never over an existing one, and
// writes it last, so a failed read leaves nothing behind. Status ids, actions,
// resolutions, the link type and field ids come from `jac workflow discover`.

const fs = require('node:fs');
const path = require('node:path');
const { JacError, RefusalError } = require('../../errors');
const { normalizeConfig, CONFIG_FILE } = require('../../config');
const { parseRemote, detectProvider } = require('../../codehost/core');
const { createCodeHost } = require('../../codehost');
const { promisedExec } = require('../../exec');
const { outFor, connect, readOf, execText, idName } = require('./common');

// First name, lowercased, ASCII letters and digits only ("Élodie Martin" ->
// "elodie"); "me" when nothing usable is left.
function aliasFor(displayName) {
  const first = String(displayName || '').trim().split(/\s+/)[0] || '';
  const ascii = first.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ascii || 'me';
}

// The types block from the project's issue types (brief: Task 22). Names pick
// the initial work types only here, as a starting proposal the person edits;
// everything jac does afterward uses the ids written.
const WORK_NAMES = ['Story', 'Task', 'Bug'];
function typesFrom(issueTypes) {
  const level0 = issueTypes.filter((t) => !t.subtask && t.hierarchyLevel === 0);
  const decision = level0.find((t) => t.name === 'Decision') || null;
  const named = WORK_NAMES.map((name) => level0.find((t) => t.name === name)).filter(Boolean);
  const work = named.length ? named : level0.filter((t) => t !== decision);
  const task = work.find((t) => t.name === 'Task') || work[0] || null;
  const focus = issueTypes.find((t) => t.hierarchyLevel === 1) || null;
  const step = issueTypes.find((t) => t.subtask) || null;
  return {
    focus: focus && idName(focus),
    work: work.map(idName),
    task: task && idName(task),
    decision: decision && idName(decision),
    step: step && idName(step),
  };
}

// codeHost.* from the origin remote, plus the lines to print about it.
function codeHostFrom(remoteUrl) {
  const remote = parseRemote(remoteUrl);
  if (!remote) {
    return {
      codeHost: { provider: null, host: null, projects: [], defaultProject: null },
      notes: ['codeHost: no origin remote found; set codeHost.provider ("github" or "gitlab"), codeHost.host and codeHost.projects in .jira-agent.json'],
    };
  }
  const provider = detectProvider(remote.host);
  const codeHost = { provider, host: remote.host, projects: [remote.project], defaultProject: remote.project };
  const notes = provider ? [] : [
    `codeHost: ${remote.host} is not github.com or gitlab.com, so jac cannot tell the provider: set codeHost.provider to "github" or "gitlab" in .jira-agent.json`,
    `codeHost: if ${remote.host} is an SSH host alias, also set codeHost.host to the real host name and allow it with JAC_CODE_HOSTS or "codeHosts" in ~/.config/jira-agent/credentials.json`,
  ];
  return { codeHost, notes };
}

// The caller's code-host login, when the provider is known and its CLI
// answers (bounded by the adapter's exec timeout); null otherwise.
async function loginOf(deps, config, remoteUrl) {
  if (!config.codeHost.provider) return { login: null, why: null };
  const host = deps.codeHost && deps.codeHost.provider === config.codeHost.provider
    ? deps.codeHost
    : createCodeHost({ config, exec: promisedExec(deps.exec, deps.cwd), remoteUrl });
  try {
    if (!(await host.available())) return { login: null, why: host.unavailableReason };
    const me = await host.whoami();
    return { login: (me && me.login) || null, why: me && me.login ? null : 'the code host did not name you' };
  } catch (err) {
    return { login: null, why: (err && err.message) || String(err) };
  }
}

async function init(args, deps) {
  const out = outFor(deps);
  const key = args.flags.project;
  if (typeof key !== 'string' || !key) throw new JacError('init needs a project key', { hint: 'run: jac init --project TEAM' });

  const root = (await execText(deps, 'git', ['rev-parse', '--show-toplevel'])) || deps.cwd;
  const file = path.join(root, CONFIG_FILE);
  if (fs.existsSync(file)) {
    throw new RefusalError(`${file} already exists; jac init never overwrites it`, {
      hint: 'edit it by hand, run jac workflow discover --write to fill in status ids, or move it away and run jac init again',
    });
  }

  const { jira, credentials } = connect(deps);
  const me = await readOf('your Jira user', () => jira.myself());
  const project = await readOf(`project ${key}`, () => jira.project(key));
  const boards = await readOf(`the boards of ${key}`, () => jira.boards(key));

  const remoteUrl = await execText(deps, 'git', ['remote', 'get-url', 'origin']);
  const { codeHost, notes } = codeHostFrom(remoteUrl);
  const alias = aliasFor(me.displayName);
  const person = { accountId: me.accountId, name: me.displayName };

  const config = {
    site: credentials ? credentials.site : null,
    project: { key: project.key, id: String(project.id) },
    types: typesFrom(project.issueTypes || []),
    initiatives: {},
    people: { [alias]: person },
    codeHost,
    dating: { mode: boards.some((b) => b.type === 'scrum') ? 'sprint' : 'dates' },
  };
  const { login, why } = await loginOf(deps, normalizeConfig(config), remoteUrl);
  if (login) person.login = login;
  normalizeConfig(config); // what init writes must load
  // 'wx' makes the no-overwrite rule atomic: a file created since the check above is refused, not replaced.
  try {
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  } catch (err) {
    if (err && err.code === 'EEXIST') throw new RefusalError(`${file} already exists; jac init never overwrites it`);
    throw err;
  }

  const t = config.types;
  const typeText = (x) => (x ? `${x.name} (${x.id})` : 'none');
  out(`wrote ${file}`);
  out(`signed in as ${me.displayName}; project ${project.key} (id ${project.id})`);
  out(`types: focus ${typeText(t.focus)}; work ${t.work.map(typeText).join(', ') || 'none'}; task ${typeText(t.task)}; decision ${typeText(t.decision)}; step ${typeText(t.step)}`);
  out(`dating.mode ${config.dating.mode} (${boards.length ? boards.map((b) => `${b.name}: ${b.type}`).join(', ') : 'no board'})`);
  out(`code host: ${codeHost.provider || 'unknown'}${codeHost.host ? ` on ${codeHost.host}` : ''}${codeHost.projects.length ? `, project ${codeHost.projects[0]}` : ''}`);
  for (const note of notes) out(note);
  if (!login && codeHost.provider) out(`people.${alias}.login: not set (${why || 'unknown'}); add your code-host login by hand`);
  if (!t.focus) out('types.focus: the project has no Epic-level (hierarchy level 1) type; jac needs one');
  out('');
  out('Next steps:');
  out('  1. jac workflow discover --write   status ids and stages, actions, resolutions, the Blocks link and field ids');
  out(`  2. add initiatives to .jira-agent.json: { "<name>": { "epics": ["${project.key}-1"], "branches": ["feat/launch-*"] } }`);
  out('     branches: the git branches that work on those Epics; they pick the initiative and limit the end-of-session reminder (none: every branch but the default)');
  out('  3. jac users find <name>           accountIds for the people block (with each person\'s "login")');
  out('  4. jac doctor                      check the config against Jira and the code host');
  out('  5. jac agents-snippet              a short block to paste into your AGENTS.md or CLAUDE.md (init never writes it)');
  return 0;
}

module.exports = { init, aliasFor, typesFrom };
