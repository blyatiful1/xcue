'use strict';
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const secrets = require('../scripts/lib/secrets');

delete process.env.XCUE_DRY;

// A fresh XCUE_HOME with its own config; sources live next to it, outside the always-denied home.
function setup(t, raw = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  fs.mkdirSync(home);
  fs.mkdirSync(notes);
  process.env.XCUE_HOME = home;
  const env = { base, home, notes };
  env.raw = { indexDir: path.join(home, 'index'), sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }], ...raw };
  env.reload = (patch = {}) => {
    env.raw = { ...env.raw, ...patch };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(env.raw));
    env.cfg = config.load();
    env.dbFile = store.dbPath(env.cfg);
    return env.cfg;
  };
  env.reload();
  env.file = (rel) => path.join(notes, ...rel.split('/'));
  env.write = (rel, text) => {
    const f = env.file(rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  env.pass = (opts = {}) => indexer.runPass(env.cfg, opts);
  env.all = (sql, ...args) => {
    const db = store.openRead(env.dbFile);
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  };
  env.get = (sql, ...args) => env.all(sql, ...args)[0];
  env.doc = (rel) => env.get('SELECT * FROM doc WHERE path = ?', env.file(rel));
  env.match = (q, file = env.dbFile) => {
    const db = store.openRead(file);
    try {
      return db.prepare(`SELECT DISTINCT d.path FROM chunk c JOIN doc d ON d.id = c.doc
        WHERE c.id IN (SELECT rowid FROM fts WHERE fts MATCH ?) ORDER BY d.path`).all(q).map((r) => r.path);
    } finally { db.close(); }
  };
  env.exec = (sql, ...args) => {
    const db = store.openWrite(env.dbFile);
    try { db.prepare(sql).run(...args); } finally { db.close(); }
  };
  t.after(() => rmTree(base));
  return env;
}

function setMtime(file, ms) {
  fs.utimesSync(file, ms / 1000, ms / 1000);
}

function git(repo, args, env = {}) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

test('change detection: size and mtime within 1 ms, then sha256', (t) => {
  const e = setup(t);
  const a = e.write('a.md', '# Alpha\n\nalphaword one\n');
  let r = e.pass();
  assert.equal(r.indexed, 1);
  const first = e.doc('a.md');
  const ids = e.all('SELECT id FROM chunk WHERE doc = ?', first.id).map((x) => x.id);

  r = e.pass();
  assert.equal(r.unchanged, 1);
  assert.equal(r.indexed, 0);

  // Same content, newer mtime: read and hashed, only size and time updated.
  const later = fs.statSync(a).mtimeMs + 10000;
  setMtime(a, later);
  r = e.pass();
  assert.equal(r.unchanged, 1);
  assert.equal(r.indexed, 0);
  assert.equal(e.doc('a.md').mtime_ms, Math.round(fs.statSync(a).mtimeMs));
  assert.deepEqual(e.all('SELECT id FROM chunk WHERE doc = ?', first.id).map((x) => x.id), ids);

  // New content of the same size with the stored mtime off by 1 ms: not read.
  const st = fs.statSync(a);
  fs.writeFileSync(a, '# Alpha\n\nbravoword one\n');
  setMtime(a, st.mtimeMs);
  const fileMs = Math.round(fs.statSync(a).mtimeMs);
  e.exec('UPDATE doc SET mtime_ms = ? WHERE id = ?', fileMs + 1, first.id);
  r = e.pass();
  assert.equal(r.unchanged, 1);
  assert.deepEqual(e.match('alphaword'), [a]);
  assert.deepEqual(e.match('bravoword'), []);

  // More than 1 ms off: read, hash differs, reindexed under the same doc id.
  e.exec('UPDATE doc SET mtime_ms = ? WHERE id = ?', fileMs + 5, first.id);
  r = e.pass();
  assert.equal(r.indexed, 1);
  assert.deepEqual(e.match('bravoword'), [a]);
  assert.deepEqual(e.match('alphaword'), []);
  assert.equal(e.doc('a.md').id, first.id);
});

test('copies: dup_of, n_chunks 0, and repair when the original changes or goes', (t) => {
  const e = setup(t);
  const body = '# Shared\n\nzebraword lives here\n';
  const a = e.write('a.md', body);
  const b = e.write('b.md', body);
  const c = e.write('c.md', body);
  let r = e.pass();
  assert.equal(r.indexed, 1);
  assert.equal(r.copies, 2);
  const da = e.doc('a.md');
  assert.ok(da.n_chunks > 0);
  assert.equal(da.dup_of, null);
  for (const rel of ['b.md', 'c.md']) {
    const d = e.doc(rel);
    assert.equal(d.dup_of, da.id);
    assert.equal(d.n_chunks, 0);
    assert.equal(d.sha256, da.sha256);
  }
  assert.deepEqual(e.match('zebraword'), [a]);

  // The original changes: in the same pass the first copy is indexed in its place and the other points to it.
  fs.writeFileSync(a, '# Other\n\nnothing shared now\n');
  r = e.pass();
  const db2 = e.doc('b.md');
  assert.equal(db2.dup_of, null);
  assert.ok(db2.n_chunks > 0);
  assert.equal(e.doc('c.md').dup_of, db2.id);
  assert.equal(e.doc('a.md').dup_of, null);
  assert.deepEqual(e.match('zebraword'), [b]);

  // The new original goes away: a single-file update repairs the copies, no pass needed.
  fs.unlinkSync(b);
  const db = store.openWrite(e.dbFile);
  try {
    assert.equal(indexer.indexPath(db, e.cfg, b), 'removed');
  } finally { db.close(); }
  assert.equal(e.doc('b.md'), undefined);
  const dc = e.doc('c.md');
  assert.equal(dc.dup_of, null);
  assert.ok(dc.n_chunks > 0);
  assert.deepEqual(e.match('zebraword'), [c]);
  assert.equal(e.get('SELECT count(*) AS n FROM doc WHERE dup_of IS NOT NULL').n, 0);

  // Deleted during a pass: the copy takes its place in the same pass.
  const d = e.write('d.md', body);
  r = e.pass();
  assert.equal(r.copies, 1);
  fs.unlinkSync(c);
  r = e.pass();
  assert.equal(r.deleted, 1);
  const dd = e.doc('d.md');
  assert.equal(dd.dup_of, null);
  assert.ok(dd.n_chunks > 0);
  assert.deepEqual(e.match('zebraword'), [d]);
});

test('copy target is a doc with that sha256 and at least one chunk', (t) => {
  const e = setup(t);
  const body = 'plain words for the copy test\n';
  // The secret-shaped name drops every chunk of the first file (sorted first), so it cannot be a copy target.
  e.write('AKIAABCDEFGHIJKLMNOP.md', body);
  e.write('b.md', body);
  e.write('c.md', body);
  const r = e.pass();
  const first = e.doc('AKIAABCDEFGHIJKLMNOP.md');
  assert.equal(first.n_chunks, 0);
  assert.equal(first.dropped, 1);
  assert.equal(first.dup_of, null);
  const db = e.doc('b.md');
  assert.equal(db.dup_of, null);
  assert.ok(db.n_chunks > 0);
  assert.equal(e.doc('c.md').dup_of, db.id);
  assert.equal(r.copies, 1);
  const hit = e.get('SELECT * FROM secret_hit WHERE doc = ?', first.id);
  assert.equal(hit.pattern, 'aws-access-key');
});

test('--full builds xcue.db.new and swaps it in; a search during the build sees the old index whole', (t) => {
  const e = setup(t);
  const a = e.write('a.md', 'oldword in the first file\n');
  e.pass();
  const b = e.write('b.md', 'newword in the second file\n');
  fs.writeFileSync(a, 'oldword in the first file, edited\n');
  const seenDuring = [];
  const r = e.pass({
    full: true,
    onFile: () => {
      assert.ok(fs.existsSync(e.dbFile + '.new'));
      seenDuring.push({ docs: e.get('SELECT count(*) AS n FROM doc').n, old: e.match('oldword'), neu: e.match('newword') });
    },
  });
  assert.equal(r.swapped, true);
  assert.equal(r.indexed, 2);
  assert.equal(seenDuring.length, 2);
  for (const s of seenDuring) assert.deepEqual(s, { docs: 1, old: [a], neu: [] });
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
  assert.deepEqual(e.match('newword'), [b]);
  assert.deepEqual(e.match('edited'), [a]);
  assert.equal(e.get("SELECT value FROM meta WHERE key = 'schema'").value, '1');
  assert.ok(e.get('SELECT count(*) AS n FROM df').n > 0);
});

test('a failed swap keeps .new, which the next pass swaps in first', (t) => {
  const e = setup(t);
  const a = e.write('a.md', 'oldword here\n');
  e.pass();
  fs.writeFileSync(a, 'freshword here\n');
  const orig = store.swapIn;
  store.swapIn = () => false;
  let r;
  try { r = e.pass({ full: true }); } finally { store.swapIn = orig; }
  assert.equal(r.swapped, false);
  assert.ok(fs.existsSync(e.dbFile + '.new'));
  assert.deepEqual(e.match('oldword'), [a]);
  assert.deepEqual(e.match('freshword', e.dbFile + '.new'), [a]);

  r = e.pass();
  assert.equal(r.swapped, true);
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
  assert.deepEqual(e.match('freshword'), [a]);
  assert.equal(r.unchanged, 1);
});

test('an unfinished .new is deleted, not swapped in', (t) => {
  const e = setup(t);
  const a = e.write('a.md', 'keepword here\n');
  e.pass();
  store.openBuild(e.dbFile + '.new').close();
  const r = e.pass();
  assert.equal(r.swapped, false);
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
  assert.deepEqual(e.match('keepword'), [a]);
});

test('edits during a --full build go to pending and are drained after the swap', (t) => {
  const e = setup(t);
  const a = e.write('a.md', 'firstword\n');
  e.write('b.md', 'other file\n');
  e.pass();
  let status = null;
  const r = e.pass({
    full: true,
    onFile: (s, entry) => {
      if (status || entry.abs !== a) return;
      fs.writeFileSync(a, 'secondword after the build read it\n');
      status = indexer.reindexOrPend(e.cfg, a);
    },
  });
  assert.equal(status, 'pending');
  assert.equal(r.swapped, true);
  assert.equal(r.pending, 1);
  assert.deepEqual(e.match('secondword'), [a]);
  assert.equal(fs.readFileSync(indexer.pendingPath(e.cfg.indexDir), 'utf8'), '');
});

const JOURNAL = [
  '# Journal',
  '',
  'Head text about the journal.',
  '',
  '2 Dec 2025 10:00: first entry about apples',
  'a continuation line',
  '',
  '3 Dec 2025 11:00: second entry about bananas',
  '',
].join('\n');

test('log appends redo only the tail; earlier chunk ids stay', (t) => {
  const e = setup(t, { records: [{ type: 'log', match: 'JOURNAL.md', atRoot: true }] });
  const j = e.write('JOURNAL.md', JOURNAL);
  // The head has no date in its text, so it is dated by the file's modified time, to the minute. An append keeps the
  // head's row, and with it the date of the pass that wrote it, while a full build dates it by the file as it is then.
  // The modified time is pinned, so both see the same minute whenever the test runs: without that the comparison
  // with a full build below failed when the run crossed a minute.
  const stamp = new Date(2026, 0, 5, 10, 0, 30);
  fs.utimesSync(j, stamp, stamp);
  // Indexed after the journal, so a rewrite of the journal could not reuse its chunk ids.
  e.write('z.md', 'another file\n');
  e.pass();
  const doc = e.doc('JOURNAL.md');
  const before = e.all('SELECT id, line_start, line_end FROM chunk WHERE doc = ? ORDER BY line_start', doc.id);
  assert.deepEqual(before.map((c) => [c.line_start, c.line_end]), [[1, 3], [5, 6], [8, 8]]);

  fs.appendFileSync(j, '4 Dec 2025 12:00: third entry about cherries\n');
  fs.utimesSync(j, stamp, stamp);
  const r = e.pass();
  assert.equal(r.appended, 1);
  assert.equal(r.indexed, 1);
  assert.equal(r.chunks, 2);
  const after = e.all('SELECT id, line_start, line_end, date, tool_date FROM chunk WHERE doc = ? ORDER BY line_start', doc.id);
  assert.deepEqual(after.map((c) => [c.line_start, c.line_end]), [[1, 3], [5, 6], [8, 8], [9, 9]]);
  // Head and first entry kept their rows; the last old entry was redone from its start line.
  assert.equal(after[0].id, before[0].id);
  assert.equal(after[1].id, before[1].id);
  assert.notEqual(after[2].id, before[2].id);
  assert.equal(after[3].tool_date, '2025-12-04 12:00');
  assert.deepEqual(e.match('cherries'), [j]);
  assert.deepEqual(e.match('apples'), [j]);
  const d2 = e.doc('JOURNAL.md');
  assert.equal(d2.n_chunks, 4);
  assert.equal(d2.size, fs.statSync(j).size);

  // The same ranges and dates as a full build of the grown file.
  e.pass({ full: true });
  const full = e.all(`SELECT line_start, line_end, date, tool_date FROM chunk
    WHERE doc = (SELECT id FROM doc WHERE path = ?) ORDER BY line_start`, j);
  assert.deepEqual(full.map((c) => ({ ...c })), after.map(({ id, ...rest }) => ({ ...rest })));

  // An edit inside the old part is not an append.
  fs.writeFileSync(j, JOURNAL.replace('apples', 'pears and apples') + '4 Dec 2025 12:00: third entry about cherries\n');
  const r2 = e.pass();
  assert.equal(r2.appended, 0);
  assert.equal(r2.indexed, 1);
  assert.deepEqual(e.match('pears'), [j]);
});

test('secret scan drops the chunk and records where, never the value', (t) => {
  const e = setup(t, { records: [{ type: 'log', match: 'LOG.md', atRoot: true }] });
  const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const f = e.write('LOG.md', [
    '1 Dec 2026: clean entry one',
    '2 Dec 2026: entry with a key',
    `the key is ${token} here`,
    '3 Dec 2026: clean entry two',
    '4 Dec 2026: prose that names the ghp_ prefix only',
    '',
  ].join('\n'));
  const r = e.pass();
  assert.equal(r.secretHits, 1);
  const doc = e.doc('LOG.md');
  assert.equal(doc.dropped, 1);
  assert.equal(doc.n_chunks, 3);
  const hits = e.all('SELECT * FROM secret_hit');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].doc, doc.id);
  assert.equal(hits[0].line, 3);
  assert.equal(hits[0].pattern, 'github-pat');
  assert.match(hits[0].found_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(e.all('SELECT line_start FROM chunk ORDER BY line_start').map((c) => c.line_start), [1, 4, 5]);
  assert.deepEqual(e.match('"key"'), []);
  assert.deepEqual(e.match('prefix'), [f]);
  const bytes = ['', '-wal'].map((s) => { try { return fs.readFileSync(e.dbFile + s).toString('latin1'); } catch { return ''; } }).join('');
  assert.ok(!bytes.includes(token));
  assert.ok(!bytes.includes('A1b2C3d4E5f6'));
});

