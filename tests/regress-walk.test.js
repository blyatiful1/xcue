'use strict';
// Regression tests for the review of config, deny, walk and git (sections 5.1, 5.2, 5.8 git sources).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { linkDir, linkFile, rmTree } = require('./portable');

const LIB = path.join(__dirname, '..', 'scripts', 'lib');

let base;
let home;
let config;
let deny;
let walk;
let git;

function put(file, text = '# t\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function g(repo, args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
}

function makeRepo(repo, files) {
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', repo]);
  for (const [rel, text] of Object.entries(files)) put(path.join(repo, ...rel.split('/')), text);
  g(repo, ['add', '-A']);
  g(repo, ['commit', '-q', '-m', 'one']);
  return repo;
}

function norm(raw) {
  return config.normalize({ indexDir: path.join(home, 'index'), ...raw }, home);
}

function rels(entries) {
  return entries.map((e) => e.rel).sort();
}

test.before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-rw-'));
  home = path.join(base, 'home');
  fs.mkdirSync(home);
  process.env.XCUE_HOME = home;
  config = require('../scripts/lib/config');
  deny = require('../scripts/lib/deny');
  walk = require('../scripts/lib/walk');
  git = require('../scripts/lib/git');
});

test.after(() => {
  rmTree(base);
});

// walk-1: ls-tree paths are relative to the repository's top folder, and deny checks <repo>/<rel>.
test('walk-1: a git source names the top folder of its repository and a commit', () => {
  const repo = makeRepo(path.join(base, 'w1', 'app'), {
    'docs/guide.md': 'guide\n', 'docs/private/plan.md': 'plan\n', 'src/internal.md': 'internal\n',
  });
  const prefixes = [path.join(repo, 'docs', 'private')];
  const entriesOf = (src) => {
    const cfg = norm({ deny: { prefixes }, sources: [{ name: 'app', kind: 'git', ...src }] });
    assert.deepEqual(cfg.errors, []);
    const stats = {};
    return { entries: git.gitEntries(cfg.sources[0], deny.makeDeny(cfg), stats), stats };
  };
  // A subfolder would check <repo>/docs/docs/private/plan.md and list files outside docs.
  assert.throws(() => entriesOf({ repo: path.join(repo, 'docs') }), /subfolder/);
  // A tree-ish lists paths below docs and stores pointers ("HEAD:docs:guide.md") git cannot read.
  assert.throws(() => entriesOf({ repo, ref: 'HEAD:docs' }), /does not name a commit/);
  assert.throws(() => entriesOf({ repo, ref: 'no-such-ref' }), /does not name a commit/);
  // A .git folder would check <repo>/.git/<rel>.
  assert.throws(() => entriesOf({ repo: path.join(repo, '.git') }), /\.git folder/);
  // A folder outside every repository still fails as before.
  assert.throws(() => entriesOf({ repo: path.join(base, 'w1') }));

  const { entries, stats } = entriesOf({ repo, ref: 'main' });
  assert.deepEqual(rels(entries), ['docs/guide.md', 'src/internal.md']);
  assert.deepEqual(stats.denied, { prefixes: 1 });

  // A bare repository is its own top folder (the prefix rule names the other path, so nothing is denied).
  const bare = path.join(base, 'w1', 'app.git');
  execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
  assert.deepEqual(rels(entriesOf({ repo: bare, ref: 'main' }).entries),
    ['docs/guide.md', 'docs/private/plan.md', 'src/internal.md']);
});

// walk-2: libuv's readdir reports every Windows reparse point as a link; lstat reports only real links as links.
// A fixture: local.md, cloud.md and cloud-dir/inner.md, with cloud.md and cloud-dir reported as links by readdir.
function reparseFixture(root) {
  put(path.join(root, 'local.md'));
  put(path.join(root, 'cloud.md'));
  put(path.join(root, 'cloud-dir', 'inner.md'));
  return root;
}

// Walks root (and asks resolveFile about each of names) while readdir reports cloud.md and cloud-dir as links, as
// libuv does for a OneDrive placeholder or a deduplicated file.
function walkAsWindows(root, names) {
  const reparse = new Set(['cloud.md', 'cloud-dir']);
  const asLink = (name) => ({
    name, isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false,
    isBlockDevice: () => false, isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false,
  });
  const orig = fs.readdirSync;
  fs.readdirSync = function readdirAsWindows(p, opts) {
    const list = orig.call(this, p, opts);
    if (!(opts && opts.withFileTypes)) return list;
    return list.map((d) => (reparse.has(d.name) ? asLink(d.name) : d));
  };
  try {
    const cfg = norm({ sources: [{ name: 'n', kind: 'dir', root, recursive: true }] });
    const entries = walk.walkSources(cfg, deny.makeDeny(cfg), {});
    const resolved = names.map((n) => walk.resolveFile(cfg, path.join(root, ...n.split('/')), deny.makeDeny(cfg)));
    return { entries, resolved };
  } finally {
    fs.readdirSync = orig;
  }
}

