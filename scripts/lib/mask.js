'use strict';
// E-mail (and optional phone) masking (section 5.6). The e-mail scan is written by hand so that it stays linear:
// the regex [A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,} backtracks quadratically on long runs without "@".

// Character classes as lookup tables over char codes: regex tests per character were too slow for 1 MB inputs.
function table(chars) {
  const t = new Uint8Array(128);
  for (const c of chars) t[c.charCodeAt(0)] = 1;
  return t;
}
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const LOCAL = table(ALNUM + '._%+-');
const DOMAIN = table(ALNUM + '.-');
const ALPHA = table(ALNUM.slice(0, 52));
const MAX_LOCAL = 256;
const MAX_DOMAIN = 255;

const is = (t, text, i) => {
  const c = text.charCodeAt(i);
  return c < 128 && t[c] === 1;
};

function emailSpans(text) {
  const spans = [];
  let from = 0;
  let lastEnd = 0;
  for (;;) {
    const at = text.indexOf('@', from);
    if (at < 0) break;
    from = at + 1;
    let s = at;
    while (s > lastEnd && at - s < MAX_LOCAL && is(LOCAL, text, s - 1)) s--;
    if (s === at) continue;
    let e = at + 1;
    while (e < text.length && e - at <= MAX_DOMAIN && is(DOMAIN, text, e)) e++;
    // The domain must end in "." plus 2 or more letters; take the last such dot (regex backtracking semantics).
    let end = -1;
    for (let j = e - 3; j > at + 1; j--) {
      if (text.charCodeAt(j) === 46 && is(ALPHA, text, j + 1) && is(ALPHA, text, j + 2)) {
        let k = j + 1;
        while (k < e && is(ALPHA, text, k)) k++;
        end = k;
        break;
      }
    }
    if (end < 0) continue;
    spans.push([s, end]);
    lastEnd = end;
    from = end;
  }
  return spans;
}

function maskEmails(text) {
  if (!text || text.indexOf('@') < 0) return text;
  const spans = emailSpans(text);
  if (spans.length === 0) return text;
  const parts = [];
  let pos = 0;
  for (const [s, e] of spans) {
    parts.push(text.slice(pos, s), '[email]');
    pos = e;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

// Strict phone pattern: a leading "+" and 8 to 15 digits, with optional single spaces or hyphens between digits.
const PHONE = /(?<![\w+])\+\d(?:[ -]?\d){7,14}(?![ -]?\d)/g;

function maskPhones(text) {
  if (!text || text.indexOf('+') < 0) return text;
  return text.replace(PHONE, '[phone]');
}

function makeMasker(cfg) {
  const m = (cfg && cfg.mask) || { email: true, phone: false };
  return (text) => {
    let t = text;
    if (m.email !== false) t = maskEmails(t);
    if (m.phone === true) t = maskPhones(t);
    return t;
  };
}

module.exports = { maskEmails, maskPhones, makeMasker, emailSpans };
