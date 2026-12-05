'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const config = require('../scripts/lib/config');
const seen = require('../scripts/lib/seen');

let home;
let cfg;
let saved;

beforeEach(() => {
  saved = { XCUE_HOME: process.env.XCUE_HOME, XCUE_DRY: process.env.XCUE_DRY };
  delete process.env.XCUE_DRY;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
  cfg = config.load();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTree(home);
});

test('load gives a fresh state when there is no file', () => {
  const st = seen.load(cfg.indexDir, 'abc-123');
  assert.deepEqual(st, {
    v: 1, session: 'abc-123', epoch: 0, chars: 0, pointers: [], prompts: [], salt: null, offset: 0, scanSkipped: 0,
    touched: {}, skills: {}, reported: {}, updated: null,
  });
});

test('save and load round-trip', () => {
  const st = seen.load(cfg.indexDir, 's1');
  st.epoch = 2;
  st.chars = 140;
  st.pointers.push('notes/A.md:1-20');
  seen.addPrompt(st, seen.promptKey('a prompt', seen.saltOf(st)));
  st.offset = 12345;
  st.scanSkipped = 4096;
  st.touched['/abs/a.md'] = 1700000000000;
  st.skills.release = { path: '/p/.claude/skills/release/SKILL.md', ms: 1700000000001 };
  st.reported['/abs/a.md'] = 1700000000500;
  assert.equal(seen.save(cfg.indexDir, st), true);
  assert.match(st.updated, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  const back = seen.load(cfg.indexDir, 's1');
  assert.deepEqual(back, st);
  assert.equal(seen.fileFor(cfg.indexDir, 's1'), path.join(cfg.indexDir, 'sessions', 's1.json'));
});

test('save is atomic: no temporary file stays behind, and an existing file is replaced', () => {
  const st = seen.load(cfg.indexDir, 's2');
  seen.save(cfg.indexDir, st);
  st.chars = 99;
  seen.save(cfg.indexDir, st);
  const files = fs.readdirSync(seen.sessionsDir(cfg.indexDir));
  assert.deepEqual(files, ['s2.json']);
  assert.equal(seen.load(cfg.indexDir, 's2').chars, 99);
});

test('session ids are sanitised to a file name inside the sessions folder', () => {
  assert.equal(seen.sanitize('../../etc/passwd'), '______etc_passwd');
  assert.equal(seen.sanitize('a b:c\\d'), 'a_b_c_d');
  assert.equal(seen.sanitize(''), '_');
  assert.equal(seen.sanitize(undefined), '_');
  assert.equal(seen.sanitize('x'.repeat(300)).length, 128);
  const st = seen.load(cfg.indexDir, '../evil');
  seen.save(cfg.indexDir, st);
  assert.deepEqual(fs.readdirSync(seen.sessionsDir(cfg.indexDir)), ['___evil.json']);
  assert.equal(fs.existsSync(path.join(cfg.indexDir, 'evil.json')), false);
});

test('two ids with the same sanitised name do not share state', () => {
  const a = seen.load(cfg.indexDir, 'a.b');
  a.chars = 10;
  seen.save(cfg.indexDir, a);
  assert.equal(seen.load(cfg.indexDir, 'a_b').chars, 0);
  assert.equal(seen.load(cfg.indexDir, 'a.b').chars, 10);
});

test('a corrupt or foreign file gives a fresh state, and bad fields are dropped', () => {
  const file = seen.fileFor(cfg.indexDir, 's3');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  assert.equal(seen.load(cfg.indexDir, 's3').epoch, 0);
  fs.writeFileSync(file, JSON.stringify({ v: 2, session: 's3', epoch: 5 }));
  assert.equal(seen.load(cfg.indexDir, 's3').epoch, 0);
  fs.writeFileSync(file, JSON.stringify({
    v: 1, session: 's3', epoch: -1, chars: 'x', pointers: ['a:1-2', 7], offset: 1.5,
    touched: { '/a': 5, '/b': 'no' }, skills: { ok: { path: '/s', ms: 3 }, bad: { ms: 1 } }, reported: [],
    prompts: ['0123456789abcdef', 'the prompt text', 5, '0123456789ABCDEF'], scanSkipped: -3, salt: 'ab'.repeat(16),
  }));
  const st = seen.load(cfg.indexDir, 's3');
  assert.equal(st.epoch, 0);
  assert.equal(st.chars, 0);
  assert.deepEqual(st.pointers, ['a:1-2']);
  assert.equal(st.offset, 1);
  assert.deepEqual(st.touched, { '/a': 5 });
  assert.deepEqual(st.skills, { ok: { path: '/s', ms: 3 } });
  assert.deepEqual(st.reported, {});
  // Only hashes are kept: a stray string could be prompt text.
  assert.deepEqual(st.prompts, ['0123456789abcdef']);
  assert.equal(st.scanSkipped, 0);
});

test('XCUE_DRY makes save a no-op', () => {
  process.env.XCUE_DRY = '1';
  const st = seen.load(cfg.indexDir, 'dry');
  st.chars = 5;
  assert.equal(seen.save(cfg.indexDir, st), false);
  assert.equal(fs.existsSync(seen.sessionsDir(cfg.indexDir)), false);
  assert.equal(seen.cleanup(cfg.indexDir, 0), 0);
});

test('newEpoch bumps the epoch and resets pointers, prompts and characters, keeping the scan state', () => {
  const st = seen.load(cfg.indexDir, 's4');
  st.pointers = ['a:1-2'];
  st.chars = 300;
  st.offset = 77;
  st.scanSkipped = 9;
  st.touched['/x'] = 1;
  const salt = seen.saltOf(st);
  seen.addPrompt(st, seen.promptKey('check the build', salt));
  assert.equal(seen.newEpoch(st), st);
  // The salt belongs to the session: a repeat in the next epoch has the same key.
  assert.equal(st.salt, salt);
  assert.equal(st.epoch, 1);
  assert.deepEqual(st.pointers, []);
  assert.deepEqual(st.prompts, []);
  assert.equal(st.chars, 0);
  assert.equal(st.offset, 77);
  assert.equal(st.scanSkipped, 9);
  assert.deepEqual(st.touched, { '/x': 1 });
  seen.newEpoch(st);
  assert.equal(st.epoch, 2);
});

test('cleanup removes session files older than the given age', () => {
  for (const id of ['old', 'new']) seen.save(cfg.indexDir, seen.load(cfg.indexDir, id));
  const dir = seen.sessionsDir(cfg.indexDir);
  fs.writeFileSync(path.join(dir, 'stray.json.1.abc.tmp'), '{"v":1,"session":"stray","epoch":0');
  // A file of another program with a name of the same shape: its content is not a state, so it stays.
  fs.writeFileSync(path.join(dir, 'other.json.2.abc.tmp'), '{}');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  fs.utimesSync(path.join(dir, 'old.json'), old, old);
  fs.utimesSync(path.join(dir, 'stray.json.1.abc.tmp'), old, old);
  fs.utimesSync(path.join(dir, 'other.json.2.abc.tmp'), old, old);
  fs.utimesSync(path.join(dir, 'keep.txt'), old, old);
  assert.equal(seen.cleanup(cfg.indexDir, seen.MAX_AGE_MS), 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['keep.txt', 'new.json', 'other.json.2.abc.tmp']);
  assert.equal(seen.cleanup(path.join(home, 'nowhere')), 0);
});
