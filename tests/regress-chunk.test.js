'use strict';
// Regression tests for the chunk area review (chunking, records, dates and terms; sections 5.3 to 5.5).
process.env.TZ = 'UTC';

const { test } = require('node:test');
const { limit } = require('./portable');
const assert = require('node:assert/strict');

const chunk = require('../scripts/lib/chunk');
const records = require('../scripts/lib/records');
const { forms, terms, termList } = require('../scripts/lib/terms');

const MTIME = Date.parse('2026-12-02T10:00:00Z');
const OPTS = { chars: 1500, overlap: 200, minChars: 300 };
const LOG_RULE = { type: 'log', match: 'JOURNAL.md' };
const LIST_RULE = { type: 'list', match: 'STATUS*.md', stamp: '^\\*\\*Updated: (.+)\\*\\*' };

function doc(text, relpath, cfg = { records: [LOG_RULE, LIST_RULE] }) {
  return records.chunkDoc({ text, relpath, source: 'notes', cfg, mtimeMs: MTIME, toolMs: MTIME, toolSrc: 'mtime' });
}

function ms(fn) {
  const t = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}

// ---- chunk-1: no regex is quadratic in a run of spaces or tabs ----

test('chunk-1: heading, title, table separator and front matter regexes are linear in a whitespace run', () => {
  const sp = ' '.repeat(100000);
  const tab = '\t'.repeat(100000);
  const cases = [
    ['HEADING', () => chunk.HEADING.exec('# a' + sp + 'x')],
    ['HEADING tabs', () => chunk.HEADING.exec('## a' + tab + 'x')],
    ['headingTitle', () => chunk.headingTitle('a' + sp + 'x')],
    ['isTableSeparator', () => chunk.isTableSeparator('|--' + sp + 'x')],
    ['isTableSeparator cells', () => chunk.isTableSeparator('| -- |' + sp + '-- x')],
    ['parseFrontMatter', () => chunk.parseFrontMatter(['a: x' + sp + 'y'])],
    ['parseFrontMatter key', () => chunk.parseFrontMatter(['a' + sp + 'b: c'])],
    ['FENCE', () => chunk.FENCE.exec('```' + sp + 'x`')],
  ];
  for (const [name, fn] of cases) {
    const t = ms(fn);
    assert.ok(t < 1500, `${name} took ${t} ms`);
  }
});

test('chunk-1: headings keep their titles after the linear rewrite', () => {
  const title = (line) => {
    const h = chunk.HEADING.exec(line);
    return h ? chunk.headingTitle(h[2]) : null;
  };
  assert.equal(title('# Title'), 'Title');
  assert.equal(title('#   Title   '), 'Title');
  assert.equal(title('## Sub ##'), 'Sub');
  assert.equal(title('## Sub ##   '), 'Sub');
  assert.equal(title('## Sub\t##\t'), 'Sub');
  assert.equal(title('# C#'), 'C#');
  assert.equal(title('# ##'), '##', 'a closing run needs a space before it');
  assert.equal(title('#  ##'), '##');
  assert.equal(title('#'), '');
  assert.equal(title('#   '), '');
  assert.equal(title('   ### Three'), 'Three');
  assert.equal(title('#hashtag'), null);
  assert.equal(title('####### seven'), null);
  assert.equal(title('    # indented code'), null);
  assert.equal(chunk.headingTitle('Week 48 ##  '), 'Week 48');
  assert.equal(chunk.headingTitle(undefined), '');
});

test('chunk-1: front matter values and table separators keep their meaning', () => {
  assert.deepEqual(chunk.parseFrontMatter(['title:  "Old plan"  ', 'Status :draft', 'x-y_z: a b ', 'bad line', ' indented: no']),
    { title: 'Old plan', status: 'draft', 'x-y_z': 'a b' });
  for (const s of ['|---|---|', '| --- | :---: |', '---|---', '|:--|--:|', '  |----|  ', '--']) {
    assert.equal(chunk.isTableSeparator(s), true, s);
  }
  for (const s of ['| a | b |', '||', '|--|x|', '| - - |', '|', '', '|--||--|', '| :: |']) {
    assert.equal(chunk.isTableSeparator(s), false, s);
  }
});

