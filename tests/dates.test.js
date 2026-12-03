'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const dates = require('../scripts/lib/dates');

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

const ms = (iso) => Date.parse(iso + (iso.length === 10 ? 'T00:00:00Z' : 'Z'));
const stored = (text, mtime) => dates.firstDate(text, ms(mtime));

test('ISO dates, with an optional time', () => {
  assert.equal(stored('released 2026-12-02.', '2026-12-02'), '2026-12-02');
  assert.equal(stored('at 2026-12-02 13:24 sharp', '2026-12-02'), '2026-12-02 13:24');
  assert.equal(stored('at 2026-12-02T13:24:55Z', '2026-12-02'), '2026-12-02 13:24');
  assert.equal(stored('at 2026-12-02 13:245', '2026-12-02'), '2026-12-02');
  assert.equal(stored('SPEC-2026-12-02.md', '2026-12-02'), '2026-12-02');
});

test('"24 Nov 2026", with an optional ", 13:24"', () => {
  assert.equal(stored('24 Nov 2026', '2026-12-02'), '2026-11-24');
  assert.equal(stored('24 Nov 2026, 13:24: merged', '2026-12-02'), '2026-11-24 13:24');
  assert.equal(stored('24 Nov 2026 13:24', '2026-12-02'), '2026-11-24 13:24');
  assert.equal(stored('1 January 2026', '2026-12-02'), '2026-01-01');
  assert.equal(stored('3 Sept 2026', '2026-12-02'), '2026-09-03');
  assert.equal(stored('3 September 2026', '2026-12-02'), '2026-09-03');
});

test('"24 Nov" without a year', () => {
  assert.equal(stored('24 Nov', '2026-12-02'), '2026-11-24');
  assert.equal(stored('24 Nov 13:24 did it', '2026-12-02'), '2026-11-24 13:24');
  const f = dates.findDates('on 24 Nov we met')[0];
  assert.equal(f.y, null);
  assert.equal(f.m, 11);
  assert.equal(f.d, 24);
});

test('invalid and non-dates are not read', () => {
  for (const s of ['2026-02-30', '2026-13-01', '2026-00-10', '30 Feb', '31 Apr 2026', '32 Jan', '12024-01-01', '124 Nov',
    '24 November2026', '24 nov 2026', 'Nov 24', '20261202', '']) {
    assert.deepEqual(dates.findDates(s), [], s);
  }
  assert.deepEqual(dates.findDates('2026-02-30 30 Feb 31 Apr 2026 12024-01-01 124 Nov 24 nov Nov 24'), []);
  assert.equal(stored('29 Feb', '2026-06-01'), '2024-02-29');
  assert.equal(stored('2026-12-02 25:00', '2026-12-02'), '2026-12-02', 'a bad time leaves the day');
});

test('findDates returns every date in text order', () => {
  const found = dates.findDates('24 Nov 2026 then 2026-12-01 then 2 Dec');
  assert.deepEqual(found.map((f) => [f.y, f.m, f.d, f.iso]), [[2026, 11, 24, false], [2026, 12, 1, true], [null, 12, 2, false]]);
});

test('year-less dates take the year from the modified time, around New Year', () => {
  // The latest year that puts the date no later than the modified time plus one day.
  assert.equal(dates.resolveYear(12, 28, ms('2027-01-02')), 2026);
  assert.equal(dates.resolveYear(1, 1, ms('2027-01-02')), 2027);
  assert.equal(dates.resolveYear(1, 1, ms('2026-12-31 12:00')), 2027, 'within one day');
  assert.equal(dates.resolveYear(1, 1, ms('2026-12-30 12:00')), 2026);
  assert.equal(dates.resolveYear(12, 3, ms('2026-12-02 10:00')), 2026);
  assert.equal(dates.resolveYear(12, 4, ms('2026-12-02 10:00')), 2025);
  assert.equal(dates.resolveYear(2, 29, ms('2026-06-01')), 2024);
  assert.equal(stored('31 Dec', '2027-01-01 08:00'), '2026-12-31');
  assert.equal(stored('2 Jan', '2027-01-01 08:00'), '2027-01-02');
  assert.equal(dates.toStored({ y: null, m: 12, d: 31, hh: 23, mm: 59 }, ms('2027-01-01')), '2026-12-31 23:59');
  assert.equal(dates.toStored(null, ms('2027-01-01')), null);
});

test('future clamp: a date later than the modified time plus one day becomes the modified time', () => {
  const m = ms('2026-12-02 10:00');
  assert.equal(dates.clamp('2027-03-01', m), '2026-12-02 10:00');
  assert.equal(dates.clamp('2026-12-03 11:00', m), '2026-12-02 10:00');
  assert.equal(dates.clamp('2026-12-03 10:00', m), '2026-12-03 10:00', 'exactly one day later stays');
  assert.equal(dates.clamp('2026-12-03', m), '2026-12-03', 'a date-only value is 00:00');
  assert.equal(dates.clamp('2020-01-01', m), '2020-01-01');
  assert.equal(dates.clamp(null, m), null);
  assert.equal(dates.clamp('2027-03-01', 0), '2027-03-01', 'no modified time, no clamp');
});

