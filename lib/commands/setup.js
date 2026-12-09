'use strict';
// Setup commands (spec section 11): init, workflow discover, users find and
// doctor. Each lives in lib/commands/setup/; this module is the entry point
// lib/cli/main.js dispatches to.

const { init } = require('./setup/init');
const { workflow } = require('./setup/discover');
const { users } = require('./setup/users');
const { doctor } = require('./setup/doctor');

module.exports = { init, workflow, users, doctor };
