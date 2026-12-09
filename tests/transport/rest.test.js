'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRestTransport } = require('../../lib/transport/rest');
const { JiraError } = require('../../lib/errors');

const TOKEN = 'sekret-token-123';

function harness(responses) {
  const calls = [];
  const sleeps = [];
  const queue = [...responses];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const transport = createRestTransport({
    site: 'x.atlassian.net', email: 'me@x.io', token: TOKEN, fetch, sleep: async (ms) => { sleeps.push(ms); },
  });
  return { transport, calls, sleeps };
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('sends basic auth and JSON', async () => {
  const { transport, calls } = harness([json(200, { ok: 1 })]);
  const out = await transport.request('POST', '/rest/api/3/x', { query: { a: 1 }, body: { k: 'v' } });
  assert.deepEqual(out, { ok: 1 });
  assert.equal(calls[0].url, 'https://x.atlassian.net/rest/api/3/x?a=1');
  assert.equal(calls[0].init.headers.Authorization, 'Basic ' + Buffer.from(`me@x.io:${TOKEN}`).toString('base64'));
  assert.equal(calls[0].init.headers.Accept, 'application/json');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.body, '{"k":"v"}');
});

test('accepts a site with a scheme', async () => {
  const calls = [];
  const t = createRestTransport({
    site: 'https://x.atlassian.net/', email: 'a', token: 'b', sleep: async () => {},
    fetch: async (u) => { calls.push(u); return json(200, {}); },
  });
  await t.request('GET', '/p');
  assert.equal(calls[0], 'https://x.atlassian.net/p');
});

test('retries 429 honoring Retry-After then succeeds', async () => {
  const { transport, calls, sleeps } = harness([json(429, {}, { 'retry-after': '3' }), json(200, { ok: true })]);
  assert.deepEqual(await transport.request('GET', '/p'), { ok: true });
  assert.deepEqual(sleeps, [3000]);
  assert.equal(calls.length, 2);
});

test('defaults to 2s and caps Retry-After at 30s', async () => {
  const { transport, sleeps } = harness([json(503, {}), json(429, {}, { 'retry-after': '999' }), json(200, {})]);
  await transport.request('GET', '/p');
  assert.deepEqual(sleeps, [2000, 30000]);
});

test('gives up after 4 attempts with RateLimit-Reason', async () => {
  const r = () => json(429, {}, { 'retry-after': '1', 'ratelimit-reason': 'jira-burst-based' });
  const { transport, calls } = harness([r(), r(), r(), r(), r()]);
  await assert.rejects(transport.request('GET', '/p'), (err) => {
    assert.ok(err instanceof JiraError);
    assert.equal(err.status, 429);
    assert.equal(err.reason, 'jira-burst-based');
    assert.equal(err.message, 'rate limited by Jira after 4 attempts (RateLimit-Reason: jira-burst-based)');
    return true;
  });
  assert.equal(calls.length, 4);
});

test('503 exhaustion keeps its own status and says so', async () => {
  const r = () => json(503, {}, { 'retry-after': '1' });
  const { transport } = harness([r(), r(), r(), r()]);
  await assert.rejects(transport.request('GET', '/p'), (err) => err.status === 503 && err.message === 'Jira unavailable (503) after 4 attempts');
});

test('maps errorMessages/errors into JiraError', async () => {
  const { transport } = harness([json(400, { errorMessages: ['bad thing'], errors: { summary: 'required' } })]);
  await assert.rejects(transport.request('POST', '/p', { body: {} }), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.message, 'bad thing; summary: required');
    assert.deepEqual(err.errors, [{ field: 'summary', message: 'required' }]);
    return true;
  });
});

test('401 message never contains the token', async () => {
  const { transport } = harness([json(401, { errorMessages: [`bad creds ${TOKEN}`] })]);
  await assert.rejects(transport.request('GET', '/p'), (err) => {
    assert.equal(err.message, 'authentication failed — check JIRA_EMAIL / JIRA_API_TOKEN');
    assert.ok(!JSON.stringify(err).includes(TOKEN));
    return true;
  });
});

