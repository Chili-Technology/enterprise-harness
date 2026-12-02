'use strict';
// Keeps a finished run's record in the product repository (#207): the KPI file and the redacted trace summaries,
// under docs/product/<slug>/runs/<run-id>/. This code decides what gets committed from traces, so it does not trust
// the trace files: every string is checked again, then the whole output is scanned before anything is written.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { scanSecrets } = require('./guards');
const { readSessions } = require('./trace');

const MAX_STRING = 200;
const REDACTED = '[redacted: possible secret]';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// No placeholder exemption here: over-redacting a committed copy costs nothing, a leak does.
// What the trace code's own patterns miss: assignments (quoted keys, short values), flags, headers, URL passwords,
// more token formats, and a fallback for any long mixed-class string that looks like a key.
const EXTRA = [
  /(?:api[_-]?key|secret|token|passw(?:or)?d|credential|auth)\w*["'\]]*\s*[:=]\s*\S{4,}/i,
  /(?:password|passwd|secret|token|api[_-]?key)\w*["'\]]*\s+\S{4,}/i,
  /\bbearer\s+\S{8,}|\bbasic\s+[A-Za-z0-9+/=]{8,}/i,
  /:\/\/[^/\s:@]+:[^/\s@]+@/,
  /\s-u\s+\S+:\S+|\s-p\S{4,}/,
  /sk_(?:live|test)_|sk-proj-|github_pat_|gh[a-z]_[A-Za-z0-9]{20,}|AIza[\w-]{20,}|eyJ[\w-]{10,}\.|npm_[A-Za-z0-9]{20,}|hooks\.slack\.com\/services|[?&]sig=|PRIVATE KEY/,
];
const LONG_KEYLIKE = /[A-Za-z0-9_\-+/=]{24,}/g;
const keylike = (text) => (text.match(LONG_KEYLIKE) ?? []).some((t) => /[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t));

// The allow-secret marker excuses a line in a source file, never a committed copy of a trace: strip it before scanning.
const unmarked = (text) => text.split('harness:allow-secret').join('');
const looksSecret = (text) => {
  const t = unmarked(text);
  return scanSecrets(t).length > 0 || EXTRA.some((re) => re.test(t)) || keylike(t);
};

function cleanString(s) {
  const flat = s.replace(/[\p{Cf}\s]+/gu, ' ').trim();
  if (looksSecret(s) || looksSecret(flat)) return REDACTED;
  // A string the trace code already cut may end inside a secret: its start can no longer be recognised.
  if (flat.endsWith('…') && /(?:key|token|secret|passw\w*|auth\w*)\W{0,4}\S*…$/i.test(flat)) return REDACTED;
  return flat.length > MAX_STRING ? `${flat.slice(0, MAX_STRING)}…` : flat;
}

function clean(value, depth = 0) {
  if (typeof value === 'string') return cleanString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => clean(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleanString(k), clean(v, depth + 1)]));
}

// A shell command is free text, the likeliest place for a secret no pattern knows: keep only the command name.
// The record's `sig` still lets repeated calls be told apart.
function sanitizeRecord(record) {
  const out = clean(record);
  if ((record?.type === 'tool' || record?.type === 'blocked') && record.tool === 'Bash' && typeof record.summary === 'string') {
    const first = record.summary.trim().split(/\s+/)[0] ?? '';
    out.summary = /^[\w./-]{1,40}$/.test(first) && !looksSecret(first) ? first : REDACTED;
  }
  return out;
}

function check(label, name) {
  if (typeof name !== 'string' || !NAME.test(name) || name.includes('..')) throw new Error(`Invalid ${label}: use letters, digits, dot, dash or underscore, starting with a letter or digit`);
}

// kpi: the object from buildKpi (plus escapes). Returns { dir (relative), files }.
function saveRunRecord({ projectDir, slug, runId, kpi, sessionsSince = null }) {
  check('slug', slug);
  check('run id', runId);
  const rel = path.join('docs', 'product', slug, 'runs', runId);
  const dir = path.join(projectDir, rel);
  // A symlinked folder on the way (planted in a shared repository) must not carry the write out of the project.
  let walk = projectDir;
  for (const part of rel.split(path.sep)) {
    walk = path.join(walk, part);
    try { if (fs.lstatSync(walk).isSymbolicLink()) throw new Error(`Refusing to write through a symlink: ${path.relative(projectDir, walk)}`); } catch (err) { if (err.code !== 'ENOENT') throw err; break; }
  }
  if (fs.existsSync(dir)) throw new Error(`Run record already exists: ${rel}`);

  const out = [[ 'kpi.json', `${JSON.stringify(clean(kpi), null, 2)}\n` ]];
  // File names come from a hash, never from the session id: an id is not trusted to be free of secrets.
  readSessions(projectDir).filter((x) => sessionsSince === null || x.ts >= sessionsSince).forEach((s, i) => {
    out.push([path.join('traces', `session-${i + 1}-${crypto.createHash('sha1').update(s.id).digest('hex').slice(0, 8)}.jsonl`), `${s.events.map((e) => JSON.stringify(sanitizeRecord(e))).join('\n')}\n`]);
  });
  // Last gate, on what is about to be written: every string value (and key) is checked once more, after the JSON is parsed back.
  const dirty = (v) => (typeof v === 'string' ? v !== REDACTED && looksSecret(v) : v !== null && typeof v === 'object' && Object.entries(v).some(([k, x]) => dirty(k) || dirty(x)));
  for (const [name, text] of out) {
    const values = name.endsWith('.jsonl') ? text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [JSON.parse(text)];
    if (scanSecrets(unmarked(text)).length > 0 || values.some(dirty)) throw new Error(`Run record refused: ${name} still holds a possible secret`);
  }
  for (const [name, text] of out) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return { dir: rel, files: out.map(([n]) => n) };
}

module.exports = { saveRunRecord, sanitizeRecord, REDACTED };
