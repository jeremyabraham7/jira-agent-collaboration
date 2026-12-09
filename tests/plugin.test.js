'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

test('plugin.json is valid and does not declare hooks (hooks/hooks.json is auto-loaded)', () => {
  const plugin = readJson('.claude-plugin/plugin.json');
  assert.equal(plugin.name, 'jira-agent-collaboration');
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  assert.ok(plugin.description);
  assert.equal('hooks' in plugin, false, 'declaring the standard hooks path loads it twice');
  assert.ok(fs.existsSync(path.join(root, 'hooks', 'hooks.json')));
});

test('marketplace.json is valid JSON and lists this plugin from the repo root', () => {
  const market = readJson('.claude-plugin/marketplace.json');
  assert.ok(market.name);
  const entry = market.plugins.find((p) => p.name === readJson('.claude-plugin/plugin.json').name);
  assert.ok(entry, 'plugin is listed');
  assert.equal(entry.source, './');
});

test('hooks.json wires SessionStart and Stop to existing scripts via CLAUDE_PLUGIN_ROOT', () => {
  const { hooks } = readJson('hooks/hooks.json');
  for (const [event, script] of [['SessionStart', 'session-start.js'], ['Stop', 'stop.js']]) {
    const commands = hooks[event].flatMap((g) => g.hooks);
    assert.equal(commands.length, 1, event);
    assert.equal(commands[0].type, 'command');
    assert.equal(commands[0].command, `node "\${CLAUDE_PLUGIN_ROOT}/hooks/${script}"`);
    assert.ok(fs.existsSync(path.join(root, 'hooks', script)), script);
  }
  assert.equal(hooks.SessionStart[0].matcher, 'startup|resume|clear');
});

test('the plugin manifests describe the pull/merge request reminder', () => {
  const plugin = readJson('.claude-plugin/plugin.json');
  const market = readJson('.claude-plugin/marketplace.json');
  for (const description of [plugin.description, market.plugins[0].description]) {
    assert.match(description, /pull\/merge request reminder/);
    assert.doesNotMatch(description, /\bPR\b/);
  }
});
