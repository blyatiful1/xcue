'use strict';
// Regression tests for the 0.1.2 fix list, hooks and session files: the compaction hook inside its 5 s timeout
// (finding 8), session-file cleanup and the indexDir check (finding 9), and the size cap of the post-edit hook.
process.env.TZ = 'UTC';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const seen = require('../scripts/lib/seen');
const indexer = require('../scripts/lib/indexer');
const transcript = require('../scripts/lib/transcript');
const hookio = require('../scripts/lib/hookio');
const log = require('../scripts/lib/log');
const hook = require('../scripts/hook-session-start');
const { linkDir, rmTree } = require('./portable');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const START = path.join(SCRIPTS, 'hook-session-start.js');
const EDIT = path.join(SCRIPTS, 'hook-post-edit.js');
const CLI = path.join(SCRIPTS, 'xcue.js');
const ENV_KEYS = ['XCUE_HOME', 'XCUE_DRY', 'XCUE', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'];
const DAY_MS = 24 * 3600 * 1000;

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// A temp home (os.homedir() follows HOME, or USERPROFILE on Windows), an xcue home in it and a project in scope
// with a notes source.
function setup(t, patch = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ['XCUE_DRY', 'XCUE', 'CLAUDE_CONFIG_DIR']) delete process.env[k];
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, '.xcue');
  const proj = path.join(base, 'proj');
  const notes = path.join(proj, 'notes');
  for (const d of [home, notes]) fs.mkdirSync(d, { recursive: true });
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.XCUE_HOME = home;
  const env = { base, home, proj, notes, indexDir: path.join(home, 'index') };
  env.writeConfig = (raw) => {
    env.raw = raw;
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(raw));
    env.cfg = config.load();
    return env.cfg;
  };
  env.writeConfig({
    indexDir: env.indexDir, scopes: [proj],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }], ...patch,
  });
  env.note = (rel, text) => {
    const f = path.join(notes, rel);
    fs.writeFileSync(f, text);
    return f;
  };
  env.pass = () => indexer.runPass(env.cfg, { quiet: true });
  env.childEnv = (extra = {}) => {
    const e = { ...process.env, XCUE_HOME: home, HOME: base, USERPROFILE: base, TZ: 'UTC', XCUE_DOCTOR_CLAUDE: 'off' };
    for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'CLAUDE_CONFIG_DIR']) delete e[k];
    return Object.assign(e, extra);
  };
  env.run = (script, input, extra) => {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['--no-warnings', script], {
      input: JSON.stringify(input), env: env.childEnv(extra), encoding: 'utf8', timeout: 30000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error, ms: Date.now() - t0 };
  };
  env.compact = (tr, session = 'sess-1') => env.run(START, {
    session_id: session, transcript_path: tr, cwd: proj, hook_event_name: 'SessionStart', source: 'compact',
  });
  env.edit = (file) => env.run(EDIT, {
    session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'PostToolUse', tool_name: 'Write',
    tool_input: { file_path: file },
  });
  env.errorLog = () => readLines(path.join(home, 'logs', 'xcue.log'));
  env.pointerLog = () => readLines(path.join(home, 'logs', 'pointers.jsonl')).map((l) => JSON.parse(l));
  env.state = (id = 'sess-1') => seen.load(env.indexDir, id);
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmTree(base);
  });
  return env;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

// A transcript in which the session read each file an hour ago.
function readTranscript(env, files) {
  const t0 = Date.now() - 3600 * 1000;
  const lines = [{ type: 'user', timestamp: iso(t0 - 5000), message: { role: 'user', content: 'start' } }];
  files.forEach((f, i) => {
    const id = `t${i + 1}`;
    lines.push({
      type: 'assistant', timestamp: iso(t0 + i * 1000),
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: f } }] },
    }, {
      type: 'user', timestamp: iso(t0 + i * 1000 + 200),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    });
  });
  const tr = path.join(env.base, 'session.jsonl');
  fs.writeFileSync(tr, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return tr;
}

// Holds the index so that no other connection can read it, until the returned function is called.
function lockIndex(env) {
  const { DatabaseSync } = store.requireSqlite();
  const db = new DatabaseSync(store.dbPath(env.cfg));
  db.exec('PRAGMA locking_mode=EXCLUSIVE');
  db.exec('BEGIN EXCLUSIVE');
  return () => {
    db.exec('ROLLBACK');
    db.close();
  };
}