test('comparable: date-only counts as 00:00, a missing date sorts last when newest first', () => {
  assert.equal(dates.comparable('2026-12-02'), '2026-12-02 00:00');
  assert.equal(dates.comparable('2026-12-02 13:24'), '2026-12-02 13:24');
  assert.equal(dates.comparable(null), '');
  assert.ok(dates.comparable('2026-12-02') < dates.comparable('2026-12-02 00:01'));
  assert.equal(dates.comparable('2026-12-02'), dates.comparable('2026-12-02 00:00'));
  const list = [null, '2026-12-02', '2026-12-02 08:00', '2025-01-01', undefined];
  const sorted = list.slice().sort((a, b) => (dates.comparable(a) < dates.comparable(b) ? 1 : dates.comparable(a) > dates.comparable(b) ? -1 : 0));
  assert.deepEqual(sorted.slice(0, 3), ['2026-12-02 08:00', '2026-12-02', '2025-01-01']);
  assert.ok(sorted.slice(3).every((x) => !x));
});

test('fmtMs and the stored format', () => {
  assert.equal(dates.fmtMs(ms('2026-03-04 05:06')), '2026-03-04 05:06');
  assert.equal(dates.fmtMs(ms('2026-03-04 05:06'), false), '2026-03-04');
  assert.match(dates.fmtMs(Date.now()), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('firstDate withYear skips year-less dates; latestIso takes the latest ISO date', () => {
  assert.equal(dates.firstDate('24 Nov then 1 Dec 2026', ms('2026-12-02'), { withYear: true }), '2026-12-01');
  assert.equal(dates.firstDate('24 Nov then 1 Dec 2026', ms('2026-12-02')), '2026-11-24');
  assert.equal(dates.firstDate('no date here', ms('2026-12-02')), null);
  assert.equal(dates.latestIso('2026-11-01, 2026-11-20 09:00, 2026-11-20, 30 Nov 2026'), '2026-11-20 09:00');
  assert.equal(dates.latestIso('24 Nov 2026 only'), null);
});

test('nameDate: the last YYYY-MM-DD in the file or folder names', () => {
  assert.equal(dates.nameDate('notes/2026-11-30/SPEC-X-2026-12-02.md'), '2026-12-02');
  assert.equal(dates.nameDate('notes/2026-11-30/SPEC-X.md'), '2026-11-30');
  assert.equal(dates.nameDate('notes/2026-13-01.md'), null);
  assert.equal(dates.nameDate('notes/RULINGS-0.9.0.md'), null);
});

test('chunkDate source order: body > heading > name > head > mtime', () => {
  const mtimeMs = ms('2026-12-02 10:00');
  const full = {
    text: 'Logged 2026-11-01 and 2026-11-20 here.',
    trail: ['Plan', 'Release 24 Nov 2026'],
    inHeadings: [],
    relpath: 'logs/RUN-2026-10-01.md',
    fromBody: ['logs/*.md'],
    headDate: '2026-09-01',
    toolMs: ms('2026-12-01 08:30'),
    toolSrc: 'mtime',
    mtimeMs,
  };
  assert.deepEqual(dates.chunkDate(full), { date: '2026-11-20', src: 'body' });
  const noBody = { ...full, fromBody: ['other/*.md'] };
  assert.deepEqual(dates.chunkDate(noBody), { date: '2026-11-24', src: 'heading' });
  const noHeading = { ...noBody, trail: ['Plan'] };
  assert.deepEqual(dates.chunkDate(noHeading), { date: '2026-10-01', src: 'name' });
  const noName = { ...noHeading, relpath: 'logs/RUN.md' };
  assert.deepEqual(dates.chunkDate(noName), { date: '2026-09-01', src: 'head' });
  const noHead = { ...noName, headDate: null };
  assert.deepEqual(dates.chunkDate(noHead), { date: '2026-12-01 08:30', src: 'mtime' });
  assert.deepEqual(dates.chunkDate({ ...noHead, toolSrc: 'git' }), { date: '2026-12-01 08:30', src: 'git' });
  assert.deepEqual(dates.chunkDate({ ...noHead, toolMs: undefined }), { date: null, src: null });
});

test('chunkDate: a heading inside the chunk first, then the nearest heading of the trail', () => {
  const base = { text: 'x', relpath: 'a.md', mtimeMs: ms('2026-12-02') };
  assert.equal(dates.chunkDate({ ...base, trail: ['2026-01-01 plan', 'Week of 2026-02-01'], inHeadings: [] }).date, '2026-02-01');
  assert.equal(dates.chunkDate({ ...base, trail: ['2026-01-01 plan', 'Week'], inHeadings: [] }).date, '2026-01-01');
  assert.equal(dates.chunkDate({ ...base, trail: ['Week of 2026-02-01'], inHeadings: ['Run 3 Mar 2026'] }).date, '2026-03-03');
  // A year-less heading date takes its year from the modified time.
  assert.equal(dates.chunkDate({ ...base, trail: ['24 Nov'], inHeadings: [] }).date, '2026-11-24');
});

test('chunkDate clamps every source to the modified time', () => {
  const mtimeMs = ms('2026-12-02 10:00');
  assert.deepEqual(dates.chunkDate({ text: '2027-05-05', relpath: 'a.md', fromBody: ['*.md'], mtimeMs }),
    { date: '2026-12-02 10:00', src: 'body' });
  assert.deepEqual(dates.chunkDate({ text: 'x', trail: ['Due 2027-05-05'], relpath: 'a.md', mtimeMs }),
    { date: '2026-12-02 10:00', src: 'heading' });
  assert.deepEqual(dates.chunkDate({ text: 'x', relpath: 'PLAN-2030-01-01.md', mtimeMs }), { date: '2026-12-02 10:00', src: 'name' });
});
