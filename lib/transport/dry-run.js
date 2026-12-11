'use strict';

const READ_POSTS = new Set(['/rest/api/3/search/jql', '/rest/api/3/search/approximate-count']);

function pathOnly(path) {
  return String(path).split('?')[0];
}

// GET is a read, plus the two search endpoints that need POST for long JQL.
function isReadRequest(method, path) {
  const m = String(method).toUpperCase();
  if (m === 'GET') return true;
  return m === 'POST' && READ_POSTS.has(pathOnly(path));
}

// Wraps a transport so writes are printed instead of sent. Reads pass through.
// Only method, path and body are printed; headers (and so credentials) never are.
// `onWrite()` runs once per write held back (the dispatcher's closing line).
function withDryRun(transport, { print, onWrite = () => {} }) {
  let created = 0;
  return {
    async request(method, path, opts = {}) {
      if (isReadRequest(method, path)) return transport.request(method, path, opts);
      onWrite();
      const m = String(method).toUpperCase();
      print(`DRY RUN ${m} ${path}`);
      if (opts.form) {
        const file = typeof opts.form.get === 'function' ? opts.form.get('file') : null;
        print(`<multipart: ${(file && file.name) || 'file'}>`);
      } else if (opts.rawJsonString !== undefined) {
        print(opts.rawJsonString);
      } else if (opts.body !== undefined) {
        print(JSON.stringify(opts.body, null, 2));
      }
      const clean = pathOnly(path);
      if (m === 'POST' && clean === '/rest/api/3/issue') {
        created += 1;
        return { id: 'dry-run', key: `DRY-RUN-${created}` };
      }
      if (m === 'POST' && /^\/rest\/api\/3\/issue\/[^/]+\/comment$/.test(clean)) return { id: 'dry-run' };
      return null;
    },
  };
}

module.exports = { withDryRun, isReadRequest };
