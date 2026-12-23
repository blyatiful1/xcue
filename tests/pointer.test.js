'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const config = require('../scripts/lib/config');
const pointer = require('../scripts/lib/pointer');

let home;
let cfg;
let saved;

beforeEach(() => {
  saved = { XCUE_HOME: process.env.XCUE_HOME };
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
  cfg = config.load();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTree(home);
});

function fileHit(abs, start, end) {
  return { kind: 'file', path: abs, start, end };
}

test('a doc under cwd is shown relative, elsewhere absolute', () => {
  const cwd = path.join(home, 'work');
  const under = path.join(cwd, 'notes', 'SPEC-SEARCH-ENGINE-2026-12-02.md');
  const outside = path.join(home, 'other', 'RULINGS-0.9.0.md');
  assert.equal(pointer.display(fileHit(under, 120, 138), cwd),
    path.join('notes', 'SPEC-SEARCH-ENGINE-2026-12-02.md') + ':120-138');
  assert.equal(pointer.display(fileHit(outside, 1, 9), cwd), outside + ':1-9');
  // A sibling folder that shares the name prefix is not "under".
  const sibling = path.join(home, 'work-old', 'A.md');
  assert.equal(pointer.docDisplay(sibling, cwd), sibling);
  // A file whose name starts with two dots is still under cwd.
  assert.equal(pointer.docDisplay(path.join(cwd, '..notes.md'), cwd), '..notes.md');
  assert.equal(pointer.docDisplay(under, undefined), under);
});

test('big line numbers print as plain integers', () => {
  const cwd = path.join(home, 'work');
  const s = pointer.display(fileHit(path.join(cwd, 'BIG.md'), 12345, 23283), cwd);
  assert.equal(s, 'BIG.md:12345-23283');
  assert.doesNotMatch(s, /12[.,]345|23[.,]283/);
  assert.equal(pointer.display(fileHit(path.join(cwd, 'B.md'), 1234567, 1234568n), cwd), 'B.md:1234567-1234568');
});

test('git docs: absolute repo, ref, relpath and lines', () => {
  const hit = {
    kind: 'git', path: '/home/me/repos/app@v0.9:docs/RELEASE.md', repo: '/home/me/repos/app', ref: 'v0.9',
    relpath: 'docs/RELEASE.md', start: 12, end: 30,
  };
  assert.equal(pointer.display(hit, '/home/me/repos/app'), '/home/me/repos/app@v0.9:docs/RELEASE.md:12-30');
  assert.equal(pointer.display({ ...hit, repo: null }, '/x'), '/home/me/repos/app@v0.9:docs/RELEASE.md:12-30');
  assert.equal(pointer.display({ ...hit, start: 10000, end: 20000 }, '/'), '/home/me/repos/app@v0.9:docs/RELEASE.md:10000-20000');
});

test('Windows paths: relative under cwd (any case), absolute on another drive', () => {
  assert.equal(pointer.docDisplay('C:\\Work\\notes\\A.md', 'C:\\Work'), 'notes\\A.md');
  assert.equal(pointer.docDisplay('c:\\work\\notes\\A.md', 'C:\\Work'), 'notes\\A.md');
  assert.equal(pointer.docDisplay('D:\\notes\\A.md', 'C:\\Work'), 'D:\\notes\\A.md');
  assert.equal(pointer.docDisplay('C:\\Other\\A.md', 'C:\\Work'), 'C:\\Other\\A.md');
  assert.equal(pointer.docDisplay('\\\\server\\share\\A.md', 'C:\\Work'), '\\\\server\\share\\A.md');
  assert.equal(pointer.display(fileHit('D:\\n\\B.md', 12345, 23283), 'C:\\Work'), 'D:\\n\\B.md:12345-23283');
});

test('line joins items with " · " and caps the whole line', () => {
  const p = pointer.PREFIX_PROMPT;
  assert.equal(pointer.line(p, ['a.md:1-2', 'b.md:3-4'], 500), p + 'a.md:1-2 · b.md:3-4');
  const exact = p + 'a.md:1-2 · b.md:3-4';
  assert.equal(pointer.line(p, ['a.md:1-2', 'b.md:3-4'], exact.length), exact);
  assert.equal(pointer.line(p, ['a.md:1-2', 'b.md:3-4'], exact.length - 1), p + 'a.md:1-2');
});

test('line drops items that do not fit and keeps trying shorter ones', () => {
  const p = 'P: ';
  const long = 'x'.repeat(50) + '.md:1-2';
  assert.equal(pointer.line(p, ['a.md:1-2', long, 'b.md:3-4'], 30), 'P: a.md:1-2 · b.md:3-4');
  assert.equal(pointer.line(p, [long, 'b.md:3-4'], 30), 'P: b.md:3-4');
  assert.equal(pointer.line(p, [long], 30), null);
  assert.equal(pointer.line(p, [], 30), null);
  assert.equal(pointer.line(p, ['', null], 30), null);
  assert.equal(pointer.line(p, ['a'], 0), null);
  assert.equal(pointer.line(p, ['a', 'b']), 'P: a · b');
});

test('the line respects hook.maxChars from the config', () => {
  const items = [];
  for (let i = 0; i < 40; i++) items.push(`notes/SPEC-PART-${i}-2026-12-02.md:${10000 + i}-${20000 + i}`);
  const s = pointer.line(pointer.PREFIX_PROMPT, items, cfg.hook.maxChars);
  assert.ok(s.length <= 500);
  assert.ok(s.startsWith(pointer.PREFIX_PROMPT));
  assert.ok(s.includes('notes/SPEC-PART-0-2026-12-02.md:10000-20000'));
  assert.match(s, /^[\x20-\x7e·]+$/);
});

test('prefixes', () => {
  assert.equal(pointer.PREFIX_PROMPT, 'xcue pointers (unverified until read): ');
  assert.equal(pointer.PREFIX_CHANGED, 'xcue changed since you read them: ');
  assert.equal(pointer.PREFIX_CUT, 'xcue cut from your copy: ');
});

// Printable ASCII takes a path of its own that builds no Unicode regex; it must agree with the rules for the rest.
test('unsafe and quoted characters: every ASCII character, and some beyond', () => {
  for (let c = 0; c < 128; c++) {
    const ch = String.fromCharCode(c);
    const name = `a${ch}b`;
    const control = c < 32 || c === 127;
    assert.equal(pointer.hasUnsafe(name), control, String(c));
    assert.equal(pointer.escape(name), control ? `a\\u${c.toString(16).padStart(4, '0')}b` : name, String(c));
    assert.equal(pointer.quote(name) === name, /[A-Za-z0-9._/\\:@~+,=#%()[\]{}-]/.test(ch), String(c));
  }
  assert.equal(pointer.quote('Grüße.md'), 'Grüße.md');
  assert.equal(pointer.quote('Grüße b.md'), '`Grüße b.md`');
  // Twice: the regex holds no position between calls.
  for (let i = 0; i < 2; i++) assert.equal(pointer.hasUnsafe('a\u200bb'), true);
});
