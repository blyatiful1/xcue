'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const records = require('../scripts/lib/records');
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

const LOG_RULE = { type: 'log', match: 'JOURNAL.md', atRoot: true,
  entry: '^(\\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) |## )' };
const LIST_RULE = { type: 'list', match: 'STATUS*.md', stamp: '^\\*\\*Updated: (.+)\\*\\*', stampWithin: 40 };

const MTIME = Date.parse('2026-12-02T10:00:00Z');

function cfgWith(raw = {}) {
  return config.normalize({ indexDir: path.join(home, 'index'), records: [LOG_RULE, LIST_RULE], ...raw }, home);
}

function doc(text, relpath, extra = {}) {
  return records.chunkDoc({ text, relpath, source: 'notes', isHeader: false, cfg: cfgWith(), mtimeMs: MTIME, toolMs: MTIME,
    toolSrc: 'mtime', ...extra });
}

const pick = (chunks, ...keys) => chunks.map((c) => keys.map((k) => c[k]));

// ---- findRule ----

test('findRule: glob on the relative path, atRoot, source, first match wins', () => {
  const cfg = cfgWith({ records: [
    { type: 'list', match: 'team/STATUS.md' },
    { type: 'log', match: 'HISTORY.md', source: 'journal' },
    LOG_RULE,
    LIST_RULE,
    { type: 'log', match: 'STATUS-OLD.md' },
  ] });
  assert.equal(records.findRule(cfg, { rel: 'JOURNAL.md', source: 'notes' }), cfg.records[2]);
  assert.equal(records.findRule(cfg, { rel: 'sub/JOURNAL.md', source: 'notes' }), null, 'atRoot');
  assert.equal(records.findRule(cfg, { rel: 'HISTORY.md', source: 'notes' }), null, 'rule.source differs');
  assert.equal(records.findRule(cfg, { rel: 'HISTORY.md', source: 'journal' }), cfg.records[1]);
  assert.equal(records.findRule(cfg, { rel: 'team/STATUS.md', source: 'notes' }), cfg.records[0]);
  assert.equal(records.findRule(cfg, { rel: 'deep/STATUS-OLD.md', source: 'notes' }), cfg.records[3], 'first match wins');
  assert.equal(records.findRule(cfg, { rel: 'notes.md', source: 'notes' }), null);
  assert.equal(records.findRule(cfgWith({ records: [] }), { rel: 'JOURNAL.md' }), null);
  assert.equal(records.findRule(cfg, { name: 'JOURNAL.md' }), cfg.records[2], 'name when rel is missing');
});

// ---- log ----

const JOURNAL = [
  '# Journal',                                   // 1
  'Started on 2 Nov 2026.',                      // 2
  '',                                            // 3
  '## Week 47',                                  // 4
  '24 Nov 2026, 13:24: shipped the parser',      // 5
  '  with a continuation line',                  // 6
  '',                                            // 7
  '25 Nov 09:10 fixed the walk: it skipped links', // 8
  '## Week 48',                                  // 9
  'notes without a date',                        // 10
  '1 Dec 2026: last entry',                      // 11
  '',                                            // 12
].join('\n');

test('log: the example rule of section 5.3', () => {
  const res = doc(JOURNAL, 'JOURNAL.md');
  assert.equal(res.ruleType, 'log');
  assert.equal(res.rule.match, 'JOURNAL.md');
  assert.equal(res.superseded, false);
  assert.deepEqual(pick(res.chunks, 'start', 'end', 'heading', 'date'), [
    [1, 2, 'Journal', '2026-11-02'],
    [4, 4, 'Week 47', '2026-11-02'],
    [5, 6, 'Week 47 > 24 Nov 2026, 13:24', '2026-11-24 13:24'],
    [8, 8, 'Week 47 > 25 Nov 09:10 fixed the w', '2026-11-25 09:10'],
    [9, 10, 'Week 48', '2026-11-25 09:10'],
    [11, 11, 'Week 48 > 1 Dec 2026', '2026-12-01'],
  ]);
  for (const c of res.chunks) {
    assert.equal(c.dateSrc, 'log');
    assert.equal(c.toolDate, c.date, 'a log stamp is a tool date');
  }
  assert.equal(res.chunks[2].text, '24 Nov 2026, 13:24: shipped the parser\n  with a continuation line');
});