test('walk-2: an entry readdir calls a link and lstat a file or folder is walked (Windows reparse points)', () => {
  const root = reparseFixture(path.join(base, 'w2'));
  linkDir(path.join(root, 'cloud-dir'), path.join(root, 'link-dir'));
  const { entries, resolved } = walkAsWindows(root, ['cloud.md', 'link-dir/inner.md']);
  // A real folder link (a junction on Windows) stays unfollowed.
  assert.deepEqual(rels(entries), ['cloud-dir/inner.md', 'cloud.md', 'local.md']);
  // resolveFile (post-edit) agrees with the walk, so the next pass does not delete what post-edit indexed.
  assert.ok(resolved[0]);
  assert.equal(resolved[1], null);
});

// The file-link half of walk-2 on its own, so a machine that cannot make file links skips only this (finding 6).
test('walk-2: a real file link stays unfollowed among reparse points', (t) => {
  const root = reparseFixture(path.join(base, 'w2-file'));
  if (!linkFile(t, path.join(root, 'local.md'), path.join(root, 'link.md'))) return;
  const { entries, resolved } = walkAsWindows(root, ['cloud.md', 'link.md']);
  assert.deepEqual(rels(entries), ['cloud-dir/inner.md', 'cloud.md', 'local.md']);
  assert.ok(resolved[0]);
  assert.equal(resolved[1], null);
});

// walk-3: Windows simulated in a child process (path.win32, process.platform 'win32', a case-insensitive fs).
const WINSIM = String.raw`
'use strict';
const Module = require('module');
const realFs = require('fs');
const realPath = require('path');
const [lib, drive] = process.argv.slice(2);
const enoent = (p) => Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
// "C:\..." stands for the folder "drive", matched without regard to case, as on NTFS.
const toReal = (p) => {
  const m = /^[A-Za-z]:[\\/]?(.*)$/.exec(String(p));
  if (!m) throw enoent(p);
  let cur = drive;
  for (const seg of m[1].split(/[\\/]/).filter(Boolean)) {
    const hit = realFs.readdirSync(cur).find((n) => n.toLowerCase() === seg.toLowerCase());
    if (!hit) throw enoent(p);
    cur = realPath.join(cur, hit);
  }
  return cur;
};
const realpathSync = (p) => 'C:\\' + realPath.relative(drive, toReal(p)).split('/').join('\\');
realpathSync.native = realpathSync;
const fakeFs = {
  ...realFs,
  lstatSync: (p, o) => realFs.lstatSync(toReal(p), o),
  statSync: (p, o) => realFs.statSync(toReal(p), o),
  readdirSync: (p, o) => realFs.readdirSync(toReal(p), o),
  existsSync: (p) => { try { toReal(p); return true; } catch { return false; } },
  realpathSync,
};
const load = Module._load;
Module._load = function winLoad(req, parent) {
  if (parent && parent.filename && parent.filename.startsWith(lib)) {
    if (req === 'path') return realPath.win32;
    if (req === 'fs') return fakeFs;
  }
  return load.apply(this, arguments);
};
Object.defineProperty(process, 'platform', { value: 'win32' });
process.env.HOME = 'C:\\Users\\Me';
process.env.USERPROFILE = 'C:\\Users\\Me';
const config = require(realPath.join(lib, 'config.js'));
const deny = require(realPath.join(lib, 'deny.js'));
const walk = require(realPath.join(lib, 'walk.js'));
const cfg = config.normalize({
  indexDir: 'C:\\Users\\Me\\.xcue\\index',
  sources: [{ name: 'n', kind: 'dir', root: 'c:/Users/Me/Notes', recursive: true }],
}, 'C:\\Users\\Me\\.xcue');
const d = deny.makeDeny(cfg);
const walked = walk.walkSources(cfg, d, {}).map((e) => [e.abs, e.rel]);
const resolved = JSON.parse(process.env.INPUTS).map((p) => {
  const e = walk.resolveFile(cfg, p, d);
  return e && [e.abs, e.rel];
});
process.stdout.write(JSON.stringify({ errors: cfg.errors, walked, resolved }));
`;