// A piece of a long table repeats the header, which its line range does not hold: the range scan alone would miss it.
test('a key in a table header drops every piece that repeats the header', (t) => {
  const e = setup(t);
  const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const rows = Array.from({ length: 120 }, (_, i) => `| row${i} walrus | ${'lorem ipsum '.repeat(4)}|`);
  e.write('T.md', ['# Table', '', `| name | ${token} |`, '| --- | --- |', ...rows, '', '## After', '', 'plain narwhal', ''].join('\n'));
  const r = e.pass();
  assert.ok(r.secretHits > 1, String(r.secretHits));
  assert.deepEqual(e.match('walrus'), []);
  assert.deepEqual(e.match('narwhal'), [e.file('T.md')]);
});

// Chunks that are their line range word for word were scanned twice, and a heading once per chunk under it.
test('a chunk equal to its line range is scanned once, a shared heading once per doc', (t) => {
  const e = setup(t);
  const para = (w) => `${w} ${'lorem ipsum dolor '.repeat(60)}`.trim();
  e.write('N.md', ['# Shared heading', '', para('walrus'), '', para('narwhal'), '', para('beluga'), ''].join('\n'));
  const seen = [];
  const scan = secrets.scan;
  t.after(() => { secrets.scan = scan; });
  secrets.scan = (text, patterns) => { seen.push(text); return scan(text, patterns); };
  e.pass();
  assert.ok(e.doc('N.md').n_chunks > 1);
  for (const w of ['walrus', 'narwhal', 'beluga']) assert.equal(seen.filter((s) => s.includes(w)).length, 1, w);
  assert.equal(seen.filter((s) => s === 'Shared heading').length, 1);
});