test('a token echoed in a Jira error body is scrubbed', async () => {
  const { transport } = harness([json(400, { errorMessages: [`echo ${TOKEN}`], errors: { f: TOKEN } })]);
  await assert.rejects(transport.request('GET', '/p'), (err) => {
    assert.ok(!err.message.includes(TOKEN));
    assert.ok(!JSON.stringify(err.errors).includes(TOKEN));
    return true;
  });
});

test('network failure error carries no token or credential header', async () => {
  const basic = Buffer.from(`me@x.io:${TOKEN}`).toString('base64');
  const cause = Object.assign(new Error(`connect ECONNREFUSED Authorization: Basic ${basic} ${TOKEN}`), { code: 'ECONNREFUSED' });
  const failure = new TypeError('fetch failed', { cause });
  const { transport } = harness([failure]);
  await assert.rejects(transport.request('GET', '/p'), (err) => {
    const visible = [err.message, err.stack, JSON.stringify(err), String(err.cause)].join('\n');
    assert.ok(!visible.includes(TOKEN));
    assert.ok(!visible.includes(basic));
    assert.match(err.message, /network error/);
    assert.equal(err.cause, undefined);
    return true;
  });
});

test('rawJsonString is sent verbatim', async () => {
  const { transport, calls } = harness([new Response(null, { status: 204 })]);
  await transport.request('POST', '/w', { rawJsonString: '"acc-1"' });
  assert.equal(calls[0].init.body, '"acc-1"');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
});

test('form sends FormData with X-Atlassian-Token and no JSON content type', async () => {
  const { transport, calls } = harness([json(200, [{ id: '1' }])]);
  const form = new FormData();
  form.append('file', new Blob(['hi']), 'a.txt');
  await transport.request('POST', '/a', { form });
  assert.equal(calls[0].init.body, form);
  assert.equal(calls[0].init.headers['X-Atlassian-Token'], 'no-check');
  assert.equal(calls[0].init.headers['Content-Type'], undefined);
});

test('empty 201/204 body resolves to null', async () => {
  const { transport } = harness([new Response(null, { status: 204 }), new Response('', { status: 201 })]);
  assert.equal(await transport.request('PUT', '/p', { body: {} }), null);
  assert.equal(await transport.request('POST', '/p', { body: {} }), null);
});

test('a 503 on POST /issue is not retried; a 503 on GET and on POST /search/jql is', async () => {
  const unavailable = () => json(503, {}, { 'retry-after': '1' });

  const post = harness([unavailable(), json(200, { key: 'TEAM-1' })]);
  await assert.rejects(
    post.transport.request('POST', '/rest/api/3/issue', { body: {} }),
    (e) => e instanceof JiraError && e.status === 503,
  );
  assert.equal(post.calls.length, 1);

  const get = harness([unavailable(), json(200, { accountId: 'a' })]);
  assert.deepEqual(await get.transport.request('GET', '/rest/api/3/myself'), { accountId: 'a' });
  assert.equal(get.calls.length, 2);

  const search = harness([unavailable(), json(200, { issues: [] })]);
  assert.deepEqual(await search.transport.request('POST', '/rest/api/3/search/jql', { body: {} }), { issues: [] });
  assert.equal(search.calls.length, 2);
});

test('a 429 on POST /issue is retried', async () => {
  const { transport, calls, sleeps } = harness([json(429, {}, { 'retry-after': '1' }), json(201, { key: 'TEAM-2' })]);
  assert.deepEqual(await transport.request('POST', '/rest/api/3/issue', { body: {} }), { key: 'TEAM-2' });
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [1000]);
});

test('baseUrl replaces the site as the request base and loses its trailing slash', async () => {
  const calls = [];
  const fetch = async (url) => { calls.push(url); return json(200, { accountId: 'a' }); };
  const make = (baseUrl) => createRestTransport({ site: 'x.atlassian.net', baseUrl, email: 'me@x.io', token: TOKEN, fetch });
  await make('https://api.atlassian.com/ex/jira/abc/').request('GET', '/rest/api/3/myself');
  await make('https://x.atlassian.net/').request('GET', '/rest/api/3/myself');
  assert.deepEqual(calls, ['https://api.atlassian.com/ex/jira/abc/rest/api/3/myself', 'https://x.atlassian.net/rest/api/3/myself']);
});