test('chunk-1: a 1 MB adversarial line stays linear through chunkDoc (Markdown, list and log)', () => {
  const sp = ' '.repeat(1 << 20);
  const md = ['---', 'title: x' + sp + 'y', '---', '## Run' + sp + 'done', '', '| a | b |', '|--' + sp + 'x', '| 1 | 2 |', 'text'].join('\n');
  let t = ms(() => doc(md, 'PLAN.md'));
  assert.ok(t < 5000, `markdown took ${t} ms`);
  const list = ['**Updated: 2026-11-30**', '', '## Run' + sp + 'done', '- item', 'para'].join('\n');
  t = ms(() => doc(list, 'STATUS.md'));
  assert.ok(t < 5000, `list took ${t} ms`);
  const log = ['# Journal', '## Week' + sp + 'done', '24 Nov 2026: entry'].join('\n');
  t = ms(() => doc(log, 'JOURNAL.md'));
  assert.ok(t < 5000, `log took ${t} ms`);
});

// ---- chunk-2: no chunk of only blank lines ----

const long = (c) => (c + ' ').repeat(800).trim();

function assertOnText(text, chunks) {
  const lines = text.split('\n');
  for (const c of chunks) {
    assert.ok(c.text.trim() !== '', `chunk ${c.start}-${c.end} is blank`);
    assert.ok(lines[c.start - 1].trim() !== '' && lines[c.end - 1].trim() !== '', `chunk ${c.start}-${c.end} starts or ends on a blank line`);
  }
}

test('chunk-2: a log entry split by lines gives no blank chunk', () => {
  const text = ['# Journal', '24 Nov 2026: migration notes', long('a'), '', '', long('b'), '25 Nov 2026: next'].join('\n');
  const r = doc(text, 'JOURNAL.md');
  assert.equal(r.ruleType, 'log');
  assertOnText(text, r.chunks);
  assert.ok(r.chunks.some((c) => c.start === 6), 'the text after the blank lines is still indexed');
});

test('chunk-2: a list item split by lines gives no blank chunk', () => {
  const text = ['**Updated: 2026-11-30**', '', '- item one', '  ' + long('a'), '', '', '  ' + long('b'), '- item two'].join('\n');
  const r = doc(text, 'STATUS.md');
  assert.equal(r.ruleType, 'list');
  assertOnText(text, r.chunks);
});

test('chunk-2: a long fenced block in Markdown gives no chunk of only blank lines', () => {
  const text = ['```', 'a'.repeat(1500), '', '', 'b'.repeat(1500), '```'].join('\n');
  const { chunks } = chunk.chunkMarkdown(text, OPTS);
  for (const c of chunks) assert.ok(c.text.trim() !== '', `chunk ${c.start}-${c.end} is blank`);
  const one = ['```', 'a'.repeat(1500), '', 'b'.repeat(1500), '```'].join('\n');
  for (const c of chunk.chunkMarkdown(one, OPTS).chunks) assert.ok(c.text.trim() !== '', `chunk ${c.start}-${c.end} is blank`);
});

// ---- chunk-3: YAML null forms, comments and a block list in front matter ----

test('chunk-3: superseded_by null forms do not mark a doc superseded', () => {
  for (const v of ['null', 'Null', 'NULL', '~', '[]', '{}', '', '""', "''", '# not yet']) {
    const fm = chunk.parseFrontMatter(['superseded_by: ' + v]);
    assert.equal(chunk.isSuperseded(fm), false, v);
  }
  assert.equal(chunk.isSuperseded(chunk.parseFrontMatter(['superseded_by: notes/PLAN-2.md'])), true);
  assert.equal(chunk.isSuperseded(chunk.parseFrontMatter(['superseded_by: "notes/PLAN 2.md"'])), true);
  assert.equal(chunk.parseFrontMatter(['superseded_by: notes/a#b.md']).superseded_by, 'notes/a#b.md', 'a # inside a value stays');
});

