'use strict';
// The stale-copy guard's arithmetic: the installed jac version (package.json,
// read once) against the repository's `tool.minVersion`.
//
// A version is dotted non-negative integers ("1", "1.4", "1.4.0"). Segments
// compare as numbers (1.10.0 > 1.9.0) and a missing segment is 0 (1.0 ==
// 1.0.0). Anything else, including pre-release or build text ("1.2.0-beta",
// "v1.2.0"), is malformed: a ConfigError naming tool.minVersion, never a
// silent pass, so a team that writes "1.2.0-rc1" learns it at once instead of
// getting no guard.

const { ConfigError, JacError } = require('./errors');
const { version: INSTALLED } = require('../package.json');

const VERSION = /^\d+(\.\d+)*$/;

const isVersion = (v) => typeof v === 'string' && VERSION.test(v);

function segments(v) {
  if (!isVersion(v)) {
    throw new ConfigError(`tool.minVersion must be dotted numbers such as "1.4.0", got ${JSON.stringify(v)}`,
      { hint: 'pre-release or other text is not supported; use the release number' });
  }
  return v.split('.').map(Number);
}

// compareVersions(a, b) -> -1 | 0 | 1
function compareVersions(a, b) {
  const x = segments(a);
  const y = segments(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function toolVersion() {
  return INSTALLED;
}

// staleness(config, have = toolVersion()) -> { stale, have, want }. No
// tool.minVersion (missing or null) means no guard: want is null and stale is
// false. The installed side is checked on its own, so a bad package.json
// version is not blamed on the repository's config.
function staleness(config, have = toolVersion()) {
  const want = config && config.tool ? config.tool.minVersion : undefined;
  if (!isVersion(have)) {
    throw new JacError(`the installed jac version in package.json must be dotted numbers such as "1.4.0", got ${JSON.stringify(have)}`,
      { hint: 'reinstall the jira-agent-collaboration plugin' });
  }
  if (want === undefined || want === null) return { stale: false, have, want: null };
  return { stale: compareVersions(have, want) < 0, have, want };
}

module.exports = { compareVersions, toolVersion, staleness };
