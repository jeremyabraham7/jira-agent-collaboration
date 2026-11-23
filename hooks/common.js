'use strict';
// Shared plumbing for the Claude Code hook scripts. A hook must never throw,
// never exit non-zero and never print anything but its one line, so everything
// here swallows errors and the callers return null for "say nothing".

const TIMEOUT_MS = 4000;

// Writable streams that discard output: the commands run in-process and their
// own printing must not reach the hook's stdout or stderr.
const sink = { write: () => true };

// Resolve to null if `work` does not settle in time or rejects.
function boundedBy(work, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(work).then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}

// The real-process deps, the same shape as main() in lib/cli/main.js, with
// output discarded.
function processDeps() {
  return {
    env: process.env,
    cwd: process.cwd(),
    stdout: sink,
    stderr: sink,
    fetch: globalThis.fetch,
    exec: require('node:child_process').execFile,
  };
}

// What a hook prints for its line. SessionStart stdout is added to the
// session's context as is. Stop stdout on exit 0 is not shown to the model or
// the user, so a Stop hook prints {"systemMessage": line} (`json`), which
// Claude Code shows to the user.
function hookOutput(line, { json = false } = {}) {
  if (!line) return '';
  return `${json ? JSON.stringify({ systemMessage: line }) : line}\n`;
}

// Run a hook as a script: print its line (if any), then exit 0 regardless.
async function runAsScript(hook, options = {}) {
  let line = null;
  try {
    line = await hook(processDeps());
  } catch { /* a hook never fails the session */ }
  process.stdout.write(hookOutput(line, options));
  process.exit(0);
}

module.exports = { TIMEOUT_MS, sink, boundedBy, runAsScript, hookOutput };