test('log: entries are never merged, and continuation lines stay with their entry', () => {
  const text = ['3 Nov 2026: a', '4 Nov 2026: b', 'more b', '5 Nov 2026: c'].join('\n');
  const res = doc(text, 'JOURNAL.md');
  assert.deepEqual(pick(res.chunks, 'start', 'end', 'date'), [[1, 1, '2026-11-03'], [2, 3, '2026-11-04'], [4, 4, '2026-11-05']]);
});

test('log: the head date is read from the first 12 lines only; entries inherit from it', () => {
  const head = ['# Log', ...Array.from({ length: 11 }, (_, i) => 'intro line ' + i), 'Dated 5 Oct 2026 too late'];
  const text = [...head, '## First', 'text', '3 Nov 2026: dated', '## Second'].join('\n');
  const res = doc(text, 'JOURNAL.md');
  const entries = res.chunks.filter((c) => c.start > head.length);
  // No head date: the first entry falls back to the tool date, later ones inherit the last entry date.
  assert.deepEqual(pick(entries, 'heading', 'date', 'dateSrc', 'toolDate'), [
    ['First', '2026-12-02 10:00', 'mtime', '2026-12-02 10:00'],
    ['First > 3 Nov 2026', '2026-11-03', 'log', '2026-11-03'],
    ['Second', '2026-11-03', 'log', '2026-11-03'],
  ]);
  // The head itself is dated as Markdown then (here: the first date with a year in the first 30 lines).
  assert.equal(res.chunks[0].date, '2026-10-05');
  assert.equal(res.chunks[0].dateSrc, 'head');
  assert.equal(res.chunks[0].toolDate, '2026-12-02 10:00');

  const dated = doc(['Log of 1 Oct 2026', '## A', '## B'].join('\n'), 'JOURNAL.md');
  assert.deepEqual(pick(dated.chunks, 'start', 'date'), [[1, '2026-10-01'], [2, '2026-10-01'], [3, '2026-10-01']]);
});

test('log: the entry date is read from the first 20 characters of the entry line', () => {
  const text = ['## Run of 2026-11-30', '## Notes that mention 2026-11-29 late', '7 Nov plain', '7 Nov: not an entry'].join('\n');
  const res = doc(text, 'JOURNAL.md');
  assert.deepEqual(pick(res.chunks, 'date'), [['2026-11-30'], ['2026-11-30'], ['2026-11-07']]);
});

test('log: heading is the last "## " title cut at 120, then the stamp cut at 24', () => {
  const longTitle = 'T'.repeat(130);
  const text = ['24 Nov 2026: before any title', '## ' + longTitle + ' ##', '25 Nov 2026, 08:00 a very long stamp without colon space',
    '26 Nov 2026:no space after the colon: but here'].join('\n');
  const res = doc(text, 'JOURNAL.md');
  assert.deepEqual(res.chunks.map((c) => c.heading), [
    '24 Nov 2026',
    'T'.repeat(120),
    'T'.repeat(120) + ' > 25 Nov 2026, 08:00 a ver',
    'T'.repeat(120) + ' > 26 Nov 2026:no space aft',
  ]);
});

test('log: a long entry is split by lines, then sentences, and every piece keeps the date', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `  detail line ${i} ` + 'x'.repeat(40));
  const sentences = Array.from({ length: 12 }, (_, i) => `Sentence ${i} is here.`).join(' ');
  const text = ['20 Nov 2026: long entry', ...lines, '21 Nov 2026: ' + sentences, '22 Nov 2026: short'].join('\n');
  const res = records.chunkDoc({ text, relpath: 'JOURNAL.md', source: 'notes', cfg: cfgWith({ chunk: { chars: 200 } }),
    mtimeMs: MTIME, toolMs: MTIME });
  const first = res.chunks.filter((c) => c.date === '2026-11-20');
  assert.ok(first.length >= 3);
  assert.equal(first[0].start, 1);
  assert.equal(first[first.length - 1].end, 13);
  for (let i = 1; i < first.length; i++) assert.equal(first[i].start, first[i - 1].end + 1, 'pieces are contiguous');
  for (const c of first) {
    assert.ok(c.text.length <= 200);
    assert.equal(c.heading, '20 Nov 2026');
    assert.equal(c.toolDate, '2026-11-20');
  }
  const second = res.chunks.filter((c) => c.date === '2026-11-21');
  assert.ok(second.length >= 2);
  for (const c of second) assert.deepEqual([c.start, c.end, c.heading], [14, 14, '21 Nov 2026']);
  assert.deepEqual(pick(res.chunks.filter((c) => c.date === '2026-11-22'), 'start', 'end'), [[15, 15]]);
});

