'use strict';
// Owner test of 0.1.0, items 9, 10 and the last nit of 11: the index lock's heartbeat (a stale lock whose pid was
// reused), the --full swap on Windows (rename retries, the old WAL, one log line, readers that close promptly), and
// log rotation by two processes at once.
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const git = require('../scripts/lib/git');
const log = require('../scripts/lib/log');
const { requireOption, rmTree } = require('./portable');

delete process.env.XCUE_DRY;

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'xcue.js');
const MIN = 60 * 1000;

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  fs.mkdirSync(home);
  fs.mkdirSync(notes);
  process.env.XCUE_HOME = home;
  const env = { base, home, notes };
  env.raw = { indexDir: path.join(home, 'index'), sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }] };
  env.reload = (patch = {}) => {
    env.raw = { ...env.raw, ...patch };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(env.raw));
    env.cfg = config.load();
    env.dbFile = store.dbPath(env.cfg);
    env.lock = path.join(env.cfg.indexDir, 'index.lock');
    return env.cfg;
  };
  env.reload();
  env.write = (rel, text) => {
    const f = path.join(notes, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  env.pass = (opts = {}) => indexer.runPass(env.cfg, opts);
  env.match = (q, file = env.dbFile) => {
    const db = store.openRead(file);
    try {
      return db.prepare(`SELECT DISTINCT d.path FROM chunk c JOIN doc d ON d.id = c.doc
        WHERE c.id IN (SELECT rowid FROM fts WHERE fts MATCH ?) ORDER BY d.path`).all(q).map((r) => r.path);
    } finally { db.close(); }
  };
  env.logLines = (where) => log.readErrors(home).filter((l) => !where || l.where === where);
  env.cli = (args, extra = {}) => {
    const r = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
      encoding: 'utf8', env: { ...process.env, XCUE_HOME: home, XCUE_DOCTOR_CLAUDE: 'off', ...extra }, timeout: 60000,
    });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
  };
  t.after(() => rmTree(base));
  return env;
}

function setMtime(file, ms) {
  fs.utimesSync(file, ms / 1000, ms / 1000);
}

// Date.now moves on only when the test says so; new Date() stays real.
function fakeClock(t) {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  t.after(() => { Date.now = realNow; });
  return { advance(ms) { offset += ms; }, restore() { Date.now = realNow; } };
}

// Replaces obj[key] for the test; returns the original.
function stub(t, obj, key, fn) {
  const orig = obj[key];
  obj[key] = fn;
  t.after(() => { obj[key] = orig; });
  return orig;
}

function errno(code) {
  const e = new Error(`${code}: operation not permitted, rename`);
  e.code = code;
  return e;
}

// ---- item 9: a stale lock whose pid was reused ----

test('owner-9: a lock whose pid now belongs to a live process is stale once its heartbeat stopped for 10 min', (t) => {
  const e = setup(t);
  e.write('a.md', '# A\n\nheartbeatword\n');
  fs.mkdirSync(e.cfg.indexDir, { recursive: true });
  // The pass that wrote this lock died 15 min ago; Windows gave its pid to another process (here: the test runner).
  const started = new Date(Date.now() - 15 * MIN).toISOString();
  fs.writeFileSync(e.lock, JSON.stringify({ pid: process.ppid, started }));
  setMtime(e.lock, Date.now() - 15 * MIN);
  assert.equal(indexer.lockHeld(e.cfg.indexDir), false);
  assert.equal(indexer.lockInfo(e.cfg.indexDir).stale, 'no-heartbeat');
  const r = e.pass();
  assert.equal(r.skipped, undefined, 'the pass ran');
  assert.equal(r.indexed, 1);
  assert.ok(!fs.existsSync(e.lock), 'the stale lock was replaced, then released');

  // A lock that still beats is held, however long ago its pass started; under 10 min of silence it is held too.
  fs.writeFileSync(e.lock, JSON.stringify({ pid: process.ppid, started: new Date(Date.now() - 5 * 3600 * 1000).toISOString() }));
  assert.equal(indexer.lockHeld(e.cfg.indexDir), true);
  setMtime(e.lock, Date.now() - 9 * MIN);
  assert.equal(indexer.lockHeld(e.cfg.indexDir), true);
  assert.equal(e.pass().skipped, 'locked');
  fs.unlinkSync(e.lock);
});

