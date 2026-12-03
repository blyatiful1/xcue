'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const { terms, termList, pieces, forms, clean } = require('../scripts/lib/terms');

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

test('the three examples of section 5.5, order included', () => {
  assert.equal(terms('RULINGS-0.9.0.md'), 'rulings-0.9.0.md rulings 0.9.0.md rulings-0.9.0 0.9.0 md');
  assert.equal(terms('D:\\a\\b\\c.md'), 'd:\\a\\b\\c.md d:\\a d:\\a\\b c.md d:\\a\\b\\c a\\b\\c.md md');
  assert.equal(terms('build-cache'), 'build-cache build cache buildcache');
});

test('one-character forms are dropped, digits included', () => {
  assert.equal(terms('a b c 1 2 3'), '');
  assert.equal(terms('0.9.0'), '0.9.0');
  assert.equal(terms('v1.2'), 'v1.2 1.2 v1');
  assert.equal(terms('x.y'), 'x.y');
  assert.equal(terms('a1 b 2 cd'), 'a1 cd');
  assert.equal(terms('C++'), '', 'strip leaves "c", one character');
  assert.equal(terms('\u{1D4B3}'), '', 'one astral character is one character');
  assert.ok(!termList('release 0.9.0 of x-1').some((f) => [...f].length < 2));
});

test('joined forms for hyphen and underscore names', () => {
  assert.equal(terms('call-name'), 'call-name call name callname');
  assert.equal(terms('call_name'), 'call_name call name callname');
  assert.equal(terms('my-call_name'), 'my-call_name my call name mycallname');
  assert.equal(terms('a-b'), 'a-b ab', 'parts are too short, the joined form is not');
  assert.equal(terms('Ünïcode-Wörd'), 'ünïcode-wörd ünïcode wörd ünïcodewörd');
  // A name with a dot or a path is not a joinable name.
  assert.ok(!termList('x-1.2').includes('x12'));
  assert.ok(!termList('a/b-c').includes('abc'));
});

test('path prefixes of two or more segments, and every segment', () => {
  assert.deepEqual(termList('notes/plans/PLAN-RELEASE-1.4.md'), [
    'notes\\plans\\plan-release-1.4.md', 'notes\\plans', 'notes', 'plans', 'plan-release-1.4.md', 'plan', 'release',
    '1.4.md', 'notes\\plans\\plan-release-1.4', '1.4', 'md',
  ]);
  const f = termList('/home/me/repos/app/docs/RELEASE.md');
  for (const want of ['home\\me\\repos\\app\\docs\\release.md', 'home\\me', 'home\\me\\repos', 'home\\me\\repos\\app',
    'home\\me\\repos\\app\\docs', 'repos', 'app', 'docs', 'release.md', 'home\\me\\repos\\app\\docs\\release']) {
    assert.ok(f.includes(want), want);
  }
  // "/" and "\" give the same forms; repeated separators collapse.
  assert.equal(terms('a1//b2\\\\c3'), terms('a1\\b2\\c3'));
});

test('clean strips punctuation at both ends, turns / into \\ and lower-cases', () => {
  assert.equal(clean('--Foo//Bar..'), 'foo\\bar');
  assert.equal(clean('#tag'), 'tag');
  assert.equal(clean('@user:'), 'user');
  assert.equal(clean('~/notes/'), 'notes');
  assert.equal(clean('100%'), '100');
  assert.equal(clean('...'), '');
  assert.equal(clean('a.b'), 'a.b');
});

test('pieces split on white space, quotes, backticks and < > ( ) [ ] { } | , ; * ! ? = ^ $ &', () => {
  assert.deepEqual(pieces('He said "hi" (twice), then [ran] {x}|y; *z*! a?b=c^d$e&f <g> `h` \'i\''),
    ['he', 'said', 'hi', 'twice', 'then', 'ran', 'x', 'y', 'z', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
  assert.deepEqual(pieces('tab\there\nnew  line'), ['tab', 'here', 'new', 'line']);
  assert.deepEqual(pieces(''), []);
  assert.deepEqual(pieces(null), []);
});

test('unicode is NFC-normalised before splitting', () => {
  assert.equal(terms('Cafe\u0301'), terms('Café'));
});

test('forms of a letters-and-digits piece is the piece itself', () => {
  assert.deepEqual(forms('release'), ['release']);
  assert.deepEqual(forms('x'), []);
  assert.deepEqual(forms(''), []);
  assert.deepEqual(forms('user:pass'), ['user:pass', 'user', 'pass']);
});

test('termList keeps repeats across pieces, so term frequency counts', () => {
  assert.deepEqual(termList('deploy Deploy DEPLOY'), ['deploy', 'deploy', 'deploy']);
  assert.equal(terms('one two'), 'one two');
});
