'use strict';

// Metadata lines at the top of a description. Descriptions are read back
// through adfToText, so link forms vary: a bare URL, `PR #12 (url)`,
// `text (url)` or the short `owner/repo#12`. All reduce to { repo, number, url }.
const URL_RE = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i;
const SHORT_RE = /(?:^|[\s(])([\w.-]+\/[\w.-]+)#(\d+)(?=$|[\s).,])/;
const DATE = '\\d{4}-\\d{2}-\\d{2}';

function parsePrRef(text) {
  const url = URL_RE.exec(text);
  if (url) return { repo: url[1], number: Number(url[2]), url: `https://github.com/${url[1]}/pull/${url[2]}` };
  const short = SHORT_RE.exec(text);
  if (short) return { repo: short[1], number: Number(short[2]), url: `https://github.com/${short[1]}/pull/${short[2]}` };
  return null;
}

function emptyMeta() {
  return { with: [], waitingOnPrs: [], askedBy: null, opens: null, due: null, workItem: null, pr: null };
}

// Each reader applies a line to meta and returns true when the line is one of its kind.
const READERS = [
  [/^With:\s*(.*)$/i, (m, meta) => { meta.with = m[1].split(',').map((s) => s.trim()).filter(Boolean); return true; }],
  [/^Waiting on PR:\s*(.*)$/i, (m, meta) => {
    const pr = parsePrRef(m[1]);
    if (pr) meta.waitingOnPrs.push(pr);
    return Boolean(pr);
  }],
  [new RegExp(`^Asked by\\s+(.+?),\\s*(${DATE})\\.?$`, 'i'), (m, meta) => { meta.askedBy = { name: m[1].trim(), date: m[2] }; return true; }],
  [new RegExp(`^Opens:\\s*(${DATE})$`, 'i'), (m, meta) => { meta.opens = m[1]; return true; }],
  [new RegExp(`^Due:\\s*(${DATE})$`, 'i'), (m, meta) => { meta.due = m[1]; return true; }],
  [/^Work item:\s*([A-Z][A-Z0-9]*-\d+)$/i, (m, meta) => { meta.workItem = m[1].toUpperCase(); return true; }],
  [/^PR:\s*(.*)$/i, (m, meta) => {
    const pr = parsePrRef(m[1]);
    if (pr) meta.pr = pr;
    return Boolean(pr);
  }],
];

// Reads the leading metadata lines; stops at the first line that is none of them.
// Returns the meta and the lines after the metadata block.
function readMeta(text) {
  const meta = emptyMeta();
  const lines = String(text || '').split('\n');
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === '') continue;
    const hit = READERS.find(([re, apply]) => {
      const m = re.exec(line);
      return m && apply(m, meta);
    });
    if (!hit) break;
  }
  return { meta, rest: lines.slice(i) };
}

const parseMeta = (text) => readMeta(text).meta;

// The description without its leading metadata lines, trimmed.
const stripMeta = (text) => readMeta(text).rest.join('\n').trim();

// True when every non-empty line of `text` is a metadata line (an ADF
// paragraph in the leading metadata block).
const isMetaText = (text) => String(text || '').trim() !== '' && stripMeta(text) === '';

// Metadata lines (in the order parseMeta documents), a blank line, the summary
// lines, a blank line, then the body. Empty sections are omitted.
function buildDescriptionMd({ meta = {}, summaryLines = [], body = '' } = {}) {
  const lines = [];
  if (meta.with && meta.with.length) lines.push(`With: ${meta.with.join(', ')}`);
  for (const pr of meta.waitingOnPrs || []) lines.push(`Waiting on PR: ${pr.url}`);
  if (meta.askedBy) lines.push(`Asked by ${meta.askedBy.name}, ${meta.askedBy.date}.`);
  if (meta.opens) lines.push(`Opens: ${meta.opens}`);
  if (meta.due) lines.push(`Due: ${meta.due}`);
  if (meta.workItem) lines.push(`Work item: ${meta.workItem}`);
  if (meta.pr) lines.push(`PR: ${meta.pr.url}`);
  const sections = [lines.join('\n'), summaryLines.filter(Boolean).join('\n'), body || ''];
  return sections.filter((s) => s !== '').join('\n\n');
}

module.exports = { parseMeta, stripMeta, isMetaText, buildDescriptionMd, parsePrRef };
