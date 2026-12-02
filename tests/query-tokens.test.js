'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const qt = require('../scripts/lib/query-tokens');
const { terms } = require('../scripts/lib/terms');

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

function sqlite() {
  try {
    return require('../scripts/lib/store').requireSqlite();
  } catch {
    return require('node:sqlite');
  }
}

const TOKENIZE = "porter unicode61 tokenchars '.-_:\\#@+%~'";
const sqlStr = (s) => "'" + s.replace(/'/g, "''") + "'";

// An in-memory FTS5 table with the index's tokenizer and a vocab view of its token instances.
function ftsTable() {
  const { DatabaseSync } = sqlite();
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE t USING fts5(x, tokenize = ${sqlStr(TOKENIZE)});
           CREATE VIRTUAL TABLE v USING fts5vocab(t, 'instance');`);
  return db;
}

// Seeded generator, so a failure can be replayed.
function rng(seed) {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

const FRAGMENTS = [
  'NEAR', 'NEAR(', 'NEAR/3', 'AND', 'OR', 'NOT', '"', '""', '*', '^', '(', ')', ':', '+', '-', 'col:', '{a b}', 'a*',
  '^start', '"phrase query"', 'x:y', '\\', '/', '.', '..', '#', '@', '%', '~', '_', '\'', '`', ',', ';', '!', '?',
  'release', 'the', 'and', 'build-cache', '0.9.0', 'D:\\a\\b.md', '8450a841', 'c++', '#tag', '@user', '100%',
  '~home', 'x_y', 'RULINGS-0.9.0.md', 'path/to/file.md', 'é', 'e\u0301', 'ß', 'Ж', '中文', '😀', 'ﬁ', 'İ', '\u0301',
  '\u200b', '\u00a0', 'Ω', 'العربية', 'हिन्दी', 'ไทย', '\u19B0', '\u19C8', '\u1CF2', '\uE000', '\uD800', '\uDC00',
  'Ａ', '²', 'Ⅻ', '\u3000', '\t', '\n', '\u2028', '\u{1F600}', '\u{20000}', '\u{E0001}', '\u{F0000}', 'a\u{20000}b',
  ' ', ' ', ' ',
];

function randomString(rnd) {
  let s = '';
  const n = 1 + rnd(12);
  for (let i = 0; i < n; i++) {
    const k = rnd(10);
    if (k < 6) s += FRAGMENTS[rnd(FRAGMENTS.length)];
    else if (k < 8) s += String.fromCharCode(32 + rnd(95));
    else {
      let cp = rnd(0x110000);
      if (cp >= 0xd800 && cp <= 0xdfff && rnd(2)) cp = 0x41;
      s += String.fromCodePoint(cp);
    }
  }
  return s;
}

const TOKEN_CHARS = /^[\p{L}\p{N}\p{Co}.\-_:\\#@+%~]+$/u;

test('every promptForms output is exactly one FTS token (property test)', () => {
  const rnd = rng(20261202);
  const db = ftsTable();
  const ins = db.prepare('INSERT INTO t(rowid, x) VALUES (?, ?)');
  const match = db.prepare('SELECT count(*) AS n FROM t WHERE t MATCH ?');
  const all = new Map();
  db.exec('BEGIN');
  for (let i = 0; i < 4000; i++) {
    const prompt = randomString(rnd);
    const forms = qt.promptForms(prompt, 4000);
    assert.equal(new Set(forms).size, forms.length, 'unique: ' + JSON.stringify(prompt));
    for (const f of forms) {
      assert.ok(TOKEN_CHARS.test(f), JSON.stringify(f));
      assert.ok([...f].length >= 2, 'no one-character form: ' + JSON.stringify(f));
      assert.ok(!qt.STOP.has(f), 'no stop word: ' + f);
      if (!all.has(f)) {
        all.set(f, all.size + 1);
        ins.run(all.size, f);
      }
    }
    // The OR query of a prompt is valid FTS syntax.
    if (forms.length) match.get(qt.orQuery(forms));
  }
  db.exec('COMMIT');
  assert.ok(all.size > 1000, 'the generator gives many forms');
  const counts = db.prepare('SELECT doc, count(*) AS n FROM v GROUP BY doc').all();
  const byDoc = new Map(counts.map((r) => [Number(r.doc), Number(r.n)]));
  for (const [f, id] of all) {
    assert.equal(byDoc.get(id), 1, 'one token: ' + JSON.stringify(f) + ' ' + [...f].map((c) => c.codePointAt(0).toString(16)).join(' '));
    // Each quoted form matches at least its own row.
    assert.ok(match.get(qt.quote(f)).n >= 1, JSON.stringify(f));
  }
  db.close();
});

test('only stop words, or only one-character pieces, give no forms', () => {
  assert.deepEqual(qt.promptForms('the and of to is it', 4000), []);
  assert.deepEqual(qt.promptForms('What would you do with this?', 4000), []);
  assert.deepEqual(qt.promptForms('a b c 1 2 3 ! ? ( )', 4000), []);
  assert.deepEqual(qt.promptForms('', 4000), []);
  assert.deepEqual(qt.promptForms(null, 4000), []);
});

test('promptForms expands, drops stop words and repeats', () => {
  assert.deepEqual(qt.promptForms('Where is the build-cache for 0.9.0? Build it.', 4000),
    ['build-cache', 'build', 'cache', 'buildcache', '0.9.0']);
  assert.deepEqual(qt.promptForms('NEAR("deploy" OR ship*)', 4000), ['near', 'deploy', 'ship']);
});

test('maxChars truncates the prompt before splitting', () => {
  assert.deepEqual(qt.promptForms('alpha beta gamma', 10), ['alpha', 'beta']);
  assert.deepEqual(qt.promptForms('alpha beta gamma', 9), ['alpha', 'bet']);
  assert.deepEqual(qt.promptForms('alpha beta gamma'), ['alpha', 'beta', 'gamma']);
  const long = 'word '.repeat(2000) + 'needle';
  assert.ok(!qt.promptForms(long, 4000).includes('needle'));
});

test('ftsPieces splits at non-token characters and drops one-character pieces', () => {
  assert.deepEqual(qt.ftsPieces('a☃.b'), ['.b']);
  assert.deepEqual(qt.ftsPieces('d:\\a\\b.md'), ['d:\\a\\b.md']);
  assert.deepEqual(qt.ftsPieces('\u{20000} ab\u{20001}'), ['ab\u{20001}']);
  assert.deepEqual(qt.ftsPieces('x\u19B0yz'), ['yz']);
});

test('quote and orQuery escape double quotes', () => {
  assert.equal(qt.quote('a"b'), '"a""b"');
  assert.equal(qt.orQuery(['a"b', 'cd']), '"a""b" OR "cd"');
  assert.equal(qt.orQuery([]), '');
});

test('exactQuery: AND of whole tokens, stop words kept, hex ids of 7 to 40 characters with a digit get a prefix *', () => {
  const q = qt.exactQuery('Fix 8450a84 in build-cache', 4000);
  assert.equal(q.query, '"fix" AND "8450a84"* AND "in" AND "build-cache"');
  assert.deepEqual(q.tokens, ['fix', '8450a84', 'in', 'build-cache']);
  const star = (s) => qt.exactQuery(s, 4000).query.endsWith('*');
  assert.ok(star('8450A84'), 'upper case is lower-cased first');
  assert.ok(star('8450a841' + 'a'.repeat(32)), '40 characters');
  assert.ok(!star('8450a841' + 'a'.repeat(33)), '41 characters');
  assert.ok(!star('8450a8'), '6 characters');
  assert.ok(!star('deadbeef'), 'no digit');
  assert.ok(!star('1234567g'), 'not hex');
  assert.equal(qt.exactQuery('the the THE', 4000).query, '"the"');
  assert.equal(qt.exactQuery('', 4000).query, '');
  assert.equal(qt.exactQuery('alpha beta', 5).query, '"alpha"');
});

test('isIdForm: a digit, ".", "\\" or ":"', () => {
  for (const f of ['0.9.0', 'v2', 'd:\\a', 'a.md', 'x:y', '8450a84']) assert.ok(qt.isIdForm(f), f);
  for (const f of ['release', 'build-cache', 'call_name']) assert.ok(!qt.isIdForm(f), f);
});

test('FTS round trip: terms on the index side, query forms on the other', () => {
  const { DatabaseSync } = sqlite();
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE fts USING fts5(terms, content='', contentless_delete=1, tokenize = ${sqlStr(TOKENIZE)});`);
  const docs = [
    'RULINGS-0.9.0.md\nRelease rulings\nThe build-cache was released in 0.9.0.',
    'notes/BUILD.md\nCommits\nMerged 8450a841c2d9e0f1 into main.',
    'D:\\a\\b\\c.md\nPaths\nWindows path doc.',
    'misc/NOTES.md\nOther\nNothing relevant here, only words.',
  ];
  const ins = db.prepare('INSERT INTO fts(rowid, terms) VALUES (?, ?)');
  docs.forEach((d, i) => ins.run(i + 1, terms(d)));
  const hits = (q) => db.prepare('SELECT rowid FROM fts WHERE fts MATCH ? ORDER BY bm25(fts)').all(q).map((r) => Number(r.rowid));
  assert.deepEqual(hits(qt.orQuery(qt.promptForms('when was 0.9.0 released?', 4000)))[0], 1);
  assert.deepEqual(hits(qt.orQuery(qt.promptForms('buildcache', 4000))), [1]);
  assert.deepEqual(hits(qt.exactQuery('8450a841', 4000).query), [2]);
  assert.deepEqual(hits(qt.exactQuery('merged 8450a84', 4000).query), [2]);
  assert.deepEqual(hits(qt.exactQuery('d:\\a\\b\\c.md', 4000).query), [3]);
  assert.deepEqual(hits(qt.orQuery(qt.promptForms('"NEAR(" OR * ^x', 4000))), []);
  db.close();
});