// ---- finding 8: the compaction hook and its timeout ----

test('finding 8: the scan budget and the busy timeout shrink with the time the hook has run', () => {
  assert.equal(hook.HOOK_TIMEOUT_MS, 5000);
  // hooks.json gives the hook the timeout the budgets are counted from.
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hooks.hooks.SessionStart[0].hooks[0].timeout * 1000, hook.HOOK_TIMEOUT_MS);
  // min(3000, deadline - elapsed - 1500), floored at 0.
  assert.equal(transcript.BUDGET_MS, 3000);
  assert.deepEqual([0, 80, 500, 501, 1000, 3400, 3500, 4999, 9000].map(hook.scanBudgetMs),
    [3000, 3000, 3000, 2999, 2500, 100, 0, 0, 0]);
  assert.equal(hook.scanBudgetMs(NaN), 0);
  // The index read waits a few hundred ms at most, and not at all near the timeout.
  assert.deepEqual([0, 3500, 4000, 4100, 4300, 6000].map(hook.busyTimeoutMs), [300, 300, 300, 200, 0, 0]);
  assert.equal(hook.busyTimeoutMs(NaN), 0);
  // The scan and the longest wait on a lock together stay under the timeout, whenever the scan starts.
  for (const elapsed of [0, 200, 1000, 2500, 3499]) {
    const afterScan = elapsed + hook.scanBudgetMs(elapsed);
    assert.ok(afterScan + hook.busyTimeoutMs(afterScan) <= hook.HOOK_TIMEOUT_MS - 700, String(elapsed));
  }
});

test('finding 8: a hook that started late scans nothing, saves the new epoch, and scans at the next compaction', (t) => {
  const env = setup(t);
  const a = env.note('A.md', '# A\n\nalpha\n');
  env.pass();
  const tr = readTranscript(env, [a]);
  fs.writeFileSync(a, '# A\n\nalpha changed\n');
  const input = { session_id: 'late', transcript_path: tr };
  // 4 s of the 5 s are gone by the time the scan would start (performance.now counts from process start).
  const now = performance.now;
  performance.now = () => 4000;
  let out;
  try {
    out = hook.compact(env.cfg, input, env.proj, hookio, log);
  } finally {
    performance.now = now;
  }
  assert.equal(out.line, null);
  assert.equal(out.rec.epoch, 1);
  let st = env.state('late');
  assert.equal(st.epoch, 1);
  assert.equal(st.offset, 0);
  assert.deepEqual(st.touched, {});
  // With time left the scan runs from the same offset and the changed doc is reported.
  out = hook.compact(env.cfg, input, env.proj, hookio, log);
  assert.match(out.line, /^xcue changed since you read them: /);
  assert.deepEqual(out.rec.pointers.map((p) => p.doc), [a]);
  st = env.state('late');
  assert.equal(st.epoch, 2);
  assert.ok(st.offset > 0);
  assert.deepEqual(env.errorLog(), []);
});

