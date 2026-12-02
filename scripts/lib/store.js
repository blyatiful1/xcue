'use strict';
// The index file (section 5.7): schema, opening modes, meta, transactions, df refresh and the --full swap.

const fs = require('fs');
const path = require('path');

const DB_FILE = 'xcue.db';
const TOKENIZE = "porter unicode61 tokenchars '.-_:\\#@+%~'";
const SIDECARS = ['-wal', '-shm', '-journal'];

let sqlite = null;

// node:sqlite is loaded only here, so a hook with nothing to do never pays for it.
function requireSqlite() {
  if (!sqlite) sqlite = require('node:sqlite');
  return sqlite;
}

function sqlString(s) {
  return "'" + s.replace(/'/g, "''") + "'";
}

const SCHEMA = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE doc(
  id INTEGER PRIMARY KEY,
  source TEXT, kind TEXT,                    -- kind: 'file' | 'git'
  path TEXT UNIQUE,                          -- absolute file path, or repo@ref:relpath
  repo TEXT, ref TEXT, relpath TEXT,
  size INTEGER, mtime_ms INTEGER, sha256 TEXT, blob TEXT,
  n_chunks INTEGER, dropped INTEGER, dup_of INTEGER, superseded INTEGER DEFAULT 0, indexed_at TEXT);
CREATE TABLE chunk(id INTEGER PRIMARY KEY, doc INTEGER, line_start INTEGER, line_end INTEGER,
  date TEXT, date_src TEXT, tool_date TEXT);
CREATE INDEX chunk_doc ON chunk(doc);
CREATE VIRTUAL TABLE fts USING fts5(terms, content='', contentless_delete=1,
  tokenize = ${sqlString(TOKENIZE)});
CREATE VIRTUAL TABLE vocab USING fts5vocab(fts, 'row');
CREATE TABLE df(term TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID;
CREATE TABLE secret_hit(doc INTEGER, line INTEGER, pattern TEXT, found_at TEXT);
-- Not in section 5.7: copy targets and copy repairs look docs up by sha256 and dup_of.
CREATE INDEX doc_sha ON doc(sha256);
CREATE INDEX doc_dup ON doc(dup_of) WHERE dup_of IS NOT NULL;
`;

function dbPath(cfg) {
  return path.join(cfg.indexDir, DB_FILE);
}

// db.isTransaction is missing before Node 22.16; then only transactions opened by tx() are known.
const openTx = new WeakSet();

function inTransaction(db) {
  return typeof db.isTransaction === 'boolean' ? db.isTransaction : openTx.has(db);
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  openTx.add(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    // Fails harmlessly when SQLite already rolled back.
    try { db.exec('ROLLBACK'); } catch { /* the original error matters */ }
    throw e;
  } finally {
    openTx.delete(db);
  }
}

// Run fn in a transaction of its own unless the caller already opened one.
function inTx(db, fn) {
  return inTransaction(db) ? fn() : tx(db, fn);
}

function isBusy(err) {
  if (!err) return false;
  if (typeof err.errcode === 'number') {
    const primary = err.errcode & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  return /database (table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(err.message || ''));
}

function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMeta(db, key, value) {
  let v = value;
  if (v === undefined) v = null;
  else if (v !== null && typeof v === 'object') v = JSON.stringify(v);
  else if (v !== null && typeof v !== 'string') v = String(v);
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, v);
}

function createSchema(db) {
  inTx(db, () => {
    db.exec(SCHEMA);
    setMeta(db, 'schema', '1');
  });
}

function hasSchema(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
}

function openWrite(file) {
  const { DatabaseSync } = requireSqlite();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA synchronous=NORMAL');
    if (!hasSchema(db)) {
      // Re-check under the write lock: another process may have created it meanwhile.
      tx(db, () => { if (!hasSchema(db)) createSchema(db); });
    }
  } catch (e) {
    try { db.close(); } catch { /* keep the original error */ }
    throw e;
  }
  return db;
}

function unlinkQuiet(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    return e.code === 'ENOENT';
  }
}

function openBuild(file) {
  const { DatabaseSync } = requireSqlite();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const f of [file, ...SIDECARS.map((s) => file + s)]) {
    if (!unlinkQuiet(f)) throw new Error(`cannot remove ${f}`);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('PRAGMA journal_mode=DELETE');
    db.exec('PRAGMA synchronous=OFF');
    createSchema(db);
  } catch (e) {
    try { db.close(); } catch { /* keep the original error */ }
    throw e;
  }
  return db;
}

function openRead(file) {
  if (!fs.existsSync(file)) return null;
  const { DatabaseSync } = requireSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout=2000');
  return db;
}

function refreshDf(db) {
  inTx(db, () => {
    db.exec('DELETE FROM df');
    db.exec('INSERT INTO df SELECT term, doc FROM vocab');
    const n = db.prepare('SELECT count(*) AS n FROM chunk').get().n;
    setMeta(db, 'df_at', new Date().toISOString());
    setMeta(db, 'n_chunks', String(n));
    setMeta(db, 'chunks_changed', '0');
  });
}

function nChunks(db) {
  const v = getMeta(db, 'n_chunks');
  if (v !== null && /^\d+$/.test(v)) return Number(v);
  return db.prepare('SELECT count(*) AS n FROM chunk').get().n;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

// Bytes 18 and 19 of a database header are 1 in rollback mode and 2 in WAL mode.
function inRollbackMode(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(20);
    if (fs.readSync(fd, buf, 0, 20, 0) < 20) return false;
    return buf[18] === 1 && buf[19] === 1;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Empty the old file's WAL and leave WAL mode, so no -wal or -shm stays behind. When another connection still has
// the old file open, leaving WAL mode fails, but the checkpoint has emptied the WAL. Returns false when the WAL could
// not be emptied (a reader held it for the whole busy timeout): unlinking it then would damage the old index if the
// rename failed.
function releaseOld(cur) {
  // Without the old file its sidecars are leftovers; with a damaged one there is nothing to protect.
  let keepWal = false;
  if (fs.existsSync(cur)) {
    const { DatabaseSync } = requireSqlite();
    let db = null;
    keepWal = true;
    try {
      db = new DatabaseSync(cur);
      db.exec('PRAGMA busy_timeout=2000');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (e) {
      keepWal = isBusy(e);
    }
    if (db) {
      try { db.exec('PRAGMA journal_mode=DELETE'); } catch { /* still open elsewhere */ }
      try { db.close(); } catch { /* nothing to keep */ }
    }
  }
  if (keepWal && fileSize(cur + '-wal') > 0) return false;
  // On POSIX a connection still open on the old file keeps its own handles to these; new connections to the new
  // file then create fresh ones instead of sharing the old file's WAL index. On Windows the unlink fails while the
  // file is open, and so does the rename below.
  for (const s of SIDECARS) unlinkQuiet(cur + s);
  return true;
}

function renameRetry(from, to, ms) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      fs.renameSync(from, to);
      return true;
    } catch (e) {
      const transient = e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY';
      if (!transient || Date.now() >= until) return false;
      for (const s of SIDECARS) unlinkQuiet(to + s);
      sleepMs(100);
    }
  }
}

function swapIn(indexDir) {
  const cur = path.join(indexDir, DB_FILE);
  const neu = cur + '.new';
  try {
    if (!fs.statSync(neu).isFile()) return false;
  } catch {
    return false;
  }
  if (!releaseOld(cur)) return false;
  if (!renameRetry(neu, cur, 5000)) return false;
  // The new file was built in rollback mode, so any -wal or -shm next to it while its header still says so was
  // left by a connection to the old file; applying it would corrupt the new index.
  if (inRollbackMode(cur)) for (const s of SIDECARS) unlinkQuiet(cur + s);
  try {
    const { DatabaseSync } = requireSqlite();
    const db = new DatabaseSync(cur);
    try {
      db.exec('PRAGMA busy_timeout=2000');
      db.exec('PRAGMA journal_mode=WAL');
    } finally {
      db.close();
    }
  } catch {
    // The swap is done; openWrite sets WAL on the next write.
  }
  return true;
}

// Stems exactly as the index has them (section 6.1 step 5): one in-memory FTS5 table with the same tokenizer.
function stemmer() {
  const { DatabaseSync } = requireSqlite();
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE s USING fts5(t, tokenize = ${sqlString(TOKENIZE)});
    CREATE VIRTUAL TABLE sv USING fts5vocab(s, 'instance');`);
  const ins = db.prepare('INSERT INTO s(rowid, t) VALUES (?, ?)');
  const sel = db.prepare('SELECT doc, term FROM sv ORDER BY doc, "offset"');
  const stem = (forms) => {
    db.exec('DELETE FROM s');
    forms.forEach((f, i) => ins.run(i + 1, String(f)));
    const first = new Map();
    for (const row of sel.all()) if (!first.has(row.doc)) first.set(row.doc, row.term);
    return forms.map((f, i) => (first.has(i + 1) ? first.get(i + 1) : f));
  };
  stem.close = () => db.close();
  return stem;
}

module.exports = {
  DB_FILE, TOKENIZE, SCHEMA, requireSqlite, dbPath, openWrite, openBuild, openRead, createSchema, getMeta, setMeta,
  tx, isBusy, refreshDf, nChunks, swapIn, stemmer,
};