test('e-mail masking applies to title, heading and text terms; the stored path stays real', (t) => {
  const e = setup(t);
  const f = e.write('bob@example.org.md', '# Ask carol.jones@example.net\n\nContact alice.smith@example.com about zorblax.\n');
  e.pass();
  assert.equal(e.doc('bob@example.org.md').path, f);
  for (const q of ['"alice.smith"', 'alice', 'smith', 'bob', 'carol', 'jones', '"example.com"', '"example.org"']) {
    assert.deepEqual(e.match(q), [], q);
  }
  assert.deepEqual(e.match('"email"'), [f]);
  assert.deepEqual(e.match('zorblax'), [f]);
});

test('docs not seen are deleted, except with limitFiles; a missing root keeps its docs', (t) => {
  const e = setup(t);
  const ext = path.join(e.base, 'ext');
  fs.mkdirSync(ext);
  fs.writeFileSync(path.join(ext, 'x.md'), 'extword\n');
  e.reload({ sources: [...e.raw.sources, { name: 'ext', kind: 'dir', root: ext }] });
  e.write('a.md', 'aword\n');
  const b = e.write('b.md', 'bword\n');
  e.pass();
  fs.unlinkSync(b);
  let r = e.pass({ limitFiles: 1 });
  assert.equal(r.files, 1);
  assert.equal(r.deleted, 0);
  assert.ok(e.doc('b.md'));
  r = e.pass();
  assert.equal(r.deleted, 1);
  assert.equal(e.doc('b.md'), undefined);

  // An unmounted drive looks like an empty folder: its docs stay until the root is back.
  fs.renameSync(ext, ext + '-away');
  r = e.pass();
  assert.equal(r.deleted, 0);
  assert.equal(e.match('extword').length, 1);
  fs.renameSync(ext + '-away', ext);
  fs.unlinkSync(path.join(ext, 'x.md'));
  r = e.pass();
  assert.equal(r.deleted, 1);
});