test('chunk-3: a trailing comment and a block list are read', () => {
  assert.equal(chunk.isSuperseded(chunk.parseFrontMatter(['status: superseded # by PLAN-2'])), true);
  assert.equal(chunk.isSuperseded(chunk.parseFrontMatter(['status: "superseded" # by PLAN-2'])), true);
  assert.equal(chunk.parseFrontMatter(['title: "a # b" # c']).title, 'a # b');
  let fm = chunk.parseFrontMatter(['superseded_by:', '  - notes/NEW.md', '  - notes/OTHER.md', 'status: current']);
  assert.equal(fm.superseded_by, 'notes/NEW.md');
  assert.equal(fm.status, 'current');
  assert.equal(chunk.isSuperseded(fm), true);
  fm = chunk.parseFrontMatter(['superseded_by:', '- "notes/NEW.md"']);
  assert.equal(fm.superseded_by, 'notes/NEW.md');
  fm = chunk.parseFrontMatter(['superseded_by:', 'status: current']);
  assert.equal(chunk.isSuperseded(fm), false);
  // Through chunkDoc, for Markdown and for a list file.
  const md = ['---', 'superseded_by: null', 'status: current # kept', '---', '# Plan', 'text'].join('\n');
  assert.equal(doc(md, 'PLAN.md').superseded, false);
  const old = ['---', 'superseded_by:', '  - notes/PLAN-2.md', '---', '# Plan', 'text'].join('\n');
  assert.equal(doc(old, 'PLAN.md').superseded, true);
});

// ---- chunk-4: one-hyphen table separators ----

test('chunk-4: a separator cell needs only one hyphen', () => {
  for (const s of ['| - | - |', '|-|-|', '|:-:|:-:|', '| :- | -: |', '-|-']) assert.equal(chunk.isTableSeparator(s), true, s);
  const rows = Array.from({ length: 10 }, (_, i) => `| row ${i} | value ${i} padded |`);
  const md = ['| name | value |', '|-|-|', ...rows].join('\n');
  const pieces = chunk.splitBlock(chunk.parseBlocks(chunk.splitLines(md)).blocks[0], 100);
  assert.ok(pieces.length >= 3);
  for (const p of pieces) assert.ok(p.text.startsWith('| name | value |\n|-|-|'), p.text);
});

// ---- chunk-5: inline code at the start of a line is not a fence ----

test('chunk-5: a backtick line whose info string holds a backtick does not open a fence', () => {
  const md = ['# Setup', '', '```npm ci``` installs the tools.', '', '## Release 2026-11-20', 'text', '', '## Rollback', 'more'];
  const blocks = chunk.parseBlocks(md).blocks.map((b) => [b.type, b.start, b.end]);
  assert.deepEqual(blocks, [['heading', 1, 1], ['para', 3, 3], ['heading', 5, 5], ['para', 6, 6], ['heading', 8, 8], ['para', 9, 9]]);
  // Real fences still open: with an info string, a long backtick run, and a tilde fence whose info has backticks.
  assert.deepEqual(chunk.parseBlocks(['```js', '# no', '```', 'after']).blocks.map((b) => b.type), ['code', 'para']);
  assert.deepEqual(chunk.parseBlocks(['````', '```x``` y', '````', 'after']).blocks.map((b) => [b.type, b.start, b.end]),
    [['code', 1, 3], ['para', 4, 4]]);
  assert.deepEqual(chunk.parseBlocks(['~~~ `x`', '# no', '~~~', 'after']).blocks.map((b) => b.type), ['code', 'para']);
  const small = chunk.chunkMarkdown(md, { chars: 60, overlap: 20, minChars: 20 }).chunks;
  assert.deepEqual(small.map((c) => [c.start, c.end, c.trail.join(' > ')]),
    [[1, 3, 'Setup'], [5, 6, 'Setup > Release 2026-11-20'], [8, 9, 'Setup > Rollback']]);
  // The heading below the inline code still dates the chunk.
  const r = doc(md.join('\n'), 'PLAN.md');
  assert.deepEqual(r.chunks.map((c) => [c.date, c.dateSrc]), [['2026-11-20', 'heading']]);
});

test('chunk-5: the list rule does not open a fence on inline code either', () => {
  const text = ['**Updated: 2026-11-30**', '', '```npm ci``` installs the tools.', '', '## Open', '- item one',
    '  ```run``` this first', '  more', '- item two', '', '## Done', '- item three'].join('\n');
  const r = doc(text, 'STATUS.md');
  assert.equal(r.ruleType, 'list');
  assert.deepEqual(r.chunks.map((c) => [c.start, c.end, c.heading]), [
    [1, 1, ''], [3, 3, ''], [6, 8, 'Open'], [9, 9, 'Open'], [12, 12, 'Done'],
  ]);
});

// ---- chunk-6: UTF-16LE docs are decoded as Claude Code's Read decodes them ----

