'use strict';
// Behavior every CodeHost (fake, GitHub adapter, GitLab adapter) must share.
//
// runConformance(name, makeHost) registers node:test tests named "<name>: ...".
// makeHost({ changeRequests }) must return a CodeHost serving those normalized
// change requests. Assumptions an adapter's test harness must meet:
// - the host is built with projectKey 'TEAM' (keys are checked with keysOf);
// - the project is 'example/app' on GitHub and 'group/sub/app' on GitLab.
// The suite first builds a host with no change requests to learn its provider
// and host, then builds the fixtures for that provider and a second host.

const test = require('node:test');
const assert = require('node:assert/strict');
const { emptyChangeRequest, keysOf, NOUNS } = require('../../lib/codehost/core');
const { JacError } = require('../../lib/errors');

const PROJECTS = { github: 'example/app', gitlab: 'group/sub/app' };
const STATES = ['open', 'merged', 'closed'];

function fixtures(probe, project) {
  const make = (id, overrides) => {
    const cr = {
      ...emptyChangeRequest(),
      provider: probe.provider,
      host: probe.host,
      project,
      id,
      url: probe.urlFor(project, id),
      author: { login: 'sam-o' },
      targetBranch: 'main',
      createdAt: '2026-11-01T09:00:00.000Z',
      ...overrides,
    };
    cr.keys = keysOf(cr, 'TEAM');
    return cr;
  };
  return [
    make(11, { title: 'TEAM-11 build the form', sourceBranch: 'feat/team-11-form', state: 'open', updatedAt: '2026-11-20T10:00:00.000Z' }),
    make(12, { title: 'TEAM-12 retry the webhook', sourceBranch: 'feat/team-12-retry', state: 'open', draft: true, updatedAt: '2026-11-22T10:00:00.000Z' }),
    make(13, { title: 'TEAM-12 first attempt', sourceBranch: 'feat/team-12-retry', state: 'merged', updatedAt: '2026-11-23T08:00:00.000Z', mergedAt: '2026-11-23T08:00:00.000Z', closedAt: '2026-11-23T08:00:00.000Z' }),
    make(14, { title: 'TEAM-14 drop the old form', sourceBranch: 'feat/team-14', state: 'closed', updatedAt: '2026-11-21T00:00:00.000Z', closedAt: '2026-11-21T00:00:00.000Z' }),
    make(15, { title: 'TEAM-15 an old change', sourceBranch: 'feat/team-15', state: 'merged', updatedAt: '2026-11-10T10:00:00.000Z', mergedAt: '2026-11-10T10:00:00.000Z', closedAt: '2026-11-10T10:00:00.000Z' }),
  ];
}

function setup(makeHost) {
  const probe = makeHost({ changeRequests: [] });
  const project = PROJECTS[probe.provider];
  assert.ok(project, `unknown provider ${probe.provider}`);
  const host = makeHost({ changeRequests: fixtures(probe, project) });
  return { host, project };
}

const ids = (list) => list.map((cr) => cr.id).sort((a, b) => a - b);