test('pending: listed paths are reindexed and the file emptied', (t) => {
  const e = setup(t);
  e.write('a.md', 'aword\n');
  const b = e.write('b.md', 'bword\n');
  e.pass();
  const d = e.write('d.md', 'dword\n');
  fs.unlinkSync(b);
  const pending = indexer.pendingPath(e.cfg.indexDir);
  fs.writeFileSync(pending, [d, b, path.join(e.base, 'elsewhere.md'), d, ''].join('\n'));
  // limitFiles keeps the walk away from d.md and b.md, so only the drain can do this.
  const r = e.pass({ limitFiles: 1 });
  assert.equal(r.pending, 3);
  assert.deepEqual(e.match('dword'), [d]);
  assert.equal(e.doc('b.md'), undefined);
  assert.equal(fs.readFileSync(pending, 'utf8'), '');
});

test('reindexOrPend: inline reindex, pending when busy or during a build', (t) => {
  const e = setup(t);
  const a = e.write('a.md', 'firstword\n');
  const outside = path.join(e.base, 'outside.md');
  fs.writeFileSync(outside, 'x\n');
  assert.equal(indexer.reindexOrPend(e.cfg, a), 'skipped');
  e.pass();
  fs.writeFileSync(a, 'secondword now\n');
  assert.equal(indexer.reindexOrPend(e.cfg, a), 'indexed');
  assert.deepEqual(e.match('secondword'), [a]);
  assert.equal(indexer.reindexOrPend(e.cfg, a), 'unchanged');
  assert.equal(indexer.reindexOrPend(e.cfg, outside), 'skipped');

  const pending = indexer.pendingPath(e.cfg.indexDir);
  const { DatabaseSync } = store.requireSqlite();
  const holder = new DatabaseSync(e.dbFile);
  holder.exec('BEGIN IMMEDIATE');
  try {
    fs.writeFileSync(a, 'thirdword now\n');
    const t0 = Date.now();
    assert.equal(indexer.reindexOrPend(e.cfg, a, { busyTimeout: 50 }), 'pending');
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
  assert.equal(fs.readFileSync(pending, 'utf8'), a + '\n');
  fs.writeFileSync(pending, '');

  // A --full build is running (lock held, .new present).
  assert.ok(indexer.acquireLock(e.cfg.indexDir));
  fs.writeFileSync(e.dbFile + '.new', '');
  try {
    assert.equal(indexer.reindexOrPend(e.cfg, a), 'pending');
  } finally {
    indexer.releaseLock(e.cfg.indexDir);
    fs.unlinkSync(e.dbFile + '.new');
  }
  assert.equal(fs.readFileSync(pending, 'utf8'), a + '\n');

  process.env.XCUE_DRY = '1';
  try {
    assert.equal(indexer.reindexOrPend(e.cfg, a), 'skipped');
  } finally {
    delete process.env.XCUE_DRY;
  }
});

test('lock: acquire, refuse while held, stale after 10 min without a heartbeat or a dead pid; lastPassMs', (t) => {
  const e = setup(t);
  const dir = e.cfg.indexDir;
  const lockFile = path.join(dir, 'index.lock');
  assert.equal(indexer.lastPassMs(dir), 0);
  assert.equal(indexer.acquireLock(dir), true);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, process.pid);
  assert.equal(indexer.lockHeld(dir), true);
  assert.equal(indexer.acquireLock(dir), false);
  const r = e.pass();
  assert.equal(r.skipped, 'locked');
  indexer.releaseLock(dir);
  assert.equal(indexer.lockHeld(dir), false);
  assert.ok(!fs.existsSync(lockFile));

  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: dead, started: new Date().toISOString() }));
  assert.equal(indexer.lockHeld(dir), false);
  assert.equal(indexer.acquireLock(dir), true);
  indexer.releaseLock(dir);

  // The mtime is the heartbeat: a pass started 3 h ago that still beats holds the lock; one silent for over 10 min
  // does not, whatever its pid.
  const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, started: old }));
  assert.equal(indexer.lockHeld(dir), true);
  setMtime(lockFile, Date.now() - indexer.LOCK_STALE_MS - 1000);
  assert.equal(indexer.lockHeld(dir), false);

  // Another live process's lock is never released by this one.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, started: new Date().toISOString() }));
  assert.equal(indexer.lockHeld(dir), true);
  indexer.releaseLock(dir);
  assert.ok(fs.existsSync(lockFile));
  fs.unlinkSync(lockFile);

  const t0 = Date.now();
  e.pass();
  const last = indexer.lastPassMs(dir);
  assert.ok(last >= t0 - 1000 && last <= Date.now() + 1000);
  assert.ok(!fs.existsSync(lockFile));
});