test('owner-9: on Linux a reused pid is told apart by its start time in /proc', { skip: process.platform !== 'linux' }, (t) => {
  const e = setup(t);
  fs.mkdirSync(e.cfg.indexDir, { recursive: true });
  assert.ok(indexer.acquireLock(e.cfg.indexDir));
  const mine = JSON.parse(fs.readFileSync(e.lock, 'utf8'));
  assert.equal(mine.pid, process.pid);
  assert.match(mine.pidStart, /^\d+$/);
  assert.equal(mine.host, os.hostname());
  assert.equal(indexer.lockHeld(e.cfg.indexDir), true);
  indexer.releaseLock(e.cfg.indexDir);
  // The pid is alive and the heartbeat fresh, but the process with that pid started at another time.
  fs.writeFileSync(e.lock, JSON.stringify({ pid: process.ppid, started: new Date().toISOString(), host: os.hostname(), pidStart: '1' }));
  assert.equal(indexer.lockInfo(e.cfg.indexDir).stale, 'pid-reused');
  assert.equal(indexer.lockHeld(e.cfg.indexDir), false);
  // A lock taken on another machine is judged by its heartbeat only.
  fs.writeFileSync(e.lock, JSON.stringify({ pid: 999999999, started: new Date().toISOString(), host: 'other-pc' }));
  assert.equal(indexer.lockHeld(e.cfg.indexDir), true);
  setMtime(e.lock, Date.now() - 11 * MIN);
  assert.equal(indexer.lockHeld(e.cfg.indexDir), false);
  fs.unlinkSync(e.lock);
});

test('owner-9: on Windows (no /proc) the heartbeat alone ends a lock whose pid was reused', (t) => {
  const e = setup(t);
  fs.mkdirSync(e.cfg.indexDir, { recursive: true });
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...desc, value: 'win32' });
  try {
    assert.ok(indexer.acquireLock(e.cfg.indexDir));
    const mine = JSON.parse(fs.readFileSync(e.lock, 'utf8'));
    assert.equal(mine.pidStart, undefined, 'no start time without /proc');
    indexer.releaseLock(e.cfg.indexDir);
    // A start time written elsewhere is not checked here: the live pid holds the lock while the heartbeat is fresh...
    fs.writeFileSync(e.lock, JSON.stringify({ pid: process.ppid, started: new Date().toISOString(), pidStart: '1' }));
    assert.equal(indexer.lockHeld(e.cfg.indexDir), true);
    // ...and no longer once it stopped.
    setMtime(e.lock, Date.now() - indexer.LOCK_STALE_MS - 1000);
    assert.equal(indexer.lockHeld(e.cfg.indexDir), false);
    assert.equal(indexer.acquireLock(e.cfg.indexDir), true);
    indexer.releaseLock(e.cfg.indexDir);
    assert.ok(!fs.existsSync(e.lock));
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
});

// Every long step of a pass moves the clock 4 min: the walk (per folder), the files, git log and cat-file, the df
// copy and the swap. Another process looking at the lock between any two steps must see it held, although the pass
// runs for hours of clock time.
function longPass(t, e, full) {
  const clock = fakeClock(t);
  const views = [];
  const step = () => {
    clock.advance(4 * MIN);
    const lock = fs.statSync(e.lock);
    views.push({ held: indexer.lockHeld(e.cfg.indexDir), age: Date.now() - lock.mtimeMs });
  };
  const slow = (obj, key, when = () => true) => {
    const orig = obj[key];
    obj[key] = function (...a) {
      if (when(...a)) step();
      return orig.apply(this, a);
    };
    return () => { obj[key] = orig; };
  };
  const undo = [
    slow(fs, 'readdirSync', (p) => typeof p === 'string' && p.startsWith(e.notes)),
    slow(store, 'refreshDf'), slow(store, 'swapIn'), slow(git, 'commitTimes'), slow(git, 'catFiles'),
  ];
  try {
    return { r: e.pass({ full, onFile: step }), views };
  } finally {
    for (const u of undo) u();
    clock.restore();
  }
}

test('owner-9: a pass that runs for hours keeps its lock alive with heartbeats from every loop', (t) => {
  const e = setup(t);
  for (let i = 0; i < 16; i++) e.write(`d${i}/n${i}.md`, `# Note ${i}\n\nlongpassword${i}\n`);
  const repo = path.join(e.base, 'repo');
  fs.mkdirSync(repo);
  const gitc = (args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', repo]);
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(repo, `g${i}.md`), `# G${i}\n\ngitlongword${i}\n`);
  gitc(['add', '-A']);
  gitc(['commit', '-q', '-m', 'one']);
  e.reload({ sources: [...e.raw.sources, { name: 'app', kind: 'git', repo, ref: 'main' }] });

  for (const full of [false, true]) {
    if (full) for (let i = 0; i < 16; i++) e.write(`d${i}/n${i}.md`, `# Note ${i}\n\nlongpassword${i} again\n`);
    const { r, views } = longPass(t, e, full);
    assert.deepEqual(r.errors, []);
    assert.equal(r.indexed, full ? 19 : 19);
    if (full) assert.equal(r.swapped, true);
    // 16 folders, 19 files, git log, cat-file, the df copy (and the swap): well over 2 h of clock time.
    assert.ok(views.length * 4 > 150, `${views.length} steps`);
    assert.deepEqual(views.filter((v) => !v.held), [], 'the lock looked free while the pass ran');
    assert.ok(Math.max(...views.map((v) => v.age)) <= 4 * MIN + 1000, 'no step went without a heartbeat');
    assert.ok(!fs.existsSync(e.lock));
  }
});

