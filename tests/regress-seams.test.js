'use strict';
// Regressions found at integration: the handoffs between areas (seen-set keys in eval, bound wording, doctor's git
// check, git spawn options, UTF-16LE docs, log appends after a rule change, a refused --full, private-key blocks in
// verify, empty-matching secret patterns, --path separators) and the end-to-end seams (a pass storing text older than
// a post-edit commit, a query refresh waiting on a pass's lock, the A/B off arm's characters, Windows letter case).
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const query = require('../scripts/lib/query');
const walk = require('../scripts/lib/walk');
const xeval = require('../scripts/lib/eval');
const { native, rx, rmTree } = require('./portable');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'xcue.js');

delete process.env.XCUE_DRY;

// A temp folder with XCUE_HOME, a notes source and a fake user home; the config is loaded in this process too.
function setup(t, raw = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-seams-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  const user = path.join(base, 'user');
  for (const d of [home, notes, user]) fs.mkdirSync(d);
  const prevHome = process.env.XCUE_HOME;
  process.env.XCUE_HOME = home;
  const env = { base, home, notes, user };
  env.raw = {
    indexDir: path.join(home, 'index'), scopes: [base],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }], ...raw,
  };
  env.reload = (patch = {}) => {
    env.raw = { ...env.raw, ...patch };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(env.raw, null, 2));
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
  env.match = (q) => env.all(`SELECT DISTINCT d.path FROM chunk c JOIN doc d ON d.id = c.doc
    WHERE c.id IN (SELECT rowid FROM fts WHERE fts MATCH ?) ORDER BY d.path`, q).map((r) => r.path);
  env.logText = () => {
    try { return fs.readFileSync(path.join(home, 'logs', 'xcue.log'), 'utf8'); } catch { return ''; }
  };
  env.run = (args) => {
    // XCUE_DOCTOR_CLAUDE=off: a doctor run here starts no claude process (owner finding 7).
    const childEnv = {
      ...process.env, XCUE_HOME: home, HOME: user, USERPROFILE: user, TZ: 'UTC', XCUE_DOCTOR_CLAUDE: 'off',
    };
    for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'CLAUDE_CONFIG_DIR']) delete childEnv[k];
    const r = childProcess.spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
      cwd: base, env: childEnv, encoding: 'utf8', timeout: 60000,
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  t.after(() => {
    if (prevHome === undefined) delete process.env.XCUE_HOME;
    else process.env.XCUE_HOME = prevHome;
    rmTree(base);
  });
  return env;
}

// Runs fn with process.platform reading 'win32'; path stays POSIX, so only the platform checks change.
function asWin32(fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...desc, value: 'win32' });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', desc); }
}

// ---- handoffs ----

test('prompt-3: eval.speak keys its seen-set without the cwd, as the prompt hook does', () => {
  const cfg = config.normalize({}, os.tmpdir());
  const hit = { kind: 'file', path: '/w/proj/notes/PLAN.md', start: 1, end: 3, exactId: false };
  const state = { pointers: new Set(), chars: 0 };
  const a = xeval.speak(cfg, { silent: null, hits: [hit] }, state, '/w/proj');
  assert.deepEqual(a.items, ['notes/PLAN.md:1-3']);
  assert.deepEqual(a.keys, ['/w/proj/notes/PLAN.md:1-3']);
  for (const k of a.keys) state.pointers.add(k);
  // After a cd the same location reads differently but is still the pointer given.
  assert.deepEqual(xeval.speak(cfg, { silent: null, hits: [hit] }, state, '/w/proj/notes'), { silent: 'seen' });
});

test('walk-5: a folder the walk cannot read is logged as such, not as a limit', (t) => {
  const e = setup(t);
  const share = e.file('share');
  e.write('share/s.md', 'shareword\n');
  e.write('a.md', 'aword\n');
  const { readdirSync } = fs;
  fs.readdirSync = function (p, ...rest) {
    if (p === share) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return readdirSync.call(this, p, ...rest);
  };
  try {
    const r = e.pass();
    assert.deepEqual(r.bounds, [{ source: 'notes', kind: 'unreadable', at: 'share', code: 'EIO' }]);
  } finally {
    fs.readdirSync = readdirSync;
  }
  assert.match(e.logText(), / index-bound source "notes" could not read share \(EIO\)/);
  assert.doesNotMatch(e.logText(), /unreadable limit/);
  assert.equal(walk.boundText({ source: 's', kind: 'files', at: 'x/y.md' }), 'source "s" stopped at the files limit (x/y.md)');
});