test('df refresh: empty df, more than 5% of chunks changed, or older than 24 h', (t) => {
  const e = setup(t);
  for (let i = 0; i < 100; i++) e.write(`f${String(i).padStart(3, '0')}.md`, `word${i} common\n`);
  let r = e.pass();
  assert.equal(r.dfRefreshed, true);
  const dfAt = e.get("SELECT value FROM meta WHERE key = 'df_at'").value;
  assert.equal(e.get("SELECT n FROM df WHERE term = 'common'").n, 100);
  assert.equal(e.get("SELECT value FROM meta WHERE key = 'n_chunks'").value, '100');

  r = e.pass();
  assert.equal(r.dfRefreshed, false);

  // A new file only adds a chunk: 1 change of 101, not yet.
  fs.writeFileSync(e.file('g000.md'), 'added0 common\n');
  r = e.pass();
  assert.equal(r.dfRefreshed, false);
  assert.equal(e.get("SELECT value FROM meta WHERE key = 'chunks_changed'").value, '1');
  // A changed file deletes a chunk: the pass merges it out and refreshes df, so the removed word leaves df too.
  fs.writeFileSync(e.file('f000.md'), 'changed0 common\n');
  r = e.pass();
  assert.equal(r.dfRefreshed, true);
  assert.equal(r.purged, true);
  assert.equal(e.get("SELECT value FROM meta WHERE key = 'chunks_changed'").value, '0');
  assert.equal(e.get("SELECT n FROM df WHERE term = 'word0'"), undefined);
  assert.ok(e.get("SELECT n FROM df WHERE term = 'changed0'"));
  // 6 new files, 6 changes of 107 chunks, more than 5%.
  for (let i = 1; i <= 6; i++) fs.writeFileSync(e.file(`g00${i}.md`), `added${i} common\n`);
  r = e.pass();
  assert.equal(r.dfRefreshed, true);
  assert.equal(r.purged, false);
  assert.ok(e.get("SELECT n FROM df WHERE term = 'added1'"));

  e.exec("UPDATE meta SET value = ? WHERE key = 'df_at'", new Date(Date.now() - 25 * 3600 * 1000).toISOString());
  r = e.pass();
  assert.equal(r.dfRefreshed, true);
  assert.notEqual(e.get("SELECT value FROM meta WHERE key = 'df_at'").value, dfAt);

  e.exec('DELETE FROM df');
  r = e.pass();
  assert.equal(r.dfRefreshed, true);
  assert.ok(e.get('SELECT count(*) AS n FROM df').n > 0);
});

