'use strict';
const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JacError, ConfigError } = require('./errors');

const ENV_VARS = { site: 'JIRA_SITE', email: 'JIRA_EMAIL', token: 'JIRA_API_TOKEN' };
const FIELDS = ['site', 'email', 'token'];
const withBaseUrl = (creds, baseUrl) => (baseUrl ? { ...creds, baseUrl } : creds);
const HINT = 'set JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN, or write {"site","email","token"} to ~/.config/jira-agent/credentials.json (chmod 600)';

// loadCredentials({ env, home, fs }) -> { site, email, token, baseUrl?, source, warnings }
// baseUrl (JIRA_BASE_URL or the file's "baseUrl") is optional.
// Env wins when all three variables are set; otherwise the credentials file.
// Error messages name missing fields only; they never echo a value.
function loadCredentials({ env = process.env, home = os.homedir(), fs = nodeFs } = {}) {
  const fromEnv = {};
  for (const f of FIELDS) fromEnv[f] = env[ENV_VARS[f]];
  if (FIELDS.every((f) => fromEnv[f])) {
    return withBaseUrl({ ...fromEnv, source: 'env', warnings: [] }, env.JIRA_BASE_URL);
  }

  const file = path.join(home, '.config', 'jira-agent', 'credentials.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    const partial = FIELDS.filter((f) => fromEnv[f]);
    if (partial.length) {
      const missing = FIELDS.filter((f) => !fromEnv[f]).map((f) => ENV_VARS[f]).join(', ');
      throw new JacError(`incomplete Jira credentials in the environment: missing ${missing}`, { hint: HINT });
    }
    throw new JacError('no Jira credentials found', { hint: HINT });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Deliberately omit the parser message: it can quote file content.
    throw new JacError(`credentials file ${file} is not valid JSON`, { hint: HINT });
  }
  const missing = FIELDS.filter((f) => !parsed || typeof parsed[f] !== 'string' || !parsed[f]);
  if (missing.length) throw new JacError(`credentials file ${file} is missing: ${missing.join(', ')}`, { hint: HINT });

  const warnings = [];
  try {
    if (fs.statSync(file).mode & 0o077) {
      warnings.push(`credentials file ${file} is readable by other users; run: chmod 600 ${file}`);
    }
  } catch { /* mode unknown: skip the warning */ }
  return withBaseUrl({ site: parsed.site, email: parsed.email, token: parsed.token, source: 'file', warnings },
    typeof parsed.baseUrl === 'string' ? parsed.baseUrl : undefined);
}

const hostOf = (site) => String(site || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

// The repo config names the site its project lives on; credentials name the
// site jac would talk to. When both are set and differ, refuse: a shared
// project key (WEB, say) would otherwise read and write another company's Jira.
function assertSameSite(configSite, credentials) {
  if (!configSite || !credentials || !credentials.site) return;
  const want = hostOf(configSite);
  const have = hostOf(credentials.site);
  if (want === have) return;
  throw new ConfigError(`.jira-agent.json is for ${want} but your Jira credentials (${credentials.source}) are for ${have}`, {
    hint: `use credentials for ${want} (JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN), or correct "site" in .jira-agent.json`,
  });
}

module.exports = { loadCredentials, assertSameSite, hostOf };
