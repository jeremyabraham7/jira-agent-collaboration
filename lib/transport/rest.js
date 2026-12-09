'use strict';

const { JacError, JiraError } = require('../errors');
const { isReadRequest } = require('./dry-run');
const { validateBaseUrl } = require('../credentials');

const MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_SECONDS = 2;
const MAX_RETRY_SECONDS = 30;
// How long one attempt (the answer and its body) may take. Generous: a big
// search page is slow, and a hung connection otherwise hangs the CLI. The
// hooks bound their whole run more tightly (hooks/common.js), so theirs wins.
const DEFAULT_TIMEOUT_MS = 60000;

const isTimeout = (err) => Boolean(err) && (err.name === 'TimeoutError' || err.name === 'AbortError');

function baseUrl(site) {
  const trimmed = String(site).trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function retryDelayMs(response) {
  const header = response.headers.get('retry-after');
  const seconds = header === null ? NaN : Number(header);
  const chosen = Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_RETRY_SECONDS;
  return Math.min(chosen, MAX_RETRY_SECONDS) * 1000;
}

function buildMessage(status, parsed, statusText) {
  if (status === 401) return 'authentication failed — check JIRA_EMAIL / JIRA_API_TOKEN';
  const messages = [];
  if (parsed && Array.isArray(parsed.errorMessages)) messages.push(...parsed.errorMessages);
  if (parsed && parsed.errors && typeof parsed.errors === 'object') {
    for (const [field, text] of Object.entries(parsed.errors)) messages.push(`${field}: ${text}`);
  }
  return messages.length ? messages.join('; ') : `Jira returned ${status} ${statusText || ''}`.trim();
}

// `baseUrl` (e.g. an api.atlassian.com gateway URL) replaces the site as the request base.
function createRestTransport({
  site, baseUrl: base, email, token, fetch = globalThis.fetch, sleep, log = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const root = base ? validateBaseUrl(base, site) : baseUrl(site);
  const basic = Buffer.from(`${email}:${token}`).toString('base64');
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  // Nothing derived from a network failure or a Jira body may carry credentials.
  const secrets = [token, basic].filter((s) => s && String(s).length > 0);
  function scrub(text) {
    let out = String(text);
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    return out;
  }

  async function request(method, path, { query, body, rawJsonString, form, headers = {} } = {}) {
    const url = new URL(root + path);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const init = {
      method,
      headers: { Authorization: `Basic ${basic}`, Accept: 'application/json', ...headers },
    };
    if (form) {
      init.headers['X-Atlassian-Token'] = 'no-check';
      init.body = form;
    } else if (rawJsonString !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = rawJsonString;
    } else if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    // A timeout is not retried: a write may have been processed. A timed-out
    // write (isReadRequest: the one rule) is marked outcomeUnknown, so the
    // multi-write runners never report it as not written (lib/commands/steps.js).
    const timedOut = () => {
      const what = `Jira did not answer ${method.toUpperCase()} ${path} within ${timeoutMs / 1000} s`;
      if (isReadRequest(method, path)) return new JiraError(null, `${what}; nothing more was sent`);
      const err = new JiraError(null, `${what}: the write may or may not have been applied; check the issue in Jira before re-running`);
      err.outcomeUnknown = true;
      return err;
    };
    let response;
    let signal;
    for (let attempt = 1; ; attempt += 1) {
      signal = AbortSignal.timeout(timeoutMs);
      try {
        response = await fetch(url.toString(), { ...init, signal });
      } catch (err) {
        if (isTimeout(err) || signal.aborted) throw timedOut();
        // Rebuild the error: the original can carry a `cause` or stack with request details.
        const cause = err && err.cause && err.cause.message ? ` (${err.cause.message})` : '';
        const detail = `${(err && err.message) || 'unknown error'}${cause}`;
        throw new JacError(scrub(`network error calling Jira: ${detail}`));
      }
      // 429 means Jira did not process the request, so any method may retry. A 503 may
      // have been processed, so only idempotent methods and read-only POSTs retry it;
      // a retried POST /issue could create a duplicate.
      const retryable = response.status === 429
        || (response.status === 503 && (['GET', 'PUT', 'DELETE'].includes(method.toUpperCase()) || isReadRequest(method, path)));
      if (!retryable) break;
      if (attempt >= MAX_ATTEMPTS) {
        const reason = response.headers.get('ratelimit-reason');
        const what = response.status === 429 ? 'rate limited by Jira' : 'Jira unavailable (503)';
        throw new JiraError(response.status, scrub(`${what} after ${MAX_ATTEMPTS} attempts${reason ? ` (RateLimit-Reason: ${reason})` : ''}`), { reason });
      }
      const delay = retryDelayMs(response);
      log(`rate limited (${response.status}); retrying in ${delay / 1000}s (attempt ${attempt + 1} of ${MAX_ATTEMPTS})`);
      await wait(delay);
    }

    let text;
    try {
      text = await response.text();
    } catch (err) {
      if (isTimeout(err) || signal.aborted) throw timedOut();
      throw new JacError(scrub(`network error reading Jira's answer: ${(err && err.message) || 'unknown error'}`));
    }
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
    }
    if (!response.ok) {
      const errors = parsed && parsed.errors && typeof parsed.errors === 'object'
        ? Object.entries(parsed.errors).map(([field, message]) => ({ field, message: scrub(message) }))
        : [];
      throw new JiraError(response.status, scrub(buildMessage(response.status, parsed, response.statusText)), { errors });
    }
    return parsed;
  }

  return { request };
}

module.exports = { createRestTransport, buildMessage, DEFAULT_TIMEOUT_MS };