test('session files older than 7 days are removed', (t) => {
  const e = setup(t);
  const dir = path.join(e.cfg.indexDir, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const oldF = path.join(dir, 'old.json');
  const newF = path.join(dir, 'new.json');
  // Real session states: a pass removes only files xcue wrote (0.1.2).
  const seen = require('../scripts/lib/seen');
  for (const id of ['old', 'new']) seen.save(e.cfg.indexDir, seen.load(e.cfg.indexDir, id));
  setMtime(oldF, Date.now() - 8 * 24 * 3600 * 1000);
  const r = e.pass();
  assert.equal(r.sessionsRemoved, 1);
  assert.ok(!fs.existsSync(oldF));
  assert.ok(fs.existsSync(newF));
});

test('superseded flag from front matter', (t) => {
  const e = setup(t);
  e.write('old.md', '---\nstatus: superseded\n---\n# Old\n\ntext one\n');
  e.write('older.md', '---\nsuperseded_by: new.md\n---\n# Older\n\ntext two\n');
  e.write('new.md', '---\nstatus: current\n---\n# New\n\ntext three\n');
  e.pass();
  assert.equal(e.doc('old.md').superseded, 1);
  assert.equal(e.doc('older.md').superseded, 1);
  assert.equal(e.doc('new.md').superseded, 0);
});

test('pass_stats: deny counts, bounds and rule matches; listPass reads no content', (t) => {
  const e = setup(t);
  const tools = path.join(e.base, 'tools');
  const big = path.join(e.base, 'big');
  fs.mkdirSync(tools);
  fs.mkdirSync(big);
  const run = path.join(tools, 'run.sh');
  fs.writeFileSync(run, '#!/bin/sh\n# run.sh: deploys the frobnicator service\n# usage: run.sh <target>\necho bodyonlyword\n');
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(big, `b${i}.md`), `big${i}\n`);
  e.write('JOURNAL.md', JOURNAL);
  e.write('STATUS-APP.md', '**Updated: 2026-12-01**\n\n- item one\n- item two\n');
  e.write('.env.md', 'denied file\n');
  e.write('keys/inner.md', 'denied folder\n');
  e.reload({
    sources: [...e.raw.sources, { name: 'tools', kind: 'dir', root: tools, headers: ['*.sh'] },
      { name: 'big', kind: 'dir', root: big }],
    records: [{ type: 'log', match: 'JOURNAL.md', atRoot: true },
      { type: 'list', match: 'STATUS*.md', stamp: '^\\*\\*Updated: (.+)\\*\\*' }],
    limits: { maxFilesPerSource: 4, maxDepth: 32 },
  });

  // listPass: no content read, no index opened.
  const roots = [e.notes, tools, big];
  const origRead = fs.readFileSync;
  const origOpen = fs.openSync;
  const guard = (f) => {
    const p = String(f);
    if (roots.some((r) => p.startsWith(r))) throw new Error('content read: ' + p);
  };
  fs.readFileSync = function (f, ...rest) { guard(f); return origRead.call(this, f, ...rest); };
  fs.openSync = function (f, ...rest) { guard(f); return origOpen.call(this, f, ...rest); };
  let list;
  try { list = indexer.listPass(e.cfg); } finally {
    fs.readFileSync = origRead;
    fs.openSync = origOpen;
  }
  assert.ok(!fs.existsSync(e.dbFile));
  assert.deepEqual(list.files.map((f) => f.path).sort(),
    [e.file('JOURNAL.md'), e.file('STATUS-APP.md'), run, path.join(big, 'b0.md'), path.join(big, 'b1.md'),
      path.join(big, 'b2.md'), path.join(big, 'b3.md')].sort());
  assert.deepEqual(list.denied, { fileNames: 1, dirNames: 1 });
  assert.deepEqual(list.bounds, [{ source: 'big', kind: 'files', at: 'b4.md' }]);
  assert.deepEqual(list.rules, { log: [e.file('JOURNAL.md')], list: [e.file('STATUS-APP.md')], header: [run] });

  const r = e.pass({ quiet: true });
  assert.equal(r.files, 7);
  assert.deepEqual(r.denied, list.denied);
  assert.deepEqual(r.bounds, list.bounds);
  // Even a quiet pass logs the bound (section 5.2); it is not an error of the pass.
  assert.deepEqual(r.errors, []);
  const logged = fs.readFileSync(path.join(e.home, 'logs', 'xcue.log'), 'utf8').trim().split('\n');
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^\S+Z index-bound source "big" stopped at the files limit \(b4\.md\)$/);
  const ps = JSON.parse(e.get("SELECT value FROM meta WHERE key = 'pass_stats'").value);
  assert.deepEqual(ps, {
    denied: list.denied, bounds: list.bounds, rules: list.rules, files: { notes: 2, tools: 1, big: 4 },
  });
  assert.ok(e.get("SELECT value FROM meta WHERE key = 'last_pass'").value);
  // Script headers: the comment block is indexed, the body is not.
  assert.deepEqual(e.match('frobnicator'), [run]);
  assert.deepEqual(e.match('bodyonlyword'), []);
});

