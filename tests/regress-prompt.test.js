'use strict';
// Regression tests for the prompt hook and query review (prompt-1 to prompt-4).
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Readable } = require('stream');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const query = require('../scripts/lib/query');
const hookio = require('../scripts/lib/hookio');
const pointer = require('../scripts/lib/pointer');
const seen = require('../scripts/lib/seen');
const { native, rmTree } = require('./portable');

delete process.env.XCUE_DRY;
delete process.env.XCUE;

const PROMPT = path.join(__dirname, '..', 'scripts', 'hook-prompt.js');
const PREFIX = 'xcue pointers (unverified until read): ';

function readLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter((l) => l.trim());
}

// A project (the scope) holding the notes source, an XCUE_HOME with config and index, HOME inside the temp folder.
function setup(t, patch = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  const notes = path.join(proj, 'notes');
  for (const d of [home, notes]) fs.mkdirSync(d, { recursive: true });
  process.env.XCUE_HOME = home;
  const env = { base, home, proj, notes, indexDir: path.join(home, 'index') };
  env.raw = {
    indexDir: env.indexDir,
    scopes: [proj],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }],
    ...patch,
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(env.raw));
  env.cfg = config.load();
  env.note = (rel, text) => {
    const f = path.join(notes, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  env.pass = () => {
    const r = indexer.runPass(env.cfg, { quiet: true });
    assert.deepEqual(r.errors, []);
    return r;
  };
  env.run = (input) => {
    const e = { ...process.env, XCUE_HOME: home, HOME: base, USERPROFILE: base };
    for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS']) delete e[k];
    const r = spawnSync(process.execPath, ['--no-warnings', PROMPT], {
      input: typeof input === 'string' ? input : JSON.stringify(input), env: e, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  env.prompt = (prompt, more = {}) => env.run({
    session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'UserPromptSubmit', prompt, ...more,
  });
  env.items = (stdout) => {
    assert.notEqual(stdout, '', 'the hook spoke');
    const line = JSON.parse(stdout).hookSpecificOutput.additionalContext;
    assert.ok(line.startsWith(PREFIX), line);
    return line.slice(PREFIX.length).split(' · ');
  };
  env.pointerLog = () => readLines(path.join(home, 'logs', 'pointers.jsonl')).map((l) => JSON.parse(l));
  env.errorLog = () => readLines(path.join(home, 'logs', 'xcue.log'));
  t.after(() => {
    delete process.env.XCUE_DRY;
    rmTree(base);
  });
  return env;
}

function fiveDocs(env) {
  for (let i = 1; i <= 5; i++) env.note(`ZAN-${i}.md`, `# Zan ${i}\n\nThe zanzibar procedure, part ${i}.\n`);
}

// The docs of the five that the first answer did not give, as the hook shows them (notes\ZAN-1.md on Windows).
function notGiven(env, items) {
  const given = new Set(items.map((it) => it.slice(0, it.lastIndexOf(':'))));
  return [1, 2, 3, 4, 5].map((i) => native(`notes/ZAN-${i}.md`)).filter((p) => !given.has(p));
}

// ---- prompt-1: query-time freshness checks the hits that will be shown ----

test('prompt-1: a gone file among the pointers to be shown is dropped, not given', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const first = env.items(env.prompt('how does the zanzibar procedure go?'));
  assert.equal(first.length, 3);
  const rest = notGiven(env, first);
  assert.equal(rest.length, 2);
  for (const rel of rest) fs.rmSync(path.join(env.proj, rel));
  // The first three hits are seen; the two left are gone. Nothing is left to give. (Other words: the same prompt
  // again would be a repeat, silent before any search.)
  assert.equal(env.prompt('how does the zanzibar procedure go, then?'), '');
  assert.equal(env.pointerLog().at(-1).silent, 'seen');
});

test('prompt-1: a changed file among the pointers to be shown is reindexed before it is given', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const first = env.items(env.prompt('zanzibar'));
  const rest = notGiven(env, first);
  const filler = Array.from({ length: 10 }, (_, i) => `plain filler line ${i}`).join('\n') + '\n\n';
  for (const rel of rest) {
    const f = path.join(env.proj, rel);
    fs.writeFileSync(f, filler + fs.readFileSync(f, 'utf8'));
  }
  const second = env.items(env.prompt('zanzibar again'));
  assert.equal(second.length, 2);
  for (const it of second) {
    const m = /^(.*):(\d+)-(\d+)$/.exec(it);
    assert.ok(rest.includes(m[1]), it);
    const lines = fs.readFileSync(path.join(env.proj, m[1]), 'utf8').split('\n').slice(Number(m[2]) - 1, Number(m[3]));
    assert.ok(lines.some((l) => l.includes('zanzibar')), `${it} holds the word: ${JSON.stringify(lines)}`);
  }
});

test('prompt-1: query.run checks the hits opts.shown names, not the first k', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const all = query.run(env.cfg, 'zanzibar', { mode: 'hook', fresh: false });
  assert.equal(all.hits.length, 5);
  const last = all.hits[4];
  fs.rmSync(last.path);
  const res = query.run(env.cfg, 'zanzibar', { mode: 'hook', k: 3, shown: (r) => r.hits.slice(3) });
  assert.equal(res.hits.length, 4);
  assert.ok(!res.hits.some((h) => h.path === last.path));
});

test('prompt-1: a stale hit is queued in pending while a --full build runs', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const f = path.join(env.notes, 'ZAN-1.md');
  assert.ok(indexer.acquireLock(env.indexDir));
  t.after(() => indexer.releaseLock(env.indexDir));
  fs.writeFileSync(path.join(env.indexDir, 'xcue.db.new'), '');
  assert.ok(indexer.building(env.indexDir));
  fs.writeFileSync(f, '# Zan 1\n\nmore lines\n\nThe zanzibar procedure, part 1, changed.\n');
  const res = query.run(env.cfg, 'zanzibar procedure part', { mode: 'hook', k: 5 });
  // 0.1.4: a stale hit the hook could not reindex is not shown (owner finding 3 on 0.1.3).
  assert.equal(res.hits.length, 4);
  assert.ok(!res.hits.some((h) => h.path === f));
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), [f]);
});