function runConformance(name, makeHost) {
  test(`${name}: parseRef round-trips urlFor and shortRef`, () => {
    const { host, project } = setup(makeHost);
    const expected = { host: host.host, project, id: 12, url: host.urlFor(project, 12) };
    assert.deepEqual(host.parseRef(host.urlFor(project, 12)), expected);
    assert.deepEqual(host.parseRef(host.shortRef(project, 12)), expected);
    assert.deepEqual(host.parseRef(`  ${host.shortRef(project, 12)}\n`), expected);
  });

  test(`${name}: parseRef accepts a bare id, #12 and !12 with a defaultProject, and returns null for prose`, () => {
    const { host, project } = setup(makeHost);
    const expected = { host: host.host, project, id: 12, url: host.urlFor(project, 12) };
    for (const text of ['12', '#12', '!12']) {
      assert.deepEqual(host.parseRef(text, { defaultProject: project }), expected, text);
    }
    assert.equal(host.parseRef('12'), null, 'a bare id needs a defaultProject');
    assert.equal(host.parseRef('#12'), null, '#12 needs a defaultProject');
    for (const prose of ['see TEAM-12 for details', 'fix #12 now', 'TEAM-12', '12a', '', null, undefined]) {
      assert.equal(host.parseRef(prose, { defaultProject: project }), null, String(prose));
    }
  });

  test(`${name}: every ChangeRequest has every key of emptyChangeRequest() and state in open|merged|closed`, async () => {
    const { host, project } = setup(makeHost);
    const all = [
      ...await host.listOpen(project),
      ...await host.listUpdatedSince(project, '2026-11-01T00:00:00.000Z'),
      ...await host.forBranch(project, 'feat/team-12-retry'),
      await host.get(project, 13),
      await host.get(project, 11, { detail: true }),
    ];
    assert.ok(all.length >= 10, `expected change requests from every read, got ${all.length}`);
    const required = Object.keys(emptyChangeRequest());
    for (const cr of all) {
      for (const key of required) assert.ok(key in cr, `${key} missing on ${cr.id}`);
      assert.ok(STATES.includes(cr.state), `state ${cr.state} on ${cr.id}`);
      assert.equal(cr.provider, host.provider);
      assert.equal(cr.host, host.host);
      assert.equal(cr.project, project);
      assert.equal(cr.url, host.urlFor(project, cr.id));
      assert.deepEqual(cr.keys, keysOf(cr, 'TEAM'));
    }
    for (const cr of all) assert.equal(typeof cr.reviewerStatesRead, 'boolean', `reviewerStatesRead on ${cr.id}`);
    // A detail read that succeeds has read the reviewers' states.
    assert.equal((await host.get(project, 11, { detail: true })).reviewerStatesRead, true);
    assert.deepEqual(ids(await host.listOpen(project)), [11, 12]);
    const got = await host.get(project, 13);
    assert.equal(got.state, 'merged');
    assert.equal(got.title, 'TEAM-12 first attempt');
    assert.deepEqual(got.keys, ['TEAM-12']);
  });

  test(`${name}: forBranch returns only open change requests for that source branch`, async () => {
    const { host, project } = setup(makeHost);
    const found = await host.forBranch(project, 'feat/team-12-retry');
    assert.deepEqual(ids(found), [12]);
    assert.equal(found[0].state, 'open');
    assert.equal(found[0].draft, true);
    assert.deepEqual(await host.forBranch(project, 'feat/team-14'), [], 'a closed one is not returned');
    assert.deepEqual(await host.forBranch(project, 'feat/nothing-here'), []);
  });

  test(`${name}: listUpdatedSince includes merged and closed ones updated on or after the date`, async () => {
    const { host, project } = setup(makeHost);
    const found = await host.listUpdatedSince(project, '2026-11-21T00:00:00.000Z');
    assert.deepEqual(ids(found), [12, 13, 14]);
    assert.deepEqual(found.map((cr) => cr.state).sort(), ['closed', 'merged', 'open']);
    assert.deepEqual(await host.listUpdatedSince(project, '2026-11-24T00:00:00.000Z'), []);
  });

  test(`${name}: get rejects an unknown id with a JacError`, async () => {
    const { host, project } = setup(makeHost);
    await assert.rejects(host.get(project, 99), (err) => err instanceof JacError);
  });

  test(`${name}: label and noun match the provider`, () => {
    const { host, project } = setup(makeHost);
    assert.ok(['github', 'gitlab'].includes(host.provider));
    assert.deepEqual(host.noun, NOUNS[host.provider]);
    const sigil = host.provider === 'github' ? '#' : '!';
    assert.equal(host.label(12), `${host.noun.short} ${sigil}12`);
    assert.equal(host.shortRef(project, 12), `${project}${sigil}12`);
  });

  test(`${name}: nameOf gives noun and number in the default project, noun and short ref elsewhere`, () => {
    const { host, project } = setup(makeHost);
    const { short } = NOUNS[host.provider];
    const sigil = host.provider === 'gitlab' ? '!' : '#';
    assert.equal(host.nameOf(project, 41, project), `${short} ${sigil}41`);
    // Case-variant default project: still the default.
    assert.equal(host.nameOf(project.toUpperCase(), 41, project), `${short} ${sigil}41`);
    assert.equal(host.nameOf(project, 41, project.toUpperCase()), `${short} ${sigil}41`);
    // Another project (a nested GitLab group too) keeps the case it was given.
    assert.equal(host.nameOf('Other/Lib', 41, project), `${short} Other/Lib${sigil}41`);
    assert.equal(host.nameOf('group/sub/other', 12, project), `${short} group/sub/other${sigil}12`);
    // No default known: the short ref, which is never ambiguous.
    assert.equal(host.nameOf(project, 41, null), `${short} ${project}${sigil}41`);
  });
}

module.exports = { runConformance };
