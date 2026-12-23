'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const config = require('../scripts/lib/config');

let home;
let xhome;
let saved;

beforeEach(() => {
  saved = { XCUE_HOME: process.env.XCUE_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  // "~" expands to os.homedir(), which follows HOME: keep it inside the temporary folder.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  xhome = path.join(home, '.xcue');
  process.env.XCUE_HOME = xhome;
  fs.mkdirSync(path.join(xhome, 'index'), { recursive: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTree(home);
});

function writeConfig(obj, raw) {
  fs.writeFileSync(path.join(xhome, 'config.json'), raw !== undefined ? raw : JSON.stringify(obj));
}

test('XCUE_HOME sets the home and the config path', () => {
  assert.equal(config.xcueHome(), xhome);
  assert.equal(config.configPath(), path.join(xhome, 'config.json'));
  delete process.env.XCUE_HOME;
  assert.equal(config.xcueHome(), path.join(home, '.xcue'));
});

test('load returns null when there is no config file', () => {
  assert.equal(config.load(), null);
  assert.equal(config.load({ file: path.join(home, 'missing.json') }), null);
});

test('load merges the config over the defaults', () => {
  writeConfig({ indexDir: path.join(xhome, 'index'), hook: { k: 5 }, chunk: { chars: 1000 } });
  const cfg = config.load();
  assert.equal(cfg.xcueHome, xhome);
  assert.equal(cfg.indexDir, path.join(xhome, 'index'));
  assert.equal(cfg.hook.k, 5);
  assert.equal(cfg.hook.maxChars, 500);
  assert.deepEqual(cfg.hook.skipTags, ['task-notification']);
  assert.deepEqual(cfg.chunk, { chars: 1000, overlap: 200, minChars: 300 });
  assert.deepEqual(cfg.mask, { email: true, phone: false });
  assert.deepEqual(cfg.include, ['*.md']);
  assert.deepEqual(cfg.limits, { maxFilesPerSource: 200000, maxDepth: 32 });
  assert.deepEqual(cfg.compact, {
    changedSinceRead: true, maxPaths: 5, skillCut: true, skillCutChars: 20000, maxSkillCuts: 5,
  });
  assert.deepEqual(cfg.errors, []);
  assert.deepEqual(cfg.scopes, []);
  assert.deepEqual(cfg.sources, []);
});

test('a byte order mark is tolerated; bad JSON throws', () => {
  writeConfig(null, '\uFEFF' + JSON.stringify({ hook: { k: 2 } }));
  assert.equal(config.load().hook.k, 2);
  writeConfig(null, '{ not json');
  assert.throws(() => config.load());
});

test('"~" is expanded in every path', () => {
  writeConfig({
    indexDir: '~/.xcue/index',
    scopes: ['~/work/project-a', '~'],
    sources: [
      { name: 'notes', kind: 'dir', root: '~/notes', recursive: true },
      { name: 'claude-md', kind: 'file', path: '~/.claude/CLAUDE.md' },
      { name: 'app', kind: 'git', repo: '~/repos/app', ref: 'main' },
    ],
    deny: { allow: ['~/notes/public'], prefixes: ['~/notes/private'] },
  });
  const cfg = config.load();
  assert.equal(cfg.indexDir, path.join(home, '.xcue', 'index'));
  assert.deepEqual(cfg.scopes, [path.join(home, 'work', 'project-a'), home]);
  assert.equal(cfg.sources[0].root, path.join(home, 'notes'));
  assert.equal(cfg.sources[1].path, path.join(home, '.claude', 'CLAUDE.md'));
  assert.equal(cfg.sources[2].repo, path.join(home, 'repos', 'app'));
  assert.deepEqual(cfg.deny.allow, [path.join(home, 'notes', 'public')]);
  assert.deepEqual(cfg.deny.prefixes, [path.join(home, 'notes', 'private')]);
  assert.equal(config.expandHome('~'), home);
  assert.equal(config.expandHome('~\\x'), path.join(home, 'x'));
  assert.equal(config.expandHome('a/~/b'), 'a/~/b');
});

test('sources are normalised by kind, with defaults', () => {
  const cfg = config.normalize({
    include: ['*.md', '*.txt'],
    sources: [
      { name: 'notes', root: '/n', includeDirs: ['docs*'], headers: ['*.sh'], sourceByName: { 'JOURNAL.md': 'journal' } },
      { name: 'one', path: '/f/CLAUDE.md' },
      { name: 'app', repo: '/r/app' },
      { name: 'mine', kind: 'dir', root: '/m', include: ['*.markdown'], recursive: true },
    ],
  }, xhome);
  const [dir, file, git, mine] = cfg.sources;
  assert.deepEqual(dir, {
    name: 'notes', root: path.resolve('/n'), kind: 'dir', recursive: false, include: ['*.md', '*.txt'],
    includeDirs: ['docs*'], headers: ['*.sh'], sourceByName: { 'JOURNAL.md': 'journal' },
  });
  assert.equal(file.kind, 'file');
  assert.equal(file.path, path.resolve('/f/CLAUDE.md'));
  assert.equal(git.kind, 'git');
  assert.equal(git.ref, 'HEAD');
  assert.deepEqual(git.include, ['*.md', '*.txt']);
  assert.deepEqual(git.headers, []);
  assert.equal(mine.recursive, true);
  assert.deepEqual(mine.include, ['*.markdown']);
  assert.deepEqual(cfg.errors, []);
});

test('config errors are collected, never thrown', () => {
  const cfg = config.normalize({
    sources: [
      { name: 'a', kind: 'dir' },
      { name: 'a', kind: 'dir', root: '/x' },
      { name: 'b', kind: 'file' },
      { name: 'c', kind: 'git' },
      { name: 'd', kind: 'ftp', root: '/x' },
      'not an object',
    ],
    hook: { k: -1, budget: 'lots' },
    chunk: { chars: 0 },
    records: [{ type: 'tree', match: 'x' }, { type: 'log', match: 'J.md', entry: '(' }, { type: 'list', stamp: '[' }],
  }, xhome);
  const e = cfg.errors.join('\n');
  for (const want of ['dir source needs "root"', 'duplicate name "a"', 'file source needs "path"', 'git source needs "repo"',
    'unknown kind "ftp"', 'sources[5] is not an object', 'hook.k', 'hook.budget', 'chunk.chars', 'unknown type "tree"',
    'records entry', 'records stamp']) {
    assert.ok(e.includes(want), want + ' in:\n' + e);
  }
  assert.equal(cfg.sources.length, 1, 'only the valid source is kept');
  assert.equal(cfg.hook.k, 3, 'a bad number falls back to the default');
  assert.equal(cfg.hook.budget, 300000);
  assert.equal(cfg.chunk.chars, 1500);
});

test('compact.maxSkillCuts is a whole number of at least 0, else an error and the default', () => {
  assert.equal(config.normalize({ compact: { maxSkillCuts: 0 } }, xhome).compact.maxSkillCuts, 0);
  assert.equal(config.normalize({ compact: { maxSkillCuts: 2 } }, xhome).errors.length, 0);
  for (const bad of [-1, 1.5, '3', true, null]) {
    const cfg = config.normalize({ compact: { maxSkillCuts: bad } }, xhome);
    assert.equal(cfg.compact.maxSkillCuts, 5, String(bad));
    if (bad !== null) assert.deepEqual(cfg.errors, ['compact.maxSkillCuts must be a non-negative whole number']);
  }
});

test('lists keep only non-empty strings; records keep objects', () => {
  const cfg = config.normalize({
    scopes: ['/a', '', 5, null],
    include: [],
    deny: { nameAny: ['*x*', 3], dirNames: 'tmp' },
    secrets: { extra: ['abc', {}] },
    dates: { fromBody: ['logs/*.md', ''] },
    records: [{ type: 'log', match: 'J.md' }, 'x', null],
    hook: { skipTags: ['task-notification', 'wake', 7] },
  }, xhome);
  assert.deepEqual(cfg.scopes, [path.resolve('/a')]);
  assert.deepEqual(cfg.include, ['*.md'], 'an empty include falls back to *.md');
  assert.deepEqual(cfg.deny.nameAny, ['*x*']);
  assert.deepEqual(cfg.deny.dirNames, []);
  assert.deepEqual(cfg.secrets.extra, ['abc']);
  assert.deepEqual(cfg.dates.fromBody, ['logs/*.md']);
  assert.deepEqual(cfg.records, [{ type: 'log', match: 'J.md' }]);
  assert.deepEqual(cfg.hook.skipTags, ['task-notification', 'wake']);
  assert.equal(cfg.deny.useDefaults, true);
});

test('Windows-style paths resolve as absolute on every platform', () => {
  assert.equal(config.resolvePath('D:\\Notes\\..\\Docs'), 'D:\\Docs');
  assert.equal(config.resolvePath('C:/Users/Me'), 'C:\\Users\\Me');
  assert.equal(config.resolvePath('\\\\server\\share\\x'), '\\\\server\\share\\x');
  if (process.platform !== 'win32') assert.equal(config.resolvePath('//x/y'), '/x/y');
});

test('isUnder and inScope', () => {
  const root = path.join(home, 'work', 'project-a');
  assert.ok(config.isUnder(root, root));
  assert.ok(config.isUnder(path.join(root, 'src'), root));
  assert.ok(!config.isUnder(path.join(home, 'work', 'project-ab'), root));
  assert.ok(!config.isUnder(path.join(home, 'work'), root));
  assert.ok(!config.isUnder('', root));
  const cfg = config.normalize({ scopes: [root] }, xhome);
  assert.ok(config.inScope(cfg, path.join(root, 'deep', 'er')));
  assert.ok(!config.inScope(cfg, home));
  assert.ok(!config.inScope(config.normalize({}, xhome), root), 'no scopes: active nowhere');
  assert.ok(!config.inScope(null, root));
  assert.ok(!config.inScope(cfg, ''));
});

test('writeTemplate writes once, and again only with force', () => {
  const first = config.writeTemplate(false);
  assert.deepEqual(first, { file: path.join(xhome, 'config.json'), written: true });
  const tpl = JSON.parse(fs.readFileSync(first.file, 'utf8'));
  assert.deepEqual(tpl, JSON.parse(JSON.stringify(config.TEMPLATE)));
  assert.equal(tpl.sources.length, 4);
  fs.writeFileSync(first.file, '{"hook":{"k":1}}');
  assert.equal(config.writeTemplate(false).written, false);
  assert.equal(config.load().hook.k, 1);
  assert.equal(config.writeTemplate(true).written, true);
  assert.equal(config.load().hook.k, 3);
  // The template itself is a valid config.
  assert.deepEqual(config.load().errors, []);
});

test('writeTemplate creates a missing XCUE_HOME', () => {
  process.env.XCUE_HOME = path.join(home, 'new', 'place');
  assert.equal(config.writeTemplate(false).written, true);
  assert.ok(fs.existsSync(path.join(home, 'new', 'place', 'config.json')));
});

// The template named ~/.xcue/index whatever XCUE_HOME was, so the index stayed behind when XCUE_HOME was deleted.
test('writeTemplate puts the index under an XCUE_HOME of its own', () => {
  const own = path.join(home, 'new', 'place');
  process.env.XCUE_HOME = own;
  config.writeTemplate(false);
  const cfg = config.load();
  assert.equal(cfg.indexDir, path.join(own, 'index'));
  assert.deepEqual(cfg.errors, []);
  // A config that names no indexDir keeps the default, so an existing setup keeps its index.
  assert.equal(config.normalize({}, own).indexDir, path.join(home, '.xcue', 'index'));
});

test('writeTemplate keeps the index out of an XCUE_HOME inside the Claude Code config folder', () => {
  const claude = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.XCUE_HOME = path.join(home, '.claude', 'xcue');
    config.writeTemplate(false);
    const cfg = config.load();
    assert.equal(cfg.indexDir, path.join(home, '.xcue', 'index'));
    assert.deepEqual(cfg.errors, []);
  } finally {
    if (claude !== undefined) process.env.CLAUDE_CONFIG_DIR = claude;
  }
});