test('prompt-1: a stale hit is queued in pending when the index is busy, and nothing is logged', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const f = path.join(env.notes, 'ZAN-2.md');
  fs.writeFileSync(f, '# Zan 2\n\nmore lines\n\nThe zanzibar procedure, part 2, changed.\n');
  // Closed here, not in a t.after: after hooks run in the order they were added, so the removal of the temp folder
  // would come first and fail on Windows while this handle still holds the database open (owner finding 6).
  const holder = store.openWrite(store.dbPath(env.cfg));
  try {
    holder.exec('BEGIN IMMEDIATE');
    try {
      const res = query.run(env.cfg, 'zanzibar procedure part', { mode: 'hook', k: 5 });
      assert.equal(res.hits.length, 4);
      assert.ok(!res.hits.some((h) => h.path === f));
    } finally {
      holder.exec('ROLLBACK');
    }
  } finally {
    holder.close();
  }
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), [f]);
  assert.deepEqual(env.errorLog(), []);
});

// ---- prompt-2: the second MATCH is one FTS scan, not one per candidate rowid ----

// Records every MATCH statement a search runs on db, with its parameters.
function recording(db) {
  const calls = [];
  const wrapStmt = (sql, st) => new Proxy(st, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      if (['all', 'get', 'iterate', 'run'].includes(prop) && /\bMATCH\b/i.test(sql)) {
        return (...args) => { calls.push({ sql, args }); return v.apply(target, args); };
      }
      return v.bind(target);
    },
  });
  const proxy = new Proxy(db, {
    get(target, prop) {
      const v = target[prop];
      if (prop === 'prepare') return (sql) => wrapStmt(sql, target.prepare(sql));
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { proxy, calls };
}

test('prompt-2: the rare filter and the exact id check never constrain FTS5 to single rowids', (t) => {
  const env = setup(t);
  for (let i = 1; i <= 30; i++) env.note(`C-${i}.md`, `# C ${i}\n\nThe zanzibar procedure, part ${i}.\n`);
  env.note('Q.md', '# Q\n\nzanzibar quokka release 4.7.2 notes.\n');
  env.note('R.md', '# R\n\nzanzibar quokka habitat.\n');
  env.pass();
  const db = store.openRead(store.dbPath(env.cfg));
  try {
    const rec = recording(db);
    const res = query.search(rec.proxy, env.cfg, 'zanzibar quokka 4.7.2', { mode: 'hook' });
    // zanzibar is common (31 chunks), so the rare filter and the id check both run.
    assert.deepEqual(res.rare.sort(), ['4.7.2', 'quokka']);
    assert.deepEqual(res.hits.map((h) => path.basename(h.path)).sort(), ['Q.md', 'R.md']);
    assert.deepEqual(res.hits.map((h) => [path.basename(h.path), h.exactId]).sort(), [['Q.md', true], ['R.md', false]]);
    const find = query.search(rec.proxy, env.cfg, 'zanzibar quokka 4.7.2', { mode: 'find', source: 'notes' });
    assert.equal(find.hits.length, 32);
    assert.deepEqual(find.hits.filter((h) => h.exactId).map((h) => path.basename(h.path)), ['Q.md']);
    assert.ok(rec.calls.length >= 4, String(rec.calls.length));
    for (const c of rec.calls) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + c.sql).all(...c.args).map((r) => r.detail).join(' | ');
      // "INDEX 0:=M1" with a LIST SUBQUERY: FTS5 sets up the whole MATCH once per candidate rowid.
      assert.doesNotMatch(plan, /VIRTUAL TABLE INDEX \d+:=|LIST SUBQUERY/, `${c.sql} -> ${plan}`);
    }
  } finally {
    db.close();
  }
});