test('owner-9: a pass whose lock was taken over (it missed its heartbeats) stops and leaves the other lock alone', (t) => {
  const e = setup(t);
  for (let i = 0; i < 4; i++) e.write(`n${i}.md`, `# N${i}\n\ntakeoverword${i}\n`);
  e.pass();
  for (let i = 0; i < 4; i++) e.write(`n${i}.md`, `# N${i}\n\ntakeoverword${i} edited\n`);
  for (const full of [false, true]) {
    const clock = fakeClock(t);
    const other = JSON.stringify({ pid: process.ppid, started: new Date().toISOString(), host: os.hostname() });
    let files = 0;
    const onFile = () => {
      // The computer slept for 15 min; another session's pass found the lock stale and took it.
      if (++files === 1) {
        clock.advance(15 * MIN);
        fs.unlinkSync(e.lock);
        fs.writeFileSync(e.lock, other);
      }
    };
    assert.throws(() => e.pass({ full, onFile }), (err) => err.code === 'XCUE_LOCK_LOST' && /taken over/.test(err.message));
    clock.restore();
    assert.equal(files, 1, 'the pass stopped at the next file');
    assert.equal(fs.readFileSync(e.lock, 'utf8'), other, 'the other pass keeps its lock');
    if (full) assert.ok(fs.existsSync(e.dbFile + '.new'), 'the build file is left to the pass that holds the lock');
    fs.unlinkSync(e.lock);
  }
  assert.equal(e.logLines('index').filter((l) => /taken over/.test(l.message)).length, 2);
  // The next pass removes the unfinished build and indexes as usual.
  const r = e.pass();
  assert.equal(r.errors.length, 0);
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
  assert.equal(e.match('edited').length, 4);
});

test('owner-9: a --full that fails after a takeover, with any error, leaves the new holder\'s xcue.db.new alone', (t) => {
  const e = setup(t);
  for (let i = 0; i < 3; i++) e.write(`n${i}.md`, `# N${i}\n\nresumeword${i}\n`);
  e.reload({ sources: [...e.raw.sources, { name: 'ext', kind: 'dir', root: path.join(e.base, 'ext') }] });
  fs.mkdirSync(path.join(e.base, 'ext'), { recursive: true });
  fs.writeFileSync(path.join(e.base, 'ext', 'x.md'), 'extword\n');
  e.pass();
  const other = () => JSON.stringify({ pid: process.ppid, started: new Date().toISOString(), host: os.hostname() });
  // This pass was suspended in its long SQLite step past the stale limit; another --full took the lock over and
  // built under the same name. Resumed, this pass fails with SQLite's error for a replaced file, not a lost lock.
  const takeover = () => {
    fs.unlinkSync(e.lock);
    fs.writeFileSync(e.lock, other());
  };
  const readonly = () => {
    const err = new Error('attempt to write a readonly database');
    err.code = 'ERR_SQLITE_ERROR';
    return err;
  };
  const realRefresh = stub(t, store, 'refreshDf', () => { takeover(); throw readonly(); });
  assert.throws(() => e.pass({ full: true }), (err) => err.code === 'XCUE_LOCK_LOST');
  assert.ok(fs.existsSync(e.dbFile + '.new'), 'the build under that name is the new holder\'s');
  assert.notEqual(JSON.parse(fs.readFileSync(e.lock, 'utf8')).pid, process.pid, 'the other pass keeps its lock');
  fs.unlinkSync(e.lock);

  // The same error while this pass still holds the lock: its own unfinished build is removed, as before.
  store.refreshDf = () => { throw readonly(); };
  assert.throws(() => e.pass({ full: true }), /readonly database/);
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
  store.refreshDf = realRefresh;

  // A rebuild refused for an incomplete walk (a root holding docs is gone) checks the lock before it removes the
  // build and drains the pending file into the live index.
  fs.renameSync(path.join(e.base, 'ext'), path.join(e.base, 'ext-away'));
  fs.appendFileSync(indexer.pendingPath(e.cfg.indexDir), path.join(e.notes, 'n0.md') + '\n');
  const realError = log.error;
  stub(t, log, 'error', (home, where, msg) => {
    if (where === 'index' && /source "ext"/.test(String(msg))) takeover();
    return realError(home, where, msg);
  });
  assert.throws(() => e.pass({ full: true }), (err) => err.code === 'XCUE_LOCK_LOST');
  assert.ok(fs.existsSync(e.dbFile + '.new'));
  assert.ok(fs.existsSync(indexer.pendingPath(e.cfg.indexDir)), 'the pending file is left to the lock holder');
  fs.unlinkSync(e.lock);
  log.error = realError;
  // The next pass removes the unfinished build and indexes as usual.
  fs.renameSync(path.join(e.base, 'ext-away'), path.join(e.base, 'ext'));
  const r = e.pass();
  assert.deepEqual(r.errors, []);
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
});