test('walk-12: find reads a git doc from Node\'s folder, with no lazy fetch and no prompt', () => {
  const cfg = config.normalize({}, os.tmpdir());
  const real = childProcess.execFileSync;
  let seen = null;
  childProcess.execFileSync = (cmd, args, opts) => {
    seen = { cmd, args, opts };
    return Buffer.from('# A\n\nthe kestrel note\n');
  };
  let res;
  try {
    res = query.snippet({ kind: 'git', repo: '/r', ref: 'main', relpath: 'docs/a.md', start: 1, end: 3 }, ['kestrel'], cfg);
  } finally {
    childProcess.execFileSync = real;
  }
  assert.equal(seen.cmd, 'git');
  assert.deepEqual(seen.args, ['-C', '/r', 'cat-file', 'blob', 'main:docs/a.md']);
  assert.equal(seen.opts.cwd, path.dirname(process.execPath));
  assert.equal(seen.opts.env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(seen.opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(seen.opts.env.GCM_INTERACTIVE, 'never');
  assert.match(res.snippet, /the kestrel note/);
});

test('chunk-6: a UTF-16LE doc is indexed, found, shown and verified with the lines Read shows', (t) => {
  const e = setup(t);
  const utf16 = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
  fs.writeFileSync(e.file('RUNTIME.md'), utf16('# Runtime facts\r\n\r\nThe staging cluster uses kubeadm 1.31.\r\n'));
  fs.writeFileSync(e.file('GH.md'), utf16(`# GitHub\r\n\r\nghp_${'a1B2'.repeat(9)}\r\n`));
  const idx = e.run(['index']);
  assert.equal(idx.code, 0, idx.err);
  assert.match(idx.out, /1 secret hits/);
  const f = e.run(['find', 'kubeadm', '--json']);
  assert.equal(f.code, 0, f.err);
  const hits = JSON.parse(f.out).hits;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, e.file('RUNTIME.md'));
  assert.deepEqual([hits[0].start, hits[0].end], [1, 3]);
  assert.equal(hits[0].heading, 'Runtime facts');
  assert.match(hits[0].snippet, /kubeadm 1\.31/);
  const v = e.run(['verify']);
  assert.equal(v.code, 0, v.out + v.err);
  assert.match(v.out, /0 findings$/m);
});

test('chunk-7: a doc chunked as Markdown is not appended to when a log rule starts to match it', (t) => {
  const e = setup(t);
  let text = '# Journal\n\n';
  for (let i = 1; i <= 20; i++) text += `${i} Nov 2026: entry ${i} about the walrus build ${'word '.repeat(20)}\n`;
  const j = e.write('JOURNAL.md', text);
  e.pass();
  e.reload({ records: [{ type: 'log', match: 'JOURNAL.md' }] });
  fs.appendFileSync(j, '21 Nov 2026: the new entry\n');
  const r = e.pass();
  assert.equal(r.appended, 0);
  assert.equal(r.indexed, 1);
  const rows = e.all('SELECT line_start AS s, line_end AS e FROM chunk ORDER BY line_start, line_end');
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].s > rows[i - 1].e, JSON.stringify(rows));
  // Once chunked as a log, a further entry is an append again.
  fs.appendFileSync(j, '22 Nov 2026: one more\n');
  assert.equal(e.pass().appended, 1);
});

test('index-1: a refused --full says the old index is kept and leaves no xcue.db.new', (t) => {
  const e = setup(t);
  const ext = path.join(e.base, 'ext');
  fs.mkdirSync(ext);
  fs.writeFileSync(path.join(ext, 'X.md'), '# X\n\nextword\n');
  e.write('A.md', '# A\n\naword\n');
  e.reload({ sources: [...e.raw.sources, { name: 'ext', kind: 'dir', root: ext }] });
  assert.equal(e.run(['index']).code, 0);
  fs.renameSync(ext, ext + '-away');
  const r = e.run(['index', '--full']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /old index kept/);
  assert.doesNotMatch(r.out, /xcue\.db\.new/);
  assert.match(r.err, /source "ext": its root is missing/);
  assert.equal(fs.existsSync(path.join(e.cfg.indexDir, 'xcue.db.new')), false);
  assert.deepEqual(e.match('"extword"'), [path.join(ext, 'X.md')]);
});