test('walk-3: on Windows resolveFile returns the walk\'s spelling of a path, whatever case the caller used', () => {
  const drive = path.join(base, 'w3');
  put(path.join(drive, 'Users', 'Me', 'Notes', 'Plan.md'));
  put(path.join(drive, 'Users', 'Me', 'Notes', 'Sub', 'Deep.md'));
  const script = put(path.join(base, 'w3-sim', 'winsim.js'), WINSIM);
  const inputs = [
    'C:\\Users\\Me\\Notes\\Plan.md', // a tool path, against a root written with a lower-case drive letter
    'c:\\users\\me\\notes\\PLAN.MD',
    'C:\\USERS\\me\\notes\\sub\\deep.md',
  ];
  const r = spawnSync(process.execPath, ['--no-warnings', script, LIB, drive], {
    encoding: 'utf8', env: { ...process.env, INPUTS: JSON.stringify(inputs) },
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.errors, []);
  const plan = ['c:\\Users\\Me\\Notes\\Plan.md', 'Plan.md'];
  const deep = ['c:\\Users\\Me\\Notes\\Sub\\Deep.md', 'Sub/Deep.md'];
  assert.deepEqual(out.walked, [plan, deep]);
  assert.deepEqual(out.resolved, [plan, plan, deep]);
});

test('walk-4: a name that starts with ".." is inside its folder', () => {
  const root = path.join(base, 'w4');
  put(path.join(root, '..plan.md'));
  put(path.join(root, '..drafts', 'a.md'));
  assert.ok(config.isUnder(path.join(root, '..plan.md'), root));
  assert.ok(config.isUnder(path.join(root, '..drafts', 'a.md'), root));
  assert.ok(!config.isUnder(path.join(root, '..', 'w4x', 'a.md'), root));
  assert.ok(!config.isUnder(path.dirname(root), root));
  assert.ok(config.inScope(norm({ scopes: [root] }), path.join(root, '..drafts')));
  const cfg = norm({ sources: [{ name: 'n', kind: 'dir', root, recursive: true }] });
  const d = deny.makeDeny(cfg);
  assert.deepEqual(rels(walk.walkSources(cfg, d, {})), ['..drafts/a.md', '..plan.md']);
  assert.equal(walk.resolveFile(cfg, path.join(root, '..plan.md'), d).rel, '..plan.md');
  assert.equal(walk.resolveFile(cfg, path.join(root, '..drafts', 'a.md'), d).rel, '..drafts/a.md');
});

test('walk-5: a folder that cannot be read is recorded like a bound; one that vanished is not', () => {
  const root = path.join(base, 'w5');
  put(path.join(root, 'a.md'));
  put(path.join(root, 'team', 'b.md'));
  put(path.join(root, 'gone', 'c.md'));
  const fail = new Map([[path.join(root, 'team'), 'EACCES'], [path.join(root, 'gone'), 'ENOENT']]);
  const orig = fs.readdirSync;
  fs.readdirSync = function readdirFailing(p, opts) {
    const code = fail.get(String(p));
    if (code) throw Object.assign(new Error(`${code}: ${p}`), { code });
    return orig.call(this, p, opts);
  };
  try {
    const cfg = norm({ sources: [{ name: 'n', kind: 'dir', root, recursive: true }] });
    const stats = {};
    assert.deepEqual(rels(walk.walkSources(cfg, deny.makeDeny(cfg), stats)), ['a.md']);
    assert.deepEqual(stats.bounds, [{ source: 'n', kind: 'unreadable', at: 'team', code: 'EACCES' }]);
    // A root that can be lstat-ed but not read.
    fail.set(root, 'EPERM');
    const stats2 = {};
    assert.deepEqual(walk.walkSources(cfg, deny.makeDeny(cfg), stats2), []);
    assert.deepEqual(stats2.bounds, [{ source: 'n', kind: 'unreadable', at: '.', code: 'EPERM' }]);
  } finally {
    fs.readdirSync = orig;
  }
});

test('walk-6: a relative path in the config is an error, never resolved against the cwd', () => {
  const cfg = config.normalize({
    indexDir: 'idx',
    scopes: ['proj', '/abs'],
    sources: [
      { name: 'a', kind: 'dir', root: 'notes' },
      { name: 'b', kind: 'file', path: 'x.md' },
      { name: 'c', kind: 'git', repo: 'repos/app' },
      { name: 'd', kind: 'dir', root: '%USERPROFILE%\\notes' },
      { name: 'ok', kind: 'dir', root: '/n' },
    ],
    deny: { allow: ['pub', '/p'], prefixes: ['priv', '/q/*'] },
  }, home);
  const e = cfg.errors.join('\n');
  for (const want of ['indexDir', 'scopes: "proj"', 'source "a"', 'source "b"', 'source "c"', 'source "d"',
    'deny.allow: "pub"', 'deny.prefixes: "priv"']) {
    assert.ok(e.includes(want), `${want} in:\n${e}`);
  }
  assert.equal(cfg.errors.length, 8);
  assert.equal(cfg.indexDir, config.resolvePath('~/.xcue/index'), 'a bad indexDir falls back to the default');
  assert.deepEqual(cfg.scopes, [path.resolve('/abs')]);
  assert.deepEqual(cfg.sources.map((s) => s.name), ['ok']);
  assert.deepEqual(cfg.deny.allow, [path.resolve('/p')]);
  assert.deepEqual(cfg.deny.prefixes, ['/q/*']);
  // "~" and Windows drive and UNC paths stay valid on every platform.
  const ok = config.normalize({
    indexDir: '~/idx', scopes: ['~', 'C:\\work', '\\\\server\\share\\x'],
    sources: [{ name: 'w', kind: 'dir', root: 'D:/Notes' }], deny: { prefixes: ['~/x/*', 'C:/Users/*/private'] },
  }, home);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.scopes.length, 3);
});

