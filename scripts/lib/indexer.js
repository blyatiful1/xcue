'use strict';
// Index passes and single files (section 5.8): change detection, copies, log appends, the --full build and swap,
// the lock, the pending file and the pass statistics doctor shows.

const fs = require('fs');
const os = require('os');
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
const { splitLines, decodeText } = require('./chunk');
const { terms } = require('./terms');
const { makeDeny, recordProjects } = require('./deny');

const LOCK_FILE = 'index.lock';
const LAST_FILE = 'index.last';
const PENDING_FILE = 'pending';
const EVAL_SETS_FILE = 'eval-sets.json';
// A pass refreshes the lock's mtime (its heartbeat) at least every 30 s; this many missed heartbeats in a row mean it
// is gone, even when its pid now belongs to another process (Windows reuses pids quickly).
const LOCK_STALE_MS = 10 * 60 * 1000;
// The heartbeat is due this long after the last one, so a step of up to 20 s between two calls still beats within
// 30 s.
const HEARTBEAT_MS = 10 * 1000;
// A lock file that cannot be parsed may be in the middle of being written; after this long it is garbage.
const LOCK_UNREADABLE_MS = 60 * 1000;
const LOCK_LOST = 'XCUE_LOCK_LOST';
const SESSION_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const DF_MAX_AGE_MS = 24 * 3600 * 1000;
const DF_CHANGED_SHARE = 0.05;
const GIT_BATCH = 500;
const RULE_PATHS_MAX = 1000;
// meta key: the signature of the secret patterns the index was built with (secrets.signature).
const SCAN_SIG = 'secrets_sig';
// meta key: the sources whose docs still hold chunks scanned with older patterns, because they could not be read when
// the patterns changed (a missing root, a failed git listing); a JSON list of source names. A pass re-reads all of a
// listed source's docs once it can.
const RESCAN = 'secrets_rescan';
// meta key: '1' after chunks were deleted since the last purge. Their terms stay as bytes in the FTS segments until
// the segments are merged (contentless_delete only marks them deleted), so a pass merges them (purgeDeleted).
const FTS_DELETED = 'fts_deleted';
// Docs removed per transaction by index --forget, with a heartbeat between them.
const FORGET_BATCH = 500;

const DOC_COLS = 'id, source, kind, path, repo, ref, relpath, size, mtime_ms, sha256, blob, n_chunks, dropped, dup_of, superseded';

const SQL = {
  docByPath: `SELECT ${DOC_COLS} FROM doc WHERE path = ?`,
  // win32 only, for a path that is no longer a file: its spelling may differ in letter case from the walk's.
  docByPathNocase: `SELECT ${DOC_COLS} FROM doc WHERE kind = 'file' AND path = ? COLLATE NOCASE ORDER BY id LIMIT 1`,
  docById: `SELECT ${DOC_COLS} FROM doc WHERE id = ?`,
  allDocs: 'SELECT id, path, kind, repo, relpath FROM doc',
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
  // An append redoes the tail only when the stored chunks were cut as a log there: none spans the tail start, and
  // the chunk at it is a dated log entry (a doc chunked as Markdown before a log rule matched it fails both).
  spansFrom: 'SELECT 1 AS x FROM chunk WHERE doc = ? AND line_start < ? AND line_end >= ? LIMIT 1',
  srcAt: 'SELECT date_src FROM chunk WHERE doc = ? AND line_start = ? LIMIT 1',
  insChunk: 'INSERT INTO chunk(doc, line_start, line_end, date, date_src, tool_date) VALUES (?, ?, ?, ?, ?, ?)',
  insFts: 'INSERT INTO fts(rowid, terms) VALUES (?, ?)',
  insHit: 'INSERT INTO secret_hit(doc, line, pattern, found_at) VALUES (?, ?, ?, ?)',
  copyTarget: `SELECT id, superseded FROM doc WHERE sha256 = ? AND n_chunks > 0 AND dup_of IS NULL AND id <> ?
    ORDER BY id LIMIT 1`,
  // Only copies still holding the old content: a copy made of the doc's new content points to it rightly.
  staleCopies: `SELECT ${DOC_COLS} FROM doc WHERE dup_of = ? AND sha256 = ? ORDER BY id`,
  hasCopies: 'SELECT 1 AS x FROM doc WHERE dup_of = ? LIMIT 1',
  repoint: 'UPDATE doc SET dup_of = ? WHERE dup_of = ? AND sha256 = ?',
  markDeleted: `INSERT INTO meta(key, value) VALUES ('${FTS_DELETED}', '1')
    ON CONFLICT(key) DO UPDATE SET value = '1'`,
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

// ---- lock, heartbeat, last pass ----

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

// Linux only, where it costs one small read: the start time of a pid (clock ticks since boot, field 22 of
// /proc/<pid>/stat), which tells the pass that took a lock from a later process that got its pid. null elsewhere.
function procStart(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 2, the command name, is in parentheses and may itself hold spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return /^\d+$/.test(fields[19] || '') ? fields[19] : null;
  } catch {
    return null;
  }
}

