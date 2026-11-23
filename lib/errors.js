'use strict';

// Base class for errors the CLI reports as "error: <message>" (exit 1).
class JacError extends Error {
  constructor(message, { hint = null } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.hint = hint;
  }
}

class ConfigError extends JacError {}

// A non-2xx answer from Jira. `errors` is the parsed error list, `reason` the
// RateLimit-Reason header value when Jira sent one.
class JiraError extends JacError {
  constructor(status, message, { errors = [], reason = null, hint = null } = {}) {
    super(message, { hint });
    this.status = status;
    this.errors = errors;
    this.reason = reason;
  }
}

// A rule the tool enforces; `override` names the flag (without dashes) that bypasses it.
class RefusalError extends JacError {
  constructor(message, { override = null, hint = null } = {}) {
    super(message, { hint });
    this.override = override;
  }
}

module.exports = { JacError, ConfigError, JiraError, RefusalError };