test('chunk-6: decodeText reads a UTF-16LE BOM, drops a UTF-8 BOM, else UTF-8', () => {
  const body = '# Runtime facts\r\n\r\nThe staging cluster uses kubeadm 1.31.\r\n';
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]);
  assert.equal(chunk.decodeText(le), body);
  assert.equal(chunk.decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)])), body);
  assert.equal(chunk.decodeText(Buffer.from(body)), body);
  assert.equal(chunk.decodeText(Buffer.from([0xff])), Buffer.from([0xff]).toString('utf8'));
  assert.equal(chunk.decodeText(Buffer.alloc(0)), '');
  const r = doc(chunk.decodeText(le), 'FACTS-RUNTIME.md');
  assert.deepEqual(r.chunks.map((c) => [c.start, c.end]), [[1, 3]]);
  assert.ok(termList(r.chunks[0].text).includes('kubeadm'));
});

// ---- chunk-8: path prefixes and version numbers stay linear ----

test('chunk-8: path prefixes are kept up to 260 characters, so forms grow linearly', () => {
  const tok = 'ab\\'.repeat(500) + 'ab';
  let f;
  const t = ms(() => { f = forms(tok); });
  const size = f.reduce((n, s) => n + s.length, 0);
  assert.ok(size < tok.length + 30000, `forms hold ${size} characters`);
  assert.ok(t < limit(200), `forms took ${t} ms`);
  assert.ok(f.includes(tok), 'the whole token is kept');
  assert.ok(f.includes('ab\\ab'));
  assert.ok(f.every((s) => s === tok || s.length <= 260), 'no prefix over 260 characters');
  // A path of up to 260 characters keeps every prefix.
  const segs = Array.from({ length: 30 }, (_, i) => 'seg' + i);
  const p = segs.join('\\');
  assert.ok(p.length < 260);
  const pf = forms(p);
  for (let i = 2; i < segs.length; i++) assert.ok(pf.includes(segs.slice(0, i).join('\\')), `prefix of ${i}`);
  // The prefix "a...a\\bb\\cc" of length n, inside a four-segment path.
  const at = (n) => forms('a'.repeat(n - 6) + '\\bb\\cc\\dd').includes('a'.repeat(n - 6) + '\\bb\\cc');
  assert.equal(at(260), true, 'a prefix of exactly 260 characters is kept');
  assert.equal(at(261), false, 'a prefix of 261 characters is not');
});

test('chunk-8: version numbers are found in linear time and as before', () => {
  const t = ms(() => forms('a-' + '1'.repeat(100000)));
  assert.ok(t < limit(1000), `forms took ${t} ms`);
  assert.deepEqual(termList('rulings-0.9.0.md'), ['rulings-0.9.0.md', 'rulings', '0.9.0.md', 'rulings-0.9.0', '0.9.0', 'md']);
  const v = forms('v1.2.3-rc12.5..7.8.x');
  for (const want of ['1.2.3', '12.5', '7.8']) assert.ok(v.includes(want), want);
  assert.equal(terms('a1//b2\\\\c3'), terms('a1\\b2\\c3'));
});

// ---- chunk-9: heading titles in the trail are cut ----

test('chunk-9: a very long heading is cut in the trail of every chunk under it', () => {
  const head = 'H'.repeat(10000);
  const body = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} ` + 'word '.repeat(60)).join('\n\n');
  const text = '# ' + head + '\n\n' + body;
  const r = doc(text, 'PLAN.md');
  assert.ok(r.chunks.length > 5);
  for (const c of r.chunks) assert.ok(c.heading.length <= 200, `heading of ${c.heading.length} characters`);
  assert.equal(r.chunks[1].heading, 'H'.repeat(200));
  const t = ms(() => doc('# ' + 'H 2026-01-01 '.repeat(8000) + '\n\n' + body.repeat(5), 'PLAN.md'));
  assert.ok(t < 3000, `took ${t} ms`);
  // The list rule's trail is cut the same way.
  const list = ['**Updated: 2026-11-30**', '', '## ' + head, '- item'].join('\n');
  const l = doc(list, 'STATUS.md');
  assert.equal(l.chunks[l.chunks.length - 1].heading, 'H'.repeat(200));
  // A cut never splits a surrogate pair.
  const astral = chunk.parseBlocks(['# ' + 'a'.repeat(199) + '\u{1F600}x']).blocks[0].title;
  assert.equal(astral, 'a'.repeat(199));
});