test('logTailStart and appends: the tail from the last entry gives the same chunks as a full pass', () => {
  assert.equal(records.logTailStart(JOURNAL, LOG_RULE), 11);
  assert.equal(records.logTailStart('no entries\nat all', LOG_RULE), null);
  assert.equal(records.logTailStart('', LOG_RULE), null);
  assert.equal(records.logTailStart('x\r\n## A\r\ny', { type: 'log', match: 'x' }), 2, 'default entry rule, CR removed');

  const grown = JOURNAL + '  continued\n2 Dec 2026, 09:00: appended entry\n';
  const tail = records.logTailStart(JOURNAL, LOG_RULE);
  const full = doc(grown, 'JOURNAL.md');
  const part = doc(grown, 'JOURNAL.md', { fromLine: tail });
  assert.deepEqual(part.chunks, full.chunks.filter((c) => c.start >= tail));
  assert.deepEqual(pick(part.chunks, 'start', 'end', 'date'), [[11, 12, '2026-12-01'], [13, 13, '2026-12-02 09:00']]);
  // Chunks before the tail are unchanged by the append.
  assert.deepEqual(full.chunks.filter((c) => c.start < tail), doc(JOURNAL, 'JOURNAL.md').chunks.filter((c) => c.start < tail));
});

test('log rule only where it matches; a bad entry regex falls back to Markdown', () => {
  assert.equal(doc(JOURNAL, 'sub/JOURNAL.md').ruleType, 'markdown');
  assert.equal(doc(JOURNAL, 'OTHER.md').ruleType, 'markdown');
  const bad = records.chunkDoc({ text: JOURNAL, relpath: 'JOURNAL.md', cfg: cfgWith({ records: [{ type: 'log', match: 'JOURNAL.md', entry: '(' }] }),
    mtimeMs: MTIME, toolMs: MTIME });
  assert.equal(bad.ruleType, 'markdown');
  assert.equal(bad.rule, null);
  const dflt = records.chunkDoc({ text: JOURNAL, relpath: 'JOURNAL.md', cfg: cfgWith({ records: [{ type: 'log', match: 'JOURNAL.md' }] }),
    mtimeMs: MTIME, toolMs: MTIME });
  assert.equal(dflt.ruleType, 'log');
  assert.equal(dflt.chunks.length, 6, 'the default entry rule is the example of section 5.3');
});

// ---- list ----

const STATUS = [
  '# Status',                              // 1
  '**Updated: 2 Dec 2026, 14:00**',        // 2
  '',                                      // 3
  '## Open',                               // 4
  '- Parser: done',                        // 5
  '  detail line',                         // 6
  '',                                      // 7
  '  more detail after a blank line',      // 8
  '- Walk: pending',                       // 9
  'Prose paragraph line one',              // 10
  'line two',                              // 11
  '',                                      // 12
  '```',                                   // 13
  '- not an item',                         // 14
  '```',                                   // 15
  '## Done',                               // 16
  '1. Shipped',                            // 17
  '   - nested sub item',                  // 18
  '   ```',                                // 19
  'code at column zero inside the item',   // 20
  '   ```',                                // 21
  '* star item',                           // 22
  '',                                      // 23
].join('\n');

test('list: one unit per top-level item with its indented lines; prose by paragraph; headings build the trail', () => {
  const res = doc(STATUS, 'team/STATUS.md');
  assert.equal(res.ruleType, 'list');
  assert.deepEqual(pick(res.chunks, 'start', 'end', 'heading'), [
    [2, 2, 'Status'],
    [5, 8, 'Status > Open'],
    [9, 9, 'Status > Open'],
    [10, 11, 'Status > Open'],
    [13, 15, 'Status > Open'],
    [17, 21, 'Status > Done'],
    [22, 22, 'Status > Done'],
  ]);
  for (const c of res.chunks) {
    assert.equal(c.date, '2026-12-02 14:00');
    assert.equal(c.toolDate, '2026-12-02 14:00');
    assert.equal(c.dateSrc, 'list');
  }
  assert.equal(res.chunks[1].text, '- Parser: done\n  detail line\n\n  more detail after a blank line');
});