test('index-2: verify reports a stored range inside the body of a private-key block', (t) => {
  const e = setup(t);
  const prose = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of plain prose about the heron rollout, nothing secret.`);
  const f = e.write('KEYS.md', prose.join('\n') + '\n');
  assert.equal(e.run(['index']).code, 0);
  const ranges = e.all('SELECT line_start AS s, line_end AS e FROM chunk ORDER BY line_start');
  const inner = ranges.find((c) => c.s > 1 && c.e < 60);
  assert.ok(inner, JSON.stringify(ranges));
  // The file now holds a key block from line 1 to line 60; the inner range sees only base64 lines.
  const body = Array.from({ length: 58 }, () => 'Abcd1234'.repeat(8));
  fs.writeFileSync(f, ['-----BEGIN RSA PRIVATE KEY-----', ...body, '-----END RSA PRIVATE KEY-----'].join('\n') + '\n');
  const v = e.run(['verify']);
  assert.equal(v.code, 1, v.out + v.err);
  // A file pointer has this platform's separators (notes\KEYS.md on Windows).
  const keys = rx(native('notes/KEYS.md'));
  assert.match(v.out, new RegExp(`^secret  ${keys}:${inner.s}-${inner.e}  line ${inner.s}  pattern private-key$`, 'm'));
});

test('index-4, walk-1, compact-2: doctor fails an empty-matching pattern and names a subfolder git source', (t) => {
  const e = setup(t);
  e.write('A.md', '# A\n\naword\n');
  const repo = path.join(e.base, 'repo');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'R.md'), '# R\n');
  const git = (...args) => childProcess.execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  e.reload({
    secrets: { extra: ['x*'] },
    sources: [...e.raw.sources, { name: 'sub', kind: 'git', repo: path.join(repo, 'docs') }],
  });
  assert.equal(e.run(['index']).code, 1);
  const r = e.run(['doctor']);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /FAIL.*secrets\.extra\[0\] "x\*": matches the empty string/);
  assert.match(r.out, /warn.*source "sub" \(git\): git source .*docs is a subfolder \(docs\/\) of its repository/);
  assert.match(r.out, /minus a 100-character marker/);
});

test('cli-4: --path matches with either separator, as Windows doc paths hold backslashes', (t) => {
  const e = setup(t);
  e.write('sub/PLAN-RELEASE.md', '# Plan\n\nthe osprey release\n');
  e.pass();
  const w = store.openWrite(e.dbFile);
  try {
    w.prepare('UPDATE doc SET path = ?').run('C:\\Users\\me\\notes\\sub\\PLAN-RELEASE.md');
  } finally {
    w.close();
  }
  const db = store.openRead(e.dbFile);
  try {
    for (const part of ['sub/plan', 'notes/sub', 'sub\\plan', 'SUB/Plan']) {
      const res = query.search(db, e.cfg, 'osprey', { mode: 'find', pathPart: part });
      assert.equal(res.hits.length, 1, part);
    }
    assert.equal(query.search(db, e.cfg, 'osprey', { mode: 'find', pathPart: 'other/plan' }).hits.length, 0);
  } finally {
    db.close();
  }
});

// ---- seams ----

test('seams-1: a pass that read a file before a newer post-edit commit does not store the older text', (t) => {
  const e = setup(t);
  const f = e.write('PLAN.md', '# Plan\n\nold words here\n');
  e.pass();
  fs.appendFileSync(f, 'a first change, so the pass reads the file\n');
  const real = fs.readFileSync;
  let fired = false;
  fs.readFileSync = function (p, ...rest) {
    const out = real.call(this, p, ...rest);
    if (!fired && p === f) {
      // Claude edits the file between the pass's read and its write lock; the post-edit hook reindexes it.
      fired = true;
      fs.appendFileSync(f, 'the pelicanmarker line\n');
      assert.equal(indexer.reindexOrPend(e.cfg, f), 'indexed');
    }
    return out;
  };
  try {
    e.pass();
  } finally {
    fs.readFileSync = real;
  }
  assert.ok(fired);
  assert.deepEqual(e.match('"pelicanmarker"'), [f]);
  const [row] = e.all('SELECT size, mtime_ms FROM doc WHERE path = ?', f);
  const st = fs.statSync(f);
  assert.deepEqual([row.size, row.mtime_ms], [st.size, Math.round(st.mtimeMs)]);
  assert.equal(e.pass().unchanged, 1);
});

test('seams-2: a query refresh does not wait long on a held write lock, and queues the stale path', (t) => {
  const e = setup(t);
  const f = e.write('HERON.md', '# Heron\n\nheronword lives here\n');
  e.pass();
  fs.appendFileSync(f, 'more heronword text\n');
  const holder = store.openWrite(e.dbFile);
  holder.exec('BEGIN IMMEDIATE');
  let ms;
  let res;
  try {
    const t0 = Date.now();
    res = query.run(e.cfg, 'heronword', { mode: 'hook', k: 3 });
    ms = Date.now() - t0;
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
  assert.ok(ms < 400, `${ms} ms`);
  // 0.1.4: the stale hit is queued and not shown (owner finding 3 on 0.1.3).
  assert.equal(res.hits.length, 0);
  const pending = fs.readFileSync(indexer.pendingPath(e.cfg.indexDir), 'utf8');
  assert.deepEqual(pending.split('\n').filter(Boolean), [f]);
  assert.equal(e.logText(), '');
  // The next pass drains it.
  assert.equal(e.pass().pending, 1);
  assert.deepEqual(e.match('"more"'), [f]);
});

test('seams-3: stats counts only printed pointers as spoken; the off arm shows what it would have given', (t) => {
  const e = setup(t);
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const doc = e.file('A.md');
  const recs = [
    { time: iso(now - 5000), session: 's-on', epoch: 0, kind: 'prompt', silent: null, pointers: [{ path: doc, doc, lines: '1-3', rank: 1 }], chars: 50, ms: 20, arm: 'on', event: 'prompt' },
    { time: iso(now - 4000), session: 's-off', epoch: 0, kind: 'prompt', silent: null, pointers: [{ path: doc, doc, lines: '1-3', rank: 1 }], chars: 0, wouldChars: 60, ms: 20, arm: 'off', event: 'prompt' },
    { time: iso(now - 3000), session: 's-off', epoch: 1, kind: 'compact', silent: null, pointers: [{ path: doc, doc, rank: 1, type: 'changed' }], chars: 0, wouldChars: 45, ms: 20, arm: 'off', event: 'compact' },
  ];
  fs.mkdirSync(path.join(e.home, 'logs'));
  fs.writeFileSync(path.join(e.home, 'logs', 'pointers.jsonl'), recs.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const r = e.run(['stats']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^ {2}prompt +2 calls, spoke 1 \(50%\)$/m);
  assert.match(r.out, /^ {2}compact +1 calls, spoke 0 \(0%\)$/m);
  assert.match(r.out, /^ {2}ab-off +2$/m);
  assert.match(r.out, /^characters per epoch: 3 epochs, p50 0, max 50$/m);
  assert.match(r.out, /^pointers: 1 given,/m);
  assert.match(r.out, /^ {2}off +2 calls, spoke 0, 0 chars, 2 pointers, .*; would have spoken 2 times, 105 chars$/m);
  assert.match(r.out, /^ {2}on +1 calls, spoke 1, 50 chars, 1 pointers, [^;]*$/m);
});

test('seams-4: on Windows a path in another letter case reaches the walk\'s doc row (edit, then delete)', (t) => {
  const e = setup(t);
  const real = e.write('PLAN-X.md', '# Plan\n\nThe heron rollout waits on review.\n');
  const gone = e.write('GONE.md', '# Gone\n\nthe egret page\n');
  e.pass();
  const variant = path.join(e.notes, 'plan-x.md');
  fs.writeFileSync(real, '# Plan\n\nThe heron rollout is done.\n\nThe egret migration starts Monday.\n');
  // A case-insensitive file system: the variant spelling opens the same file, and realpath gives the on-disk names.
  const { lstatSync, realpathSync } = fs;
  const nativeReal = realpathSync.native;
  const map = (p) => (typeof p === 'string' && p === variant ? real : p);
  fs.lstatSync = function (p, ...rest) { return lstatSync.call(this, map(p), ...rest); };
  realpathSync.native = (p, ...rest) => nativeReal(map(p), ...rest);
  let edited;
  let removed;
  try {
    edited = asWin32(() => indexer.reindexOrPend(e.cfg, variant));
    fs.rmSync(gone);
    removed = asWin32(() => indexer.reindexOrPend(e.cfg, path.join(e.notes, 'gone.md')));
  } finally {
    fs.lstatSync = lstatSync;
    realpathSync.native = nativeReal;
  }
  assert.equal(edited, 'indexed');
  assert.deepEqual(e.all('SELECT path FROM doc ORDER BY id').map((r) => r.path), [real]);
  assert.equal(removed, 'removed');
  assert.deepEqual(e.match('"egret"'), [real]);
});

test('skill cut: a leading BOM is not part of the kept copy when no front matter follows', (t) => {
  const { skillCuts } = require('../scripts/hook-session-start.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-seams-skill-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'ops', 'SKILL.md');
  fs.mkdirSync(path.dirname(file));
  const cfg = config.normalize({}, dir);
  const header = `Base directory for this skill: ${path.dirname(file)}\n\n`;
  // Copy length = header + file without its BOM; it is cut when Math.round(length / 4) > 5000, from 20,002 on.
  const sized = (n) => '\ufeff' + ('y'.repeat(99) + '\n').repeat(Math.floor(n / 100)) + 'z'.repeat(n % 100);
  const cuts = (n) => {
    fs.writeFileSync(file, sized(n - header.length));
    return skillCuts(cfg, { skills: { ops: { path: file, ms: 1 } } }, new Set());
  };
  assert.deepEqual(cuts(20001), []);
  assert.equal(cuts(20002).length, 1);
});