test('finding 8: a locked index means no changed items, logged, within the timeout; the epoch is saved', (t) => {
  const env = setup(t);
  const a = env.note('A.md', '# A\n\nalpha\n');
  env.pass();
  const tr = readTranscript(env, [a]);
  fs.writeFileSync(a, '# A\n\nalpha changed\n');

  let unlock = lockIndex(env);
  let r;
  try {
    // In this process: the read gives up after the wait it is given, and says so through onBusy.
    const busy = [];
    const state = { touched: { [a]: Date.now() - 3600 * 1000 }, reported: {} };
    const t0 = Date.now();
    assert.deepEqual(hook.changedDocs(env.cfg, state, { busyTimeout: 0, onBusy: (e) => busy.push(e) }), []);
    assert.ok(Date.now() - t0 < 1000, `waited ${Date.now() - t0} ms`);
    assert.equal(busy.length, 1);
    assert.ok(store.isBusy(busy[0]));
    // The hook as Claude Code runs it.
    r = env.compact(tr);
  } finally {
    unlock();
  }
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  // The store's own wait is 2 s; the hook's is 300 ms.
  assert.ok(r.ms < 1900, `hook took ${r.ms} ms`);
  let st = env.state();
  assert.equal(st.epoch, 1);
  assert.ok(st.offset > 0);
  assert.equal(st.touched[a] > 0, true);
  assert.deepEqual(st.reported, {});
  const errs = env.errorLog();
  assert.equal(errs.length, 1, errs.join('\n'));
  assert.equal(errs[0].split(' ')[1], 'hook-session-start');
  assert.match(errs[0], /locked|busy/i);
  const rec = env.pointerLog().at(-1);
  assert.equal(rec.kind, 'compact');
  assert.equal(rec.epoch, 1);
  assert.equal(rec.silent, 'no-changes');
  assert.ok(rec.ms < 1900);

  // A skill cut needs no index: it is still reported while the index is locked.
  const skillDir = path.join(env.proj, '.claude', 'skills', 'ops');
  fs.mkdirSync(skillDir, { recursive: true });
  const skill = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(skill, Array.from({ length: 800 }, (_, i) => `L${i + 1} ${'x'.repeat(30)}`).join('\n') + '\n');
  unlock = lockIndex(env);
  try {
    const state = seen.load(env.indexDir, 'cut');
    state.touched[a] = Date.now() - 3600 * 1000;
    state.skills.ops = { path: skill, ms: Date.now() - 1000 };
    seen.save(env.indexDir, state);
    const out = hook.compact(env.cfg, { session_id: 'cut', transcript_path: '' }, env.proj, hookio, log);
    assert.deepEqual(out.rec.pointers.map((p) => [p.doc, p.type]), [[skill, 'cut']]);
  } finally {
    unlock();
  }

  // Once the index is free, the next compaction reports the doc.
  r = env.compact(tr);
  assert.equal(r.status, 0, r.stderr);
  const outJson = JSON.parse(r.stdout);
  assert.match(outJson.hookSpecificOutput.additionalContext, /^xcue changed since you read them: .*A\.md/);
  st = env.state();
  assert.equal(st.epoch, 2);
  assert.equal(st.reported[a], Math.round(fs.statSync(a).mtimeMs));
});

// ---- finding 9: session-file cleanup ----

test('finding 9: cleanup deletes only old files this module wrote, by name and by content', (t) => {
  const env = setup(t);
  const dir = seen.sessionsDir(env.indexDir);
  for (const id of ['old', 'new', 'b7f0c1d2-1111-4222-8333-444455556666', 'odd id/with:chars']) {
    const st = seen.load(env.indexDir, id);
    seen.newEpoch(st);
    seen.save(env.indexDir, st);
  }
  const own = (id) => path.basename(seen.fileFor(env.indexDir, id));
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  // Temp files as save names them: <file>.<pid>.<random>.tmp.
  put('old.json.4242.k3j9x0ab.tmp', '{"v":1');
  put(`${own('odd id/with:chars')}.1.a.tmp`, '');
  // Files of another program in a folder of the same name. Claude Code's own are <pid>.json.
  put('12345.json', JSON.stringify({ pid: 12345, sessionId: 'b7f0c1d2', cwd: '/work', startedAt: 1764700000000 }));
  put('settings.json', '{"theme":"dark"}');
  put('broken.json', '{not json');
  put('list.json', '[1,2,3]');
  put('null.json', 'null');
  put('has space.json', JSON.stringify(seen.fresh('has space')));
  put('upload.tmp', 'x');
  put('old.json.tmp', 'x');
  put('old.json.4242.K3J9.tmp', 'x');
  put('notes.json.bak', 'x');
  put('keep.txt', 'x');
  // xcue's fields, but under a name save would not give that session: not deleted.
  const alias = seen.fresh('someone-else');
  alias.updated = new Date().toISOString();
  put('alias.json', JSON.stringify(alias));
  // Version 1 of something else.
  put('v1.json', JSON.stringify({ v: 1, session: 'v1' }));
  fs.mkdirSync(path.join(dir, 'folder.json'));
  const all = fs.readdirSync(dir);
  const old = new Date(Date.now() - 8 * DAY_MS);
  for (const name of all) if (name !== 'new.json') fs.utimesSync(path.join(dir, name), old, old);

  const mine = ['old.json', own('b7f0c1d2-1111-4222-8333-444455556666'), own('odd id/with:chars'),
    'old.json.4242.k3j9x0ab.tmp', `${own('odd id/with:chars')}.1.a.tmp`];
  assert.equal(seen.cleanup(env.indexDir), mine.length);
  assert.deepEqual(fs.readdirSync(dir).sort(), all.filter((n) => !mine.includes(n)).sort());
  // Nothing more goes on a second run, at any age.
  assert.equal(seen.cleanup(env.indexDir, -DAY_MS), 1); // new.json: xcue's own, and every file is old at that age
  assert.equal(seen.cleanup(env.indexDir, -DAY_MS), 0);
  assert.equal(fs.readFileSync(path.join(dir, '12345.json'), 'utf8').includes('"pid":12345'), true);
});

