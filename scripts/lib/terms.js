'use strict';
// Terms (section 5.5): split, clean and expand text into the forms that are indexed and queried.

const SPLIT = /[\s"'`<>()[\]{}|,;*!?=^$&]+/u;
const STRIP_CHARS = new Set(['.', ':', '-', '_', '/', '\\', '#', '@', '+', '%', '~']);
const ALNUM_ONLY = /^[\p{L}\p{N}]+$/u;
const RUNS = /[\p{L}\p{N}]+/gu;
// The lookbehind starts a match only at the start of a digit run: same matches, linear in a long run of digits.
const VERSIONS = /(?<!\d)\d+(?:\.\d+)+/g;
const JOINABLE = /^[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)+$/u;
const PARTS = /[-_:\\]/;
// Path prefixes are kept up to the Windows MAX_PATH length, so a token of many segments gives linear, not quadratic,
// forms. Index and query both use forms(), so they cut alike.
const PREFIX_MAX = 260;

// About 19 extensions whose stem is also indexed ("rulings-0.9.0.md" also gives "rulings-0.9.0").
const EXTENSIONS = [
  'md', 'markdown', 'txt', 'rst', 'py', 'js', 'mjs', 'cjs', 'ts', 'json', 'jsonl', 'yml', 'yaml', 'toml',
  'ini', 'ps1', 'psm1', 'sh', 'bat', 'cmd', 'html',
];
const EXT_RE = new RegExp('\\.(?:' + EXTENSIONS.join('|') + ')$');

function stripEnds(s) {
  let a = 0;
  let b = s.length;
  while (a < b && STRIP_CHARS.has(s[a])) a++;
  while (b > a && STRIP_CHARS.has(s[b - 1])) b--;
  return a === 0 && b === s.length ? s : s.slice(a, b);
}

// Clean one piece: strip punctuation at both ends, "/" becomes "\", repeated "\" collapse, lower case.
function clean(piece) {
  let s = stripEnds(piece);
  if (s === '') return s;
  if (s.includes('/')) s = s.replace(/\//g, '\\');
  if (s.includes('\\\\')) s = s.replace(/\\{2,}/g, '\\');
  return s.toLowerCase();
}

// One-character forms are dropped, digits included.
function tooShort(s) {
  if (s.length < 2) return true;
  if (s.length === 2) {
    const c = s.charCodeAt(0);
    return c >= 0xd800 && c <= 0xdbff;
  }
  return false;
}

// All forms of one cleaned piece.
function forms(t) {
  if (!t) return [];
  if (ALNUM_ONLY.test(t)) return tooShort(t) ? [] : [t];
  const raw = [t];
  if (t.includes('\\')) {
    const parts = t.split('\\');
    let prefix = parts[0];
    for (let i = 1; i < parts.length - 1; i++) {
      prefix += '\\' + parts[i];
      if (prefix.length > PREFIX_MAX) break;
      raw.push(prefix);
    }
    for (const p of parts) raw.push(p);
  }
  for (const p of t.split(PARTS)) raw.push(p);
  if (EXT_RE.test(t)) raw.push(t.replace(EXT_RE, ''));
  if (t.includes(':')) for (const p of t.split(':')) raw.push(p);
  const v = t.match(VERSIONS);
  if (v) raw.push(...v);
  const r = t.match(RUNS);
  if (r) raw.push(...r);
  if (JOINABLE.test(t)) raw.push(t.replace(/[-_]/g, ''));
  const out = [];
  const seen = new Set();
  for (const f of raw) {
    const c = clean(f);
    if (tooShort(c) || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}

// Split text into cleaned pieces.
function pieces(text) {
  const out = [];
  if (!text) return out;
  for (const p of String(text).normalize('NFC').split(SPLIT)) {
    if (!p) continue;
    const c = clean(p);
    if (c) out.push(c);
  }
  return out;
}

// The forms of a whole text, in order, with repeats across pieces kept (term frequency counts).
function termList(text) {
  const out = [];
  for (const p of pieces(text)) for (const f of forms(p)) out.push(f);
  return out;
}

function terms(text) {
  return termList(text).join(' ');
}

module.exports = { terms, termList, pieces, forms, clean, EXTENSIONS };
