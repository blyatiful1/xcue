'use strict';
// Regressions of the index area: the --full keep rules, walk bounds (D3), multi-chunk secrets, secret hit lines, the
// client_secret separator run and pass errors in xcue.log.
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree, limit } = require('./portable');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const secrets = require('../scripts/lib/secrets');
const { splitLines } = require('../scripts/lib/chunk');

delete process.env.XCUE_DRY;

function setup(t, raw = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-ri-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  fs.mkdirSync(home);
  fs.mkdirSync(notes);
  process.env.XCUE_HOME = home;
  const env = { base, home, notes };
  const sources = [{ name: 'notes', kind: 'dir', root: notes, recursive: true }];
  env.raw = { indexDir: path.join(home, 'index'), sources, ...raw };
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
  env.paths = () => env.all('SELECT path FROM doc ORDER BY path').map((r) => r.path);
  env.match = (q) => {
    const db = store.openRead(env.dbFile);
    try {
      return db.prepare(`SELECT DISTINCT d.path FROM chunk c JOIN doc d ON d.id = c.doc
        WHERE c.id IN (SELECT rowid FROM fts WHERE fts MATCH ?) ORDER BY d.path`).all(q).map((r) => r.path);
    } finally { db.close(); }
  };
  env.logLines = () => {
    try {
      return fs.readFileSync(path.join(home, 'logs', 'xcue.log'), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  t.after(() => rmTree(base));
  return env;
}

// The invariant xcue verify checks: no stored line range holds a secret pattern or lies in a private-key block.
function leaks(e) {
  const out = [];
  const docs = e.all('SELECT id, path FROM doc');
  for (const d of docs) {
    const lines = splitLines(fs.readFileSync(d.path, 'utf8'));
    const spans = secrets.keySpans(lines);
    for (const c of e.all('SELECT line_start, line_end FROM chunk WHERE doc = ?', d.id)) {
      const seg = lines.slice(c.line_start - 1, c.line_end).join('\n');
      for (const h of secrets.scanAll(seg)) out.push(`${d.path}:${c.line_start}-${c.line_end} ${h.pattern}`);
      for (const [s, end] of spans) {
        if (c.line_start <= end && c.line_end >= s) out.push(`${d.path}:${c.line_start}-${c.line_end} key ${s}-${end}`);
      }
    }
  }
  return out;
}

// A paragraph of about n characters, so the chunker gives it a chunk of its own.
const para = (word, n = 1400) => `${word} ` + 'lorem '.repeat(Math.floor(n / 6));

const BEGIN = (kind) => '-----' + 'BEGIN ' + kind + 'PRIVATE' + ' KEY-----';
const END = (kind) => '-----' + 'END ' + kind + 'PRIVATE' + ' KEY-----';

// ---- index-1: --full with --limit-files, or with a walk that could not see every doc ----

test('index-1: --full refuses --limit-files and leaves the index whole', (t) => {
  const e = setup(t);
  for (let i = 0; i < 5; i++) e.write(`f${i}.md`, `# F${i}\n\nword${i} text\n`);
  assert.equal(e.pass().indexed, 5);
  assert.throws(() => e.pass({ full: true, limitFiles: 1 }), /--full.*--limit-files/);
  assert.equal(e.paths().length, 5);
  assert.deepEqual(e.match('word3'), [e.file('f3.md')]);
  assert.ok(!fs.existsSync(e.dbFile + '.new'));
  // The lock was never taken, so the next pass runs.
  assert.equal(e.pass().unchanged, 5);
});

test('index-1: --full keeps the old index while a dir root holding docs is missing', (t) => {
  const e = setup(t);
  const ext = path.join(e.base, 'ext');
  fs.mkdirSync(ext);
  fs.writeFileSync(path.join(ext, 'x.md'), 'extword\n');
  e.reload({ sources: [...e.raw.sources, { name: 'ext', kind: 'dir', root: ext }] });
  e.write('a.md', 'aword\n');
  e.pass();
  assert.equal(e.match('extword').length, 1);

  fs.renameSync(ext, ext + '-away');
  // An edit made during the walk went to the pending file; it reaches the old index although nothing was built.
  e.write('b.md', 'bword\n');
  fs.appendFileSync(indexer.pendingPath(e.cfg.indexDir), e.file('b.md') + '\n');
  const r = e.pass({ full: true });
  assert.equal(r.swapped, false);
  assert.equal(r.refused, 'incomplete-walk');
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /source "ext"/);
  assert.ok(!fs.existsSync(e.dbFile + '.new'), 'no .new is left to be swapped in by the next pass');
  assert.equal(e.match('extword').length, 1, 'the old index is kept');
  assert.equal(r.pending, 1);
  assert.deepEqual(e.match('bword'), [e.file('b.md')]);
  assert.ok(e.logLines().some((l) => / index .*source "ext"/.test(l)));
  // A changed pass still runs and keeps the docs of the missing root.
  const c = e.pass();
  assert.equal(c.deleted, 0);
  assert.deepEqual(e.match('bword'), [e.file('b.md')]);

  // With the root back, --full rebuilds and swaps.
  fs.renameSync(ext + '-away', ext);
  const f = e.pass({ full: true });
  assert.equal(f.swapped, true);
  assert.equal(f.errors.length, 0);
  assert.equal(e.match('extword').length, 1);
});

test('index-1: --full keeps the old index while a git source holding docs cannot be listed', (t) => {
  const e = setup(t);
  const repo = path.join(e.base, 'repo');
  fs.mkdirSync(repo);
  const git = (args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'A.md'), 'gitword alpha\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'one']);
  e.reload({ sources: [...e.raw.sources, { name: 'app', kind: 'git', repo, ref: 'main' }] });
  e.write('a.md', 'aword\n');
  e.pass();
  assert.equal(e.match('gitword').length, 1);
  fs.renameSync(repo, repo + '-away');
  const r = e.pass({ full: true });
  assert.equal(r.refused, 'incomplete-walk');
  assert.ok(r.errors.some((m) => /source "app"/.test(m)));
  assert.equal(e.match('gitword').length, 1);
  fs.renameSync(repo + '-away', repo);
  assert.equal(e.pass({ full: true }).swapped, true);
  assert.equal(e.match('gitword').length, 1);
});

test('index-1: --full swaps when the missing root holds no doc of the index', (t) => {
  const e = setup(t);
  e.reload({ sources: [...e.raw.sources, { name: 'gone', kind: 'dir', root: path.join(e.base, 'never') }] });
  e.write('a.md', 'aword\n');
  e.pass();
  const r = e.pass({ full: true });
  assert.equal(r.swapped, true);
  assert.equal(r.errors.length, 0);
  assert.deepEqual(e.match('aword'), [e.file('a.md')]);
});

test('index-1 and D3: --full reads again the docs a walk bound hid, so the rebuild keeps them', (t) => {
  const e = setup(t);
  for (const n of ['a', 'b', 'c', 'd']) e.write(`${n}.md`, `${n}word\n`);
  e.pass();
  e.reload({ limits: { maxFilesPerSource: 2, maxDepth: 32 } });
  const r = e.pass({ full: true });
  assert.equal(r.swapped, true);
  assert.equal(r.errors.length, 0);
  assert.equal(r.bounds.length, 1);
  assert.deepEqual(e.paths(), ['a', 'b', 'c', 'd'].map((n) => e.file(`${n}.md`)));
  assert.deepEqual(e.match('dword'), [e.file('d.md')]);
});

// ---- D3: a walk bound keeps the source's unseen docs ----

test('D3: a pass whose walk hit a bound keeps the unseen docs the walk would still take', (t) => {
  const e = setup(t);
  for (const n of ['a', 'b', 'c', 'd', 'e']) e.write(`${n}.md`, `${n}word\n`);
  e.pass();
  assert.equal(e.paths().length, 5);

  e.reload({ limits: { maxFilesPerSource: 2, maxDepth: 32 } });
  let r = e.pass();
  assert.equal(r.bounds.length, 1);
  assert.equal(r.deleted, 0);
  assert.equal(e.paths().length, 5);
  assert.deepEqual(e.match('eword'), [e.file('e.md')]);

  // A doc gone from disk, or now denied, is not kept: only the walk's incompleteness is.
  fs.unlinkSync(e.file('e.md'));
  e.reload({ deny: { fileNames: ['d.md'] } });
  r = e.pass();
  assert.equal(r.deleted, 2);
  assert.deepEqual(e.paths(), ['a', 'b', 'c'].map((n) => e.file(`${n}.md`)));
});

test('D3: a pass whose walk hit the depth bound keeps the deeper docs; --full reads them again', (t) => {
  const e = setup(t);
  e.write('top.md', 'topword\n');
  const deep = e.write('a/b/c/deep.md', 'okapi\n');
  e.pass();
  assert.deepEqual(e.match('okapi'), [deep]);

  e.reload({ limits: { maxFilesPerSource: 200000, maxDepth: 1 } });
  let r = e.pass();
  assert.deepEqual(r.bounds.map((b) => b.kind), ['depth']);
  assert.equal(r.deleted, 0);
  assert.deepEqual(e.match('okapi'), [deep]);

  r = e.pass({ full: true });
  assert.equal(r.swapped, true);
  assert.equal(r.errors.length, 0);
  assert.deepEqual(e.paths(), [deep, e.file('top.md')].sort());
  assert.deepEqual(e.match('okapi'), [deep]);

  // A single-file refresh (a query-time refresh, the pending drain) reads a kept doc again instead of removing it.
  e.write('a/b/c/deep.md', 'gnu\n');
  const db = store.openWrite(e.dbFile);
  try {
    assert.equal(indexer.indexPath(db, e.cfg, deep), 'indexed');
  } finally {
    db.close();
  }
  assert.deepEqual(e.match('gnu'), [deep]);
  assert.deepEqual(e.match('okapi'), []);

  // Gone or now denied, a doc beyond the depth bound is not kept: only the walk's incompleteness is.
  e.write('a/b/c/other.md', 'otherword\n');
  e.reload({ limits: { maxFilesPerSource: 200000, maxDepth: 32 } });
  e.pass();
  e.reload({ limits: { maxFilesPerSource: 200000, maxDepth: 1 }, deny: { fileNames: ['other.md'] } });
  fs.unlinkSync(deep);
  r = e.pass();
  assert.equal(r.deleted, 2);
  assert.deepEqual(e.paths(), [e.file('top.md')]);
});

test('D3: a folder the walk cannot read keeps its docs; --full then keeps the old index', (t) => {
  const e = setup(t);
  const share = e.file('share');
  const doc = e.write('share/s.md', 'shareword\n');
  e.write('a.md', 'aword\n');
  e.pass();
  const { readdirSync, lstatSync } = fs;
  const eio = (p) => Object.assign(new Error(`EIO: i/o error, ${p}`), { code: 'EIO' });
  fs.readdirSync = function (p, ...rest) { if (p === share) throw eio(p); return readdirSync.call(this, p, ...rest); };
  fs.lstatSync = function (p, ...rest) { if (p === doc) throw eio(p); return lstatSync.call(this, p, ...rest); };
  try {
    const r = e.pass();
    assert.deepEqual(r.bounds.map((b) => b.kind), ['unreadable']);
    assert.equal(r.deleted, 0);
    assert.deepEqual(e.match('shareword'), [doc]);
    const f = e.pass({ full: true });
    assert.equal(f.refused, 'incomplete-walk');
    assert.deepEqual(e.match('shareword'), [doc]);
  } finally {
    fs.readdirSync = readdirSync;
    fs.lstatSync = lstatSync;
  }
});

test('keep rules never keep a doc the deny list now denies (missing root)', (t) => {
  const e = setup(t);
  const ext = path.join(e.base, 'ext');
  fs.mkdirSync(ext);
  fs.writeFileSync(path.join(ext, 'x.md'), 'extword\n');
  fs.writeFileSync(path.join(ext, 'private.md'), 'privword\n');
  e.reload({ sources: [...e.raw.sources, { name: 'ext', kind: 'dir', root: ext }] });
  e.pass();
  fs.renameSync(ext, ext + '-away');
  e.reload({ deny: { fileNames: ['private.md'] } });
  const r = e.pass();
  assert.equal(r.deleted, 1);
  assert.equal(e.match('privword').length, 0);
  assert.equal(e.match('extword').length, 1);
});

// ---- index-2: a secret longer than one chunk ----

test('index-2: no chunk of a private-key block is stored, whatever its length', (t) => {
  const e = setup(t);
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 4096 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).trim();
  assert.ok(pem.length > 3000);
  const body = pem.split('\n')[20];
  const f = e.write('HOWTO-DEPLOY-KEY.md', [
    '# Deploy key', '', 'How the deploy key was made and where it lives.', '', '```', pem, '```', '',
    '## After', '', para('filler'), '', para('zanzibarword'), '',
  ].join('\n'));
  const r = e.pass();
  assert.ok(r.secretHits >= 2, `secret hits ${r.secretHits}`);
  assert.deepEqual(leaks(e), []);
  // The base64 lines are not findable; prose clear of the block is. (Prose packed into a chunk with key lines goes.)
  assert.deepEqual(e.match(`"${body.toLowerCase().slice(0, 40)}"`), []);
  assert.deepEqual(e.match('zanzibarword'), [f]);
  const hits = e.all('SELECT line, pattern FROM secret_hit ORDER BY line');
  assert.ok(hits.every((h) => h.pattern === 'private-key'));
  assert.equal(hits[0].line, 6);
  const doc = e.all('SELECT n_chunks, dropped FROM doc')[0];
  assert.equal(doc.dropped, hits.length);
});

test('index-2: prose that quotes the header line loses only that chunk', (t) => {
  const e = setup(t);
  const f = e.write('FORMATS.md', [
    '# Key formats', '', `A file that starts with ${BEGIN('OPENSSH ')} is the new format.`, '',
    '## Converting', '', para('alpha'), '', '## Checking', '', para('bravo'), '', 'charlieword at the end', '',
  ].join('\n'));
  const r = e.pass();
  assert.equal(r.secretHits, 1);
  assert.deepEqual(e.match('charlieword'), [f]);
  assert.deepEqual(e.match('bravo'), [f]);
});

test('index-2: a key in one piece of a long line drops every chunk of that line', (t) => {
  const e = setup(t);
  const token = 'gh' + 'p_' + 'aB3'.repeat(12);
  const words = Array.from({ length: 700 }, (_, i) => `w${i}`).join(' ');
  e.write('LONG.md', `# Long\n\n${words} ${token} tail\n\n${para('filler')}\n\n${para('afterword')}\n`);
  const r = e.pass();
  assert.ok(r.secretHits >= 1);
  assert.deepEqual(leaks(e), []);
  assert.deepEqual(e.match('afterword'), [e.file('LONG.md')]);
});

test('keySpans: BEGIN to END, a missing END stops at the first line that is not key body', () => {
  const lines = [
    'intro', BEGIN('RSA '), 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,00FF', '', 'QUJD'.repeat(16), 'QUJD',
    END('RSA '), 'prose after',
    `inline ${BEGIN('')} only in prose`, 'next prose line here',
    BEGIN('EC '), 'QUJD'.repeat(16), 'QUJD'.repeat(16),
  ];
  const ends = (spans) => spans.map(([s, e]) => [s, e]);
  assert.deepEqual(ends(secrets.keySpans(lines)), [[2, 8], [10, 10], [12, 14]]);
  assert.deepEqual(ends(secrets.keySpans([`"${BEGIN('')}\\nQUJD\\n${END('')}\\n"`])), [[1, 1]]);
  assert.deepEqual(secrets.keySpans(['no key here']), []);
});

// ---- index-3: client_secret with a long separator run ----

test('index-3: client_secret matches column-aligned values, in linear time', () => {
  const v = 'Zx9-'.repeat(4);
  const cs = 'client' + '_secret';
  for (const s of [`${cs}:${' '.repeat(11)}${v}`, `${cs}\t\t\t\t\t\t\t\t\t\t\t= ${v}`, `${cs}${' '.repeat(12)}= ${v}`,
    `"${cs}": "${v}"`]) {
    const hit = secrets.scan(s);
    assert.ok(hit && hit.pattern === 'client-secret', JSON.stringify(s));
  }
  const MB = 1 << 20;
  for (const text of [cs + ' '.repeat(MB), (cs + ' '.repeat(50)).repeat(MB / 64), cs + ':='.repeat(MB / 2)]) {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = process.hrtime.bigint();
      secrets.scanAll(text);
      best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    }
    assert.ok(best < limit(50), `${best.toFixed(1)} ms`);
  }
});

// ---- index-6: the recorded line of a secret hit ----

test('index-6: secret_hit.line is the file line of the key', (t) => {
  const e = setup(t);
  const token = 'gh' + 'p_' + 'aB3'.repeat(12);
  const lines = ['# Keys', '- one', '- two', `- the bot uses ${token}`, '- four', '- five', '- six', ''];
  e.write('KEYS.md', lines.join('\n'));
  e.pass();
  assert.deepEqual(e.all('SELECT line, pattern FROM secret_hit').map((h) => [h.line, h.pattern]), [[4, 'github-pat']]);
});

// ---- index-7: a pass that fails as a whole leaves a line in xcue.log ----

test('index-7: a pass that throws is logged with where "index" and rethrown', (t) => {
  const e = setup(t);
  e.write('a.md', 'aword\n');
  e.pass();
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(e.dbFile + s); } catch { /* none */ } }
  fs.writeFileSync(e.dbFile, crypto.randomBytes(4096));
  assert.throws(() => e.pass({ quiet: true }));
  const lines = e.logLines();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\S+Z index /);
  assert.ok(!fs.existsSync(path.join(e.cfg.indexDir, 'index.lock')), 'the lock is released');
});