test('owner-9: a build keeps its rollback journal in memory, so no other pass can share or delete it', (t) => {
  const e = setup(t);
  fs.mkdirSync(e.cfg.indexDir, { recursive: true });
  const file = e.dbFile + '.new';
  const db = store.openBuild(file);
  try {
    db.exec('BEGIN');
    db.prepare("INSERT INTO meta(key, value) VALUES ('probe', 'x')").run();
    assert.equal(fs.existsSync(file + '-journal'), false, 'no journal file during a write');
    db.exec('ROLLBACK');
    assert.equal(store.getMeta(db, 'probe'), null, 'a rollback still works');
  } finally {
    db.close();
  }
});

// The race itself: pass A, resumed after a takeover, commits a transaction it began before it was suspended, while
// pass B's build under the same name is in the middle of one. POSIX only: on Windows B cannot remove A's open file.
test('owner-9: a resumed pass\'s commit cannot break the build of the pass that took over', {
  skip: process.platform === 'win32',
}, (t) => {
  const e = setup(t);
  fs.mkdirSync(e.cfg.indexDir, { recursive: true });
  const file = e.dbFile + '.new';
  const a = store.openBuild(file);
  a.exec('BEGIN');
  a.prepare("INSERT INTO meta(key, value) VALUES ('a', '1')").run();
  const b = store.openBuild(file);
  try {
    b.exec('BEGIN');
    b.prepare("INSERT INTO meta(key, value) VALUES ('b', '1')").run();
    try { a.exec('COMMIT'); } catch { /* A's file is gone; how A fails does not matter here */ }
    b.exec('COMMIT');
    assert.equal(store.getMeta(b, 'b'), '1');
    assert.equal(b.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    try { a.close(); } catch { /* already failed */ }
    b.close();
  }
});

test('owner-9: doctor shows who holds the lock, since when, and its last heartbeat', (t) => {
  const e = setup(t);
  e.write('a.md', '# A\n\ndoctorlockword\n');
  e.pass();
  const lockLine = (out) => out.split('\n').find((l) => l.includes('index lock:'));
  let d = e.cli(['doctor']);
  assert.match(lockLine(d.out), /^ok {4}index lock: free, no pass running$/);
  const started = new Date(Date.now() - 3 * MIN).toISOString();
  fs.writeFileSync(e.lock, JSON.stringify({ pid: process.pid, started, host: os.hostname() }));
  setMtime(e.lock, Date.now() - 20 * 1000);
  d = e.cli(['doctor']);
  assert.match(lockLine(d.out), new RegExp(`^ok {4}index lock: held by pid ${process.pid} since ${started} \\(3 min ago\\), `
    + 'last heartbeat 2\\d s ago$'));
  setMtime(e.lock, Date.now() - 25 * MIN);
  d = e.cli(['doctor']);
  assert.match(lockLine(d.out), new RegExp(`^warn {2}index lock: stale, no heartbeat for over 10 min: pid ${process.pid} `
    + 'since .*, last heartbeat 25 min ago; the next pass replaces it$'));
  fs.unlinkSync(e.lock);
});

// ---- item 10: the --full swap on Windows ----

function makeOld(dir, values) {
  const cur = path.join(dir, 'xcue.db');
  const w = store.openWrite(cur);
  w.exec('CREATE TABLE IF NOT EXISTS t(v TEXT)');
  const ins = w.prepare('INSERT INTO t VALUES (?)');
  for (const v of values) ins.run(v);
  w.close();
  return cur;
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
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return db.prepare('SELECT v FROM t ORDER BY rowid').all().map((r) => r.v);
  } finally {
    db.close();
  }
}

function swapDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-swap-'));
  t.after(() => rmTree(dir));
  return dir;
}

// fs.renameSync of xcue.db.new fails with `code` while fail(n) is true for the n-th try (1-based).
function failingRename(t, fail, code, onFail) {
  const calls = [];
  const real = stub(t, fs, 'renameSync', function (from, to) {
    if (String(from).endsWith('xcue.db.new')) {
      calls.push(Date.now());
      if (fail(calls.length)) {
        if (onFail) onFail(calls.length);
        throw errno(code);
      }
    }
    return real.call(this, from, to);
  });
  return { calls, real };
}

test('owner-10: a rename that keeps failing (Windows, the file in use) gives up after 10 tries in about 2 s', (t) => {
  const dir = swapDir(t);
  const cur = makeOld(dir, ['X1', 'X2']);
  makeNew(cur, ['Y']);
  const { calls } = failingRename(t, () => true, 'EBUSY');
  const report = {};
  const t0 = Date.now();
  assert.equal(store.swapIn(dir, report), false);
  const ms = Date.now() - t0;
  assert.equal(calls.length, 10, `${calls.length} tries`);
  assert.ok(ms >= 1500 && ms < 3000, `${ms} ms`);
  // The waits grow: a short hold is waited out quickly, a long one does not stall the pass.
  const gaps = calls.slice(1).map((c, i) => c - calls[i]);
  assert.ok(gaps[0] < gaps[gaps.length - 1], gaps.join(' '));
  assert.match(report.why, /EBUSY after 10 tries/);
  assert.ok(fs.existsSync(cur + '.new'));
  assert.deepEqual(readAll(cur), ['X1', 'X2']);
  assert.deepEqual(readAll(cur + '.new'), ['Y']);
});

