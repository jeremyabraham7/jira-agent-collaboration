'use strict';
// A POSIX shell word for a value, for every runnable command jac prints
// (`to finish: …` hints, review-request commands, hook lines) that people and
// agents paste. A leaf module: lib/codehost and lib/commands both import it.

// Text from issues and from the checked-in config is untrusted: inside double
// quotes a backtick or `$` still runs or expands, so anything beyond plainly
// safe characters is single-quoted, each `'` written as `'\''`. `=` is not
// safe: zsh expands a leading `=word` to a command's path.
const SHELL_SAFE = /^[A-Za-z0-9_\-.\/:@+,%]+$/;
const shellQuote = (value) => {
  const text = String(value === undefined || value === null ? '' : value);
  return SHELL_SAFE.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
};

module.exports = { shellQuote };