test('git source: indexed from the object store; blob and ref equal means unchanged', (t) => {
  const e = setup(t);
  const repo = path.join(e.base, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', repo]);
  fs.mkdirSync(path.join(repo, 'docs'));
  fs.writeFileSync(path.join(repo, 'docs', 'A.md'), '# A\n\ngitword alpha\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme text\n');
  fs.writeFileSync(path.join(repo, 'tool.py'), 'print(1)\n');
  const when = '2026-11-20T10:00:00Z';
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'one'], { GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when });
  e.reload({ sources: [{ name: 'app', kind: 'git', repo, ref: 'main' }] });

  let r = e.pass();
  assert.equal(r.indexed, 2);
  const key = `${repo}@main:docs/A.md`;
  const doc = e.get('SELECT * FROM doc WHERE path = ?', key);
  assert.equal(doc.kind, 'git');
  assert.equal(doc.repo, repo);
  assert.equal(doc.ref, 'main');
  assert.equal(doc.relpath, 'docs/A.md');
  assert.equal(doc.source, 'app');
  assert.match(doc.blob, /^[0-9a-f]{40,64}$/);
  assert.equal(doc.mtime_ms, Date.parse(when));
  assert.equal(e.get('SELECT tool_date FROM chunk WHERE doc = ?', doc.id).tool_date, '2026-11-20 10:00');
  assert.deepEqual(e.match('gitword'), [key]);

  r = e.pass();
  assert.equal(r.unchanged, 2);
  assert.equal(r.indexed, 0);

  // The working tree is never read; only commits at the ref count.
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme edited but not committed\n');
  r = e.pass();
  assert.equal(r.unchanged, 2);
  fs.writeFileSync(path.join(repo, 'docs', 'A.md'), '# A\n\ngitword beta\n');
  git(repo, ['add', 'docs/A.md']);
  git(repo, ['commit', '-q', '-m', 'two']);
  r = e.pass();
  assert.equal(r.indexed, 1);
  assert.equal(r.unchanged, 1);
  assert.equal(e.get('SELECT id FROM doc WHERE path = ?', key).id, doc.id);
  assert.deepEqual(e.match('beta'), [key]);
  assert.deepEqual(e.match('alpha'), []);

  // A git source that fails (the repository is away) keeps its docs.
  fs.renameSync(repo, repo + '-away');
  r = e.pass();
  assert.ok(r.errors.length >= 1);
  assert.equal(r.deleted, 0);
  assert.deepEqual(e.match('beta'), [key]);
  fs.renameSync(repo + '-away', repo);

  // Another ref is another set of docs: the old ref's docs go.
  e.reload({ sources: [{ name: 'app', kind: 'git', repo, ref: 'HEAD' }] });
  r = e.pass();
  assert.equal(r.indexed, 2);
  assert.equal(r.deleted, 2);
  assert.deepEqual(e.match('beta'), [`${repo}@HEAD:docs/A.md`]);
});

