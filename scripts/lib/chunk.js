'use strict';
// Markdown chunker (section 5.3). Ported to give the reference engine's line ranges.

function splitLines(text) {
  return String(text).replace(/\r/g, '').split('\n');
}

const BLANK = /^\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const TABLE = /^\s{0,3}\|/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

function headingTitle(raw) {
  return String(raw || '').replace(/[ \t]+#+$/, '').trim();
}

function parseFrontMatter(lines) {
  const fm = {};
  for (const line of lines) {
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (m) fm[m[1].toLowerCase()] = m[2].replace(/^["']|["']$/g, '');
  }
  return fm;
}

function isSuperseded(fm) {
  if (!fm) return false;
  if (fm.superseded_by && fm.superseded_by.trim() !== '') return true;
  return /^superseded$/i.test(String(fm.status || '').trim());
}

// Find the closing fence for an opening fence line; returns the index of the closing line or the last line.
function fenceEnd(lines, i, fence) {
  const ch = fence[0] === '`' ? '`' : '~';
  const closeRe = new RegExp('^ {0,3}' + ch + '{' + fence.length + ',}\\s*$');
  let j = i + 1;
  while (j < lines.length && !closeRe.test(lines[j])) j++;
  return Math.min(j, lines.length - 1);
}

// Lines to blocks. Each block: { type, start, end, text, trail, level?, title? }; line numbers are 1-based.
// opts.base: index of lines[0] in the whole file (0-based). opts.trail: heading stack to start from.
function parseBlocks(lines, opts = {}) {
  const base = opts.base || 0;
  const blocks = [];
  const stack = (opts.trail || []).map((t, i) => ({ level: i + 1, title: t }));
  const trailNow = () => stack.map((s) => s.title);
  let front = null;
  let cur = null;
  const close = () => {
    if (!cur) return;
    blocks.push({ type: cur.type, start: cur.start, end: cur.start + cur.lines.length - 1, text: cur.lines.join('\n'), trail: trailNow() });
    cur = null;
  };
  let i = 0;
  if (opts.frontMatter !== false && base === 0 && lines.length && /^---\s*$/.test(lines[0])) {
    for (let j = 1; j < Math.min(lines.length, 500); j++) {
      if (/^(---|\.\.\.)\s*$/.test(lines[j])) {
        front = parseFrontMatter(lines.slice(1, j));
        blocks.push({ type: 'front', start: 1, end: j + 1, text: lines.slice(0, j + 1).join('\n'), trail: [] });
        i = j + 1;
        break;
      }
    }
  }
  for (; i < lines.length; i++) {
    const line = lines[i];
    const n = base + i + 1;
    if (BLANK.test(line)) { close(); continue; }
    const f = FENCE.exec(line);
    if (f) {
      close();
      const end = fenceEnd(lines, i, f[1]);
      blocks.push({ type: 'code', start: n, end: base + end + 1, text: lines.slice(i, end + 1).join('\n'), trail: trailNow() });
      i = end;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      close();
      const level = h[1].length;
      const title = headingTitle(h[2]);
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title });
      blocks.push({ type: 'heading', start: n, end: n, text: line, level, title, trail: trailNow() });
      continue;
    }
    if (TABLE.test(line)) {
      if (!cur || cur.type !== 'table') { close(); cur = { type: 'table', start: n, lines: [] }; }
      cur.lines.push(line);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      close();
      cur = { type: 'list', start: n, lines: [line] };
      continue;
    }
    if (cur && (cur.type === 'para' || cur.type === 'list')) { cur.lines.push(line); continue; }
    close();
    cur = { type: 'para', start: n, lines: [line] };
  }
  close();
  return { blocks, front, trail: trailNow() };
}

// Split a text into pieces of at most `chars`: by sentences, and a sentence over the limit at a space.
function splitText(text, chars) {
  if (text.length <= chars) return [text];
  const sentences = text.split(/(?<=[.!?])\s+/);
  const out = [];
  let cur = '';
  const pushLong = (s) => {
    let rest = s;
    while (rest.length > chars) {
      let cut = rest.lastIndexOf(' ', chars);
      if (cut <= 0) cut = chars;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^ +/, '');
    }
    return rest;
  };
  for (const s of sentences) {
    if (s.length > chars) {
      if (cur) { out.push(cur); cur = ''; }
      cur = pushLong(s);
      continue;
    }
    if (cur && cur.length + 1 + s.length > chars) { out.push(cur); cur = s; } else cur = cur ? cur + ' ' + s : s;
  }
  if (cur) out.push(cur);
  return out;
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

// Split a block longer than `chars`: multi-line blocks by lines (table header repeated), single lines by sentences.
function splitBlock(block, chars) {
  if (block.text.length <= chars) return [block];
  const ls = block.text.split('\n');
  const piece = (start, end, text) => ({ ...block, start, end, text });
  if (ls.length === 1) return splitText(ls[0], chars).map((t) => piece(block.start, block.end, t));
  const header = block.type === 'table' && ls.length >= 2 && isTableSeparator(ls[1]) ? ls.slice(0, 2).join('\n') : null;
  const out = [];
  let cur = [];
  let curStart = 0;
  let prefix = null;
  let size = 0;
  const flush = () => {
    if (!cur.length) return;
    const body = cur.join('\n');
    out.push(piece(curStart, curStart + cur.length - 1, prefix ? prefix + '\n' + body : body));
    cur = [];
    prefix = null;
    size = 0;
  };
  for (let i = 0; i < ls.length; i++) {
    const line = ls[i];
    const n = block.start + i;
    if (line.length > chars) {
      flush();
      for (const t of splitText(line, chars)) out.push(piece(n, n, t));
      continue;
    }
    if (cur.length && size + 1 + line.length > chars) flush();
    if (!cur.length) {
      curStart = n;
      if (header && i >= 2) { prefix = header; size = header.length; }
    }
    size += (cur.length || prefix ? 1 : 0) + line.length;
    cur.push(line);
  }
  flush();
  return out;
}

// Pack blocks into chunks (steps 3, 4 and 6). Chunk: { start, end, text, trail: [..], inHeadings: [..] }.
function pack(blocks, opts) {
  const { chars, overlap, minChars } = opts;
  const chunks = [];
  let cur = [];
  let size = 0;
  let trail = [];
  const emit = () => {
    if (!cur.length) return null;
    const last = cur[cur.length - 1];
    const onlyHeadings = cur.every((b) => b.type === 'heading');
    if (!onlyHeadings || chunks.length === 0) {
      chunks.push({
        start: cur[0].start,
        end: last.end,
        text: cur.map((b) => b.text).join('\n\n'),
        trail,
        inHeadings: cur.filter((b) => b.type === 'heading').map((b) => b.title),
      });
    }
    cur = [];
    size = 0;
    return last;
  };
  for (const b of blocks) {
    if (b.type === 'heading' && cur.length && size >= minChars) emit();
    if (cur.length && size + 2 + b.text.length > chars) {
      const prev = emit();
      if (b.type !== 'heading' && prev && prev.type !== 'heading' && prev.text.length <= overlap) {
        // Cut inside a section: carry the previous block. Like the reference, no second size test.
        cur = [prev, b];
        size = prev.text.length + 2 + b.text.length;
        trail = b.trail;
        continue;
      }
    }
    if (!cur.length) trail = b.trail;
    size += (cur.length ? 2 : 0) + b.text.length;
    cur.push(b);
  }
  emit();
  return chunks;
}

function chunkMarkdown(text, opts, extra = {}) {
  const lines = Array.isArray(text) ? text : splitLines(text);
  const { blocks, front } = parseBlocks(lines, extra);
  const pieces = [];
  for (const b of blocks) for (const p of splitBlock(b, opts.chars)) pieces.push(p);
  return { chunks: pack(pieces, opts), front };
}

module.exports = {
  splitLines, parseBlocks, splitText, splitBlock, pack, chunkMarkdown, parseFrontMatter, isSuperseded,
  headingTitle, isTableSeparator, FENCE, HEADING, fenceEnd,
};