test('owner-10: a rename that fails a few times (a scanner holding the file) succeeds on a retry', (t) => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const dir = swapDir(t);
    const cur = makeOld(dir, ['X1']);
    makeNew(cur, ['Y']);
    const { calls, real } = failingRename(t, (n) => n <= 3, code);
    assert.equal(store.swapIn(dir), true, code);
    fs.renameSync = real;
    assert.equal(calls.length, 4);
    assert.ok(!fs.existsSync(cur + '.new'));
    assert.deepEqual(readAll(cur), ['Y']);
  }
  // Any other error is not waited out.
  const dir = swapDir(t);
  const cur = makeOld(dir, ['X1']);
  makeNew(cur, ['Y']);
  const { calls } = failingRename(t, () => true, 'ENOSPC');
  const report = {};
  assert.equal(store.swapIn(dir, report), false);
  assert.equal(calls.length, 1);
  assert.match(report.why, /ENOSPC after 1 tries/);
});

// A writer commits to the old file between the tries and dies before its close checkpoints: its frames are only in
// the old -wal. Removing that -wal between tries (as 0.1.0 did) loses the write when the swap then fails; renaming
// over it would hand the frames to the new file.
const CRASH_WRITER = `
const store = require(process.argv[1]);
const db = store.openWrite(process.argv[2]);
db.exec('PRAGMA wal_autocheckpoint=0');
db.prepare('INSERT INTO t VALUES (?)').run('late');
process.kill(process.pid, 'SIGKILL');
`;

test('owner-10: the old WAL is never removed while it holds a write; its frames never reach the new file', (t) => {
  const dir = swapDir(t);
  const cur = makeOld(dir, ['X1']);
  makeNew(cur, ['Y']);
  const crash = () => {
    spawnSync(process.execPath, ['--no-warnings', '-e', CRASH_WRITER, path.join(ROOT, 'scripts', 'lib', 'store.js'), cur]);
    assert.ok(fs.statSync(cur + '-wal').size > 0, 'the crashed writer left its frames in the WAL');
  };
  const { real } = failingRename(t, () => true, 'EPERM', (n) => { if (n === 1) crash(); });
  const report = {};
  assert.equal(store.swapIn(dir, report), false);
  assert.match(report.why, /written to during the swap/);
  fs.renameSync = real;
  assert.ok(fs.statSync(cur + '-wal').size > 0, 'the WAL with the write is still there');
  assert.deepEqual(readAll(cur), ['X1', 'late'], 'the old index keeps the write');
  assert.ok(fs.existsSync(cur + '.new'));

  // The next try checkpoints the write into the old file first; the new file never sees it.
  assert.equal(store.swapIn(dir), true);
  assert.deepEqual(readAll(cur), ['Y']);
  for (const s of ['-wal', '-journal']) {
    assert.ok(!fs.existsSync(cur + s) || fs.statSync(cur + s).size === 0, s);
  }

  // The same writer, but the rename succeeds on the second try: still only the new rows.
  makeNew(cur, ['Z']);
  failingRename(t, (n) => n === 1, 'EPERM', crash);
  assert.equal(store.swapIn(dir), false, 'the swap stops rather than rename over a WAL with data');
  assert.equal(store.swapIn(dir), true);
  assert.deepEqual(readAll(cur), ['Z']);
});

test('owner-10: old sidecars that cannot be removed (Windows, a reader just closed) are empty and harmless', (t) => {
  const dir = swapDir(t);
  const cur = makeOld(dir, ['X1', 'X2']);
  // A read-only connection leaves an empty -wal and a -shm behind when it closes.
  const reader = store.openRead(cur);
  reader.prepare('SELECT count(*) AS n FROM t').get();
  reader.close();
  assert.ok(fs.existsSync(cur + '-shm'));
  makeNew(cur, ['Y']);
  const real = stub(t, fs, 'unlinkSync', function (p) {
    if (/xcue\.db-(wal|shm|journal)$/.test(String(p))) throw errno('EPERM');
    return real.call(this, p);
  });
  assert.equal(store.swapIn(dir), true);
  fs.unlinkSync = real;
  assert.deepEqual(readAll(cur), ['Y']);
  const w = store.openWrite(cur);
  w.prepare('INSERT INTO t VALUES (?)').run('Y2');
  w.close();
  assert.deepEqual(readAll(cur), ['Y', 'Y2']);
});

