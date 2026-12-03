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
  const fresh = fileSize(file) <= 0;
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2000');
    // Only in a new file, before WAL mode writes its first page (later it no longer takes effect, and on an existing
    // file it would wait for the write lock): the pages a purge frees are then given back (indexer settle), so merging
    // segments does not leave the file larger. A --full build sets it in openBuild.
    if (fresh) db.exec('PRAGMA auto_vacuum=INCREMENTAL');
    // Freed pages are zeroed, so the text of a deleted chunk or doc does not stay in the file (indexer purgeDeleted).
    db.exec('PRAGMA secure_delete=ON');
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
    // The rollback journal is kept in memory, never as xcue.db.new-journal: a pass resumed after another took its lock
    // over would otherwise delete that pass's live journal by name at its next commit. Rollback still works, and a
    // build that crashes is discarded (it has no built_at), so it needs no journal on disk.
    // The pages a purge frees are given back (indexer settle), so merging segments does not leave the file larger.
    db.exec('PRAGMA auto_vacuum=INCREMENTAL');
    db.exec('PRAGMA journal_mode=MEMORY');
    db.exec('PRAGMA secure_delete=ON');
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

// True when the old file's -wal or -journal holds anything. SQLite replays a -wal it finds next to a database
// whatever the header says, and rolls back a hot -journal, without checking that either belongs to that file; once
// the new file has the name, either would be applied to it. A -wal emptied by a TRUNCATE checkpoint is 0 bytes.
function sidecarsHoldData(cur) {
  return fileSize(cur + '-wal') > 0 || fileSize(cur + '-journal') > 0;
}

// Bring the old file's sidecars to empty: a read (which rolls back a hot journal), a TRUNCATE checkpoint (which
// copies the WAL into the file and empties it), leaving WAL mode (which works only when no other connection is
// open, and then SQLite deletes the -wal and -shm itself), and a proper close. Then the empty sidecars are removed:
// on POSIX a connection still open on the old file keeps its own handles to them, so a connection to the new file
// makes fresh ones instead of sharing the old WAL index; on Windows the unlink fails while the old file is open, and
// so does the rename. Returns false, removing nothing, when data is still there (a reader held the WAL for the whole
// busy timeout): removing it would lose writes to the old index, which stays live when the swap fails.
function releaseOld(cur) {
  // Without the old file its sidecars are leftovers; with a damaged one there is nothing to protect.
  let protect = false;
  if (fs.existsSync(cur)) {
    const { DatabaseSync } = requireSqlite();
    let db = null;
    protect = true;
    try {
      db = new DatabaseSync(cur);
      db.exec('PRAGMA busy_timeout=2000');
      db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      try { db.exec('PRAGMA journal_mode=DELETE'); } catch { /* still open elsewhere */ }
    } catch (e) {
      protect = isBusy(e);
    } finally {
      if (db) try { db.close(); } catch { /* nothing to keep */ }
    }
  }
  if (protect && sidecarsHoldData(cur)) return false;
  for (const s of SIDECARS) unlinkQuiet(cur + s);
  return true;
}

// The waits between rename tries: 10 tries in about 2 s. On Windows the rename fails while any process has xcue.db
// open (SQLite opens it without delete sharing) or a virus scanner looks at either file for a moment.
const RENAME_WAITS_MS = [50, 100, 150, 200, 200, 250, 250, 300, 300];
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);

// {ok, tries, why}. Before each try the old file's sidecars are checked again: a writer that committed since
// releaseOld left data the new file must never see, and removing it would lose that write from the old index, which
// stays live when the swap fails. So the swap stops there and keeps .new for the next pass, which checkpoints first.
// Sidecars are never removed between tries.
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    if (fs.existsSync(to) && sidecarsHoldData(to)) {
      return { ok: false, tries: i, why: `${path.basename(to)} was written to during the swap` };
    }
    try {
      fs.renameSync(from, to);
      return { ok: true, tries: i + 1 };
    } catch (e) {
      if (!TRANSIENT.has(e.code) || i >= RENAME_WAITS_MS.length) {
        return { ok: false, tries: i + 1, why: `the rename failed with ${e.code || message(e)} after ${i + 1} tries` };
      }
    }
    sleepMs(RENAME_WAITS_MS[i]);
  }
}

function message(err) {
  return err && err.message ? err.message : String(err);
}

// The build ran with synchronous=OFF, so its pages may still be in the OS cache: flushed before the file takes the
// live name, or a power cut after the rename could leave a torn index. On Windows FlushFileBuffers needs write access.
function flushFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r+');
    fs.fsyncSync(fd);
  } catch {
    // A file system without fsync: the swap still happens.
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* nothing to keep */ }
  }
}

// Move xcue.db.new over xcue.db. false when there is nothing to swap or the swap failed; then .new is kept and
// report.why (when a report object is given) says why.
function swapIn(indexDir, report) {
  const fail = (why) => {
    if (report && why) report.why = why;
    return false;
  };
  const cur = path.join(indexDir, DB_FILE);
  const neu = cur + '.new';
  try {
    if (!fs.statSync(neu).isFile()) return false;
  } catch {
    return false;
  }
  flushFile(neu);
  if (!releaseOld(cur)) return fail(`the WAL of ${DB_FILE} could not be emptied: a reader held it for the busy timeout`);
  const r = renameRetry(neu, cur);
  if (!r.ok) return fail(r.why);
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
  DB_FILE, TOKENIZE, SCHEMA, requireSqlite, dbPath, openWrite, openBuild, openRead, createSchema, hasSchema, getMeta,
  setMeta, tx, isBusy, refreshDf, nChunks, swapIn, stemmer,
};
