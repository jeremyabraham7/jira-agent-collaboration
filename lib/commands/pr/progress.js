'use strict';
// Partial-failure reporting for the multi-write PR commands. Transitions are
// pre-flighted, but a network failure can still land mid-sequence; then the
// caller is told exactly what was written and how to finish, instead of a
// bare error that hides (say) a Review item that now exists.

const { JacError } = require('../../errors');

function createProgress() {
  const written = [];
  return {
    written,
    // Runs one write; once it succeeds, `label` (or label(result)) is recorded.
    async step(label, fn) {
      const result = await fn();
      written.push(typeof label === 'function' ? label(result) : label);
      return result;
    },
  };
}

// Runs fn(progress). When it fails after at least one write, prints
// `written: …` and one `to finish: …` line per finishLines() entry, then
// throws a JacError (exit 1). A failure before any write rethrows as is.
async function guarded(ctx, finishLines, fn) {
  const progress = createProgress();
  try {
    return await fn(progress);
  } catch (err) {
    if (progress.written.length === 0) throw err;
    ctx.invalidate();
    ctx.out(`written: ${progress.written.join('; ')}`);
    for (const line of finishLines(progress)) ctx.out(`to finish: ${line}`);
    throw new JacError(`stopped partway: ${err && err.message ? err.message : String(err)}`);
  }
}

module.exports = { createProgress, guarded };
