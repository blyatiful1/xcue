'use strict';
// E-mail (and optional phone) masking (section 5.6). The e-mail scan is written by hand so that it stays linear:
// the regex [A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,} backtracks quadratically on long runs without "@".

const LOCAL = /[A-Za-z0-9._%+-]/;
const DOMAIN = /[A-Za-z0-9.-]/;
const ALPHA = /[A-Za-z]/;
const MAX_LOCAL = 256;
const MAX_DOMAIN = 255;

function emailSpans(text) {
  const spans = [];
  let from = 0;
  let lastEnd = 0;
  for (;;) {
    const at = text.indexOf('@', from);
    if (at < 0) break;
    from = at + 1;
    let s = at;
    while (s > lastEnd && at - s < MAX_LOCAL && LOCAL.test(text[s - 1])) s--;
    if (s === at) continue;
    let e = at + 1;
    while (e < text.length && e - at <= MAX_DOMAIN && DOMAIN.test(text[e])) e++;
    // The domain must end in "." plus 2 or more letters; take the last such dot (regex backtracking semantics).
    let end = -1;
    for (let j = e - 3; j > at + 1; j--) {
      if (text[j] === '.' && ALPHA.test(text[j + 1]) && ALPHA.test(text[j + 2])) {
        let k = j + 1;
        while (k < e && ALPHA.test(text[k])) k++;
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
  let out = '';
  let pos = 0;
  for (const [s, e] of spans) {
    out += text.slice(pos, s) + '[email]';
    pos = e;
  }
  return out + text.slice(pos);
}

// Strict phone pattern: a leading "+" and 8 to 15 digits, with optional single spaces or hyphens between digits.
const PHONE = /(?<![\w+])\+\d(?:[ -]?\d){7,14}(?![\d])/g;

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
