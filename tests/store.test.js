'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

let home;
let indexDir;
let store;

test.before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
  indexDir = path.join(home, 'index');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir, sources: [] }));
  store = require('../scripts/lib/store');
});

test.after(() => {
  rmTree(home);
});

function freshDir(name) {
  const d = path.join(indexDir, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function match(db, q) {
  return db.prepare('SELECT rowid AS id, bm25(fts) AS s FROM fts WHERE fts MATCH ? ORDER BY s').all(q);
}

function ids(rows) {
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

test('dbPath and TOKENIZE', () => {
  const config = require('../scripts/lib/config');
  const cfg = config.load();
  assert.equal(store.dbPath(cfg), path.join(indexDir, 'xcue.db'));
  assert.equal(store.TOKENIZE, "porter unicode61 tokenchars '.-_:\\#@+%~'");
});

test('openWrite creates folder, schema and pragmas', () => {
  const file = path.join(freshDir('w1'), 'sub', 'xcue.db');
  const db = store.openWrite(file);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 2000);
  assert.equal(store.getMeta(db, 'schema'), '1');
  const fts = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'fts'").get().sql;
  assert.match(fts, /content='', contentless_delete=1/);
  assert.ok(fts.includes("tokenize = 'porter unicode61 tokenchars ''.-_:\\#@+%~'''"));
  const df = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'df'").get().sql;
  assert.match(df, /WITHOUT ROWID/);
  for (const t of ['meta', 'doc', 'chunk', 'vocab', 'secret_hit']) {
    assert.ok(db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(t), t);
  }
  db.close();
  // Opening again keeps the schema and its data.
  const db2 = store.openWrite(file);
  store.setMeta(db2, 'x', 'y');
  db2.close();
  const db3 = store.openWrite(file);
  assert.equal(store.getMeta(db3, 'x'), 'y');
  db3.close();
});

test('openRead: null on a missing file, read-only otherwise', () => {
  const dir = freshDir('r1');
  assert.equal(store.openRead(path.join(dir, 'nope.db')), null);
  const file = path.join(dir, 'xcue.db');
  const w = store.openWrite(file);
  store.setMeta(w, 'k', 'v');
  w.close();
  const r = store.openRead(file);
  assert.equal(store.getMeta(r, 'k'), 'v');
  assert.equal(r.prepare('PRAGMA busy_timeout').get().timeout, 2000);
  assert.throws(() => store.setMeta(r, 'k', 'w'), /readonly/i);
  r.close();
});

test('openBuild: fresh file in rollback mode, its journal in memory', () => {
  const dir = freshDir('b1');
  const file = path.join(dir, 'xcue.db.new');
  fs.writeFileSync(file, 'garbage');
  fs.writeFileSync(file + '-journal', 'garbage');
  const db = store.openBuild(file);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'memory');
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 0);
  assert.equal(store.getMeta(db, 'schema'), '1');
  db.close();
  assert.ok(!fs.existsSync(file + '-journal'));
});

test('getMeta / setMeta', () => {
  const db = store.openWrite(path.join(freshDir('m1'), 'xcue.db'));
  assert.equal(store.getMeta(db, 'missing'), null);
  store.setMeta(db, 'n', 23283);
  assert.equal(store.getMeta(db, 'n'), '23283');
  store.setMeta(db, 'obj', { a: [1, 2] });
  assert.deepEqual(JSON.parse(store.getMeta(db, 'obj')), { a: [1, 2] });
  store.setMeta(db, 'n', 'again');
  assert.equal(store.getMeta(db, 'n'), 'again');
  db.close();
});