test('owner-10: a --full whose swap fails keeps xcue.db.new, writes one log line, and the next pass swaps it in', (t) => {
  const e = setup(t);
  const a = e.write('a.md', '# A\n\noldswapword\n');
  e.pass();
  fs.writeFileSync(a, '# A\n\nnewswapword\n');
  const { calls, real } = failingRename(t, () => true, 'EPERM');
  const t0 = Date.now();
  const r = e.pass({ full: true });
  const ms = Date.now() - t0;
  fs.renameSync = real;
  assert.equal(r.swapped, false);
  assert.equal(calls.length, 10);
  assert.ok(ms < 4000, `${ms} ms`);
  assert.ok(fs.existsSync(e.dbFile + '.new'));
  assert.deepEqual(e.match('oldswapword'), [a], 'the old index is whole');
  const lines = e.logLines('index-swap');
  assert.equal(lines.length, 1);
  assert.match(lines[0].message, /could not replace xcue\.db and is kept for the next pass: the rename failed with EPERM after 10 tries/);
  assert.ok(!lines[0].message.includes('newswapword'), 'no doc text in the log');

  const next = e.pass();
  assert.equal(next.swapped, true);
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
  assert.deepEqual(e.match('newswapword'), [a]);
  assert.equal(e.logLines('index-swap').length, 1, 'a swap that works logs nothing');
});

// doctor runs pattern probes and the prompt hook three times; it must not keep xcue.db open meanwhile, since on
// Windows an open reader makes the swap of a --full fail. The hook's child process looks at its parent's open files.
const FD_PROBE = `
if (/hook-prompt\\.js$/.test(process.argv[1] || '')) {
  const fs = require('fs');
  const dir = '/proc/' + process.ppid + '/fd';
  const open = [];
  for (const fd of fs.readdirSync(dir)) {
    try { const l = fs.readlinkSync(dir + '/' + fd); if (/xcue\\.db/.test(l)) open.push(l); } catch {}
  }
  fs.appendFileSync(process.env.XCUE_FD_PROBE_OUT, JSON.stringify(open) + '\\n');
}
`;