test('walk-7: a value of the wrong type is a config error, never thrown, and the default is used', () => {
  let cfg;
  assert.doesNotThrow(() => {
    cfg = config.normalize({
      indexDir: 5,
      sources: [
        { name: 'a', kind: 'dir', root: 5 },
        { name: 'b', kind: 'file', path: ['x'] },
        { name: 'c', kind: 'git', repo: { x: 1 } },
      ],
      limits: { maxFilesPerSource: 'lots', maxDepth: -1 },
      compact: { maxPaths: 'five', skillCutChars: -3, skillCut: 'yes', changedSinceRead: 1 },
      hook: { notifications: 7, typo: 'true', ab: 'no' },
      mask: { email: 'no', phone: 1 },
      deny: { useDefaults: 'false' },
    }, home);
  });
  const e = cfg.errors.join('\n');
  for (const want of ['indexDir', 'source "a"', 'source "b"', 'source "c"', 'limits.maxFilesPerSource',
    'limits.maxDepth', 'compact.maxPaths', 'compact.skillCutChars', 'compact.skillCut', 'compact.changedSinceRead',
    'hook.notifications', 'hook.typo', 'hook.ab', 'mask.email', 'mask.phone', 'deny.useDefaults']) {
    assert.ok(e.includes(want), `${want} in:\n${e}`);
  }
  assert.deepEqual(cfg.sources, []);
  assert.equal(cfg.indexDir, config.resolvePath('~/.xcue/index'));
  assert.deepEqual(cfg.limits, { maxFilesPerSource: 200000, maxDepth: 32 });
  assert.deepEqual(cfg.compact, {
    changedSinceRead: true, maxPaths: 5, skillCut: true, skillCutChars: 20000, maxSkillCuts: 5,
  });
  assert.equal(cfg.hook.notifications, 'off');
  assert.equal(cfg.hook.typo, false);
  assert.equal(cfg.hook.ab, false);
  assert.deepEqual(cfg.mask, { email: true, phone: false });
  assert.equal(cfg.deny.useDefaults, true);
  // A section of the wrong type is reported too.
  const sect = config.normalize({ limits: 5, compact: [], sources: {}, scopes: 'x' }, home);
  for (const want of ['limits', 'compact', 'sources', 'scopes']) {
    assert.ok(sect.errors.some((m) => m.startsWith(want)), `${want} in:\n${sect.errors.join('\n')}`);
  }
  // Valid values pass.
  const good = config.normalize({
    limits: { maxFilesPerSource: 10, maxDepth: 0 }, compact: { maxPaths: 0, skillCutChars: 0, skillCut: false },
    hook: { notifications: 'on', typo: true }, mask: { phone: true },
  }, home);
  assert.deepEqual(good.errors, []);
  // A config file holding such values loads, with errors for doctor.
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ sources: [{ name: 'a', root: 5 }] }));
  assert.ok(config.load().errors.some((m) => m.includes('source "a"')));
  fs.rmSync(path.join(home, 'config.json'));
});

test('walk-8: a glob written with backslashes matches like its slash form', () => {
  assert.equal(deny.matchRel('docs\\*.md', 'docs/a.md'), true);
  assert.equal(deny.matchRel('team\\STATUS*.md', 'team/STATUS-1.md'), true);
  assert.equal(deny.matchRel('team\\STATUS*.md', 'team\\STATUS-1.md'), true);
  assert.equal(deny.matchRel('docs\\*.md', 'a.md'), false);
  assert.equal(deny.matchRel('docs\\*.md', 'docs/sub/a.md'), false);
});

