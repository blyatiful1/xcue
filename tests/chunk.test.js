'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const chunk = require('../scripts/lib/chunk');
const config = require('../scripts/lib/config');

let home;
let savedHome;

beforeEach(() => {
  savedHome = process.env.XCUE_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
  fs.mkdirSync(path.join(home, 'index'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.XCUE_HOME; else process.env.XCUE_HOME = savedHome;
  rmTree(home);
});

const blocksOf = (text) => chunk.parseBlocks(chunk.splitLines(text)).blocks.map((b) => [b.type, b.start, b.end]);
const words = (n, w = 'word') => Array.from({ length: n }, (_, i) => w + i).join(' ');
const sized = (n, c = 'x') => c.repeat(n);
const ranges = (chunks) => chunks.map((c) => [c.start, c.end]);

test('block rules: fences, headings, tables, list items, paragraphs, blank lines', () => {
  const md = [
    '# Top',                 // 1
    '',                      // 2
    'Para one line',         // 3
    'continues here',        // 4
    '',                      // 5
    '- item one',            // 6
    '  continuation',        // 7
    'lazy continuation',     // 8
    '* item two',            // 9
    '+ item three',          // 10
    '1. numbered',           // 11
    '2) paren',              // 12
    '',                      // 13
    '| a | b |',             // 14
    '|---|---|',             // 15
    '| 1 | 2 |',             // 16
    'after table',           // 17
    '```js',                 // 18
    '# not a heading',       // 19
    '',                      // 20
    '- not an item',         // 21
    '```',                   // 22
    '~~~',                   // 23
    '```',                   // 24
    'inside tilde',          // 25
    '~~~',                   // 26
    '## Sub ##',             // 27
    'text',                  // 28
    '#hashtag is text',      // 29
  ].join('\n');
  assert.deepEqual(blocksOf(md), [
    ['heading', 1, 1], ['para', 3, 4], ['list', 6, 8], ['list', 9, 9], ['list', 10, 10], ['list', 11, 11],
    ['list', 12, 12], ['table', 14, 16], ['para', 17, 17], ['code', 18, 22], ['code', 23, 26], ['heading', 27, 27],
    ['para', 28, 29],
  ]);
});

test('an unclosed fence runs to the end; a fence closes only with its own character and length', () => {
  assert.deepEqual(blocksOf('a\n\n```\ncode\n\n# x'), [['para', 1, 1], ['code', 3, 6]]);
  assert.deepEqual(blocksOf('````\n```\nstill code\n````\nafter'), [['code', 1, 4], ['para', 5, 5]]);
  assert.deepEqual(blocksOf('~~~\n```\n~~~~\nafter'), [['code', 1, 3], ['para', 4, 4]]);
});

test('the heading trail is a stack by level', () => {
  const { blocks, trail } = chunk.parseBlocks(chunk.splitLines('# A\n## B\n### C\ntext\n## D\ntext\n# E'));
  const t = blocks.map((b) => b.trail.join(' > '));
  assert.deepEqual(t, ['A', 'A > B', 'A > B > C', 'A > B > C', 'A > D', 'A > D', 'E']);
  assert.deepEqual(trail, ['E']);
  assert.equal(chunk.headingTitle('Sub ##'), 'Sub');
  assert.equal(chunk.headingTitle('C#'), 'C#');
  assert.equal(chunk.headingTitle('  Spaced  '), 'Spaced');
});

test('blocks are packed until the next would pass chars', () => {
  const opts = { chars: 100, overlap: 20, minChars: 30 };
  const md = [sized(40, 'a'), sized(40, 'b'), sized(40, 'c')].join('\n\n');
  const { chunks } = chunk.chunkMarkdown(md, opts);
  assert.deepEqual(ranges(chunks), [[1, 3], [5, 5]]);
  assert.equal(chunks[0].text, sized(40, 'a') + '\n\n' + sized(40, 'b'));
  const fits = chunk.chunkMarkdown([sized(49, 'a'), sized(49, 'b')].join('\n\n'), opts).chunks;
  assert.equal(fits.length, 1, '49 + 2 + 49 = 100 fits');
});

test('a heading starts a new chunk only when the current one has at least minChars', () => {
  const opts = { chars: 100, overlap: 20, minChars: 30 };
  const short = chunk.chunkMarkdown(['# A', sized(10), '## B', sized(10)].join('\n\n'), opts).chunks;
  assert.deepEqual(ranges(short), [[1, 7]], 'a short section is packed with the next one');
  assert.deepEqual(short[0].inHeadings, ['A', 'B']);
  const long = chunk.chunkMarkdown(['# A', sized(40), '## B', sized(10)].join('\n\n'), opts).chunks;
  assert.deepEqual(ranges(long), [[1, 3], [5, 7]]);
  assert.deepEqual(long[1].trail, ['A', 'B']);
  assert.deepEqual(long[1].inHeadings, ['B']);
  assert.deepEqual(long[0].trail, ['A']);
});

test('overlap: the previous short block is carried into the next chunk; size can reach chars + overlap + 2', () => {
  const opts = { chars: 100, overlap: 20, minChars: 30 };
  const carry = chunk.chunkMarkdown([sized(60, 'a'), sized(15, 'b'), sized(60, 'c')].join('\n\n'), opts).chunks;
  assert.deepEqual(ranges(carry), [[1, 3], [3, 5]]);
  assert.equal(carry[1].text, sized(15, 'b') + '\n\n' + sized(60, 'c'));
  // The reference's overflow: no second size test after the carry.
  const over = chunk.chunkMarkdown([sized(78, 'a'), sized(20, 'b'), sized(100, 'c'), 'tail'].join('\n\n'), opts).chunks;
  assert.deepEqual(ranges(over), [[1, 3], [3, 5], [7, 7]]);
  assert.equal(over[1].text.length, 122);
  assert.equal(over[1].text.length, opts.chars + opts.overlap + 2);
  // A block over the overlap size, or a heading, is never carried.
  const noCarry = chunk.chunkMarkdown([sized(60, 'a'), sized(21, 'b'), sized(60, 'c')].join('\n\n'), opts).chunks;
  assert.deepEqual(ranges(noCarry), [[1, 3], [5, 5]]);
  // The heading-only chunk is dropped, and the heading is not carried into the next chunk.
  const heading = chunk.chunkMarkdown([sized(60, 'a'), '## H', sized(98, 'c')].join('\n\n'), opts).chunks;
  assert.deepEqual(ranges(heading), [[1, 1], [5, 5]]);
});

test('a long table is split by lines with its header repeated', () => {
  const rows = Array.from({ length: 10 }, (_, i) => `| row ${i} | value ${i} padded |`);
  const md = ['| name | value |', '|------|-------|', ...rows].join('\n');
  const pieces = chunk.splitBlock(chunk.parseBlocks(chunk.splitLines(md)).blocks[0], 100);
  assert.ok(pieces.length >= 3);
  assert.equal(pieces[0].start, 1);
  for (const p of pieces) {
    assert.ok(p.text.length <= 100, p.text);
    assert.ok(p.text.startsWith('| name | value |\n|------|-------|'));
  }
  for (const p of pieces.slice(1)) assert.ok(p.start >= 3, 'the line range covers only the rows');
  assert.equal(pieces[pieces.length - 1].end, 12);
  // Every row is in exactly one piece.
  const all = pieces.map((p) => p.text).join('\n');
  for (const r of rows) assert.equal(all.split(r).length - 1, 1);
});

test('a long line is split by sentences, a long sentence at a space, a long word hard', () => {
  const sentences = Array.from({ length: 10 }, (_, i) => `Sentence number ${i} ends here.`).join(' ');
  const s = chunk.splitText(sentences, 100);
  assert.ok(s.length > 1);
  for (const p of s) {
    assert.ok(p.length <= 100);
    assert.match(p, /^Sentence number \d+ ends here\./);
    assert.match(p, /ends here\.$/);
  }
  assert.equal(s.join(' '), sentences);
  const long = chunk.splitText(words(60), 100);
  for (const p of long) assert.ok(p.length <= 100 && !p.startsWith(' ') && !p.endsWith(' '), p);
  assert.equal(long.join(' '), words(60));
  const hard = chunk.splitText(sized(250), 100);
  assert.deepEqual(hard.map((p) => p.length), [100, 100, 50]);
  assert.deepEqual(chunk.splitText('short', 100), ['short']);
});

test('a multi-line block is split by lines; a single line by sentences, keeping its line number', () => {
  const lines = Array.from({ length: 8 }, (_, i) => `line ${i} ` + sized(30, 'z'));
  const block = { type: 'para', start: 5, end: 12, text: lines.join('\n') };
  const pieces = chunk.splitBlock(block, 100);
  assert.deepEqual(pieces.map((p) => [p.start, p.end]), [[5, 6], [7, 8], [9, 10], [11, 12]]);
  const one = { type: 'para', start: 3, end: 3, text: Array.from({ length: 8 }, (_, i) => `This is sentence ${i}.`).join(' ') + ' ' + sized(80, 'q') };
  for (const p of chunk.splitBlock(one, 50)) {
    assert.equal(p.start, 3);
    assert.equal(p.end, 3);
    assert.ok(p.text.length <= 50);
  }
  assert.deepEqual(chunk.splitBlock({ type: 'para', start: 1, end: 1, text: 'tiny' }, 50).length, 1);
});

test('a chunk holding only headings is dropped unless it is the first', () => {
  const opts = { chars: 100, overlap: 20, minChars: 30 };
  const md = ['# Title', sized(98, 'a'), sized(50, 'b'), '## Lonely', sized(98, 'c')].join('\n\n');
  const { chunks } = chunk.chunkMarkdown(md, opts);
  assert.deepEqual(ranges(chunks), [[1, 1], [3, 3], [5, 5], [9, 9]]);
  assert.equal(chunks[0].text, '# Title');
  assert.ok(!chunks.some((c) => c.text === '## Lonely'));
  assert.deepEqual(chunks[3].trail, ['Title', 'Lonely'], 'the dropped heading still names the next chunk');
});

test('line ranges are 1-based and counted after removing CR', () => {
  const lf = '# A\n\npara\nmore\n\n- item\n\n| t |\n| - |\n';
  const crlf = lf.replace(/\n/g, '\r\n');
  const opts = { chars: 20, overlap: 2, minChars: 3 };
  const a = chunk.chunkMarkdown(lf, opts).chunks;
  const b = chunk.chunkMarkdown(crlf, opts).chunks;
  assert.deepEqual(ranges(a), ranges(b));
  assert.deepEqual(ranges(a), [[1, 4], [6, 9]]);
  assert.ok(!b.some((c) => c.text.includes('\r')));
  assert.deepEqual(chunk.splitLines('a\r\nb\rc\n'), ['a', 'bc', '']);
});

test('front matter is part of the first chunk; superseded_by and status mark the doc', () => {
  const md = ['---', 'title: "Old plan"', 'superseded_by: notes/PLAN-2.md', 'Status: draft', '---', '# Plan', 'text'].join('\n');
  const { chunks, front } = chunk.chunkMarkdown(md, config.DEFAULTS.chunk);
  assert.equal(chunks[0].start, 1);
  assert.ok(chunks[0].text.startsWith('---\ntitle'));
  assert.deepEqual(front, { title: 'Old plan', superseded_by: 'notes/PLAN-2.md', status: 'draft' });
  assert.equal(chunk.isSuperseded(front), true);
  assert.equal(chunk.isSuperseded({ status: 'Superseded' }), true);
  assert.equal(chunk.isSuperseded(chunk.parseFrontMatter(['status: "superseded"'])), true);
  assert.equal(chunk.isSuperseded({ status: 'current' }), false);
  assert.equal(chunk.isSuperseded({ superseded_by: '' }), false);
  assert.equal(chunk.isSuperseded(null), false);
  // "..." also closes front matter; without a closing line there is none.
  assert.deepEqual(chunk.chunkMarkdown('---\nstatus: superseded\n...\ntext', config.DEFAULTS.chunk).front, { status: 'superseded' });
  assert.equal(chunk.chunkMarkdown('---\nstatus: superseded\ntext', config.DEFAULTS.chunk).front, null);
  assert.equal(chunk.chunkMarkdown('text\n---\nstatus: superseded\n---', config.DEFAULTS.chunk).front, null);
  // Only at the top of the file.
  assert.equal(chunk.parseBlocks(['---', 'a: b', '---'], { base: 10 }).front, null);
});

test('parseBlocks base and trail continue a part of a file', () => {
  const { blocks } = chunk.parseBlocks(['text', '## Sub', 'more'], { base: 9, trail: ['Top'] });
  assert.deepEqual(blocks.map((b) => [b.type, b.start, b.end, b.trail.join(' > ')]),
    [['para', 10, 10, 'Top'], ['heading', 11, 11, 'Top > Sub'], ['para', 12, 12, 'Top > Sub']]);
});

test('random documents: ranges are sound and chunks stay within chars + overlap + 2', () => {
  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const opts = config.DEFAULTS.chunk;
  for (let doc = 0; doc < 150; doc++) {
    const out = [];
    const n = 5 + rnd(60);
    for (let i = 0; i < n; i++) {
      const k = rnd(8);
      if (k === 0) out.push('#'.repeat(1 + rnd(4)) + ' Heading ' + i);
      else if (k === 1) out.push('```', ...Array.from({ length: 1 + rnd(30) }, () => words(1 + rnd(12), 'code')), '```');
      else if (k === 2) out.push('| h | v |', '|---|---|', ...Array.from({ length: 1 + rnd(60) }, (_, j) => `| ${j} | ${words(1 + rnd(8))} |`));
      else if (k === 3) out.push('- ' + words(1 + rnd(30)), '  ' + words(rnd(20)));
      else if (k === 4) out.push(Array.from({ length: 1 + rnd(40) }, (_, j) => `Sentence ${j} of a long line.`).join(' '));
      else if (k === 5) out.push(words(1 + rnd(400)));
      else out.push(words(1 + rnd(40)), words(1 + rnd(40)));
      if (rnd(3)) out.push('');
    }
    const lines = out;
    const { chunks } = chunk.chunkMarkdown(lines.join(rnd(2) ? '\n' : '\r\n'), opts);
    assert.ok(chunks.length > 0);
    let prevStart = 0;
    const covered = new Set();
    for (const c of chunks) {
      assert.ok(c.start >= 1 && c.start <= c.end && c.end <= lines.length, `range ${c.start}-${c.end}`);
      assert.ok(lines[c.start - 1].trim() !== '' && lines[c.end - 1].trim() !== '', 'ranges start and end on text');
      assert.ok(c.start >= prevStart, 'chunks are in file order');
      assert.ok(c.text.length <= opts.chars + opts.overlap + 2, `size ${c.text.length}`);
      prevStart = c.start;
      for (let l = c.start; l <= c.end; l++) covered.add(l);
    }
    lines.forEach((l, i) => {
      if (l.trim() !== '' && !chunk.HEADING.test(l)) assert.ok(covered.has(i + 1), `line ${i + 1} is in a chunk`);
    });
  }
});