// ---- prompt-3: the seen-set does not depend on the session's cwd ----

test('prompt-3: a pointer given before a cd within the project is not given again', (t) => {
  const env = setup(t);
  env.note('ZAN-1.md', '# Zan 1\n\nThe zanzibar procedure, part 1.\n');
  env.pass();
  assert.deepEqual(env.items(env.prompt('zanzibar')), [`${native('notes/ZAN-1.md')}:1-3`]);
  assert.equal(env.prompt('zanzibar again', { cwd: env.notes }), '');
  assert.equal(env.pointerLog().at(-1).silent, 'seen');
  assert.equal(env.prompt('zanzibar'), '');
  const st = seen.load(env.indexDir, 'sess-1');
  assert.deepEqual(st.pointers, [path.join(env.notes, 'ZAN-1.md') + ':1-3']);
});

test('prompt-3: pointer.key is the cwd-independent location', () => {
  const hit = { kind: 'file', path: '/p/notes/a.md', start: 3, end: 9 };
  assert.equal(pointer.key(hit), '/p/notes/a.md:3-9');
  assert.equal(pointer.display(hit, '/p'), 'notes/a.md:3-9');
  assert.equal(pointer.key(hit), pointer.display(hit, '/p/notes').replace(/^/, '/p/notes/'));
  const win = { kind: 'file', path: 'C:\\p\\notes\\a.md', start: 1, end: 2 };
  assert.equal(pointer.key(win), 'C:\\p\\notes\\a.md:1-2');
  const g = { kind: 'git', path: '/r@v1:docs/a.md', repo: '/r', ref: 'v1', relpath: 'docs/a.md', start: 1, end: 4 };
  assert.equal(pointer.key(g), '/r@v1:docs/a.md:1-4');
  assert.equal(pointer.key(g), pointer.display(g, '/r'));
});

// ---- prompt-4: bad hook input never puts input text in xcue.log ----

test('prompt-4: readInput rejects bad JSON without quoting the input', async () => {
  const text = '{"session_id":"s","prompt": my api key is hunter2 please rotate}';
  await assert.rejects(hookio.readInput(Readable.from([Buffer.from(text)])), (err) => {
    assert.ok(err instanceof Error);
    for (const w of ['hunter2', 'api', 'rotate', 'prompt', 'session_id']) assert.ok(!err.message.includes(w), err.message);
    // The stack holds file paths, which may contain any word; the input's own words must not be there.
    for (const w of ['hunter2', 'my api key', 'rotate}']) assert.ok(!String(err.stack).includes(w), err.stack);
    assert.match(err.message, /not valid JSON/);
    return true;
  });
});

test('prompt-4: the hook logs bad stdin as one error line without prompt words', (t) => {
  const env = setup(t);
  assert.equal(env.run('{"session_id":"s","prompt": my api key is hunter2 please rotate}'), '');
  const errs = env.errorLog();
  assert.equal(errs.length, 1);
  assert.match(errs[0], /hook-prompt .*not valid JSON/);
  for (const w of ['hunter2', 'api key', 'rotate', '"prompt"']) assert.ok(!errs[0].includes(w), errs[0]);
});
