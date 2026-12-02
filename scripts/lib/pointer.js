'use strict';
// Pointer text (section 2.1): a location and nothing else. Integers via String(), never a locale format.

const path = require('path');

const PREFIX_PROMPT = 'xcue pointers (unverified until read): ';
const PREFIX_CHANGED = 'xcue changed since you read them: ';
const PREFIX_CUT = 'xcue cut from your copy: ';
const SEP = ' · ';

function int(n) {
  if (typeof n === 'bigint') return n.toString();
  return String(Math.trunc(Number(n)));
}

function isWinPath(p) {
  return typeof p === 'string' && (/^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p));
}

// Relative to cwd when the doc is under it, else absolute. Windows paths are handled on any platform, so a
// different drive stays absolute.
function docDisplay(abs, cwd) {
  if (!abs || !cwd) return abs || '';
  const P = isWinPath(abs) || isWinPath(cwd) ? path.win32 : path.posix;
  const rel = P.relative(cwd, abs);
  if (!rel || rel === '..' || rel.startsWith('..' + P.sep) || P.isAbsolute(rel)) return abs;
  return rel;
}

function gitDoc(hit) {
  if (hit.repo && typeof hit.relpath === 'string') return `${hit.repo}@${hit.ref || 'HEAD'}:${hit.relpath}`;
  return hit.path;
}

// 'path:first-last'; git: '<absolute repo>@<ref>:<relpath>:<first>-<last>'.
function display(hit, cwd) {
  const doc = hit.kind === 'git' ? gitDoc(hit) : docDisplay(hit.path, cwd);
  return `${doc}:${int(hit.start)}-${int(hit.end)}`;
}

// The seen-set key (section 6.5): the location without the cwd, so a pointer given before the session's cwd moved
// is still known. 'abs path:first-last'; git as in display.
function key(hit) {
  return display(hit, '');
}

// prefix + items joined with ' · ', at most maxChars in all. An item that does not fit is dropped and later
// (shorter) ones are still tried. null when no item fits.
function line(prefix, items, maxChars) {
  const pre = prefix || '';
  const cap = typeof maxChars === 'number' ? maxChars : Infinity;
  let body = '';
  for (const item of items || []) {
    if (typeof item !== 'string' || item === '') continue;
    const next = body ? body + SEP + item : item;
    if (pre.length + next.length > cap) continue;
    body = next;
  }
  return body ? pre + body : null;
}

module.exports = { PREFIX_PROMPT, PREFIX_CHANGED, PREFIX_CUT, SEP, display, docDisplay, key, line };