test('list: the rule applies only when the stamp is in the first stampWithin lines', () => {
  const late = ['# Status', ...Array.from({ length: 39 }, (_, i) => 'line ' + i), '**Updated: 2 Dec 2026**', '- item'].join('\n');
  assert.equal(doc(late, 'STATUS.md').ruleType, 'markdown', 'stamp on line 41');
  const edge = ['# Status', ...Array.from({ length: 38 }, (_, i) => 'line ' + i), '**Updated: 2 Dec 2026**', '- item'].join('\n');
  assert.equal(doc(edge, 'STATUS.md').ruleType, 'list', 'stamp on line 40');
  const tight = records.chunkDoc({ text: STATUS, relpath: 'STATUS.md', cfg: cfgWith({ records: [{ ...LIST_RULE, stampWithin: 1 }] }),
    mtimeMs: MTIME, toolMs: MTIME });
  assert.equal(tight.ruleType, 'markdown');
  assert.equal(tight.rule, null);
  assert.equal(doc('# Status\n- item', 'STATUS.md').ruleType, 'markdown', 'no stamp');
  assert.equal(doc('**Updated: soon**\n- item', 'STATUS.md').ruleType, 'markdown', 'a stamp without a date');
  // Without a capture group the whole match is read; a future stamp is clamped.
  const whole = records.chunkDoc({ text: 'As of 2027-01-05\n- item', relpath: 'STATUS.md',
    cfg: cfgWith({ records: [{ type: 'list', match: 'STATUS.md', stamp: 'As of \\S+' }] }), mtimeMs: MTIME, toolMs: MTIME });
  assert.equal(whole.ruleType, 'list');
  assert.equal(whole.chunks[0].date, '2026-12-02 10:00');
});

test('list: a long item is split and keeps the stamp date; front matter is a unit and marks supersession', () => {
  const item = '- big item\n' + Array.from({ length: 10 }, (_, i) => `  detail ${i} ` + 'y'.repeat(40)).join('\n');
  const text = ['---', 'status: superseded', '---', '**Updated: 1 Dec 2026**', item].join('\n');
  const res = records.chunkDoc({ text, relpath: 'STATUS.md', cfg: cfgWith({ chunk: { chars: 150 } }), mtimeMs: MTIME, toolMs: MTIME });
  assert.equal(res.ruleType, 'list');
  assert.equal(res.superseded, true);
  assert.deepEqual(pick(res.chunks.slice(0, 2), 'start', 'end'), [[1, 3], [4, 4]]);
  const pieces = res.chunks.slice(2);
  assert.ok(pieces.length >= 3);
  assert.equal(pieces[0].start, 5);
  assert.equal(pieces[pieces.length - 1].end, 15);
  for (const p of pieces) {
    assert.ok(p.text.length <= 150);
    assert.equal(p.date, '2026-12-01');
  }
});

// ---- script headers ----

const header = (lines) => records.headerChunk(lines);

test('header: .sh with a shebang', () => {
  const h = header(['#!/bin/bash', '# deploy.sh: ship a build', '# usage: deploy.sh <env>', '', 'set -euo pipefail',
    'echo "# not a header line"', '# a body comment']);
  assert.deepEqual(h, { start: 1, end: 3, text: '#!/bin/bash\n# deploy.sh: ship a build\n# usage: deploy.sh <env>' });
});

test('header: .py comments and docstring', () => {
  const h = header(['#!/usr/bin/env python3', '# -*- coding: utf-8 -*-', '', '"""Tool that does X.', '', 'Usage: tool.py <x>',
    '"""', 'import os', '# body comment', 'def f():', '    """Not the header."""']);
  assert.deepEqual([h.start, h.end], [1, 7]);
  assert.ok(!h.text.includes('import os'));
  assert.deepEqual(header(['"""One line docstring."""', 'import sys']), { start: 1, end: 1, text: '"""One line docstring."""' });
  assert.deepEqual([header(["r'''Raw", "docstring'''", 'x = 1']).end], [2]);
});

test('header: .ps1 <# #> block', () => {
  const h = header(['#Requires -Version 5', '<#', '.SYNOPSIS', 'Does X', '.EXAMPLE', '  ./x.ps1 -Name a', '#>',
    'param([string]$Name)', '# body']);
  assert.deepEqual([h.start, h.end], [1, 7]);
  assert.ok(h.text.endsWith('#>'));
  assert.deepEqual([header(['<# one line #>', 'Get-Item']).end], [1]);
});

