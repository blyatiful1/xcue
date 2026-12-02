'use strict';
// Index passes and single files (section 5.8): change detection, copies, log appends, the --full build and swap,
// the lock, the pending file and the pass statistics doctor shows.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');
const walk = require('./walk');
const git = require('./git');
const records = require('./records');
const secrets = require('./secrets');
const seen = require('./seen');
const log = require('./log');
const { makeMasker } = require('./mask');
const { terms } = require('./terms');
const { makeDeny } = require('./deny');

const LOCK_FILE = 'index.lock';
const LAST_FILE = 'index.last';
const PENDING_FILE = 'pending';
const EVAL_SETS_FILE = 'eval-sets.json';
const LOCK_STALE_MS = 2 * 3600 * 1000;
// A lock file that cannot be parsed may be in the middle of being written; after this long it is garbage.
const LOCK_UNREADABLE_MS = 60 * 1000;
const SESSION_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const DF_MAX_AGE_MS = 24 * 3600 * 1000;
const DF_CHANGED_SHARE = 0.05;
const GIT_BATCH = 500;
const RULE_PATHS_MAX = 1000;

const DOC_COLS = 'id, source, kind, path, repo, ref, relpath, size, mtime_ms, sha256, blob, n_chunks, dropped, dup_of, superseded';