test('FTS round trip: porter, tokenchars, prefix, delete, replace, bm25', () => {
  const db = store.openWrite(path.join(freshDir('f1'), 'xcue.db'));
  const ins = db.prepare('INSERT INTO fts(rowid, terms) VALUES (?, ?)');
  ins.run(1, 'release notes for the build');
  ins.run(2, 'rulings-0.9.0.md rulings 0.9.0.md rulings-0.9.0 0.9.0 md');
  ins.run(3, 'd:\\a\\b\\c.md d:\\a d:\\a\\b c.md d:\\a\\b\\c a\\b\\c.md md');
  ins.run(4, 'commit 8450a841deadbeef merged');
  ins.run(5, 'loose 0 9 rulings d a b c');

  // porter: "released" meets "release"
  assert.deepEqual(ids(match(db, '"released"')), [1]);
  assert.deepEqual(ids(match(db, '"releases"')), [1]);
  // tokenchars: each is one token, so the loose pieces in row 5 do not match
  assert.deepEqual(ids(match(db, '"0.9.0"')), [2]);
  assert.deepEqual(ids(match(db, '"rulings-0.9.0.md"')), [2]);
  assert.deepEqual(ids(match(db, '"d:\\a\\b\\c.md"')), [3]);
  const vocab = new Set(db.prepare('SELECT term FROM vocab').all().map((r) => r.term));
  for (const t of ['0.9.0', 'rulings-0.9.0.md', 'd:\\a\\b\\c.md']) assert.ok(vocab.has(t), t);
  // prefix: a short commit id finds the long one
  assert.deepEqual(ids(match(db, '"8450a841"*')), [4]);

  // contentless_delete: DELETE and INSERT OR REPLACE by rowid
  db.prepare('DELETE FROM fts WHERE rowid = ?').run(4);
  assert.deepEqual(ids(match(db, '"8450a841"*')), []);
  db.prepare('INSERT OR REPLACE INTO fts(rowid, terms) VALUES (?, ?)').run(1, 'entirely different words');
  assert.deepEqual(ids(match(db, '"released"')), []);
  assert.deepEqual(ids(match(db, '"different"')), [1]);

  // bm25: non-zero and ordered, more occurrences first
  ins.run(10, 'zebra apple');
  ins.run(11, 'zebra zebra zebra apple');
  ins.run(12, 'apple pear plum');
  const rows = match(db, '"zebra" OR "apple"');
  assert.equal(rows.length, 3);
  for (const r of rows) assert.notEqual(r.s, 0);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].s <= rows[i].s);
  assert.equal(rows[0].id, 11);
  assert.equal(rows[rows.length - 1].id, 12);
  db.close();
});

