'use strict';
// Dates (section 5.4). Stored as "YYYY-MM-DD" or "YYYY-MM-DD HH:MM". Local time throughout, so a date written in a
// doc and a file's modified time compare on the same clock.

const { matchRel } = require('./deny');

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};
const MONTH_ALT = 'Jan|January|Feb|February|Mar|March|Apr|April|May|Jun|June|Jul|July|Aug|August|Sep|Sept|September|' +
  'Oct|October|Nov|November|Dec|December';
const ISO = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?(?!\d)/g;
const DMY = new RegExp('(?<![\\d])(\\d{1,2}) (' + MONTH_ALT + ')\\b(?: (\\d{4})(?!\\d))?(?:,? (\\d{1,2}):(\\d{2})(?!\\d))?', 'g');
const DAY_MS = 86400000;

function pad(n) {
  return n < 10 ? '0' + n : String(n);
}

function valid(y, m, d, hh, mm) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  if (hh !== undefined && (hh > 23 || mm > 59)) return false;
  // A year-less date must exist in a leap year (2000), so "29 Feb" passes and "30 Feb" does not.
  const dt = new Date(y !== null ? y : 2000, m - 1, d);
  return dt.getMonth() === m - 1;
}

// {hh, mm} of a valid date; a bad time ("25:00") keeps the day without a time. null for a bad date.
function time(y, m, d, hs, ms) {
  if (!valid(y, m, d)) return null;
  if (hs === undefined || !valid(y, m, d, +hs, +ms)) return { hh: undefined, mm: undefined };
  return { hh: +hs, mm: +ms };
}

// Every date in a text, in order: { y (null when year-less), m, d, hh, mm, index, iso }.
function findDates(text) {
  const out = [];
  if (!text) return out;
  ISO.lastIndex = 0;
  let m;
  while ((m = ISO.exec(text)) !== null) {
    const y = +m[1], mo = +m[2], d = +m[3];
    const t = time(y, mo, d, m[4], m[5]);
    if (t) out.push({ y, m: mo, d, ...t, index: m.index, iso: true });
  }
  DMY.lastIndex = 0;
  while ((m = DMY.exec(text)) !== null) {
    const d = +m[1], mo = MONTHS[m[2].toLowerCase()];
    const y = m[3] !== undefined ? +m[3] : null;
    const t = time(y, mo, d, m[4], m[5]);
    if (t) out.push({ y, m: mo, d, ...t, index: m.index, iso: false });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

function fmtParts(y, m, d, hh, mm) {
  const day = `${y}-${pad(m)}-${pad(d)}`;
  return hh === undefined ? day : `${day} ${pad(hh)}:${pad(mm)}`;
}

function fmtMs(ms, withTime = true) {
  const t = new Date(ms);
  return fmtParts(t.getFullYear(), t.getMonth() + 1, t.getDate(), withTime ? t.getHours() : undefined, t.getMinutes());
}

// A year-less date takes the latest year that puts it no later than the file's modified time plus one day.
function resolveYear(m, d, mtimeMs) {
  const limit = mtimeMs + DAY_MS;
  let y = new Date(limit).getFullYear();
  for (let i = 0; i < 8; i++, y--) {
    const t = new Date(y, m - 1, d);
    if (t.getMonth() === m - 1 && t.getTime() <= limit) return y;
  }
  return y;
}

function toStored(found, mtimeMs) {
  if (!found) return null;
  const y = found.y !== null ? found.y : resolveYear(found.m, found.d, mtimeMs);
  return fmtParts(y, found.m, found.d, found.hh, found.mm);
}

// "YYYY-MM-DD" counts as 00:00 of that day.
function comparable(s) {
  if (!s) return '';
  return s.length === 10 ? s + ' 00:00' : s;
}

// A date later than the modified time plus one day becomes the modified time.
function clamp(stored, mtimeMs) {
  if (!stored || !mtimeMs) return stored;
  if (comparable(stored) > comparable(fmtMs(mtimeMs + DAY_MS))) return fmtMs(mtimeMs);
  return stored;
}

function firstDate(text, mtimeMs, { withYear = false } = {}) {
  for (const f of findDates(text)) {
    if (withYear && f.y === null) continue;
    return toStored(f, mtimeMs);
  }
  return null;
}

function latestIso(text) {
  let best = null;
  for (const f of findDates(text)) {
    if (!f.iso) continue;
    const s = fmtParts(f.y, f.m, f.d, f.hh, f.mm);
    if (!best || comparable(s) > comparable(best)) best = s;
  }
  return best;
}

const NAME_DATE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;

function nameDate(relpath) {
  let last = null;
  NAME_DATE.lastIndex = 0;
  let m;
  while ((m = NAME_DATE.exec(relpath)) !== null) {
    if (valid(+m[1], +m[2], +m[3])) last = `${m[1]}-${m[2]}-${m[3]}`;
  }
  return last;
}

// Date of a chunk, by the order of sources in section 5.4.
// ctx: { text, trail: [heading texts, outermost first], inHeadings: [heading texts inside the chunk],
//        relpath, fromBody: [globs], headDate, toolMs, mtimeMs }
function chunkDate(ctx) {
  let date = null;
  let src = null;
  if (ctx.fromBody && ctx.fromBody.length && ctx.fromBody.some((g) => matchRel(g, ctx.relpath))) {
    date = latestIso(ctx.text);
    if (date) src = 'body';
  }
  if (!date) {
    const hs = [...(ctx.inHeadings || []), ...(ctx.trail || []).slice().reverse()];
    for (const h of hs) {
      const d = firstDate(h, ctx.mtimeMs);
      if (d) { date = d; src = 'heading'; break; }
    }
  }
  if (!date && ctx.relpath) {
    const d = nameDate(ctx.relpath);
    if (d) { date = d; src = 'name'; }
  }
  if (!date && ctx.headDate) { date = ctx.headDate; src = 'head'; }
  if (!date && ctx.toolMs) { date = fmtMs(ctx.toolMs); src = ctx.toolSrc || 'mtime'; }
  return { date: clamp(date, ctx.mtimeMs), src };
}

module.exports = {
  findDates, toStored, resolveYear, comparable, clamp, fmtMs, fmtParts, firstDate, latestIso, nameDate, chunkDate,
};
