'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const config = require('../scripts/lib/config');
const log = require('../scripts/lib/log');

let home;
let cfg;
let saved;

beforeEach(() => {
  saved = { XCUE_HOME: process.env.XCUE_HOME, XCUE_DRY: process.env.XCUE_DRY };
  delete process.env.XCUE_DRY;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
  cfg = config.load();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTree(home);
});

function errorLines() {
  return fs.readFileSync(path.join(home, 'logs', 'xcue.log'), 'utf8').split('\n').filter(Boolean);
}

test('error writes one line: ISO time, where, message', () => {
  log.error(cfg.xcueHome, 'hook-prompt', new Error('database is locked'));
  log.error(cfg.xcueHome, 'fts-error', 'fts5: syntax error near "x"');
  const lines = errorLines();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z hook-prompt database is locked \(.+:\d+:\d+\)$/);
  assert.match(lines[1], /^\S+Z fts-error fts5: syntax error near "x"$/);
});

test('error flattens newlines and keeps the error name', () => {
  const e = new TypeError('first line\nsecond line\r\n  third');
  log.error(cfg.xcueHome, 'where\nnext', e);
  log.error(cfg.xcueHome, 'obj', { code: 7 });
  const lines = errorLines();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\S+ where_next TypeError: first line second line third \(/);
  assert.match(lines[1], /^\S+ obj \{"code":7\}$/);
});

test('error falls back to XCUE_HOME when no home is given', () => {
  log.error(undefined, 'early', 'no config');
  assert.match(errorLines()[0], / early no config$/);
});

test('pointer appends JSON lines with a UTC time, and readPointers reads them back', () => {
  log.pointer(cfg.xcueHome, { session: 's1', epoch: 0, kind: 'prompt', silent: 'no-rare', forms: 4, rare: 0 });
  log.pointer(cfg.xcueHome, { time: '2026-12-01T10:00:00.000Z', session: 's1', pointers: [{ path: 'a.md', lines: '1-2', rank: 1 }] });
  const text = fs.readFileSync(path.join(home, 'logs', 'pointers.jsonl'), 'utf8');
  const lines = text.split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.equal(Object.keys(first)[0], 'time');
  assert.match(first.time, /Z$/);
  assert.equal(first.silent, 'no-rare');
  const all = log.readPointers(cfg.xcueHome);
  assert.equal(all.length, 2);
  assert.equal(all[1].time, '2026-12-01T10:00:00.000Z');
  const recent = log.readPointers(cfg.xcueHome, Date.parse('2026-12-01T12:00:00Z'));
  assert.equal(recent.length, 1);
  assert.equal(recent[0].silent, 'no-rare');
});

test('readPointers skips bad lines and reads the rotated file first', () => {
  const dir = path.join(home, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pointers.jsonl.1'), '{"time":"2026-11-01T00:00:00Z","n":1}\n');
  fs.writeFileSync(path.join(dir, 'pointers.jsonl'),
    'not json\n[1,2]\n{"time":"2026-11-02T00:00:00Z","n":2}\n{"n":3}\n\n{"time":"2026-11-03T00:00:00Z","n":4}');
  assert.deepEqual(log.readPointers(cfg.xcueHome).map((r) => r.n), [1, 2, 3, 4]);
  assert.deepEqual(log.readPointers(cfg.xcueHome, Date.parse('2026-11-02T00:00:00Z')).map((r) => r.n), [2, 4]);
  assert.deepEqual(log.readPointers(path.join(home, 'nowhere')), []);
});

test('readErrors parses error lines for counting', () => {
  log.error(cfg.xcueHome, 'fts-error', 'bad query');
  log.error(cfg.xcueHome, 'hook-prompt', 'other');
  fs.appendFileSync(path.join(home, 'logs', 'xcue.log'), 'garbage line\n');
  const errs = log.readErrors(cfg.xcueHome);
  assert.deepEqual(errs.map((e) => e.where), ['fts-error', 'hook-prompt']);
  assert.equal(errs[0].message, 'bad query');
  assert.equal(log.readErrors(cfg.xcueHome, Date.now() + 60000).length, 0);
});

test('both logs rotate to .1 past 10 MB', () => {
  const dir = path.join(home, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const big = Buffer.alloc(log.MAX_BYTES + 1, 0x61);
  fs.writeFileSync(path.join(dir, 'xcue.log'), big);
  fs.writeFileSync(path.join(dir, 'pointers.jsonl'), big);
  log.error(cfg.xcueHome, 'x', 'after rotation');
  log.pointer(cfg.xcueHome, { n: 1 });
  assert.equal(fs.statSync(path.join(dir, 'xcue.log.1')).size, log.MAX_BYTES + 1);
  assert.equal(fs.statSync(path.join(dir, 'pointers.jsonl.1')).size, log.MAX_BYTES + 1);
  assert.match(fs.readFileSync(path.join(dir, 'xcue.log'), 'utf8'), / x after rotation\n$/);
  assert.equal(log.readPointers(cfg.xcueHome).length, 1);
  // At exactly the limit nothing rotates yet.
  fs.writeFileSync(path.join(dir, 'xcue.log'), Buffer.alloc(log.MAX_BYTES, 0x61));
  log.error(cfg.xcueHome, 'x', 'y');
  assert.ok(fs.statSync(path.join(dir, 'xcue.log')).size > log.MAX_BYTES);
});

test('XCUE_DRY writes nothing', () => {
  process.env.XCUE_DRY = '1';
  assert.equal(log.isDry(), true);
  log.error(cfg.xcueHome, 'x', 'y');
  log.pointer(cfg.xcueHome, { n: 1 });
  assert.equal(fs.existsSync(path.join(home, 'logs')), false);
  process.env.XCUE_DRY = '0';
  assert.equal(log.isDry(), false);
});

test('log functions never throw', () => {
  const file = path.join(home, 'a-file');
  fs.writeFileSync(file, 'x');
  // logs/ cannot be created under a file.
  assert.doesNotThrow(() => log.error(file, 'x', new Error('y')));
  assert.doesNotThrow(() => log.pointer(file, { n: 1 }));
  assert.doesNotThrow(() => log.pointer(cfg.xcueHome, null));
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => log.error(cfg.xcueHome, 'x', circular));
  assert.doesNotThrow(() => log.error(cfg.xcueHome, null, null));
  assert.deepEqual(log.readPointers(file), []);
  assert.deepEqual(log.readErrors(file), []);
  assert.doesNotThrow(() => log.pointer(cfg.xcueHome, { big: 10n }));
});