test('header: .js // and /* */, after a shebang and "use strict"', () => {
  const h = header(['#!/usr/bin/env node', "'use strict';", '', '// tool.js: does x', '/**', ' * Usage: node tool.js <x>', ' */',
    'const x = 1; // body']);
  assert.deepEqual(h, { start: 4, end: 7, text: '// tool.js: does x\n/**\n * Usage: node tool.js <x>\n */' });
  assert.deepEqual([header(['// a', '/* b */', '', 'code();', '// later']).end], [2]);
  assert.equal(header(["'use strict';", 'const x = 1;']), null);
});

test('header: .bat skips @echo off, takes REM and :: lines', () => {
  const h = header(['', '@echo off', 'REM run.bat: does things', ':: usage: run.bat <x>', 'rem lower case', '@REM at-rem', 'setlocal',
    'REM body']);
  assert.deepEqual(h, { start: 3, end: 6, text: 'REM run.bat: does things\n:: usage: run.bat <x>\nrem lower case\n@REM at-rem' });
  assert.equal(header(['@ECHO OFF', 'set X=1']), null);
  assert.equal(header(['remove.sh']), null, '"rem" must be a word');
});

test('header: none without a comment; a shebang alone is not a header', () => {
  assert.equal(header(['set -e', '# late comment']), null);
  assert.equal(header(['#!/bin/sh', 'echo hi']), null);
  assert.equal(header([]), null);
  assert.equal(header(['', '', '']), null);
  assert.deepEqual(header(['', '', '# after blank lines', 'x']), { start: 3, end: 3, text: '# after blank lines' });
});

test('header: at most 80 lines, and never the body', () => {
  const many = Array.from({ length: 200 }, (_, i) => '# line ' + i);
  assert.deepEqual([header(many).start, header(many).end], [1, 80]);
  assert.deepEqual([header(['', '', ...many]).start, header(['', '', ...many]).end], [3, 82]);
  const open = ['"""Unclosed docstring', ...Array.from({ length: 200 }, (_, i) => 'doc ' + i)];
  assert.equal(header(open).end, 80);
  const body = ['# usage: x', 'BODY_MARKER=1', '# more'];
  assert.ok(!header(body).text.includes('BODY_MARKER'));
  // Headers are whole lines: the line that closes a block comment belongs to the header.
  assert.equal(header(['/* a', '*/ x()', 'BODY_MARKER()']).end, 2);
});

test('chunkDoc for a header file: one chunk, tool date, body never indexed', () => {
  const text = '#!/bin/bash\n# usage: deploy.sh <env>\n# Written 2026-11-03\n\nsecret_body_line=1\n';
  const res = records.chunkDoc({ text, relpath: 'tools/deploy.sh', source: 'tools', isHeader: true, cfg: cfgWith(),
    mtimeMs: MTIME, toolMs: MTIME, toolSrc: 'git' });
  assert.equal(res.ruleType, 'header');
  assert.equal(res.superseded, false);
  assert.equal(res.chunks.length, 1);
  const c = res.chunks[0];
  assert.deepEqual([c.start, c.end, c.heading, c.date, c.dateSrc, c.toolDate], [1, 3, '', '2026-11-03', 'head', '2026-12-02 10:00']);
  assert.ok(!c.text.includes('secret_body_line'));
  const noDate = records.chunkDoc({ text: '# usage: x\n', relpath: 'x.sh', isHeader: true, cfg: cfgWith(), mtimeMs: MTIME,
    toolMs: MTIME, toolSrc: 'git' });
  assert.deepEqual([noDate.chunks[0].date, noDate.chunks[0].dateSrc], ['2026-12-02 10:00', 'git']);
  const none = records.chunkDoc({ text: 'echo hi\n', relpath: 'x.sh', isHeader: true, cfg: cfgWith(), mtimeMs: MTIME, toolMs: MTIME });
  assert.deepEqual(none.chunks, []);
  // A header file matching a record rule is still a header.
  const asHeader = records.chunkDoc({ text: '# x\n', relpath: 'JOURNAL.md', isHeader: true, cfg: cfgWith(), mtimeMs: MTIME, toolMs: MTIME });
  assert.equal(asHeader.ruleType, 'header');
});