test('eval sets are always denied', (t) => {
  const e = setup(t);
  const qs = e.write('QUESTIONS.md', 'evalword question and answer\n');
  e.pass();
  assert.deepEqual(e.match('evalword'), [qs]);
  indexer.addEvalSet(e.cfg, qs);
  indexer.addEvalSet(e.cfg, qs);
  assert.deepEqual(indexer.evalSets(e.cfg), [qs]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(e.home, 'eval-sets.json'), 'utf8')), [qs]);
  const r = e.pass();
  assert.equal(r.deleted, 1);
  assert.equal(r.denied.always, 1);
  assert.deepEqual(e.match('evalword'), []);
  assert.deepEqual(indexer.listPass(e.cfg).files, []);
});

test('indexPath statuses and removeDoc', (t) => {
  const e = setup(t, { records: [{ type: 'log', match: 'LOG.md' }] });
  const a = e.write('a.md', 'aword\n');
  const b = e.write('b.md', 'aword\n');
  const s = e.write('LOG.md', '1 Dec 2026: ok\n2 Dec 2026: key AKIAABCDEFGHIJKLMNOP\n');
  fs.writeFileSync(path.join(e.base, 'outside.md'), 'x\n');
  fs.mkdirSync(e.cfg.indexDir, { recursive: true });
  const db = store.openWrite(e.dbFile);
  try {
    assert.equal(indexer.indexPath(db, e.cfg, a), 'indexed');
    assert.equal(indexer.indexPath(db, e.cfg, a), 'unchanged');
    assert.equal(indexer.indexPath(db, e.cfg, b), 'copy');
    assert.equal(indexer.indexPath(db, e.cfg, s), 'indexed');
    assert.equal(indexer.indexPath(db, e.cfg, path.join(e.base, 'outside.md')), 'skipped');
    assert.equal(indexer.indexPath(db, e.cfg, path.join(e.base, 'repo') + '@main:x.md'), 'skipped');
    const id = db.prepare('SELECT id FROM doc WHERE path = ?').get(s).id;
    assert.equal(db.prepare('SELECT count(*) AS n FROM secret_hit WHERE doc = ?').get(id).n, 1);
    assert.equal(indexer.removeDoc(db, id), true);
    assert.equal(db.prepare('SELECT count(*) AS n FROM secret_hit').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM chunk WHERE doc = ?').get(id).n, 0);
    assert.equal(indexer.removeDoc(db, id), false);
    fs.unlinkSync(a);
    assert.equal(indexer.indexPath(db, e.cfg, a), 'removed');
    assert.equal(db.prepare('SELECT dup_of FROM doc WHERE path = ?').get(b).dup_of, null);
  } finally { db.close(); }
  assert.deepEqual(e.match('aword'), [b]);
  assert.deepEqual(e.match('"ok"'), []);
});

test('speed: about 2,000 small files', (t) => {
  const e = setup(t);
  for (let i = 0; i < 2000; i++) {
    e.write(`area${i % 20}/NOTES-TOPIC-${i}.md`,
      `# Topic ${i}\n\nSome text about widget-${i} and release 0.${i % 9}.${i % 7}.\n\n- item ${i}\n- item two\n`);
  }
  let t0 = Date.now();
  const r = e.pass();
  const first = Date.now() - t0;
  assert.equal(r.indexed, 2000);
  t0 = Date.now();
  const r2 = e.pass();
  const second = Date.now() - t0;
  assert.equal(r2.unchanged, 2000);
  t.diagnostic(`first pass ${first} ms, unchanged pass ${second} ms`);
  assert.ok(first < 20000);
});
