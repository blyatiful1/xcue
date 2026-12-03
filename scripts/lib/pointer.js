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

// Characters that must never reach the session as they are in a path: C0 and C1 controls (a newline would start a
// line of its own in the hook's context), DEL, the line and paragraph separators, bidi controls and zero-width
// characters (which can make a path read as other text). Walks deny such names (deny.js, rule unsafeName); display
// escapes them in docs an older index still holds.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const UNSAFE_G = new RegExp(UNSAFE.source, 'gu');
// A path made of these alone shows bare; any other character (a space, a quote, a backtick, $, ;, the separator ·)
// puts it in backticks, so the reader sees where it ends and a file name cannot pass for more pointers or for text.
const SAFE = /^[\p{L}\p{M}\p{N}._/\\:@~+,=#%()[\]{}-]*$/u;

// The path as a pointer shows it: unsafe characters as \uXXXX, and in a Markdown code span (backticks, more than any
// run of backticks inside) when it holds anything but SAFE characters.
function quote(doc) {
  const s = String(doc).replace(UNSAFE_G, (c) => '\\u' + c.codePointAt(0).toString(16).padStart(4, '0'));
  if (s === doc && SAFE.test(s)) return s;
  const runs = s.match(/`+/g);
  const fence = '`'.repeat(runs ? Math.max(...runs.map((r) => r.length)) + 1 : 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return fence + pad + s + pad + fence;
}

function isWinPath(p) {
  return typeof p === 'string' && (/^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p));
}

// Relative to cwd when the doc is under it, else absolute. Windows paths are handled on any platform, so a
// different drive stays absolute. Quoted as quote() says.
function docDisplay(abs, cwd) {
  if (!abs) return '';
  if (!cwd) return quote(abs);
  const P = isWinPath(abs) || isWinPath(cwd) ? path.win32 : path.posix;
  const rel = P.relative(cwd, abs);
  if (!rel || rel === '..' || rel.startsWith('..' + P.sep) || P.isAbsolute(rel)) return quote(abs);
  return quote(rel);
}

function gitDoc(hit) {
  if (hit.repo && typeof hit.relpath === 'string') return quote(`${hit.repo}@${hit.ref || 'HEAD'}:${hit.relpath}`);
  return quote(hit.path || '');
}

// 'path:first-last'; git: '<absolute repo>@<ref>:<relpath>:<first>-<last>'. The path part in backticks when quote()
// asks for it.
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

module.exports = { PREFIX_PROMPT, PREFIX_CHANGED, PREFIX_CUT, SEP, UNSAFE, display, docDisplay, quote, key, line };