test('owner-10: doctor has closed the index before its slow checks', { skip: process.platform !== 'linux' }, (t) => {
  const e = setup(t);
  e.write('a.md', '# A\n\nclosedword\n');
  e.pass();
  const probe = path.join(e.base, 'fd-probe.js');
  const outFile = path.join(e.base, 'fd-probe.out');
  fs.writeFileSync(probe, FD_PROBE);
  const d = e.cli(['doctor'], { NODE_OPTIONS: requireOption(probe), XCUE_FD_PROBE_OUT: outFile });
  assert.match(d.out, /^ok {4}index /m, d.out + d.err);
  const seen = fs.readFileSync(outFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(seen.length, 3, 'the hook ran three times');
  assert.deepEqual(seen, [[], [], []], 'doctor held xcue.db open while the hook ran');
});

// ---- item 11, last nit: two processes rotating the same log ----

// A log just past the limit, ending in a newline as a real one does.
function bigLog() {
  const buf = Buffer.alloc(log.MAX_BYTES + 1, 0x61);
  buf[buf.length - 1] = 0x0a;
  return buf;
}

test('owner-11: a second process rotating at the same moment never puts its fresh file over the rotated one', (t) => {
  const e = setup(t);
  const dir = log.logsDir(e.home);
  fs.mkdirSync(dir, { recursive: true });
  const file = log.errorFile(e.home);
  fs.writeFileSync(file, bigLog());
  // Process B checks the size and rotates while process A is between its own size check and its rename.
  let interleaved = false;
  const real = stub(t, fs, 'renameSync', function (from, to) {
    if (!interleaved && from === file) {
      interleaved = true;
      log.error(e.home, 'b', 'line from B');
    }
    return real.call(this, from, to);
  });
  log.error(e.home, 'a', 'line from A');
  fs.renameSync = real;
  assert.ok(interleaved);
  const rotated = fs.readFileSync(file + '.1');
  assert.ok(rotated.length > log.MAX_BYTES, `the rotated file has ${rotated.length} bytes`);
  const all = log.readErrors(e.home).map((l) => l.message);
  assert.ok(all.includes('line from A') && all.includes('line from B'), all.join(' | '));
  assert.ok(!fs.existsSync(file + '.rotating'));
});

test('owner-11: a process that finds the rotation marker appends; a marker older than 60 s is removed', (t) => {
  const e = setup(t);
  const dir = log.logsDir(e.home);
  fs.mkdirSync(dir, { recursive: true });
  const file = log.errorFile(e.home);
  const marker = file + '.rotating';
  fs.writeFileSync(file, bigLog());
  // Another process is rotating right now.
  fs.writeFileSync(marker, '');
  log.error(e.home, 'x', 'appended while another rotates');
  assert.ok(!fs.existsSync(file + '.1'));
  assert.ok(fs.statSync(file).size > log.MAX_BYTES + 1);
  assert.ok(fs.existsSync(marker), 'the other process\'s marker is left alone');
  // That process died while rotating.
  setMtime(marker, Date.now() - log.ROTATE_STALE_MS - 1000);
  log.error(e.home, 'x', 'rotated after the stale marker');
  assert.ok(fs.statSync(file + '.1').size > log.MAX_BYTES);
  assert.ok(!fs.existsSync(marker));
  assert.match(fs.readFileSync(file, 'utf8'), / x rotated after the stale marker\n$/);
});

// Two child processes past the limit at the same moment, a few times over: every line is kept and the rotated file
// survives. (The deterministic interleaving above is the reproduction; this is the same with real processes.)
test('owner-11: a rotation whose rename fails (Windows, a reader without delete sharing) still logs the line', (t) => {
  const e = setup(t);
  fs.mkdirSync(log.logsDir(e.home), { recursive: true });
  const file = log.errorFile(e.home);
  fs.writeFileSync(file, bigLog());
  const real = stub(t, fs, 'renameSync', function (from, to) {
    if (from === file) throw errno('EBUSY');
    return real.call(this, from, to);
  });
  log.error(e.home, 'x', 'kept although the rotation failed');
  fs.renameSync = real;
  assert.match(fs.readFileSync(file, 'utf8').slice(-200), / x kept although the rotation failed\n$/);
  assert.ok(!fs.existsSync(file + '.rotating'), 'the marker is removed');
  log.error(e.home, 'x', 'rotated now');
  assert.ok(fs.statSync(file + '.1').size > log.MAX_BYTES);
});

test('owner-11: two processes logging past the limit at once keep every line and the rotated file', async (t) => {
  const e = setup(t);
  fs.mkdirSync(log.logsDir(e.home), { recursive: true });
  const file = log.errorFile(e.home);
  const N = 20;
  const writer = `
    const log = require(process.argv[1]);
    const go = Number(process.argv[3]);
    while (Date.now() < go) { /* start together */ }
    for (let i = 0; i < ${N}; i++) log.error(process.argv[2], 'w' + process.pid, 'line ' + i);
  `;
  const run = (go) => new Promise((resolve) => {
    const k = spawn(process.execPath, ['-e', writer, path.join(ROOT, 'scripts', 'lib', 'log.js'), e.home, go],
      { stdio: 'ignore' });
    k.on('exit', resolve);
  });
  for (let round = 0; round < 3; round++) {
    fs.rmSync(file + '.1', { force: true });
    fs.writeFileSync(file, bigLog());
    const go = String(Date.now() + 500);
    const codes = await Promise.all([run(go), run(go)]);
    assert.deepEqual(codes, [0, 0]);
    assert.equal(log.readErrors(e.home).length, 2 * N, `round ${round}`);
    assert.ok(fs.statSync(file + '.1').size > log.MAX_BYTES, `round ${round}: the rotated file survived`);
    assert.ok(!fs.existsSync(file + '.rotating'));
  }
});

// ---- item 2, upgrading: an index built with other secret patterns ----

// A token shape no built-in pattern knows stands in for a key that 0.1.0 indexed before 0.1.1 learned its shape;
// secrets.extra then plays the new pattern. Built at run time, as the other fake keys are.
const NEW_SHAPE = 'qqk' + '_' + 'A1b2C3d4E5f6G7h8';
const NEW_PATTERN = 'qqk' + '_[A-Za-z0-9]{16}';

function vocabHas(file, term) {
  const db = store.openRead(file);
  try {
    return !!db.prepare('SELECT 1 FROM vocab WHERE term = ?').get(term);
  } finally { db.close(); }
}

function metaOf(file, key) {
  const db = store.openRead(file);
  try { return store.getMeta(db, key); } finally { db.close(); }
}

test('owner-2: a changed pass rebuilds an index built with other secret patterns, so a key indexed before its pattern existed leaves it', (t) => {
  const e = setup(t);
  const a = e.write('a.md', `# Match API\n\nThe key is ${NEW_SHAPE} for the match API.\n`);
  const b = e.write('b.md', '# Plan\n\nship the rescanparser on friday\n');
  const first = e.pass();
  assert.equal(first.rebuilt, undefined, 'a new index is not rebuilt');
  assert.equal(metaOf(e.dbFile, 'secrets_sig'), indexer.scanSignature(e.cfg));
  assert.deepEqual(e.match(`"${NEW_SHAPE}"`), [a], 'the fixture: the key is indexed while no pattern knows it');
  assert.ok(vocabHas(e.dbFile, NEW_SHAPE.toLowerCase()));

  e.reload({ secrets: { extra: [NEW_PATTERN] } });
  assert.equal(indexer.scanOutdated(e.cfg, indexer.scanSignature(e.cfg)), true);
  const res = e.pass();
  assert.equal(res.rebuilt, 'secret-patterns');
  assert.equal(res.swapped, true);
  assert.equal(res.secretHits, 1);
  assert.deepEqual(e.match(`"${NEW_SHAPE}"`), [], 'the key\'s chunk is gone');
  assert.equal(vocabHas(e.dbFile, NEW_SHAPE.toLowerCase()), false, 'and its term is in no FTS segment');
  assert.deepEqual(e.match('rescanparser'), [b], 'the other docs are kept');
  assert.equal(metaOf(e.dbFile, 'secrets_sig'), indexer.scanSignature(e.cfg));
  assert.equal(e.pass().rebuilt, undefined, 'the next pass is a plain changed pass');
});

test('owner-2: an index from 0.1.0 (no stored signature) is rebuilt once; an empty index is not', (t) => {
  const e = setup(t);
  assert.equal(e.pass().rebuilt, undefined, 'no docs yet');
  assert.equal(metaOf(e.dbFile, 'secrets_sig'), indexer.scanSignature(e.cfg), 'an empty index takes the signature');
  const a = e.write('a.md', '# A\n\noldindexword\n');
  e.pass();
  const db = store.openWrite(e.dbFile);
  db.prepare("DELETE FROM meta WHERE key = 'secrets_sig'").run();
  db.close();
  assert.equal(indexer.scanOutdated(e.cfg, indexer.scanSignature(e.cfg)), true);
  const res = e.pass();
  assert.equal(res.rebuilt, 'secret-patterns');
  assert.equal(res.swapped, true);
  assert.deepEqual(e.match('oldindexword'), [a]);
  assert.equal(e.pass().rebuilt, undefined);
});

test('owner-2: a --limit-files pass on an outdated index stays a changed pass and keeps the old signature', (t) => {
  const e = setup(t);
  e.write('a.md', `# A\n\n${NEW_SHAPE}\n`);
  e.pass();
  const old = metaOf(e.dbFile, 'secrets_sig');
  e.reload({ secrets: { extra: [NEW_PATTERN] } });
  const res = e.pass({ limitFiles: 1 });
  assert.equal(res.rebuilt, undefined);
  assert.equal(metaOf(e.dbFile, 'secrets_sig'), old, 'so the next full-scope pass still rebuilds');
  assert.equal(e.pass().rebuilt, 'secret-patterns');
});

test('owner-2: when a source is offline the rebuild is refused, present docs are rescanned in place, the offline source once it is back', (t) => {
  const e = setup(t);
  const other = path.join(e.base, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'o.md'), '# O\n\nofflineword\n');
  fs.writeFileSync(path.join(other, 'k.md'), `# K\n\n${NEW_SHAPE}\n`);
  e.reload({ sources: [...e.raw.sources, { name: 'other', kind: 'dir', root: other, recursive: true }] });
  e.write('a.md', `# A\n\n${NEW_SHAPE}\n`);
  e.pass();
  const old = metaOf(e.dbFile, 'secrets_sig');
  assert.equal(e.match(`"${NEW_SHAPE}"`).length, 2, 'both docs hold the new shape before the pattern exists');
  e.reload({ secrets: { extra: [NEW_PATTERN] } });
  fs.renameSync(other, other + '-away');
  const c = e.write('c.md', '# C\n\nwrittenwhileoffline\n');
  const res = e.pass();
  assert.equal(res.rebuilt, 'secret-patterns');
  assert.equal(res.refused, 'incomplete-walk');
  assert.equal(res.rescanned, true);
  assert.equal(res.swapped, false);
  assert.ok(res.errors.some((m) => /source "other"/.test(m)), res.errors.join('\n'));
  assert.deepEqual(e.match('writtenwhileoffline'), [c], 'the changed pass ran');
  assert.equal(e.match('offlineword').length, 1, 'the offline source\'s docs are kept');
  // a.md did not change, yet its chunk with the new shape is gone: the present source was rescanned in place.
  assert.deepEqual(e.match(`"${NEW_SHAPE}"`).map((p) => path.basename(p)), ['k.md']);
  assert.notEqual(metaOf(e.dbFile, 'secrets_sig'), old);
  assert.equal(metaOf(e.dbFile, 'secrets_rescan'), '["other"]');
  assert.match(e.cli(['doctor']).out, /^warn {2}secret patterns: the docs of other were scanned with older patterns/m);
  // Still offline: no rebuild is tried again, the list stays.
  const still = e.pass();
  assert.equal(still.rebuilt, undefined);
  assert.equal(metaOf(e.dbFile, 'secrets_rescan'), '["other"]');
  fs.renameSync(other + '-away', other);
  const next = e.pass();
  assert.equal(next.rebuilt, undefined, 'no rebuild: only the listed source is read again');
  assert.deepEqual(e.match(`"${NEW_SHAPE}"`), []);
  assert.equal(e.match('offlineword').length, 1);
  assert.equal(metaOf(e.dbFile, 'secrets_rescan'), '[]');
  assert.doesNotMatch(e.cli(['doctor']).out, /scanned with older patterns/);
});

test('owner-2: doctor warns while the index was built with other secret patterns', (t) => {
  const e = setup(t);
  e.write('a.md', '# A\n\ndoctorsigword\n');
  e.pass();
  assert.doesNotMatch(e.cli(['doctor']).out, /built with other patterns/);
  e.reload({ secrets: { extra: [NEW_PATTERN] } });
  assert.match(e.cli(['doctor']).out, /^warn {2}secret patterns: the index was built with other patterns/m);
  e.pass();
  assert.doesNotMatch(e.cli(['doctor']).out, /built with other patterns/);
});