test('finding 9: a pass leaves the files of a foreign sessions folder alone', (t) => {
  const env = setup(t);
  env.note('A.md', '# A\n\nalpha\n');
  const dir = seen.sessionsDir(env.indexDir);
  fs.mkdirSync(dir, { recursive: true });
  const foreign = path.join(dir, '777.json');
  fs.writeFileSync(foreign, JSON.stringify({ pid: 777, sessionId: 'x', cwd: env.proj }));
  const stray = path.join(dir, 'download.tmp');
  fs.writeFileSync(stray, 'x');
  seen.save(env.indexDir, seen.load(env.indexDir, 'gone'));
  const mine = seen.fileFor(env.indexDir, 'gone');
  const old = new Date(Date.now() - 30 * DAY_MS);
  for (const f of [foreign, stray, mine]) fs.utimesSync(f, old, old);
  env.pass();
  assert.equal(fs.existsSync(foreign), true);
  assert.equal(fs.existsSync(stray), true);
  assert.equal(fs.existsSync(mine), false);
});

// ---- finding 9: indexDir inside the Claude config folder ----

test('finding 9: an indexDir in or equal to the Claude config folder is an error and the default is used', (t) => {
  const env = setup(t);
  const dflt = path.join(env.base, '.xcue', 'index');
  const claude = path.join(env.base, '.claude');
  fs.mkdirSync(claude);
  const load = (indexDir) => env.writeConfig({ ...env.raw, indexDir });
  const refused = (cfg) => {
    assert.equal(cfg.indexDir, dflt);
    assert.equal(cfg.errors.length, 1, cfg.errors.join('\n'));
    assert.match(cfg.errors[0], /^indexDir ".*" is inside Claude Code's config folder .*; .* Name a folder elsewhere$/);
  };
  for (const dir of [claude, path.join(claude, 'xcue'), path.join(claude, 'a', 'b'), '~/.claude', '~/.claude/xcue-index',
    claude + path.sep, path.join(claude, 'sessions', '..', 'x')]) {
    refused(load(dir));
  }
  assert.ok(load(path.join(claude, 'xcue')).errors[0].includes(`"${path.join(claude, 'xcue')}"`));
  assert.ok(env.cfg.errors[0].includes(claude));
  assert.ok(env.cfg.errors[0].includes(dflt));
  // A sibling whose name only starts the same, and any other folder, are fine.
  for (const dir of [path.join(env.base, '.claude-index'), path.join(env.base, '.claudex', 'i'), env.indexDir,
    path.join(env.base, 'data', '.claude')]) {
    const cfg = load(dir);
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.indexDir, dir);
  }
  // A folder that reaches the config folder through a link counts as inside it.
  const via = path.join(env.base, 'via');
  linkDir(claude, via);
  refused(load(path.join(via, 'index')));

  // $CLAUDE_CONFIG_DIR, when set, is a config folder as well; ~/.claude stays one.
  const other = path.join(env.base, 'cc-config');
  fs.mkdirSync(other);
  assert.deepEqual(load(path.join(other, 'index')).errors, []);
  process.env.CLAUDE_CONFIG_DIR = other;
  refused(load(path.join(other, 'index')));
  refused(load(other));
  refused(load(path.join(claude, 'index')));
  assert.ok(load(path.join(other, 'index')).errors[0].includes(other));
  assert.deepEqual(load(path.join(env.base, 'elsewhere')).errors, []);
  // A config that names no indexDir is never an error, even when the config folder is the home folder itself.
  process.env.CLAUDE_CONFIG_DIR = env.base;
  const raw = { ...env.raw };
  delete raw.indexDir;
  const cfg = env.writeConfig(raw);
  assert.deepEqual(cfg.errors, []);
  assert.equal(cfg.indexDir, dflt);
  delete process.env.CLAUDE_CONFIG_DIR;

  // A non-absolute indexDir is still its own error.
  assert.deepEqual(load('index').errors, ['indexDir must be an absolute path or start with ~']);
});