test('refreshDf and nChunks', () => {
  const db = store.openWrite(path.join(freshDir('d1'), 'xcue.db'));
  const insC = db.prepare('INSERT INTO chunk(id, doc, line_start, line_end) VALUES (?, 1, 1, 2)');
  const insF = db.prepare('INSERT INTO fts(rowid, terms) VALUES (?, ?)');
  store.tx(db, () => {
    insC.run(1); insF.run(1, 'alpha beta released');
    insC.run(2); insF.run(2, 'alpha gamma');
    insC.run(3); insF.run(3, 'alpha alpha delta');
  });
  assert.equal(store.nChunks(db), 3);
  store.setMeta(db, 'chunks_changed', '7');
  store.refreshDf(db);
  const df = Object.fromEntries(db.prepare('SELECT term, n FROM df').all().map((r) => [r.term, r.n]));
  assert.deepEqual(df, { alpha: 3, beta: 1, releas: 1, gamma: 1, delta: 1 });
  assert.equal(store.getMeta(db, 'n_chunks'), '3');
  assert.equal(store.getMeta(db, 'chunks_changed'), '0');
  assert.match(store.getMeta(db, 'df_at'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  // A delete is reflected after the next refresh; nChunks prefers the meta value.
  store.tx(db, () => {
    db.prepare('DELETE FROM chunk WHERE id = 3').run();
    db.prepare('DELETE FROM fts WHERE rowid = 3').run();
  });
  assert.equal(store.nChunks(db), 3);
  store.refreshDf(db);
  assert.equal(store.nChunks(db), 2);
  assert.equal(db.prepare("SELECT n FROM df WHERE term = 'alpha'").get().n, 2);
  assert.equal(db.prepare("SELECT n FROM df WHERE term = 'delta'").get(), undefined);
  // Inside a caller's transaction it joins that transaction.
  store.tx(db, () => store.refreshDf(db));
  db.close();
});

test('tx commits, and rolls back and rethrows on error', () => {
  const db = store.openWrite(path.join(freshDir('t1'), 'xcue.db'));
  assert.equal(store.tx(db, () => { store.setMeta(db, 'a', '1'); return 42; }), 42);
  assert.equal(store.getMeta(db, 'a'), '1');
  assert.throws(() => store.tx(db, () => {
    store.setMeta(db, 'b', '2');
    store.setMeta(db, 'a', 'changed');
    throw new Error('boom');
  }), /boom/);
  assert.equal(store.getMeta(db, 'b'), null);
  assert.equal(store.getMeta(db, 'a'), '1');
  assert.equal(db.isTransaction, false);
  db.close();
});

test('isBusy with two connections', () => {
  const file = path.join(freshDir('busy'), 'xcue.db');
  const a = store.openWrite(file);
  const b = store.openWrite(file);
  b.exec('PRAGMA busy_timeout=50');
  a.exec('BEGIN IMMEDIATE');
  let err = null;
  try {
    b.exec('BEGIN IMMEDIATE');
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'second writer must fail');
  assert.equal(store.isBusy(err), true);
  a.exec('ROLLBACK');
  let other = null;
  try {
    b.exec('SELECT * FROM no_such_table');
  } catch (e) {
    other = e;
  }
  assert.equal(store.isBusy(other), false);
  assert.equal(store.isBusy(new Error('database is locked')), true);
  assert.equal(store.isBusy(null), false);
  a.close();
  b.close();
});

test('stemmer stems like the index', () => {
  const stem = store.stemmer();
  assert.deepEqual(stem(['released', 'd:\\a\\b.md', '0.9.0', 'c++']), ['releas', 'd:\\a\\b.md', '0.9.0', 'c++']);
  assert.deepEqual(stem(['releases', '!!', '']), ['releas', '!!', '']);
  assert.deepEqual(stem([]), []);
  // Reusable: earlier forms do not leak into later calls.
  assert.deepEqual(stem(['running']), ['run']);
  stem.close();
});

function makeOld(dir, values) {
  const cur = path.join(dir, 'xcue.db');
  const w = store.openWrite(cur);
  w.exec('PRAGMA wal_autocheckpoint=0');
  w.exec('CREATE TABLE IF NOT EXISTS t(v TEXT)');
  w.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const ins = w.prepare('INSERT INTO t VALUES (?)');
  for (const v of values) ins.run(v);
  return { cur, w };
}

function makeNew(cur, values) {
  const db = store.openBuild(cur + '.new');
  db.exec('CREATE TABLE t(v TEXT)');
  const ins = db.prepare('INSERT INTO t VALUES (?)');
  for (const v of values) ins.run(v);
  db.close();
}

function readAll(file) {
  const db = store.openRead(file);
  try {
    return db.prepare('SELECT v FROM t ORDER BY rowid').all().map((r) => r.v);
  } finally {
    db.close();
  }
}

// On Windows the rename fails while the reader has the file open (covered by the retry and keep-.new path).
test('swapIn: a stale WAL of the old file never reaches the new file', { skip: process.platform === 'win32' }, () => {
  const dir = freshDir('swap1');
  const xs = Array.from({ length: 60 }, (_, i) => 'X' + i);
  const { cur, w } = makeOld(dir, xs);
  const reader = store.openRead(cur);
  assert.equal(reader.prepare('SELECT count(*) AS n FROM t').get().n, 60);
  w.close(); // the reader stays open, so the WAL keeps its frames
  assert.ok(fs.statSync(cur + '-wal').size > 0);
  makeNew(cur, ['Y']);

  assert.equal(store.swapIn(dir), true);
  assert.ok(!fs.existsSync(cur + '.new'));
  assert.deepEqual(readAll(cur), ['Y']);
  const fresh = store.openRead(cur);
  assert.equal(fresh.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(fresh.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  fresh.close();

  // A write to the new file goes to its own WAL: the old reader keeps a consistent view of the old file, and the
  // write survives the old reader closing.
  const nw = store.openWrite(cur);
  nw.exec('PRAGMA wal_autocheckpoint=0');
  nw.prepare('INSERT INTO t VALUES (?)').run('Z');
  assert.equal(reader.prepare('SELECT count(*) AS n FROM t').get().n, 60);
  assert.equal(reader.prepare("SELECT count(*) AS n FROM t WHERE v = 'Z'").get().n, 0);
  reader.close();
  assert.deepEqual(readAll(cur), ['Y', 'Z']);
  nw.close();
  assert.deepEqual(readAll(cur), ['Y', 'Z']);
});

test('swapIn: no old file, stale sidecars are dropped', () => {
  const dir = freshDir('swap2');
  const cur = path.join(dir, 'xcue.db');
  makeNew(cur, ['Y']);
  fs.writeFileSync(cur + '-wal', Buffer.alloc(4096, 7));
  fs.writeFileSync(cur + '-shm', Buffer.alloc(32768, 7));
  assert.equal(store.swapIn(dir), true);
  assert.deepEqual(readAll(cur), ['Y']);
});

test('swapIn: nothing to swap', () => {
  const dir = freshDir('swap3');
  assert.equal(store.swapIn(dir), false);
});

test('swapIn failure keeps .new and returns false', () => {
  // The rename fails: the target is a folder.
  const dir = freshDir('swap4');
  const cur = path.join(dir, 'xcue.db');
  fs.mkdirSync(path.join(cur, 'inside'), { recursive: true });
  makeNew(cur, ['Y']);
  assert.equal(store.swapIn(dir), false);
  assert.ok(fs.existsSync(cur + '.new'));
  assert.deepEqual(readAll(cur + '.new'), ['Y']);
});

test('swapIn waits out a reader in a transaction, then keeps .new and the old index whole', () => {
  const dir = freshDir('swap5');
  const { cur, w } = makeOld(dir, ['X1', 'X2']);
  const reader = store.openRead(cur);
  reader.exec('BEGIN');
  assert.equal(reader.prepare('SELECT count(*) AS n FROM t').get().n, 2);
  makeNew(cur, ['Y']);
  assert.equal(store.swapIn(dir), false);
  assert.ok(fs.existsSync(cur + '.new'));
  reader.exec('COMMIT');
  reader.close();
  w.close();
  assert.deepEqual(readAll(cur), ['X1', 'X2']);
  // The next attempt succeeds.
  assert.equal(store.swapIn(dir), true);
  assert.deepEqual(readAll(cur), ['Y']);
});
