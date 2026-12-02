'use strict';
// Prompt to FTS query forms (section 6.1, steps 2 to 4 and 6 to 7).

const { pieces, forms } = require('./terms');

// About 80 English stop words.
const STOP = new Set((
  'about above after again all also am an and any are as at be been before being below between both but by can ' +
  'could did do does doing done down during each few for from further had has have having he her here hers him ' +
  'his how if in into is it its itself just let me more most my no nor not now of off on once only or other our ' +
  'out over own please same she should so some such than that the their them then there these they this those ' +
  'through to too under until up us very was we were what when where which while who whom why will with would ' +
  'you your yours'
).split(' '));

// unicode61 keeps letters, numbers and private-use characters, plus our tokenchars. Its Unicode tables still class
// the New Tai Lue vowel signs and U+1CF2-1CF3 as separators (measured on SQLite 3.54.1), though JS calls them letters.
const NOT_TOKEN = /(?:[^\p{L}\p{N}\p{Co}.\-_:\\#@+%~]|[\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3])+/gu;

// Make a form exactly FTS tokens: replace every other character with a space, split, drop one-character pieces
// (counted in code points, so one astral letter is one character).
function ftsPieces(form) {
  return form.replace(NOT_TOKEN, ' ').split(' ').filter((p) => p.length >= 3 || (p.length === 2 && p.codePointAt(0) < 0x10000));
}

function quote(t) {
  return '"' + t.replace(/"/g, '""') + '"';
}

// Unique single-token query forms of a prompt, stop words dropped.
function promptForms(text, maxChars) {
  const t = maxChars ? String(text || '').slice(0, maxChars) : String(text || '');
  const out = [];
  const seen = new Set();
  for (const p of pieces(t)) {
    if (STOP.has(p)) continue;
    for (const f of forms(p)) {
      if (STOP.has(f)) continue;
      for (const q of ftsPieces(f)) {
        if (STOP.has(q) || seen.has(q)) continue;
        seen.add(q);
        out.push(q);
      }
    }
  }
  return out;
}

function orQuery(list) {
  return list.map(quote).join(' OR ');
}

const HEX_ID = /^[0-9a-f]{7,40}$/;

// Exact mode: whole tokens joined with AND, stop words kept; a hex id with a digit also matches as a prefix.
function exactQuery(text, maxChars) {
  const t = maxChars ? String(text || '').slice(0, maxChars) : String(text || '');
  const parts = [];
  const seen = new Set();
  for (const p of pieces(t)) {
    for (const q of ftsPieces(p)) {
      if (seen.has(q)) continue;
      seen.add(q);
      parts.push(HEX_ID.test(q) && /\d/.test(q) ? quote(q) + '*' : quote(q));
    }
  }
  return { query: parts.join(' AND '), tokens: [...seen] };
}

// An id, a version or a path: contains a digit, ".", "\" or ":".
function isIdForm(f) {
  return /[0-9.\\:]/.test(f);
}

module.exports = { STOP, promptForms, ftsPieces, quote, orQuery, exactQuery, isIdForm };