test('walk-9: listing a git source in a partial clone fetches no blobs', () => {
  const src = makeRepo(path.join(base, 'w9', 'src'), { 'a.md': 'a\n', 'b.md': 'b\n', 'big.bin': 'x'.repeat(4096) });
  g(src, ['config', 'uploadpack.allowFilter', 'true']);
  const clone = path.join(base, 'w9', 'clone');
  execFileSync('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', 'file://' + src, clone],
    { stdio: 'ignore' });
  const missing = () => execFileSync('git', ['-C', clone, 'rev-list', '--objects', '--all', '--missing=print'],
    { encoding: 'utf8' }).split('\n').filter((l) => l.startsWith('?')).length;
  const before = missing();
  assert.equal(before, 3, 'the clone has no blobs');
  const cfg = norm({ sources: [{ name: 'p', kind: 'git', repo: clone, ref: 'HEAD' }] });
  const entries = git.gitEntries(cfg.sources[0], deny.makeDeny(cfg), {});
  assert.deepEqual(rels(entries), ['a.md', 'b.md']);
  git.commitTimes(clone, 'HEAD');
  assert.equal(missing(), before, 'the listing and the commit times read no blob');
});

test('walk-10 and D2: includeDirs that has no effect is a warning, not an error', () => {
  const cfg = norm({
    sources: [
      { name: 'flat', kind: 'dir', root: '/a', includeDirs: ['docs'] },
      { name: 'deep', kind: 'dir', root: '/b', includeDirs: ['docs'], recursive: true },
      { name: 'repo', kind: 'git', repo: '/g', includeDirs: ['docs'] },
      { name: 'plain', kind: 'dir', root: '/c' },
    ],
  });
  assert.deepEqual(cfg.errors, []);
  assert.equal(cfg.warnings.length, 2, cfg.warnings.join('\n'));
  assert.ok(cfg.warnings[0].includes('source "flat"') && cfg.warnings[0].includes('recursive'));
  assert.ok(cfg.warnings[1].includes('source "repo"') && cfg.warnings[1].includes('include'));
  assert.deepEqual(norm({}).warnings, []);
  assert.deepEqual(config.normalize(config.TEMPLATE, home).warnings, []);
});

// Since 0.1.1 the memory folders in it pass (owner finding 1); the session data beside them stays denied.
test('walk-11: $CLAUDE_CONFIG_DIR/projects is always denied but for its memory folders, as ~/.claude/projects is', () => {
  const ccfg = path.join(base, 'ccfg');
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = ccfg;
  try {
    const d = deny.makeDeny(norm({}));
    assert.equal(d.check(path.join(ccfg, 'projects', '-home-me-app', 'memory', 'MEMORY.md'), 'MEMORY.md', false), null);
    assert.equal(d.check(path.join(ccfg, 'projects', '-home-me-app', 's1', 'a.md'), 'a.md', false), 'always');
    assert.equal(d.check(path.join(ccfg, 'projects'), '', false), 'always');
    assert.equal(d.check(path.join(os.homedir(), '.claude', 'projects', 'x', 'a.md'), 'a.md', false), 'always');
    assert.equal(d.check(path.join(ccfg, 'CLAUDE.md'), 'CLAUDE.md', false), null);
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = old;
  }
});

// walk-12: on Windows a bare "git" is looked up in the child's cwd first. A relative PATH entry does the same on
// POSIX, which shows that git no longer runs from the caller's cwd.
test('walk-12: git does not run from the caller\'s cwd', { skip: process.platform === 'win32' }, () => {
  const repo = makeRepo(path.join(base, 'w12', 'repo'), { 'a.md': 'a\n' });
  const trap = path.join(base, 'w12', 'project');
  put(path.join(trap, 'git'), '#!/bin/sh\necho ran > "$(dirname "$0")/ran"\nexit 3\n');
  fs.chmodSync(path.join(trap, 'git'), 0o755);
  const oldCwd = process.cwd();
  const oldPath = process.env.PATH;
  process.chdir(trap);
  process.env.PATH = '.' + path.delimiter + oldPath;
  let items;
  try {
    items = git.lsTree(repo, 'HEAD');
  } finally {
    process.chdir(oldCwd);
    process.env.PATH = oldPath;
  }
  assert.ok(!fs.existsSync(path.join(trap, 'ran')), 'the git in the cwd ran');
  assert.deepEqual(items.map((i) => i.path), ['a.md']);
});
