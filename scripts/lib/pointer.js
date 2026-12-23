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

// Characters that must never reach the session as they are in a path: controls (Cc: a newline would start a line of
// its own in the hook's context), format characters (Cf: bidi controls, zero-width characters, the soft hyphen, the
// BOM, and the tag characters U+E0000 to U+E007F, which spell ASCII text invisibly), line and paragraph separators,
// private-use, surrogate and unassigned code points, the Hangul fillers (letters that show nothing) and the variation
// selectors (marks that show nothing). By Unicode property, so no invisible range is missed by a list. Walks deny such
// names (deny.js, rule unsafeName); display escapes them in docs an older index still holds. ZWJ and ZWNJ are Cf too,
// so a name with an emoji sequence or Persian text is denied as well; doctor counts it. 0.1.4: every
// Default_Ignorable_Code_Point too, which adds the invisible marks no category above holds (U+034F, U+17B4, U+17B5,
// U+180B to U+180D, U+180F).
//
// The Unicode classes take a few milliseconds to build, on every hook run, and nearly every path is printable ASCII, which holds
// none of these characters. So the regexes are made inside functions, and only for text that is not.
const ASCII = /^[\x20-\x7e]*$/;
const unsafeChars = () => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

function hasUnsafe(text) {
  return !ASCII.test(text) && unsafeChars().test(text);
}

// A path made of these alone shows bare; any other character (a space, a quote, a backtick, $, ;, the separator ·)
// puts it in backticks, so the reader sees where it ends and a file name cannot pass for more pointers or for text.
const SAFE_ASCII = /^[A-Za-z0-9._/\\:@~+,=#%()[\]{}-]*$/;
const isSafe = (s) => (ASCII.test(s) ? SAFE_ASCII.test(s) : /^[\p{L}\p{M}\p{N}._/\\:@~+,=#%()[\]{}-]*$/u.test(s));

// Text with every unsafe character written as \uXXXX (\u{XXXXX} above U+FFFF), for any output a model may read:
// find's heading and snippet, index --list.
function escape(text) {
  const s = String(text);
  if (ASCII.test(s)) return s;
  return s.replace(unsafeChars(), (c) => {
    const cp = c.codePointAt(0);
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : '\\u' + cp.toString(16).padStart(4, '0');
  });
}

// The path as a pointer shows it: unsafe characters escaped, and in a Markdown code span (backticks, more than any
// run of backticks inside) when it holds anything but safe characters.
function quote(doc) {
  const s = escape(doc);
  if (s === doc && isSafe(s)) return s;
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

module.exports = {
  PREFIX_PROMPT, PREFIX_CHANGED, PREFIX_CUT, SEP, hasUnsafe, display, docDisplay, escape, quote, key, line,
};