test('finding 9: doctor fails on an indexDir in ~/.claude, and nothing is written or removed there', (t) => {
  const env = setup(t);
  env.note('A.md', '# A\n\nalpha quetzal\n');
  const claude = path.join(env.base, '.claude');
  const theirs = path.join(claude, 'sessions', '4711.json');
  fs.mkdirSync(path.dirname(theirs), { recursive: true });
  fs.writeFileSync(theirs, JSON.stringify({ pid: 4711, sessionId: 's', cwd: env.proj }));
  const old = new Date(Date.now() - 30 * DAY_MS);
  fs.utimesSync(theirs, old, old);
  env.writeConfig({ ...env.raw, indexDir: claude });
  const run = (args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
    cwd: env.base, env: env.childEnv(), encoding: 'utf8', timeout: 60000,
  });
  const idx = run(['index', '--quiet']);
  assert.equal(idx.error, undefined);
  // The index went to the default folder; Claude Code's folder holds what it held.
  assert.equal(fs.existsSync(path.join(env.base, '.xcue', 'index', 'xcue.db')), true);
  assert.deepEqual(fs.readdirSync(claude), ['sessions']);
  assert.deepEqual(fs.readdirSync(path.dirname(theirs)), ['4711.json']);
  const r = run(['doctor']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const lines = r.stdout.split('\n');
  const at = lines.findIndex((l) => /^FAIL {2}config .*: 1 errors$/.test(l));
  assert.ok(at >= 0, r.stdout);
  assert.match(lines[at + 1], /^\s+indexDir ".*\.claude" is inside Claude Code's config folder /);
});

// ---- the post-edit hook's size cap ----

test('post-edit: a file over 8 MB is queued for the next pass, not read inside the hook', (t) => {
  const env = setup(t);
  const small = env.note('SMALL.md', '# Small\n\nfirst words\n');
  env.pass();
  // The docs `xcue find` gives for a word.
  const hits = (word) => {
    const f = spawnSync(process.execPath, ['--no-warnings', CLI, 'find', '--json', '--exact', '--', word], {
      cwd: env.base, env: env.childEnv(), encoding: 'utf8', timeout: 60000,
    });
    assert.equal(f.status, 0, f.stdout + f.stderr);
    return [small, path.join(env.notes, 'BIG.md')].filter((p) => f.stdout.includes(JSON.stringify(p).slice(1, -1)));
  };
  // Under the cap: indexed inline, as before, and nothing is queued.
  fs.writeFileSync(small, '# Small\n\nflamingoquartz\n');
  let r = env.edit(small);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(hits('flamingoquartz'), [small]);
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), []);

  // Over the cap: 9 MB of prose.
  const big = path.join(env.notes, 'BIG.md');
  const para = 'marmosetword ' + 'lorem ipsum dolor sit amet '.repeat(40) + '\n\n';
  fs.writeFileSync(big, '# Big\n\n' + para.repeat(Math.ceil(9 * 1024 * 1024 / para.length)));
  assert.ok(fs.statSync(big).size > 8 * 1024 * 1024);
  r = env.edit(big);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), [big]);
  assert.deepEqual(hits('marmosetword'), []);
  // A large file outside every source is not queued.
  const outside = path.join(env.base, 'OUT.md');
  fs.copyFileSync(big, outside);
  assert.equal(env.edit(outside).status, 0);
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), [big]);
  assert.deepEqual(env.errorLog(), []);

  // The next pass takes the queue.
  const res = env.pass();
  assert.equal(res.pending, 1);
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), []);
  assert.equal(hits('marmosetword').includes(big), true);
});
