'use strict';

// Nudges: one-line advice, never refusals. Each check returns an array of
// message strings; the caller prints each with ctx.advise (stderr, prefixed
// `advice:`, so it is not read as a warning or an error).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { workingDaysBetween } = require('./dating');

function checkText({ text, kind, config }) {
  const limit = kind === 'description' ? config.nudges.descriptionChars : config.nudges.commentChars;
  const length = (text || '').length;
  if (length <= limit) return [];
  const label = kind === 'description' ? 'description' : 'comment';
  return [`long ${label} (${length} chars) — is the first line the point? long reports can go as an attachment`];
}

// store = { read() → entries[], write(entries) }; entries are { hash, key, at }.
function fileStore(file = path.join(os.tmpdir(), 'jac-posted.json')) {
  return {
    read() {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        return [];
      }
    },
    write(entries) {
      try {
        fs.writeFileSync(file, JSON.stringify(entries));
      } catch (e) {
        // advisory cache only; a failed write just means no duplicate warning later
      }
    },
  };
}

function checkDuplicate({ text, key, config, store, now = Date.now() }) {
  const trimmed = (text || '').trim();
  if (trimmed.length < config.nudges.duplicateMinChars) return [];
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex');
  const cutoff = now - config.nudges.duplicateMinutes * 60000;
  const recent = store.read().filter((e) => e && e.at > cutoff);
  const earlier = recent.find((e) => e.hash === hash && e.key !== key);
  store.write([...recent, { hash, key, at: now }]);
  if (!earlier) return [];
  return [`same text posted on ${earlier.key} within the last ${config.nudges.duplicateMinutes} minutes — link to it instead of repeating`];
}

const HANDOVER_RE = /^\s*(deliver|implement|build|own|design and implement|finish|ship)\b/i;

// `add` nudges for the kinds it creates (work, need, decision). `withList` is
// the --with people other than the caller; `inMotion` means the focus Epic has
// started (status category In Progress).
function checkAdd({ kind, summary, withList, inMotion, due, today, config }) {
  const out = [];
  if (kind === 'need' && HANDOVER_RE.test(summary || '')) {
    out.push('this need reads like a handover — a need is a small ask; hand over real work as a work item');
  }
  if (kind === 'decision' && !(withList && withList.length)) {
    out.push('decision without --with — who is it to be decided with?');
  }
  // Only a need: a decision is a question by nature. nudges.smallCall false
  // turns it off.
  if (kind === 'need' && config.nudges.smallCall !== false && /\?| or /i.test(summary || '')) {
    out.push('this need reads like a small call — make it and note it instead of asking');
  }
  if (inMotion && due) {
    const days = workingDaysBetween(today, due, config.holidays || []);
    if (days > config.nudges.farOutWorkingDays) {
      out.push(`due ${days} working days out on a focus in motion — is it that far off?`);
    }
  }
  return out;
}

module.exports = { checkText, checkDuplicate, checkAdd, fileStore };