// ---- markdown dispatch and dates ----

test('chunkDoc for Markdown: chunkMarkdown, dates by source order, tool date from toolMs', () => {
  const text = ['# Plan', 'Written 2026-10-05.', '', '## Release 24 Nov', 'text'].join('\n');
  const res = doc(text, 'notes/PLAN.md');
  assert.equal(res.ruleType, 'markdown');
  assert.equal(res.rule, null);
  assert.equal(res.chunks.length, 1);
  const c = res.chunks[0];
  assert.deepEqual([c.start, c.end, c.heading, c.date, c.dateSrc, c.toolDate], [1, 5, 'Plan', '2026-11-24', 'heading', '2026-12-02 10:00']);

  const small = cfgWith({ chunk: { chars: 60, overlap: 10, minChars: 5 } });
  const two = records.chunkDoc({ text: ['# Plan', 'Written 2026-10-05 by me, long enough.', '', '## Next', 'text here'].join('\n'),
    relpath: 'notes/PLAN-2026-09-09.md', cfg: small, mtimeMs: MTIME, toolMs: MTIME, toolSrc: 'git' });
  assert.deepEqual(pick(two.chunks, 'start', 'end', 'heading', 'date', 'dateSrc'), [
    [1, 2, 'Plan', '2026-09-09', 'name'],
    [4, 5, 'Plan > Next', '2026-09-09', 'name'],
  ]);
  const head = records.chunkDoc({ text: 'Intro\n\nWritten 2026-10-05.', relpath: 'a.md', cfg: cfgWith(), mtimeMs: MTIME, toolMs: MTIME, toolSrc: 'git' });
  assert.deepEqual([head.chunks[0].date, head.chunks[0].dateSrc, head.chunks[0].toolDate], ['2026-10-05', 'head', '2026-12-02 10:00']);
  const tool = records.chunkDoc({ text: 'Intro', relpath: 'a.md', cfg: cfgWith(), mtimeMs: MTIME, toolMs: MTIME, toolSrc: 'git' });
  assert.deepEqual([tool.chunks[0].date, tool.chunks[0].dateSrc], ['2026-12-02 10:00', 'git']);
  const noTool = records.chunkDoc({ text: 'Intro', relpath: 'a.md', cfg: cfgWith(), mtimeMs: MTIME });
  assert.equal(noTool.chunks[0].toolDate, null);
});

test('chunkDoc: body dates for fromBody files, clamp, front matter, BOM and backslash paths', () => {
  const cfg = cfgWith({ dates: { fromBody: ['runs/*.md'] } });
  const body = records.chunkDoc({ text: 'Ran 2026-11-01 and 2026-11-20 and 2027-01-01.', relpath: 'runs\\R.md', cfg, mtimeMs: MTIME,
    toolMs: MTIME });
  assert.deepEqual([body.chunks[0].date, body.chunks[0].dateSrc], ['2026-12-02 10:00', 'body'], 'the future date is clamped');
  const fm = records.chunkDoc({ text: '\uFEFF---\nsuperseded_by: notes/NEW.md\n---\n# Old\ntext', relpath: 'OLD.md', cfg, mtimeMs: MTIME });
  assert.equal(fm.superseded, true);
  assert.equal(fm.chunks[0].start, 1);
  const logFm = doc('---\nstatus: superseded\n---\n## A\n24 Nov 2026 x', 'JOURNAL.md');
  assert.equal(logFm.ruleType, 'log');
  assert.equal(logFm.superseded, true);
  assert.deepEqual(doc('', 'a.md').chunks, []);
});

test('chunkDoc: line ranges are counted after removing CR', () => {
  const lf = doc(JOURNAL, 'JOURNAL.md');
  const crlf = doc(JOURNAL.replace(/\n/g, '\r\n'), 'JOURNAL.md');
  assert.deepEqual(pick(crlf.chunks, 'start', 'end', 'heading', 'date'), pick(lf.chunks, 'start', 'end', 'heading', 'date'));
  assert.ok(!crlf.chunks.some((c) => c.text.includes('\r')));
  const st = doc(STATUS.replace(/\n/g, '\r\n'), 'STATUS.md');
  assert.deepEqual(pick(st.chunks, 'start', 'end'), pick(doc(STATUS, 'STATUS.md').chunks, 'start', 'end'));
});