// {raw, info, mtimeMs} or null when there is no lock. The mtime is the pass's last heartbeat.
function readLock(file) {
  const raw = readQuiet(file);
  if (raw === null) return null;
  let mtimeMs;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { return null; }
  let info = null;
  try { info = JSON.parse(raw); } catch { info = null; }
  return { raw, info: info && typeof info === 'object' ? info : null, mtimeMs };
}

// Why a lock is stale ('unreadable', 'no-heartbeat', 'pid-gone', 'pid-reused'), or null while its pass may live.
// A pid alone cannot tell: Windows hands a dead pass's pid to a new process within minutes, so a lock whose heartbeat
// stopped is stale whatever its pid.
function staleWhy(lock) {
  const age = Date.now() - lock.mtimeMs;
  if (!lock.info) return age > LOCK_UNREADABLE_MS ? 'unreadable' : null;
  if (age > LOCK_STALE_MS) return 'no-heartbeat';
  // Taken on another machine (an index folder on a share): its pid means nothing here, its heartbeat does.
  if (typeof lock.info.host === 'string' && lock.info.host !== os.hostname()) return null;
  if (!pidAlive(lock.info.pid)) return 'pid-gone';
  if (lock.info.pidStart !== undefined) {
    const now = procStart(lock.info.pid);
    if (now !== null && now !== String(lock.info.pidStart)) return 'pid-reused';
  }
  return null;
}

// Locks this process holds, by file: {started, last (ms of the last heartbeat), lost}.
const held = new Map();

function lockLostError() {
  const e = new Error(`${LOCK_FILE} was taken over by another pass after this one missed its heartbeats for over `
    + `${LOCK_STALE_MS / 60000} min (the computer slept, or one step stalled); this pass stopped`);
  e.code = LOCK_LOST;
  return e;
}

// A pass is synchronous, so a timer would never fire while it works: its loops call this instead. Costs one clock
// read until a heartbeat is due; then it checks that the lock is still this pass's and sets its mtime to now. A lock
// another pass took over (this one missed its heartbeats, say while the computer slept) is marked lost, and keepLock
// stops the pass. force: check now, due or not.
function heartbeat(force) {
  if (!held.size) return;
  const now = Date.now();
  for (const [file, h] of held) {
    if (h.lost || (!force && now >= h.last && now - h.last < HEARTBEAT_MS)) continue;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') h.lost = true;
      // Else a scanner holds the file for a moment: try again in a second.
      else h.last = now - HEARTBEAT_MS + 1000;
      continue;
    }
    let info = null;
    try { info = JSON.parse(raw); } catch { info = null; }
    if (!info || info.pid !== process.pid || info.started !== h.started) {
      h.lost = true;
      continue;
    }
    try {
      fs.utimesSync(file, now / 1000, now / 1000);
      h.last = now;
    } catch {
      h.last = now - HEARTBEAT_MS + 1000;
    }
  }
}

// A heartbeat that throws once the lock is lost, at points where the pass can stop cleanly. Called once per file, so
// the lock's path is only built when some lock was lost.
function keepLock(indexDir, force) {
  heartbeat(force);
  for (const [file, h] of held) if (h.lost && file === lockPath(indexDir)) throw lockLostError();
}

// Every entry the walk and the git listing meet goes through deny.check, so a check that beats first is the
// heartbeat of those loops, without a hook in walk.js or git.js.
function beatingDeny(deny) {
  return { ...deny, check: (abs, rel, isDir) => { heartbeat(); return deny.check(abs, rel, isDir); } };
}

function acquireLock(indexDir) {
  fs.mkdirSync(indexDir, { recursive: true });
  const file = lockPath(indexDir);
  // pid and start time are for doctor and the stale rules; the mtime is the heartbeat.
  const info = { pid: process.pid, started: nowIso(), host: os.hostname() };
  const start = procStart(process.pid);
  if (start !== null) info.pidStart = start;
  const body = JSON.stringify(info);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, body, { flag: 'wx' });
      held.set(file, { started: info.started, last: Date.now(), lost: false });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const lock = readLock(file);
    if (!lock) continue;
    if (!staleWhy(lock)) return false;
    // Read again just before removing: another process may have replaced the stale lock with its own meanwhile.
    if (readQuiet(file) !== lock.raw) return false;
    unlinkQuiet(file);
  }
  return false;
}

function releaseLock(indexDir) {
  const file = lockPath(indexDir);
  const h = held.get(file);
  held.delete(file);
  const lock = readLock(file);
  // Never another pass's lock: one that took this pass's over has another pid or start time.
  if (!lock || !lock.info || lock.info.pid !== process.pid) return;
  if (h && lock.info.started !== h.started) return;
  unlinkQuiet(file);
}

function lockHeld(indexDir) {
  const lock = readLock(lockPath(indexDir));
  return !!lock && !staleWhy(lock);
}