const SQL = {
  docByPath: `SELECT ${DOC_COLS} FROM doc WHERE path = ?`,
  docById: `SELECT ${DOC_COLS} FROM doc WHERE id = ?`,
  allDocs: 'SELECT id, path, kind FROM doc',
  insDoc: `INSERT INTO doc(source, kind, path, repo, ref, relpath, size, mtime_ms, sha256, blob, n_chunks, dropped,
    dup_of, superseded, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  updDoc: `UPDATE doc SET source = ?, kind = ?, path = ?, repo = ?, ref = ?, relpath = ?, size = ?, mtime_ms = ?,
    sha256 = ?, blob = ?, n_chunks = ?, dropped = ?, dup_of = ?, superseded = ?, indexed_at = ? WHERE id = ?`,
  setCounts: 'UPDATE doc SET n_chunks = ?, dropped = ? WHERE id = ?',
  touch: 'UPDATE doc SET size = ?, mtime_ms = ?, blob = ? WHERE id = ?',
  // Forces a re-read at the next pass: a size of -1 never matches a file.
  orphan: 'UPDATE doc SET dup_of = NULL, n_chunks = 0, size = -1, sha256 = NULL WHERE id = ?',
  delDoc: 'DELETE FROM doc WHERE id = ?',
  countChunks: 'SELECT count(*) AS n FROM chunk WHERE doc = ?',
  countChunksFrom: 'SELECT count(*) AS n FROM chunk WHERE doc = ? AND line_start >= ?',
  countHits: 'SELECT count(*) AS n FROM secret_hit WHERE doc = ?',
  ftsDelDoc: 'DELETE FROM fts WHERE rowid IN (SELECT id FROM chunk WHERE doc = ?)',
  chunkDelDoc: 'DELETE FROM chunk WHERE doc = ?',
  hitDelDoc: 'DELETE FROM secret_hit WHERE doc = ?',
  ftsDelFrom: 'DELETE FROM fts WHERE rowid IN (SELECT id FROM chunk WHERE doc = ? AND line_start >= ?)',
  chunkDelFrom: 'DELETE FROM chunk WHERE doc = ? AND line_start >= ?',
  hitDelFrom: 'DELETE FROM secret_hit WHERE doc = ? AND line >= ?',
  insChunk: 'INSERT INTO chunk(doc, line_start, line_end, date, date_src, tool_date) VALUES (?, ?, ?, ?, ?, ?)',
  insFts: 'INSERT INTO fts(rowid, terms) VALUES (?, ?)',
  insHit: 'INSERT INTO secret_hit(doc, line, pattern, found_at) VALUES (?, ?, ?, ?)',
  copyTarget: `SELECT id, superseded FROM doc WHERE sha256 = ? AND n_chunks > 0 AND dup_of IS NULL AND id <> ?
    ORDER BY id LIMIT 1`,
  // Only copies still holding the old content: a copy made of the doc's new content points to it rightly.
  staleCopies: `SELECT ${DOC_COLS} FROM doc WHERE dup_of = ? AND sha256 = ? ORDER BY id`,
  hasCopies: 'SELECT 1 AS x FROM doc WHERE dup_of = ? LIMIT 1',
  repoint: 'UPDATE doc SET dup_of = ? WHERE dup_of = ? AND sha256 = ?',
  addChanged: `INSERT INTO meta(key, value) VALUES ('chunks_changed', ?)
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + CAST(excluded.value AS INTEGER) AS TEXT)`,
};

// ---- small file helpers ----

function nowIso() {
  return new Date().toISOString();
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function unlinkQuiet(file) {
  try { fs.unlinkSync(file); } catch { /* already gone */ }
}

function readQuiet(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function message(err) {
  return err && err.message ? err.message : String(err);
}

// ---- lock, last pass ----

function lockPath(indexDir) {
  return path.join(indexDir, LOCK_FILE);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readLock(file) {
  const raw = readQuiet(file);
  if (raw === null) return null;
  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  return { raw, info: info && typeof info === 'object' ? info : null };
}

function lockStale(file, lock) {
  if (!lock.info) {
    try { return Date.now() - fs.statSync(file).mtimeMs > LOCK_UNREADABLE_MS; } catch { return true; }
  }
  const started = Date.parse(lock.info.started);
  if (!Number.isFinite(started) || Date.now() - started > LOCK_STALE_MS) return true;
  return !pidAlive(lock.info.pid);
}

function acquireLock(indexDir) {
  fs.mkdirSync(indexDir, { recursive: true });
  const file = lockPath(indexDir);
  const body = JSON.stringify({ pid: process.pid, started: nowIso() });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, body, { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const lock = readLock(file);
    if (!lock) continue;
    if (!lockStale(file, lock)) return false;
    // Read again just before removing: another process may have replaced the stale lock with its own meanwhile.
    if (readQuiet(file) !== lock.raw) return false;
    unlinkQuiet(file);
  }
  return false;
}

function releaseLock(indexDir) {
  const file = lockPath(indexDir);
  const lock = readLock(file);
  if (lock && lock.info && lock.info.pid === process.pid) unlinkQuiet(file);
}

function lockHeld(indexDir) {
  const file = lockPath(indexDir);
  const lock = readLock(file);
  return !!lock && !lockStale(file, lock);
}

function lastPassMs(indexDir) {
  const raw = readQuiet(path.join(indexDir, LAST_FILE));
  const ms = raw === null ? NaN : Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : 0;
}

function newPath(indexDir) {
  return path.join(indexDir, store.DB_FILE + '.new');
}

// A --full build is running: writes to xcue.db now could race with the swap, so they go to the pending file.
function building(indexDir) {
  return fs.existsSync(newPath(indexDir)) && lockHeld(indexDir);
}

// ---- pending ----

function pendingPath(indexDir) {
  return path.join(indexDir, PENDING_FILE);
}

function appendPending(indexDir, abs) {
  fs.mkdirSync(indexDir, { recursive: true });
  fs.appendFileSync(pendingPath(indexDir), abs + '\n');
}

// Move the pending file aside so appends made during the drain start a new one. A ".drain" file left by a drain
// that crashed is taken too.
function takePending(indexDir) {
  const file = pendingPath(indexDir);
  const work = file + '.drain';
  let text = readQuiet(work) || '';
  const tmp = work + '.' + process.pid;
  let moved = false;
  try {
    fs.renameSync(file, tmp);
    moved = true;
  } catch { /* nothing pending */ }
  if (moved) {
    text += readQuiet(tmp) || '';
    fs.writeFileSync(work, text);
    unlinkQuiet(tmp);
  }
  const paths = [...new Set(text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
  return {
    paths,
    done(retry) {
      unlinkQuiet(work);
      // Leave an empty file behind, keeping any path appended meanwhile.
      fs.appendFileSync(file, retry && retry.length ? retry.join('\n') + '\n' : '');
    },
  };
}

// ---- eval sets ----

function evalSetsFile(cfg) {
  return path.join((cfg && cfg.xcueHome) || config.xcueHome(), EVAL_SETS_FILE);
}

function evalSets(cfg) {
  const raw = readQuiet(evalSetsFile(cfg));
  if (raw === null) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s !== '') : [];
  } catch {
    return [];
  }
}

function addEvalSet(cfg, file) {
  const abs = path.resolve(String(file));
  const list = evalSets(cfg);
  if (!list.includes(abs)) {
    list.push(abs);
    const target = evalSetsFile(cfg);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n');
    fs.renameSync(tmp, target);
  }
  return list;
}

function makeDenyFor(cfg) {
  return makeDeny(cfg, { always: evalSets(cfg) });
}

// ---- per-connection context ----

const ctxByDb = new WeakMap();

// store.SCHEMA creates these; an index built before they were added lacks them, and without them every copy lookup
// scans the whole doc table.
function ensureIndexes(db) {
  const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
  if (!have.has('doc_sha')) db.exec('CREATE INDEX IF NOT EXISTS doc_sha ON doc(sha256)');
  if (!have.has('doc_dup')) db.exec('CREATE INDEX IF NOT EXISTS doc_dup ON doc(dup_of) WHERE dup_of IS NOT NULL');
}

function newCounts() {
  return { deleted: 0, chunks: 0, secretHits: 0 };
}

function makeCtx(db, cfg, opts = {}) {
  ensureIndexes(db);
  const st = {};
  for (const [k, sql] of Object.entries(SQL)) st[k] = db.prepare(sql);
  const ctx = {
    db, cfg, st,
    deny: opts.deny || makeDenyFor(cfg),
    patterns: secrets.compile(cfg.secrets && cfg.secrets.extra),
    mask: makeMasker(cfg),
    entries: null,
    gitTimes: new Map(),
    n: newCounts(),
    errors: [],
    say: opts.say || (() => {}),
  };
  ctxByDb.set(db, ctx);
  return ctx;
}

function getCtx(db, cfg) {
  const c = ctxByDb.get(db);
  if (c && (!cfg || c.cfg === cfg)) return c;
  return makeCtx(db, cfg || config.load() || config.normalize({}));
}

function inTx(db, fn) {
  return db.isTransaction ? fn() : store.tx(db, fn);
}

function noteError(ctx, where, err) {
  const msg = `${where}: ${message(err)}`;
  ctx.errors.push(msg);
  ctx.say(`xcue index: ${msg}`);
  log.error(ctx.cfg.xcueHome, 'index', msg);
}

function addChanged(ctx, n) {
  if (n > 0) ctx.st.addChanged.run(String(n));
}

// ---- reading a file or blob ----

function gitTime(ctx, entry) {
  if (Number.isFinite(entry.mtimeMs)) return entry.mtimeMs;
  const key = entry.repo + '\0' + entry.ref;
  let times = ctx.gitTimes.get(key);
  if (!times) {
    try {
      times = git.commitTimes(entry.repo, entry.ref);
    } catch (e) {
      noteError(ctx, `git log ${entry.repo}@${entry.ref}`, e);
      times = new Map();
    }
    ctx.gitTimes.set(key, times);
  }
  // Without a commit time (a shallow clone) the year of a year-less date is resolved against now.
  return times.get(entry.rel) || Date.now();
}

// {buf, times} or null when the file or blob is gone.
function readContent(ctx, entry) {
  if (entry.kind === 'git') {
    const buf = git.catFiles(entry.repo, [entry.blob]).get(entry.blob);
    return buf ? { buf, times: { mtimeMs: gitTime(ctx, entry), toolSrc: 'git' } } : null;
  }
  try {
    return { buf: fs.readFileSync(entry.abs), times: { mtimeMs: entry.mtimeMs, toolSrc: 'mtime' } };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EISDIR') return null;
    throw e;
  }
}

// The entry of a stored doc, for re-indexing a copy outside the walk order.
function entryForDoc(ctx, row) {
  const known = ctx.entries && ctx.entries.get(row.path);
  if (known) return known;
  if (row.kind !== 'git') return walk.resolveFile(ctx.cfg, row.path, ctx.deny);
  const src = (ctx.cfg.sources || []).find((s) => s.kind === 'git' && s.repo === row.repo && (s.ref || 'HEAD') === row.ref);
  if (!src || !row.blob) return null;
  const rel = row.relpath;
  const flag = walk.headerFlag(src, rel);
  if (flag === null || ctx.deny.check(path.join(src.repo, rel), rel, false)) return null;
  return {
    source: walk.effectiveSource(src, rel), sourceName: src.name, kind: 'git', repo: row.repo, ref: row.ref, rel,
    abs: row.path, blob: row.blob, size: row.size, isHeader: flag, mtimeMs: row.mtime_ms,
  };
}

// ---- writing one doc (callers hold a transaction) ----

function dropChunks(ctx, docId) {
  const { st } = ctx;
  const n = st.countChunks.get(docId).n;
  if (n) {
    st.ftsDelDoc.run(docId);
    st.chunkDelDoc.run(docId);
  }
  st.hitDelDoc.run(docId);
  return n;
}

function newlinesBefore(text, index) {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

// Secret scan on the raw title, heading and text; a hit drops the chunk and records where, never the value.
function insertChunks(ctx, docId, entry, chunks) {
  const { st, patterns, mask } = ctx;
  const title = entry.source + '/' + entry.rel;
  const titleHit = secrets.scan(title, patterns);
  const maskedTitle = mask(title);
  const foundAt = nowIso();
  let inserted = 0;
  let dropped = 0;
  for (const c of chunks) {
    const heading = c.heading || '';
    let line = c.start;
    let hit = titleHit || secrets.scan(heading, patterns);
    if (!hit) {
      hit = secrets.scan(c.text, patterns);
      if (hit) line = Math.min(c.end, c.start + newlinesBefore(c.text, hit.index));
    }
    if (hit) {
      st.insHit.run(docId, line, hit.pattern, foundAt);
      dropped++;
      continue;
    }
    const id = st.insChunk.run(docId, c.start, c.end, c.date || null, c.dateSrc || null, c.toolDate || null).lastInsertRowid;
    st.insFts.run(id, terms(maskedTitle + '\n' + mask(heading) + '\n' + mask(c.text)));
    inserted++;
  }
  ctx.n.chunks += inserted;
  ctx.n.secretHits += dropped;
  return { inserted, dropped };
}

// size is the length of the bytes hashed, so size and sha256 always describe the same content (log appends rely on
// it even when the file grew between the walk and the read).
function docValues(entry, size, sha, times) {
  const mtime = Number.isFinite(times.mtimeMs) ? Math.round(times.mtimeMs) : null;
  return [entry.source, entry.kind, entry.abs, entry.repo || null, entry.ref || null, entry.rel, size, mtime, sha,
    entry.blob || null];
}

function saveDoc(ctx, id, values, nChunks, dropped, dupOf, superseded) {
  const tail = [nChunks, dropped, dupOf, superseded ? 1 : 0, nowIso()];
  if (id === null) return Number(ctx.st.insDoc.run(...values, ...tail).lastInsertRowid);
  ctx.st.updDoc.run(...values, ...tail, id);
  return id;
}

function chunkInput(ctx, entry, text, times, fromLine) {
  return {
    text, relpath: entry.rel, source: entry.source, isHeader: entry.isHeader, cfg: ctx.cfg,
    mtimeMs: times.mtimeMs, toolMs: times.mtimeMs, toolSrc: times.toolSrc, fromLine,
  };
}

// Index a doc's whole content, or store it as a copy. Returns 'indexed' or 'copy'.
function writeDoc(ctx, entry, row, buf, sha, times) {
  const { st } = ctx;
  const oldId = row ? row.id : null;
  const deleted = row ? dropChunks(ctx, row.id) : 0;
  const values = docValues(entry, buf.length, sha, times);
  const target = st.copyTarget.get(sha, oldId === null ? -1 : oldId);
  let status;
  let inserted = 0;
  if (target) {
    saveDoc(ctx, oldId, values, 0, 0, target.id, target.superseded);
    status = 'copy';
  } else {
    const res = records.chunkDoc(chunkInput(ctx, entry, buf.toString('utf8'), times));
    const id = saveDoc(ctx, oldId, values, 0, 0, null, res.superseded);
    const r = insertChunks(ctx, id, entry, res.chunks);
    inserted = r.inserted;
    st.setCounts.run(r.inserted, r.dropped, id);
    status = 'indexed';
  }
  addChanged(ctx, deleted + inserted);
  const stillTarget = status === 'indexed' && inserted > 0 && row && sha === row.sha256;
  if (row && row.sha256 && !stillTarget && st.hasCopies.get(oldId)) repairCopies(ctx, oldId, row.sha256);
  return status;
}

// Redo only the tail of a grown log file (section 5.8). null when the log rule does not apply after all.
function appendDoc(ctx, entry, row, buf, sha, times, fromLine) {
  const res = records.chunkDoc(chunkInput(ctx, entry, buf.toString('utf8'), times, fromLine));
  if (res.ruleType !== 'log') return null;
  const { st } = ctx;
  const deleted = st.countChunksFrom.get(row.id, fromLine).n;
  st.ftsDelFrom.run(row.id, fromLine);
  st.chunkDelFrom.run(row.id, fromLine);
  st.hitDelFrom.run(row.id, fromLine);
  const r = insertChunks(ctx, row.id, entry, res.chunks);
  const nChunks = st.countChunks.get(row.id).n;
  const dropped = st.countHits.get(row.id).n;
  saveDoc(ctx, row.id, docValues(entry, buf.length, sha, times), nChunks, dropped, null, res.superseded);
  addChanged(ctx, deleted + r.inserted);
  if (st.hasCopies.get(row.id)) repairCopies(ctx, row.id, row.sha256);
  return 'appended';
}

function deleteRow(ctx, docId) {
  const n = dropChunks(ctx, docId);
  ctx.st.delDoc.run(docId);
  addChanged(ctx, n);
  ctx.n.deleted++;
}

// Copies of a doc that changed or went away: point them at another doc with the old content, else index the first
// of them in its place, and repeat so the others point to it (section 5.8).
function repairCopies(ctx, oldId, oldSha) {
  const { st } = ctx;
  for (;;) {
    const copies = st.staleCopies.all(oldId, oldSha);
    if (!copies.length) return;
    const target = st.copyTarget.get(oldSha, oldId);
    if (target) {
      st.repoint.run(target.id, oldId, oldSha);
      return;
    }
    reindexCopy(ctx, copies[0]);
  }
}

// Every path leaves the copy no longer pointing at its old target, so repairCopies ends.
function reindexCopy(ctx, row) {
  const entry = entryForDoc(ctx, row);
  if (!entry) {
    deleteRow(ctx, row.id);
    return;
  }
  let content;
  try {
    content = readContent(ctx, entry);
  } catch (e) {
    noteError(ctx, entry.abs, e);
    ctx.st.orphan.run(row.id);
    return;
  }
  if (!content) {
    deleteRow(ctx, row.id);
    return;
  }
  writeDoc(ctx, entry, row, content.buf, sha256(content.buf), content.times);
}

function removeDocIn(ctx, docId) {
  const row = ctx.st.docById.get(docId);
  if (!row) return false;
  deleteRow(ctx, docId);
  if (row.dup_of === null && row.sha256) repairCopies(ctx, docId, row.sha256);
  return true;
}

// ---- one entry ----

function isUnchanged(row, entry) {
  if (row.source !== entry.source || row.relpath !== entry.rel) return false;
  if (entry.kind === 'git') return row.blob === entry.blob && row.ref === entry.ref;
  // Stored times are whole milliseconds, so compare rounded values.
  return row.size === entry.size && Math.abs(row.mtime_ms - Math.round(entry.mtimeMs)) <= 1;
}

// The start line of the tail to redo when a log file only grew, else null.
function appendFrom(ctx, entry, row, buf) {
  if (!row || row.dup_of !== null || entry.isHeader || !row.sha256) return null;
  if (!(row.size > 0 && buf.length > row.size)) return null;
  const rule = records.findRule(ctx.cfg, { rel: entry.rel, source: entry.source });
  if (!rule || rule.type !== 'log') return null;
  const head = buf.subarray(0, row.size);
  if (sha256(head) !== row.sha256) return null;
  return records.logTailStart(head.toString('utf8'), rule);
}

// Decided under the write lock on a fresh row: another writer (post-edit, a query-time refresh) may have changed or
// removed the doc since it was read.
function applyContent(ctx, entry, content) {
  const { buf, times } = content;
  const sha = sha256(buf);
  return inTx(ctx.db, () => {
    const row = ctx.st.docByPath.get(entry.abs) || null;
    const same = row && row.source === entry.source && row.relpath === entry.rel;
    if (same && row.sha256 === sha) {
      const mtime = Number.isFinite(times.mtimeMs) ? Math.round(times.mtimeMs) : null;
      ctx.st.touch.run(buf.length, mtime, entry.blob || null, row.id);
      return 'unchanged';
    }
    const fromLine = same ? appendFrom(ctx, entry, row, buf) : null;
    const status = fromLine ? appendDoc(ctx, entry, row, buf, sha, times, fromLine) : null;
    return status || writeDoc(ctx, entry, row, buf, sha, times);
  });
}

function removeByPath(ctx, p) {
  return inTx(ctx.db, () => {
    const row = ctx.st.docByPath.get(p);
    return row ? removeDocIn(ctx, row.id) : false;
  });
}

// Status: 'indexed' | 'appended' | 'copy' | 'unchanged' | 'removed' | 'skipped'. content: prefetched git blob.
function processEntry(ctx, entry, content) {
  const row = ctx.st.docByPath.get(entry.abs);
  if (row && isUnchanged(row, entry)) return 'unchanged';
  const c = content === undefined ? readContent(ctx, entry) : content;
  if (!c) return removeByPath(ctx, entry.abs) ? 'removed' : 'skipped';
  return applyContent(ctx, entry, c);
}

function indexPathIn(ctx, abs) {
  const raw = String(abs);
  const file = path.resolve(raw);
  const entry = walk.resolveFile(ctx.cfg, file, ctx.deny);
  if (entry) return processEntry(ctx, entry);
  const row = ctx.st.docByPath.get(file) || ctx.st.docByPath.get(raw);
  // Git docs are refreshed by passes only.
  if (!row || row.kind === 'git') return 'skipped';
  return removeByPath(ctx, row.path) ? 'removed' : 'skipped';
}

// ---- passes ----

function lstatQuiet(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

// Entries of every source, plus what must not be deleted although unseen: docs under a dir root that is missing
// (an unmounted drive looks like an empty folder) and docs of a git source whose listing failed.
function collect(cfg, deny, onError) {
  const stats = { denied: {}, bounds: [], files: {} };
  const entries = walk.walkSources(cfg, deny, stats);
  const keepRoots = [];
  const keepPrefixes = [];
  for (const src of cfg.sources || []) {
    if (src.kind === 'dir' && !lstatQuiet(src.root)) keepRoots.push(src.root);
    if (src.kind !== 'git') continue;
    try {
      for (const e of git.gitEntries(src, deny, stats)) entries.push(e);
    } catch (e) {
      onError(`git source "${src.name}"`, e);
      keepPrefixes.push(`${src.repo}@${src.ref || 'HEAD'}:`);
    }
  }
  const keep = (doc) => {
    if (doc.kind === 'git') return keepPrefixes.some((p) => doc.path.startsWith(p));
    return keepRoots.some((r) => config.isUnder(doc.path, r));
  };
  return { entries, stats, keep };
}

function ruleMatches(cfg, entries) {
  const rules = { log: [], list: [], header: [] };
  for (const e of entries) {
    let type = null;
    if (e.isHeader) type = 'header';
    else {
      const r = records.findRule(cfg, { rel: e.rel, source: e.source });
      if (r) type = r.type;
    }
    if (type && rules[type] && rules[type].length < RULE_PATHS_MAX) rules[type].push(e.abs);
  }
  return rules;
}

function deleteUnseen(ctx, keep) {
  for (const d of ctx.st.allDocs.all()) {
    if (ctx.entries.has(d.path) || keep(d)) continue;
    try {
      removeByPath(ctx, d.path);
    } catch (e) {
      noteError(ctx, d.path, e);
    }
  }
}

function runOne(ctx, entry, content, counts, onFile) {
  let status;
  try {
    status = processEntry(ctx, entry, content);
  } catch (e) {
    noteError(ctx, entry.abs, e);
    status = 'error';
  }
  counts[status] = (counts[status] || 0) + 1;
  if (onFile) onFile(status, entry);
}

// Entries of one git source: unchanged ones by blob and ref, the others fetched by one cat-file per 500 blobs.
function runGit(ctx, run, counts, onFile) {
  const todo = [];
  for (const e of run) {
    const row = ctx.st.docByPath.get(e.abs);
    if (row && isUnchanged(row, e)) {
      counts.unchanged++;
      if (onFile) onFile('unchanged', e);
    } else todo.push(e);
  }
  for (let i = 0; i < todo.length; i += GIT_BATCH) {
    const batch = todo.slice(i, i + GIT_BATCH);
    let blobs;
    try {
      blobs = git.catFiles(batch[0].repo, batch.map((e) => e.blob));
    } catch (e) {
      noteError(ctx, `git cat-file ${batch[0].repo}`, e);
      counts.error = (counts.error || 0) + batch.length;
      continue;
    }
    for (const e of batch) {
      const buf = blobs.get(e.blob);
      if (!buf) {
        noteError(ctx, e.abs, new Error('blob missing'));
        counts.error = (counts.error || 0) + 1;
        continue;
      }
      e.mtimeMs = gitTime(ctx, e);
      runOne(ctx, e, { buf, times: { mtimeMs: e.mtimeMs, toolSrc: 'git' } }, counts, onFile);
    }
  }
}

function indexEntries(ctx, opts, removeUnseen) {
  const { entries: all, stats, keep } = collect(ctx.cfg, ctx.deny, (where, e) => noteError(ctx, where, e));
  // A bound hit is logged even by a quiet background pass (section 5.2); it is not an error of the pass.
  for (const b of stats.bounds) {
    log.error(ctx.cfg.xcueHome, 'index-bound', `source "${b.source}" stopped at the ${b.kind} limit (${b.at})`);
  }
  const limit = Number.isInteger(opts.limitFiles) && opts.limitFiles > 0 ? opts.limitFiles : 0;
  const entries = limit ? all.slice(0, limit) : all;
  ctx.entries = new Map(all.map((e) => [e.abs, e]));
  if (removeUnseen && !limit) deleteUnseen(ctx, keep);
  const counts = { indexed: 0, appended: 0, copy: 0, unchanged: 0, removed: 0, skipped: 0, error: 0 };
  const onFile = typeof opts.onFile === 'function' ? opts.onFile : null;
  let i = 0;
  while (i < entries.length) {
    const e = entries[i];
    if (e.kind !== 'git') {
      runOne(ctx, e, undefined, counts, onFile);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < entries.length && entries[j].kind === 'git' && entries[j].sourceName === e.sourceName) j++;
    runGit(ctx, entries.slice(i, j), counts, onFile);
    i = j;
  }
  ctx.entries = null;
  return {
    counts,
    files: entries.length,
    passStats: { denied: stats.denied, bounds: stats.bounds, rules: ruleMatches(ctx.cfg, all), files: stats.files },
  };
}

function dfDue(db) {
  if (!db.prepare('SELECT 1 AS x FROM df LIMIT 1').get()) return true;
  const at = Date.parse(store.getMeta(db, 'df_at') || '');
  if (!Number.isFinite(at) || Date.now() - at > DF_MAX_AGE_MS) return true;
  const changed = Number(store.getMeta(db, 'chunks_changed') || 0);
  const n = db.prepare('SELECT count(*) AS n FROM chunk').get().n;
  return changed > DF_CHANGED_SHARE * n;
}

function drainPending(ctx) {
  const taken = takePending(ctx.cfg.indexDir);
  const retry = [];
  for (const p of taken.paths) {
    try {
      indexPathIn(ctx, p);
    } catch (e) {
      if (store.isBusy(e)) retry.push(p);
      noteError(ctx, p, e);
    }
  }
  taken.done(retry);
  return taken.paths.length;
}

function result(ctx, run, extra) {
  const c = run.counts;
  return {
    files: run.files,
    indexed: c.indexed + c.appended,
    appended: c.appended,
    unchanged: c.unchanged,
    copies: c.copy,
    deleted: ctx.n.deleted,
    chunks: ctx.n.chunks,
    secretHits: ctx.n.secretHits,
    denied: run.passStats.denied,
    bounds: run.passStats.bounds,
    errors: ctx.errors,
    ms: 0,
    ...extra,
  };
}

function writePassMeta(db, passStats) {
  store.setMeta(db, 'pass_stats', passStats);
  store.setMeta(db, 'last_pass', nowIso());
}

function changedPass(cfg, opts, say) {
  const db = store.openWrite(store.dbPath(cfg));
  try {
    const ctx = makeCtx(db, cfg, { say });
    const pending = drainPending(ctx);
    const run = indexEntries(ctx, opts, true);
    const dfRefreshed = dfDue(db);
    if (dfRefreshed) store.refreshDf(db);
    writePassMeta(db, run.passStats);
    return result(ctx, run, { pending, dfRefreshed, swapped: false });
  } finally {
    db.close();
  }
}

// Build xcue.db.new and swap it in, so a search never sees a half-built index. A build that stops in the middle
// leaves a .new without built_at, which the next pass deletes instead of swapping in.
function fullPass(cfg, opts, say) {
  const file = newPath(cfg.indexDir);
  const db = store.openBuild(file);
  let res;
  try {
    const ctx = makeCtx(db, cfg, { say });
    const run = indexEntries(ctx, opts, false);
    store.refreshDf(db);
    writePassMeta(db, run.passStats);
    store.setMeta(db, 'built_at', nowIso());
    res = result(ctx, run, { pending: 0, dfRefreshed: true });
  } catch (e) {
    try { db.close(); } catch { /* the error below matters */ }
    for (const s of ['', '-journal', '-wal', '-shm']) unlinkQuiet(file + s);
    throw e;
  }
  db.close();
  res.swapped = store.swapIn(cfg.indexDir);
  if (!res.swapped) {
    say('xcue index: the new index could not be swapped in; it is kept and swapped in at the next pass');
    return res;
  }
  // Edits made during the build went to the pending file.
  const live = store.openWrite(store.dbPath(cfg));
  try {
    const ctx = makeCtx(live, cfg, { say });
    res.pending = drainPending(ctx);
    for (const e of ctx.errors) res.errors.push(e);
  } finally {
    live.close();
  }
  return res;
}

function buildComplete(file) {
  try {
    const db = store.openRead(file);
    if (!db) return false;
    try {
      return !!store.getMeta(db, 'built_at');
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

// A .new left by a --full whose swap failed is swapped in before anything opens xcue.db.
function swapLeftover(indexDir, say) {
  const file = newPath(indexDir);
  if (!fs.existsSync(file)) return false;
  if (!buildComplete(file)) {
    for (const s of ['', '-journal', '-wal', '-shm']) unlinkQuiet(file + s);
    say('xcue index: removed an unfinished xcue.db.new');
    return false;
  }
  const ok = store.swapIn(indexDir);
  say(ok ? 'xcue index: swapped in the index of an earlier --full' : 'xcue index: xcue.db.new still cannot be swapped in');
  return ok;
}

function emptyResult(extra) {
  return {
    files: 0, indexed: 0, appended: 0, unchanged: 0, copies: 0, deleted: 0, chunks: 0, secretHits: 0, denied: {},
    bounds: [], errors: [], ms: 0, ...extra,
  };
}

function runPass(cfg, opts = {}) {
  const t0 = Date.now();
  const indexDir = cfg.indexDir;
  const say = !opts.quiet && typeof opts.log === 'function' ? opts.log : () => {};
  fs.mkdirSync(indexDir, { recursive: true });
  if (!acquireLock(indexDir)) return emptyResult({ skipped: 'locked', ms: Date.now() - t0 });
  try {
    const leftover = swapLeftover(indexDir, say);
    const res = opts.full ? fullPass(cfg, opts, say) : changedPass(cfg, opts, say);
    res.swapped = res.swapped || leftover;
    res.sessionsRemoved = seen.cleanup(indexDir, SESSION_MAX_AGE_MS);
    fs.writeFileSync(path.join(indexDir, LAST_FILE), nowIso() + '\n');
    res.ms = Date.now() - t0;
    return res;
  } finally {
    releaseLock(indexDir);
  }
}

// What a pass would read, with deny counts and bounds. Reads no file content and opens no index.
function listPass(cfg) {
  const errors = [];
  const { entries, stats } = collect(cfg, makeDenyFor(cfg), (where, e) => errors.push(`${where}: ${message(e)}`));
  return {
    files: entries.map((e) => (e.kind === 'git'
      ? { source: e.source, path: e.abs, kind: 'git', rel: e.rel, repo: e.repo, ref: e.ref }
      : { source: e.source, path: e.abs, kind: 'file', rel: e.rel })),
    denied: stats.denied,
    bounds: stats.bounds,
    rules: ruleMatches(cfg, entries),
    errors,
  };
}

// ---- single files ----

function indexPath(db, cfg, abs, ctx) {
  const status = indexPathIn(ctx || getCtx(db, cfg), abs);
  return status === 'appended' ? 'indexed' : status;
}

function removeDoc(db, docId, ctx) {
  const c = ctx || getCtx(db);
  return inTx(db, () => removeDocIn(c, docId));
}

// Post-edit entry point. A file outside every source returns before SQLite is loaded.
function reindexOrPend(cfg, abs, opts = {}) {
  if (log.isDry()) return 'skipped';
  const file = path.resolve(String(abs));
  const deny = makeDenyFor(cfg);
  if (!walk.resolveFile(cfg, file, deny) && fs.existsSync(file)) return 'skipped';
  if (building(cfg.indexDir)) {
    appendPending(cfg.indexDir, file);
    return 'pending';
  }
  const dbFile = store.dbPath(cfg);
  // No index yet: the first pass will read the file.
  if (!fs.existsSync(dbFile)) return 'skipped';
  let db = null;
  try {
    db = store.openWrite(dbFile);
    if (Number.isFinite(opts.busyTimeout) && opts.busyTimeout >= 0) {
      db.exec(`PRAGMA busy_timeout=${Math.floor(opts.busyTimeout)}`);
    }
    return indexPath(db, cfg, file, makeCtx(db, cfg, { deny }));
  } catch (e) {
    if (!store.isBusy(e)) throw e;
    appendPending(cfg.indexDir, file);
    return 'pending';
  } finally {
    if (db) db.close();
  }
}

module.exports = {
  runPass, listPass, indexPath, reindexOrPend, removeDoc, acquireLock, releaseLock, lockHeld, lastPassMs, building,
  evalSets, addEvalSet, pendingPath,
};
