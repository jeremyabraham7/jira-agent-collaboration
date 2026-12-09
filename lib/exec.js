'use strict';
// Wraps a child_process.execFile-style function as exec(cmd, args) -> Promise<stdout>.
// Every call is bounded: a hung CLI is killed after `timeoutMs` and rejects with
// code 'ETIMEDOUT'. maxBuffer is raised because gh/glab JSON with bodies overflows
// execFile's 1 MB default.

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

function promisedExec(execFile, cwd, { timeoutMs = DEFAULT_TIMEOUT_MS, maxBuffer = DEFAULT_MAX_BUFFER } = {}) {
  if (typeof execFile !== 'function') return null;
  return (cmd, args, opts = {}) => new Promise((resolve, reject) => {
    const done = (err, stdout) => {
      if (!err) return resolve(String(stdout || ''));
      if (err.code === 'ETIMEDOUT' || (err.killed && err.signal === 'SIGTERM')) {
        const timedOut = new Error(`${cmd} timed out after ${timeoutMs / 1000}s`);
        timedOut.code = 'ETIMEDOUT';
        timedOut.cause = err;
        return reject(timedOut);
      }
      return reject(err);
    };
    try {
      execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer, ...opts }, done);
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { promisedExec, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BUFFER };