// For doctor: null when no lock, else {pid, started, host, heartbeatAgeMs, stale: null | why}.
function lockInfo(indexDir) {
  const lock = readLock(lockPath(indexDir));
  if (!lock) return null;
  const i = lock.info || {};
  return {
    pid: Number.isInteger(i.pid) ? i.pid : null,
    started: typeof i.started === 'string' ? i.started : null,
    host: typeof i.host === 'string' ? i.host : null,
    heartbeatAgeMs: Date.now() - lock.mtimeMs,
    stale: staleWhy(lock),
  };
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
    deny: beatingDeny(opts.deny || makeDenyFor(cfg)),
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
    // One git log over the whole history: long on a big repository, so a heartbeat on each side.
    heartbeat();
    try {
      times = git.commitTimes(entry.repo, entry.ref);
    } catch (e) {
      noteError(ctx, `git log ${entry.repo}@${entry.ref}`, e);
      times = new Map();
    }
    heartbeat();
    ctx.gitTimes.set(key, times);
  }
  // Without a commit time (a shallow clone) the year of a year-less date is resolved against now.
  return times.get(entry.rel) || Date.now();
}

// {buf, times, stat?} or null when the file or blob is gone. A file is stat'ed before it is read, so the stored size
// and time are never newer than the bytes read (an edit in between only costs a re-read at the next pass); `stat` lets
// the writer check under the write lock that the file is still what was read.
function readContent(ctx, entry) {
  if (entry.kind === 'git') {
    const buf = git.catFiles(entry.repo, [entry.blob]).get(entry.blob);
    return buf ? { buf, times: { mtimeMs: gitTime(ctx, entry), toolSrc: 'git' } } : null;
  }
  try {
    const st = fs.lstatSync(entry.abs);
    // A file that got a second name (a hard link) since the walk is denied as the walk denies it (walk.hardLinked).
    if (!st.isFile() || st.nlink > 1) return null;
    const buf = fs.readFileSync(entry.abs);
    return { buf, times: { mtimeMs: st.mtimeMs, toolSrc: 'mtime' }, stat: { size: st.size, mtimeMs: st.mtimeMs } };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EISDIR') return null;
    throw e;
  }
}

// True when the file still has the size and time it had when it was read.
function sameStat(abs, stat) {
  let st;
  try { st = fs.lstatSync(abs); } catch { return false; }
  return st.isFile() && st.size === stat.size && st.mtimeMs === stat.mtimeMs;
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
    st.markDeleted.run();
  }
  st.hitDelDoc.run(docId);
  return n;
}

