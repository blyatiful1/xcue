'use strict';
// Record formats (log, list), script headers and the chunk dispatcher the indexer calls for every file
// (sections 5.3 and 5.4).

const { matchRel } = require('./deny');
const chunk = require('./chunk');
const dates = require('./dates');

const DEFAULT_ENTRY = '^(\\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) |## )';
const DEFAULT_CHUNK = { chars: 1500, overlap: 200, minChars: 300 };
const HEADER_MAX_LINES = 80;
const LOG_HEAD_DATE_LINES = 12;
const HEAD_DATE_LINES = 30;
const ENTRY_DATE_CHARS = 20;
const TITLE_MAX = 120;
const STAMP_MAX = 24;
const STAMP_WITHIN = 40;

const BLANK = /^\s*$/;
const TITLE2 = /^## /;
const TOP_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const INDENTED = /^[ \t]/;
// Like chunk.FENCE at any indentation: a backtick fence's info string may not hold a backtick.
const ANY_FENCE = /^\s*(`{3,}(?![^`]*`)|~{3,})/;

const reCache = new Map();

// A rule's regex from its source string; null when it does not compile (doctor reports it).
function ruleRegex(src) {
  if (typeof src !== 'string' || src === '') return null;
  if (reCache.has(src)) return reCache.get(src);
  let re = null;
  try { re = new RegExp(src); } catch { re = null; }
  reCache.set(src, re);
  return re;
}

// First record rule for a file. rel: path below the source root with "/"; source: the effective source name
// (after sourceByName). name is only used when rel is missing.
function findRule(cfg, { name, rel, source } = {}) {
  const rules = (cfg && Array.isArray(cfg.records)) ? cfg.records : [];
  const r = String(rel !== undefined && rel !== null ? rel : name || '').replace(/\\/g, '/');
  for (const rule of rules) {
    if (!rule || (rule.type !== 'log' && rule.type !== 'list') || typeof rule.match !== 'string') continue;
    if (!matchRel(rule.match, r)) continue;
    if (rule.atRoot && r.includes('/')) continue;
    if (rule.source && rule.source !== source) continue;
    return rule;
  }
  return null;
}

// ---- script headers ----

const SHEBANG = /^#!/;
const ECHO_OFF = /^\s*@?echo\s+off\s*$/i;
const USE_STRICT = /^\s*(['"])use strict\1;?\s*$/;
const LINE_COMMENT = /^\s*(?:#|\/\/|::|@?rem(?:\s|$))/i;
const PS_OPEN = /^\s*<#/;
const C_OPEN = /^\s*\/\*/;
const DOC_OPEN = /^\s*(?:[rRuUbBfF]{1,2})?("""|''')/;

// Index of the line holding `close`, searching line i from column `from`, then the following lines; capped.
function findClose(lines, i, from, close, limit) {
  if (lines[i].indexOf(close, from) >= 0) return i;
  for (let j = i + 1; j < limit; j++) if (lines[j].includes(close)) return j;
  return limit - 1;
}

// The leading comment block of a script, at most 80 lines; the body is never returned.
function headerChunk(input) {
  const lines = Array.isArray(input) ? input : chunk.splitLines(input);
  let i = 0;
  const skipBlank = () => { while (i < lines.length && BLANK.test(lines[i])) i++; };
  skipBlank();
  if (i < lines.length && ECHO_OFF.test(lines[i])) { i++; skipBlank(); }
  let start = i;
  let limit = Math.min(lines.length, start + HEADER_MAX_LINES);
  let last = -1;
  let content = false;
  while (i < limit) {
    const line = lines[i];
    if (BLANK.test(line)) { i++; continue; }
    if (i === start && SHEBANG.test(line)) { last = i++; continue; }
    if (!content && USE_STRICT.test(line)) {
      // CommonJS files put 'use strict' above their header comment: the header starts after it.
      i++;
      skipBlank();
      start = i;
      limit = Math.min(lines.length, start + HEADER_MAX_LINES);
      last = -1;
      continue;
    }
    let m = PS_OPEN.exec(line);
    if (m) { last = findClose(lines, i, m[0].length, '#>', limit); content = true; i = last + 1; continue; }
    m = C_OPEN.exec(line);
    if (m) { last = findClose(lines, i, m[0].length, '*/', limit); content = true; i = last + 1; continue; }
    m = DOC_OPEN.exec(line);
    if (m) {
      // A docstring ends the header: what follows it is the body.
      last = findClose(lines, i, m[0].length, m[1], limit);
      content = true;
      break;
    }
    if (LINE_COMMENT.test(line)) { last = i++; content = true; continue; }
    break;
  }
  if (!content) return null;
  return { start: start + 1, end: last + 1, text: lines.slice(start, last + 1).join('\n') };
}

// ---- shared helpers ----

// Split a unit longer than `chars` (by lines, then sentences) and drop blank lines at the edges of each piece.
function splitUnit(unit, chars) {
  const out = [];
  for (const p of chunk.splitBlock(unit, chars)) {
    if (p.end > p.start) {
      const ls = p.text.split('\n');
      if (ls.length === p.end - p.start + 1) {
        let a = 0;
        let b = ls.length - 1;
        while (a < b && BLANK.test(ls[a])) a++;
        while (b > a && BLANK.test(ls[b])) b--;
        // A piece of only blank lines (between two long lines) is dropped, like a blank single line.
        if (a === b && BLANK.test(ls[a])) continue;
        out.push({ ...p, start: p.start + a, end: p.start + b, text: ls.slice(a, b + 1).join('\n') });
        continue;
      }
    }
    if (!BLANK.test(p.text)) out.push(p);
  }
  return out;
}

// Trim blank lines at the end of lines[a..b] (0-based, inclusive); returns the new b.
function trimEnd(lines, a, b) {
  while (b > a && BLANK.test(lines[b])) b--;
  return b;
}

function frontMatterEnd(lines) {
  if (!lines.length || !/^---\s*$/.test(lines[0])) return -1;
  for (let j = 1; j < Math.min(lines.length, 500); j++) if (/^(---|\.\.\.)\s*$/.test(lines[j])) return j;
  return -1;
}

function chunkOpts(cfg) {
  const c = (cfg && cfg.chunk) || {};
  return {
    chars: c.chars > 0 ? c.chars : DEFAULT_CHUNK.chars,
    overlap: c.overlap > 0 ? c.overlap : DEFAULT_CHUNK.overlap,
    minChars: c.minChars > 0 ? c.minChars : DEFAULT_CHUNK.minChars,
  };
}

// Markdown chunks dated by section 5.4; shared by plain files and the head of a log.
function markdownChunks(lines, ctx, headDate) {
  const { chunks, front } = chunk.chunkMarkdown(lines, ctx.opts);
  const out = chunks.map((c) => {
    const d = dates.chunkDate({
      text: c.text, trail: c.trail, inHeadings: c.inHeadings, relpath: ctx.relpath, fromBody: ctx.fromBody,
      headDate, toolMs: ctx.toolMs, toolSrc: ctx.toolSrc, mtimeMs: ctx.mtimeMs,
    });
    return { start: c.start, end: c.end, text: c.text, heading: c.trail.join(' > '), date: d.date, dateSrc: d.src, toolDate: ctx.toolDate };
  });
  return { chunks: out, front };
}

// ---- log: an append-only file ----

function entryLines(lines, re) {
  const out = [];
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) out.push(i);
  return out;
}

function titleOf(line) {
  return chunk.headingTitle(line.slice(3)).slice(0, TITLE_MAX);
}

function stampOf(line) {
  const k = line.indexOf(': ');
  return (k >= 0 ? line.slice(0, k) : line).trim().slice(0, STAMP_MAX).trim();
}

function chunkLog(lines, re, ctx) {
  const starts = entryLines(lines, re);
  const first = starts.length ? starts[0] : lines.length;
  const headLines = lines.slice(0, first);
  const headDate = dates.clamp(dates.firstDate(headLines.slice(0, LOG_HEAD_DATE_LINES).join('\n'), ctx.mtimeMs), ctx.mtimeMs);
  const out = [];
  let front = null;
  if (first > 0) {
    // Without a date in its first 12 lines the head is dated like any Markdown file.
    const mdHead = headDate ? null : dates.firstDate(headLines.slice(0, HEAD_DATE_LINES).join('\n'), ctx.mtimeMs, { withYear: true });
    const md = markdownChunks(headLines, ctx, mdHead);
    front = md.front;
    for (const c of md.chunks) {
      out.push(headDate ? { ...c, date: headDate, dateSrc: 'log', toolDate: headDate } : c);
    }
  }
  // The last "## " title at or before each line.
  let title = null;
  let titleAt = 0;
  const titleBefore = (idx) => {
    for (; titleAt <= idx; titleAt++) if (TITLE2.test(lines[titleAt])) title = titleOf(lines[titleAt]);
    return title;
  };
  let date = headDate;
  for (let k = 0; k < starts.length; k++) {
    const a = starts[k];
    const b = trimEnd(lines, a, (k + 1 < starts.length ? starts[k + 1] : lines.length) - 1);
    const line = lines[a];
    const own = dates.firstDate(line.slice(0, ENTRY_DATE_CHARS), ctx.mtimeMs);
    if (own) date = dates.clamp(own, ctx.mtimeMs);
    const t = titleBefore(a);
    // A "## " entry is its own title; a stamp would only repeat it.
    const heading = TITLE2.test(line) ? t : (t ? t + ' > ' + stampOf(line) : stampOf(line));
    const fields = date
      ? { heading, date, dateSrc: 'log', toolDate: date }
      : { heading, date: ctx.toolDate, dateSrc: ctx.toolDate ? ctx.toolSrc || 'mtime' : null, toolDate: ctx.toolDate };
    const unit = { type: 'entry', start: a + 1, end: b + 1, text: lines.slice(a, b + 1).join('\n') };
    for (const p of splitUnit(unit, ctx.opts.chars)) out.push({ start: p.start, end: p.end, text: p.text, ...fields });
  }
  return { chunks: out, front };
}

// 1-based start line of the last entry in the old content of a log file, or null when it has none (section 5.8).
function logTailStart(oldText, rule) {
  const re = ruleRegex((rule && rule.entry) || DEFAULT_ENTRY);
  if (!re) return null;
  const starts = entryLines(chunk.splitLines(oldText || ''), re);
  return starts.length ? starts[starts.length - 1] + 1 : null;
}

// ---- list: an overwritten status file ----

// The stamp's date when the stamp is in the first `stampWithin` lines, else null (the file is then Markdown).
function listStamp(lines, rule, mtimeMs) {
  const re = ruleRegex(rule.stamp);
  if (!re) return null;
  const within = Number.isInteger(rule.stampWithin) && rule.stampWithin > 0 ? rule.stampWithin : STAMP_WITHIN;
  for (let i = 0; i < Math.min(lines.length, within); i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const d = dates.firstDate(m[1] !== undefined ? m[1] : m[0], mtimeMs);
    if (d) return dates.clamp(d, mtimeMs);
  }
  return null;
}

// Closing line of a fence opened at line i (any indentation), or the last line.
function fenceClose(lines, i, fence) {
  const close = new RegExp('^\\s*' + (fence[0] === '`' ? '`' : '~') + '{' + fence.length + ',}\\s*$');
  let j = i + 1;
  while (j < lines.length && !close.test(lines[j])) j++;
  return Math.min(j, lines.length - 1);
}

// Units of a list file: front matter, each top-level item with its indented lines, each prose paragraph and each
// fenced block. Headings are not units; they build the trail.
function listUnits(lines) {
  const units = [];
  const stack = [];
  const trail = () => stack.map((s) => s.title);
  const add = (type, a, b) => units.push({ type, start: a + 1, end: b + 1, text: lines.slice(a, b + 1).join('\n'), trail: trail() });
  let i = 0;
  const fm = frontMatterEnd(lines);
  if (fm > 0) { add('front', 0, fm); i = fm + 1; }
  while (i < lines.length) {
    const line = lines[i];
    if (BLANK.test(line)) { i++; continue; }
    let f = chunk.FENCE.exec(line);
    if (f) { const e = fenceClose(lines, i, f[1]); add('code', i, e); i = e + 1; continue; }
    const h = chunk.HEADING.exec(line);
    if (h) {
      const level = h[1].length;
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title: chunk.headingTitle(h[2]) });
      i++;
      continue;
    }
    if (TOP_ITEM.test(line)) {
      let last = i;
      let j = i + 1;
      while (j < lines.length) {
        const l = lines[j];
        if (BLANK.test(l)) { j++; continue; }
        if (!INDENTED.test(l)) break;
        f = ANY_FENCE.exec(l);
        last = f ? fenceClose(lines, j, f[1]) : j;
        j = last + 1;
      }
      add('list', i, last);
      i = last + 1;
      continue;
    }
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j];
      if (BLANK.test(l) || TOP_ITEM.test(l) || chunk.HEADING.test(l) || chunk.FENCE.test(l)) break;
      j++;
    }
    add('para', i, j - 1);
    i = j;
  }
  return units;
}

function chunkList(lines, stamp, ctx) {
  const out = [];
  for (const u of listUnits(lines)) {
    const heading = u.trail.join(' > ');
    for (const p of splitUnit(u, ctx.opts.chars)) {
      out.push({ start: p.start, end: p.end, text: p.text, heading, date: stamp, dateSrc: 'list', toolDate: stamp });
    }
  }
  const fm = frontMatterEnd(lines);
  return { chunks: out, front: fm > 0 ? chunk.parseFrontMatter(lines.slice(1, fm)) : null };
}

// ---- the dispatcher ----

// Chunks of one file. input: {text, relpath, source, isHeader, cfg, mtimeMs, toolMs, toolSrc, fromLine}.
// fromLine (optional, 1-based): only chunks starting at or after it are returned (log appends, section 5.8).
// Returns {chunks: [{start, end, text, heading, date, dateSrc, toolDate}], superseded, ruleType, rule}.
function chunkDoc(input) {
  const cfg = input.cfg || {};
  const text = String(input.text === undefined || input.text === null ? '' : input.text).replace(/^\uFEFF/, '');
  const lines = chunk.splitLines(text);
  const relpath = String(input.relpath || '').replace(/\\/g, '/');
  const ctx = {
    opts: chunkOpts(cfg),
    relpath,
    fromBody: (cfg.dates && cfg.dates.fromBody) || [],
    mtimeMs: input.mtimeMs,
    toolMs: input.toolMs,
    toolSrc: input.toolSrc || 'mtime',
    toolDate: input.toolMs ? dates.fmtMs(input.toolMs) : null,
  };
  let res;
  let ruleType;
  let rule = null;
  if (input.isHeader) {
    ruleType = 'header';
    const h = headerChunk(lines);
    const chunks = [];
    if (h) {
      const hl = h.text.split('\n');
      const headDate = dates.firstDate(hl.slice(0, HEAD_DATE_LINES).join('\n'), ctx.mtimeMs, { withYear: true });
      const d = dates.chunkDate({
        text: h.text, trail: [], inHeadings: [], relpath, fromBody: ctx.fromBody, headDate,
        toolMs: ctx.toolMs, toolSrc: ctx.toolSrc, mtimeMs: ctx.mtimeMs,
      });
      chunks.push({ start: h.start, end: h.end, text: h.text, heading: '', date: d.date, dateSrc: d.src, toolDate: ctx.toolDate });
    }
    res = { chunks, front: null };
  } else {
    const found = findRule(cfg, { rel: relpath, source: input.source });
    if (found && found.type === 'log') {
      const re = ruleRegex(found.entry || DEFAULT_ENTRY);
      if (re) { rule = found; ruleType = 'log'; res = chunkLog(lines, re, ctx); }
    } else if (found && found.type === 'list') {
      const stamp = listStamp(lines, found, ctx.mtimeMs);
      if (stamp) { rule = found; ruleType = 'list'; res = chunkList(lines, stamp, ctx); }
    }
    if (!res) {
      ruleType = 'markdown';
      const headDate = dates.firstDate(lines.slice(0, HEAD_DATE_LINES).join('\n'), ctx.mtimeMs, { withYear: true });
      res = markdownChunks(lines, ctx, headDate);
    }
  }
  let chunks = res.chunks;
  if (input.fromLine > 1) chunks = chunks.filter((c) => c.start >= input.fromLine);
  return { chunks, superseded: chunk.isSuperseded(res.front), ruleType, rule };
}

module.exports = {
  DEFAULT_ENTRY, findRule, headerChunk, logTailStart, chunkDoc, listUnits, listStamp, ruleRegex,
};