test('a base URL that is not https, not the site and not the gateway is refused before any request', async () => {
  const { ConfigError } = require('../../lib/errors');
  let fetched = 0;
  const fetch = async () => { fetched += 1; return json(200, {}); };
  for (const [bad, pattern] of [
    ['http://x.atlassian.net', /https/],
    ['https://evil.example.com/jira', /evil\.example\.com/],
    ['x.atlassian.net/jira', /scheme/],
    ['https://user:pw@api.atlassian.com/ex/jira/a', /not allowed/],
  ]) {
    assert.throws(() => createRestTransport({ site: 'x.atlassian.net', baseUrl: bad, email: 'me@x.io', token: TOKEN, fetch }),
      (e) => e instanceof ConfigError && pattern.test(e.message) && !e.message.includes(TOKEN) && !/pw/.test(e.message));
  }
  assert.equal(fetched, 0);
});

// A fetch that never answers until its signal aborts (a stalled connection).
// A real stalled socket keeps the process alive; this fake does not, and the
// timeout's own timer is unref'd, so the test holds the loop open itself.
const stalled = (seen) => (url, init) => new Promise((resolve, reject) => {
  seen.push(init.signal);
  const hold = setInterval(() => {}, 1000);
  init.signal.addEventListener('abort', () => { clearInterval(hold); reject(init.signal.reason); });
});

test('a request that gets no answer in time is a JiraError naming the timeout, sent once', async () => {
  const seen = [];
  const transport = createRestTransport({ site: 'x.atlassian.net', email: 'me@x.io', token: TOKEN, fetch: stalled(seen), timeoutMs: 30 });
  const started = Date.now();
  await assert.rejects(transport.request('GET', '/myself'), (err) => {
    assert.ok(err instanceof JiraError, err.message);
    assert.equal(err.status, null);
    assert.equal(err.message, 'Jira did not answer GET /myself within 0.03 s; nothing more was sent');
    assert.ok(!err.message.includes(TOKEN));
    return true;
  });
  assert.equal(seen.length, 1, 'no retry');
  assert.ok(Date.now() - started < 2000);
});

test('the timeout also bounds reading the body, and defaults to 60 s', async () => {
  const { DEFAULT_TIMEOUT_MS } = require('../../lib/transport/rest');
  assert.equal(DEFAULT_TIMEOUT_MS, 60000);
  const fetch = async (url, init) => ({
    ok: true, status: 200, headers: new Headers(),
    text: () => new Promise((resolve, reject) => {
      const hold = setInterval(() => {}, 1000);
      init.signal.addEventListener('abort', () => { clearInterval(hold); reject(init.signal.reason); });
    }),
  });
  const transport = createRestTransport({ site: 'x.atlassian.net', email: 'me@x.io', token: TOKEN, fetch, timeoutMs: 30 });
  await assert.rejects(transport.request('POST', '/search/jql', { body: {} }), (err) => err instanceof JiraError && /did not answer POST \/search\/jql within 0\.03 s/.test(err.message));
});

test('a timed-out WRITE says it may or may not have been applied and is marked outcomeUnknown; a timed-out read is not', async () => {
  const seen = [];
  const transport = createRestTransport({ site: 'x.atlassian.net', email: 'me@x.io', token: TOKEN, fetch: stalled(seen), timeoutMs: 30 });
  await assert.rejects(transport.request('POST', '/issue/TEAM-10/comment', { body: {} }), (err) => {
    assert.ok(err instanceof JiraError);
    assert.equal(err.outcomeUnknown, true);
    assert.equal(err.message, 'Jira did not answer POST /issue/TEAM-10/comment within 0.03 s: the write may or may not have been applied; check the issue in Jira before re-running');
    return true;
  });
  await assert.rejects(transport.request('POST', '/rest/api/3/search/jql', { body: {} }), (err) => !err.outcomeUnknown && /within 0\.03 s; nothing more was sent$/.test(err.message));
  assert.equal(seen.length, 2);
});