function newlinesBefore(text, index) {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

// The text of a chunk's line range of the file, as xcue verify reads it back, and the secret in it: {seg, found}, found
// {pattern, line} or null. Pieces of one long line share their range, so each range is scanned once.
function scanRange(ctx, lines, spans, cache, c) {
  const key = c.start + ':' + c.end;
  if (cache.has(key)) return cache.get(key);
  let found = null;
  const seg = lines.slice(c.start - 1, c.end).join('\n');
  const hit = secrets.scan(seg, ctx.patterns);
  if (hit) found = { pattern: hit.pattern, line: c.start + newlinesBefore(seg, hit.index) };
  else {
    // The base64 body of a private key matches no pattern line by line: a chunk in its block is dropped too.
    const span = spans.find(([s, e]) => c.start <= e && c.end >= s);
    if (span) found = { pattern: span[2] || 'private-key', line: Math.max(c.start, span[0]) };
  }
  const r = { seg, found };
  cache.set(key, r);
  return r;
}

// Secret scan on the raw title, heading, text and line range; a hit drops the chunk and records where, never the
// value. lines: the file's lines, which the chunk ranges count.
function insertChunks(ctx, docId, entry, chunks, lines) {
  const { st, patterns, mask } = ctx;
  const title = entry.source + '/' + entry.rel;
  const titleHit = secrets.scan(title, patterns);
  const maskedTitle = mask(title);
  const foundAt = nowIso();
  const spans = secrets.keySpans(lines);
  const cache = new Map();
  // The chunks of one section share their heading.
  const headings = new Map();
  const headingHit = (h) => {
    if (!headings.has(h)) headings.set(h, secrets.scan(h, patterns));
    return headings.get(h);
  };
  let inserted = 0;
  let dropped = 0;
  for (const c of chunks) {
    const heading = c.heading || '';
    let line = c.start;
    let hit = titleHit || headingHit(heading);
    if (!hit) {
      const { seg, found } = scanRange(ctx, lines, spans, cache, c);
      if (found) {
        hit = found;
        line = found.line;
      } else if (c.text !== seg) {
        // Text from outside the range, such as a table header repeated in each piece of a long table, or a piece of a
        // line. Most chunks are their range word for word, which was just scanned.
        hit = secrets.scan(c.text, patterns);
      }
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

// As Claude Code's Read decodes a file (a UTF-16LE BOM, else UTF-8; a BOM dropped), so line ranges match what Read
// shows. Hashes and sizes stay on the raw bytes.
function decode(buf) {
  return decodeText(buf);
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
    const text = decode(buf);
    const res = records.chunkDoc(chunkInput(ctx, entry, text, times));
    const id = saveDoc(ctx, oldId, values, 0, 0, null, res.superseded);
    const r = insertChunks(ctx, id, entry, res.chunks, splitLines(text));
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
  const text = decode(buf);
  const res = records.chunkDoc(chunkInput(ctx, entry, text, times, fromLine));
  if (res.ruleType !== 'log') return null;
  const { st } = ctx;
  const deleted = st.countChunksFrom.get(row.id, fromLine).n;
  if (deleted) st.markDeleted.run();
  st.ftsDelFrom.run(row.id, fromLine);
  st.chunkDelFrom.run(row.id, fromLine);
  st.hitDelFrom.run(row.id, fromLine);
  const r = insertChunks(ctx, row.id, entry, res.chunks, splitLines(text));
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
  const from = records.logTailStart(decode(head), rule);
  if (!from) return null;
  // Else the full path: an undated log or a last entry dropped for a secret is only slower there.
  if (ctx.st.spansFrom.get(row.id, from, from)) return null;
  const at = ctx.st.srcAt.get(row.id, from);
  return at && at.date_src === 'log' ? from : null;
}

// Decided under the write lock on a fresh row: another writer (post-edit, a query-time refresh) may have changed or
// removed the doc since it was read. The file is checked under the lock too: when it changed since it was read, it is
// read again, so a writer that read it before another writer's newer edit never stores the older text last.
// A forced entry is read and chunked again although it looks unchanged: its stored chunks were scanned with older
// secret patterns (see RESCAN).
function forced(ctx, entry) {
  return !!(ctx.forceAll || (ctx.forceSources && ctx.forceSources.has(entry.sourceName)));
}

function applyContent(ctx, entry, content) {
  return inTx(ctx.db, () => {
    let c = content;
    if (c.stat && !sameStat(entry.abs, c.stat)) {
      c = readContent(ctx, entry);
      if (!c) {
        const gone = ctx.st.docByPath.get(entry.abs);
        return gone && removeDocIn(ctx, gone.id) ? 'removed' : 'skipped';
      }
    }
    const { buf, times } = c;
    const sha = sha256(buf);
    const row = ctx.st.docByPath.get(entry.abs) || null;
    const same = row && row.source === entry.source && row.relpath === entry.rel;
    if (same && row.sha256 === sha && !forced(ctx, entry)) {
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
  if (row && isUnchanged(row, entry) && !forced(ctx, entry)) return 'unchanged';
  const c = content === undefined ? readContent(ctx, entry) : content;
  if (!c) return removeByPath(ctx, entry.abs) ? 'removed' : 'skipped';
  return applyContent(ctx, entry, c);
}

// The config with the depth bound lifted, for the docs a pass keeps although the bound hid them (D3): a doc beyond
// limits.maxDepth is unseen, not gone. Not Infinity: the walk's limits fall back to the default for a number that is
// not finite.
function depthLifted(cfg) {
  return { ...cfg, limits: { ...(cfg.limits || {}), maxDepth: Number.MAX_SAFE_INTEGER } };
}

function indexPathIn(ctx, abs) {
  const raw = String(abs);
  const file = path.resolve(raw);
  const entry = walk.resolveFile(ctx.cfg, file, ctx.deny);
  if (entry) return processEntry(ctx, entry);
  let row = ctx.st.docByPath.get(file) || ctx.st.docByPath.get(raw);
  // A gone file named in another letter case than the walk stored it (a lower-case drive letter in Claude's tool
  // input): Windows paths are case-insensitive. A file that still exists gets the walk's spelling from resolveFile.
  if (!row && process.platform === 'win32') row = ctx.st.docByPathNocase.get(file);
  // Git docs are refreshed by passes only.
  if (!row || row.kind === 'git') return 'skipped';
  // A doc the passes keep beyond the depth bound is read again, as --full does, not removed.
  const kept = walk.resolveFile(depthLifted(ctx.cfg), row.path, ctx.deny);
  if (kept) return processEntry(ctx, kept);
  // A doc under a source root that is missing (a drive that dropped out) is unseen, not gone: a pass keeps it, and so
  // do the post-edit hook, the pending drain and a query-time refresh. A doc the deny rules now deny is removed.
  if (walk.missingRoot(ctx.cfg, row.path) && !ctx.deny.check(row.path, path.basename(row.path), false)) return 'skipped';
  return removeByPath(ctx, row.path) ? 'removed' : 'skipped';
}

// ---- passes ----

function lstatQuiet(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

// A file that cannot be looked at now (an unreadable folder, a share that fails), as opposed to one that is gone.
function statUnknown(p) {
  try {
    fs.lstatSync(p);
    return false;
  } catch (e) {
    return e.code !== 'ENOENT' && e.code !== 'ENOTDIR';
  }
}

// Entries of every source, plus what must not be deleted although unseen, because the walk could not see all of a
// source: docs under a dir root that is missing (an unmounted drive), docs of a git source whose listing failed, and
// docs of a dir source whose walk stopped at a bound or an unreadable folder (section 5.2). Of a bounded source only
// the docs the walk would take with the depth bound lifted are kept (with their entry), and those whose file cannot be
// looked at now: a doc the depth bound hid is unseen, not gone. A doc the deny list now denies is never kept.
// keep(doc) → null, or {part} ({source, why}), plus the walk's entry for a doc of a bounded source.
function collect(cfg, deny, onError) {
  const stats = { denied: {}, bounds: [], files: {} };
  const unbounded = depthLifted(cfg);
  const entries = walk.walkSources(cfg, deny, stats);
  // Config folders the walk knew by their shape are recorded, so the hooks and find keep them out too.
  const learned = typeof deny.learned === 'function' ? deny.learned() : [];
  if (learned.length && cfg.xcueHome) {
    try {
      recordProjects(cfg.xcueHome, learned);
    } catch (e) {
      onError('recording Claude Code folders', e);
    }
  }
  const bounded = new Set(stats.bounds.map((b) => b.source));
  const partial = [];
  for (const src of cfg.sources || []) {
    heartbeat();
    if (src.kind === 'file' && !lstatQuiet(path.dirname(src.path))) {
      partial.push({ source: src.name, why: 'its folder is missing', root: src.path, file: true });
    }
    if (src.kind === 'dir') {
      if (!lstatQuiet(src.root)) partial.push({ source: src.name, why: 'its root is missing', root: src.root });
      else if (bounded.has(src.name)) {
        partial.push({ source: src.name, why: 'its walk stopped at a bound', root: src.root, bound: true });
      }
    }
    if (src.kind !== 'git') continue;
    try {
      for (const e of git.gitEntries(src, deny, stats)) entries.push(e);
    } catch (e) {
      onError(`git source "${src.name}"`, e);
      partial.push({ source: src.name, why: 'its git listing failed', prefix: `${src.repo}@${src.ref || 'HEAD'}:` });
    }
  }
  // A missing root nested in a bounded one decides for its docs: their files cannot be checked now.
  partial.sort((a, b) => (a.bound ? 1 : 0) - (b.bound ? 1 : 0));
  const keep = (doc) => {
    for (const part of partial) {
      if (part.prefix) {
        if (doc.kind !== 'git' || !doc.path.startsWith(part.prefix)) continue;
        const rel = doc.relpath || '';
        return deny.check(path.join(doc.repo || '', rel), rel, false) ? null : { part };
      }
      if (doc.kind === 'git' || !config.isUnder(doc.path, part.root)) continue;
      const rel = part.file ? path.basename(doc.path) : path.relative(part.root, doc.path).split(path.sep).join('/');
      if (deny.check(doc.path, rel, false)) return null;
      if (!part.bound) return { part };
      const entry = walk.resolveFile(unbounded, doc.path, deny);
      if (entry) return { part, entry };
      return statUnknown(doc.path) ? { part } : null;
    }
    return null;
  };
  return { entries, stats, keep, partial };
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
    keepLock(ctx.cfg.indexDir);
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
    heartbeat();
    const row = ctx.st.docByPath.get(e.abs);
    if (row && isUnchanged(row, e) && !forced(ctx, e)) {
      counts.unchanged++;
      if (onFile) onFile('unchanged', e);
    } else todo.push(e);
  }
  for (let i = 0; i < todo.length; i += GIT_BATCH) {
    const batch = todo.slice(i, i + GIT_BATCH);
    let blobs;
    keepLock(ctx.cfg.indexDir);
    try {
      blobs = git.catFiles(batch[0].repo, batch.map((e) => e.blob));
    } catch (e) {
      noteError(ctx, `git cat-file ${batch[0].repo}`, e);
      counts.error = (counts.error || 0) + batch.length;
      continue;
    }
    for (const e of batch) {
      keepLock(ctx.cfg.indexDir);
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

// A bound hit is logged even by a quiet background pass (section 5.2); it is not an error of the pass.
function logBounds(cfg, stats) {
  for (const b of stats.bounds) {
    log.error(cfg.xcueHome, 'index-bound', walk.boundText(b));
  }
}

// walked: a collect() made already; extra: entries to index besides the walk's (a --full keeping docs a bound hid).
function indexEntries(ctx, opts, removeUnseen, walked, extra) {
  const w = walked || collect(ctx.cfg, ctx.deny, (where, e) => noteError(ctx, where, e));
  const { entries: seenEntries, stats, keep } = w;
  const all = extra && extra.length ? seenEntries.concat(extra) : seenEntries;
  logBounds(ctx.cfg, stats);
  const limit = Number.isInteger(opts.limitFiles) && opts.limitFiles > 0 ? opts.limitFiles : 0;
  const entries = limit ? all.slice(0, limit) : all;
  ctx.entries = new Map(all.map((e) => [e.abs, e]));
  if (removeUnseen && !limit) deleteUnseen(ctx, keep);
  const counts = { indexed: 0, appended: 0, copy: 0, unchanged: 0, removed: 0, skipped: 0, error: 0 };
  const onFile = typeof opts.onFile === 'function' ? opts.onFile : null;
  let i = 0;
  while (i < entries.length) {
    keepLock(ctx.cfg.indexDir);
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
    heartbeat();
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

// The signature of the secret patterns this config compiles: the built-in ones and secrets.extra.
function scanSignature(cfg) {
  return secrets.signature(secrets.compile(cfg.secrets && cfg.secrets.extra));
}

// True when xcue.db holds docs and was built with other secret patterns than sig, or before the signature was stored
// (0.1.0). Unchanged docs are not read again by a changed pass, so only a rebuild drops the chunks a new or widened
// pattern now catches, and only a rebuild leaves no trace of their terms in the FTS segments. An index that cannot
// be read is left to the pass, which reports it.
function scanOutdated(cfg, sig) {
  let db;
  try {
    db = store.openRead(store.dbPath(cfg));
  } catch {
    return false;
  }
  if (!db) return false;
  try {
    if (!store.hasSchema(db) || store.getMeta(db, SCAN_SIG) === sig) return false;
    return !!db.prepare('SELECT 1 FROM doc LIMIT 1').get();
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function rescanList(db) {
  try {
    const v = JSON.parse(store.getMeta(db, RESCAN) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

// The sources whose docs still hold chunks scanned with older secret patterns ([] when none, or no index).
function rescanPending(cfg) {
  let db;
  try {
    db = store.openRead(store.dbPath(cfg));
  } catch {
    return [];
  }
  if (!db) return [];
  try {
    return store.hasSchema(db) ? rescanList(db) : [];
  } catch {
    return [];
  } finally {
    db.close();
  }
}

// Merges the FTS segments after chunks were deleted, so their terms leave the file and do not wait for a --full:
// contentless_delete only marks a row deleted. secure_delete (store.js) zeroes the freed pages; settle() then refreshes
// df and truncates the WAL, which holds the old pages too.
function purgeDeleted(db, indexDir) {
  if (store.getMeta(db, FTS_DELETED) !== '1') return false;
  keepLock(indexDir);
  store.tx(db, () => {
    db.exec("INSERT INTO fts(fts) VALUES('optimize')");
    store.setMeta(db, FTS_DELETED, '0');
  });
  heartbeat();
  return true;
}

// The end of a pass: deleted FTS rows merged, then df refreshed when they were (so a term of a removed chunk, such as a
// key a new pattern now drops, does not stay in df until it is due) or when it is due anyway, then the freed pages
// returned (an index created with auto_vacuum=INCREMENTAL) and the WAL truncated. A reader keeps the WAL from being
// truncated; the next purge does it.
function settle(db, indexDir, dfForce) {
  const purged = purgeDeleted(db, indexDir);
  const dfRefreshed = !!dfForce || purged || dfDue(db);
  // One long SQLite step on a large index: a heartbeat on each side.
  keepLock(indexDir);
  if (dfRefreshed) store.refreshDf(db);
  heartbeat();
  if (purged) {
    try {
      db.exec('PRAGMA incremental_vacuum');
    } catch { /* busy: the free pages are reused by later writes */ }
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch { /* a busy reader: the pages are overwritten later */ }
  }
  return { purged, dfRefreshed };
}

// sig: stored when the index is known to match it (it was current, or empty); null leaves the stored one alone.
// rescan: the stored chunks were scanned with other patterns and a rebuild was refused (a source could not be read):
// every doc that can be read is read and chunked again in place, the sources that cannot are listed in RESCAN, and
// each listed source is read again in full by the first pass that can read it.
function changedPass(cfg, opts, say, sig, rescan) {
  const db = store.openWrite(store.dbPath(cfg));
  try {
    const ctx = makeCtx(db, cfg, { say });
    const pending = drainPending(ctx);
    const listed = rescan ? [] : rescanList(db);
    const limited = Number.isInteger(opts.limitFiles) && opts.limitFiles > 0;
    let walked = null;
    let kept = null;
    if (rescan || listed.length) {
      if (rescan) ctx.forceAll = true;
      else ctx.forceSources = new Set(listed);
      walked = collect(cfg, ctx.deny, (where, e) => noteError(ctx, where, e));
      // Docs of a bounded source that the walk did not reach are read again too (unseenKept), so they are scanned.
      kept = unseenKept(cfg, walked);
    }
    const run = indexEntries(ctx, opts, true, walked, kept ? kept.extra : null);
    if (kept && !limited) {
      const left = rescan ? [...kept.lost.keys()] : listed.filter((name) => kept.lost.has(name));
      store.setMeta(db, RESCAN, JSON.stringify(left));
      if (rescan && left.length) {
        say(`xcue index: rescanned the docs that could be read; ${left.join(', ')} could not be read and will be `
          + 'rescanned when they can');
      }
    }
    const { purged, dfRefreshed } = settle(db, cfg.indexDir, false);
    writePassMeta(db, run.passStats);
    if (sig) store.setMeta(db, SCAN_SIG, sig);
    return result(ctx, run, { pending, dfRefreshed, swapped: false, purged });
  } finally {
    db.close();
  }
}

// The docs of the old index a rebuild would drop although a changed pass keeps them (see collect): {extra, lost}.
// Those of a bounded source are read again into the new index (extra); the others cannot be read now (lost: source
// name → {why, n}). An old index that cannot be read has nothing to keep.
function unseenKept(cfg, walked) {
  const extra = [];
  const lost = new Map();
  if (!walked.partial.length) return { extra, lost };
  let docs = [];
  try {
    const old = store.openRead(store.dbPath(cfg));
    if (old) {
      try { docs = old.prepare('SELECT path, kind, repo, relpath FROM doc').all(); } finally { old.close(); }
    }
  } catch {
    docs = [];
  }
  const seenPaths = new Set(walked.entries.map((e) => e.abs));
  for (const d of docs) {
    if (seenPaths.has(d.path)) continue;
    const k = walked.keep(d);
    if (!k) continue;
    if (k.entry) {
      if (!seenPaths.has(k.entry.abs)) extra.push(k.entry);
      seenPaths.add(k.entry.abs);
      continue;
    }
    const v = lost.get(k.part.source) || { why: k.part.why, n: 0 };
    v.n++;
    lost.set(k.part.source, v);
  }
  return { extra, lost };
}

function removeBuild(file) {
  for (const s of ['', '-journal', '-wal', '-shm']) unlinkQuiet(file + s);
}

// A --full pass removes its own xcue.db.new only while it still holds the lock. Once another pass took the lock over
// (this one was suspended past the stale limit), xcue.db.new under that name is the other pass's build: it is left
// alone and the pass stops with the lock-lost error, whatever error brought it here (a resumed pass whose file was
// replaced fails with SQLite's "readonly database", not with a lost lock).
function removeOwnBuild(cfg, file) {
  heartbeat(true);
  const h = held.get(lockPath(cfg.indexDir));
  if (!h || h.lost) throw lockLostError();
  removeBuild(file);
}

// Edits made while xcue.db.new existed went to the pending file; they go into the live index now.
function drainLive(cfg, say, res) {
  const live = store.openWrite(store.dbPath(cfg));
  try {
    const ctx = makeCtx(live, cfg, { say });
    res.pending = drainPending(ctx);
    for (const e of ctx.errors) res.errors.push(e);
  } finally {
    live.close();
  }
}

// Build xcue.db.new and swap it in, so a search never sees a half-built index. A build that stops in the middle
// leaves a .new without built_at, which the next pass deletes instead of swapping in. When the walk could not see
// docs the old index holds and cannot read them again (a missing root, a failed git listing), nothing is built and
// the old index is kept: a changed pass keeps those docs, and a rebuild must not drop them either.
function fullPass(cfg, opts, say, sig) {
  const file = newPath(cfg.indexDir);
  const db = store.openBuild(file);
  let res;
  try {
    const ctx = makeCtx(db, cfg, { say });
    // The walk runs while xcue.db.new exists, so an edit made meanwhile goes to the pending file (see building()).
    const walked = collect(cfg, ctx.deny, (where, e) => noteError(ctx, where, e));
    const kept = unseenKept(cfg, walked);
    keepLock(cfg.indexDir);
    if (kept.lost.size) {
      logBounds(cfg, walked.stats);
      for (const [source, v] of kept.lost) {
        noteError(ctx, '--full', `source "${source}": ${v.why}, and the index holds ${v.n} of its docs, which a `
          + 'rebuild would drop; the old index is kept. Run xcue index, or run --full once the source is back or '
          + 'removed from the config');
      }
      res = emptyResult({
        errors: ctx.errors, denied: walked.stats.denied, bounds: walked.stats.bounds, pending: 0, dfRefreshed: false,
        swapped: false, refused: 'incomplete-walk', lost: [...kept.lost.keys()],
      });
    } else {
      const run = indexEntries(ctx, opts, false, walked, kept.extra);
      settle(db, cfg.indexDir, true);
      writePassMeta(db, run.passStats);
      store.setMeta(db, SCAN_SIG, sig);
      store.setMeta(db, RESCAN, '[]');
      store.setMeta(db, 'built_at', nowIso());
      res = result(ctx, run, { pending: 0, dfRefreshed: true });
    }
  } catch (e) {
    try { db.close(); } catch { /* the error below matters */ }
    // A pass that lost its lock leaves xcue.db.new alone: it may be the build of the pass that took the lock over.
    if (e.code !== LOCK_LOST) removeOwnBuild(cfg, file);
    throw e;
  }
  db.close();
  if (res.refused) {
    removeOwnBuild(cfg, file);
    drainLive(cfg, say, res);
    return res;
  }
  // Swap only while the lock is still this pass's: after a takeover, xcue.db.new may be another pass's unfinished
  // build.
  keepLock(cfg.indexDir, true);
  res.swapped = swapLogged(cfg, 'the new index');
  if (!res.swapped) {
    say('xcue index: the new index could not be swapped in; it is kept and swapped in at the next pass');
    return res;
  }
  drainLive(cfg, say, res);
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

// store.swapIn with a heartbeat on each side (it can wait out a reader for a few seconds) and, when it fails, one
// xcue.log line: a background pass prints nowhere else, and doctor counts the line.
function swapLogged(cfg, what) {
  heartbeat();
  const report = {};
  const ok = store.swapIn(cfg.indexDir, report);
  heartbeat();
  if (!ok) {
    log.error(cfg.xcueHome, 'index-swap', `${what} in xcue.db.new could not replace xcue.db and is kept for the next `
      + `pass: ${report.why || 'the swap failed'}`);
  }
  return ok;
}

// A .new left by a --full whose swap failed is swapped in before anything opens xcue.db.
function swapLeftover(cfg, say) {
  const file = newPath(cfg.indexDir);
  if (!fs.existsSync(file)) return false;
  if (!buildComplete(file)) {
    removeBuild(file);
    say('xcue index: removed an unfinished xcue.db.new');
    return false;
  }
  const ok = swapLogged(cfg, 'the index of an earlier --full');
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
  // A rebuild of only some files would swap in an index without the others (section 5.8 step 5 keeps them).
  if (opts.full && Number.isInteger(opts.limitFiles) && opts.limitFiles > 0) {
    throw new Error('--full and --limit-files cannot be combined: a rebuild of some files would drop the others');
  }
  fs.mkdirSync(indexDir, { recursive: true });
  if (!acquireLock(indexDir)) return emptyResult({ skipped: 'locked', ms: Date.now() - t0 });
  try {
    const leftover = swapLeftover(cfg, say);
    const sig = scanSignature(cfg);
    const outdated = !opts.full && scanOutdated(cfg, sig);
    // A changed pass on an index built with other secret patterns becomes a rebuild, except with --limit-files (a
    // rebuild of some files would drop the others); that pass leaves the stored signature, so the next one rebuilds.
    const rebuild = outdated && !(Number.isInteger(opts.limitFiles) && opts.limitFiles > 0);
    let res;
    if (rebuild) {
      say('xcue index: the secret patterns changed since the index was built; rebuilding it so no chunk they now '
        + 'catch stays in it');
      res = fullPass(cfg, opts, say, sig);
      res.rebuilt = 'secret-patterns';
      if (res.refused) {
        // The walk could not see some docs (a source offline), and a rebuild would drop them. Every doc that can be
        // read is read and scanned again in place instead, so no source that is present keeps a chunk the new patterns
        // catch; the docs that cannot be read are rescanned by the first pass that can read their source.
        const changed = changedPass(cfg, opts, say, sig, true);
        res = {
          ...changed, errors: [...res.errors, ...changed.errors], rebuilt: 'secret-patterns', refused: res.refused,
          rescanned: true, lost: res.lost,
        };
      }
    } else {
      res = opts.full ? fullPass(cfg, opts, say, sig) : changedPass(cfg, opts, say, outdated ? null : sig);
    }
    res.swapped = res.swapped || leftover;
    heartbeat();
    res.sessionsRemoved = seen.cleanup(indexDir, SESSION_MAX_AGE_MS);
    fs.writeFileSync(path.join(indexDir, LAST_FILE), nowIso() + '\n');
    res.ms = Date.now() - t0;
    return res;
  } catch (e) {
    // A background pass prints nowhere (its stdio is ignored): a pass that fails as a whole leaves a line in xcue.log.
    log.error(cfg.xcueHome, 'index', e);
    throw e;
  } finally {
    releaseLock(indexDir);
  }
}

// xcue index --forget <name>: every doc of one source leaves the index, its chunks merged out of the FTS file and df
// refreshed. For a source whose folder is gone for good: a pass keeps the docs of a missing root (walk.missingRoot) and
// --full refuses to drop them. The docs are those stored under that source name (a configured source, or one no longer
// in the config) and, for a configured source, the docs its walk would take that are stored under a name its
// sourceByName map gives (walk.sourceHolds: not the docs of another source below its root). Copies are removed first,
// so a removed original is not re-read for a copy of the same source. Returns {removed, configured, purged, ms}, or
// {skipped: 'locked' | 'no-index'}.
function forgetSource(cfg, name, opts = {}) {
  const t0 = Date.now();
  const indexDir = cfg.indexDir;
  const file = store.dbPath(cfg);
  if (!fs.existsSync(file)) return { skipped: 'no-index' };
  if (!acquireLock(indexDir)) return { skipped: 'locked' };
  try {
    const db = store.openWrite(file);
    try {
      const ctx = makeCtx(db, cfg, { say: opts.say });
      const src = (cfg.sources || []).find((s) => s.name === name) || null;
      const rows = db.prepare('SELECT id, source, kind, path, repo, ref, relpath, dup_of FROM doc').all();
      const ids = rows.filter((r) => r.source === name || walk.sourceHolds(src, r))
        .sort((a, b) => (a.dup_of === null) - (b.dup_of === null) || a.id - b.id)
        .map((r) => r.id);
      let removed = 0;
      for (let i = 0; i < ids.length; i += FORGET_BATCH) {
        keepLock(indexDir);
        inTx(db, () => {
          for (const id of ids.slice(i, i + FORGET_BATCH)) if (removeDocIn(ctx, id)) removed++;
        });
      }
      const listed = rescanList(db);
      if (listed.includes(name)) store.setMeta(db, RESCAN, JSON.stringify(listed.filter((n) => n !== name)));
      const { purged } = settle(db, indexDir, false);
      return { removed, configured: !!src, purged, errors: ctx.errors, ms: Date.now() - t0 };
    } finally {
      db.close();
    }
  } catch (e) {
    log.error(cfg.xcueHome, 'index', e);
    throw e;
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
  runPass, listPass, forgetSource, indexPath, reindexOrPend, removeDoc, acquireLock, releaseLock, lockHeld, lockInfo, lastPassMs,
  building, evalSets, addEvalSet, pendingPath, scanSignature, scanOutdated, rescanPending, LOCK_STALE_MS,
};
