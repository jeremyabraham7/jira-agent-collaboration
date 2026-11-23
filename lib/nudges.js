'use strict';

// Nudges: one-line advisory warnings, never refusals. Each check returns an
// array of message strings; the caller prints them to stderr.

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

function checkAdd({ kind, name, withList, inMotion, due, today, config }) {
  const out = [];
  if (kind === 'need' && HANDOVER_RE.test(name || '')) {
    out.push('this Need reads like a handover — a Need is a small ask; hand over real work as a Dev item');
  }
  if ((kind === 'decide' || kind === 'work-through') && !(withList && withList.length)) {
    out.push(`${kind === 'decide' ? 'decide' : 'work through'} without --with — who is it to be decided with?`);
  }
  if ((kind === 'decide' || kind === 'need') && /\?| or /i.test(name || '')) {
    out.push('this reads like a small call — make it and note it instead of asking');
  }
  if (inMotion && due) {
    const days = workingDaysBetween(today, due, config.holidays || []);
    if (days > config.nudges.farOutWorkingDays) {
      out.push(`follow-up on a focus in motion is due ${days} working days out — is it that far off?`);
    }
  }
  return out;
}

module.exports = { checkText, checkDuplicate, checkAdd, fileStore };
