'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { rmTree } = require('./portable');

let base;
let home;
let repo;
let config;
let deny;
let git;
let headBefore;
let statusBefore;
const catCalls = [];

const NL_NAME = 'new\nline.md';
const UNI_NAME = 'ünïcödé 文档.md';

function g(args, env = {}) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

function write(rel, text) {
  const f = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

// Puts a file into the index by git plumbing only: the content goes into the object store and the name into the
// index, and nothing is written to the checkout. Windows cannot hold a newline in a file name, nor make a symlink
// without a privilege, so those two fixture files exist only in the commits; the code under test reads commits, so
// the -z parsing of such names is still tested on every platform (owner finding 6). core.protectNTFS (on by default
// in Git for Windows) refuses a control character in an index path because it could not be checked out; nothing is
// checked out here. skip-worktree keeps the file that is not on disk out of git status.
function stage(name, content, mode = '100644') {
  const sha = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: content, encoding: 'utf8' })
    .trim();
  g(['-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `${mode},${sha},${name}`]);
  g(['-c', 'core.protectNTFS=false', 'update-index', '--skip-worktree', '--', name]);
}

function commitAt(iso, msg) {
  g(['add', '-A']);
  g(['commit', '-q', '-m', msg], { GIT_COMMITTER_DATE: iso, GIT_AUTHOR_DATE: iso });
}

test.before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  home = path.join(base, 'home');
  repo = path.join(base, 'repo');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  process.env.XCUE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
  config = require('../scripts/lib/config');
  deny = require('../scripts/lib/deny');
  // Count the cat-file processes and the ids each one gets; git.js takes execFileSync when it is loaded.
  const cp = require('child_process');
  const orig = cp.execFileSync;
  cp.execFileSync = function counted(file, args, opts) {
    if (Array.isArray(args) && args.includes('cat-file')) catCalls.push(String(opts.input).split('\n').length - 1);
    return orig.call(this, file, args, opts);
  };
  git = require('../scripts/lib/git');
  cp.execFileSync = orig;

  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', repo]);
  write('a b.md', 'first\n');
  stage(NL_NAME, 'newline name\n');
  write(UNI_NAME, 'unicode name\n');
  write('docs/guide.md', 'guide\n');
  write('docs/tool.sh', '#!/bin/sh\n# usage\n');
  write('node_modules/pkg/README.md', 'dep\n');
  write('node_modules/pkg/other.md', 'dep\n');
  write('secret-notes.md', 'x\n');
  write('code.js', 'x\n');
  commitAt('2026-01-01T00:00:00Z', 'one');
  g(['tag', 'v1']);
  write('a b.md', 'first\nsecond\n');
  // A symlink as git stores one: mode 120000, the target as the blob.
  stage('link.md', 'a b.md', '120000');
  commitAt('2026-02-01T00:00:00Z', 'two');
  g(['commit', '-q', '--allow-empty', '-m', 'empty'], { GIT_COMMITTER_DATE: '2026-03-01T00:00:00Z' });
  headBefore = g(['rev-parse', 'HEAD']).trim();
  statusBefore = g(['status', '--porcelain', '-z']);
});

test.after(() => {
  try {
    // Nothing the module ran changed the checkout (checked when the fixture was made at all).
    if (headBefore !== undefined) {
      assert.equal(g(['rev-parse', 'HEAD']).trim(), headBefore);
      assert.equal(g(['status', '--porcelain', '-z']), statusBefore);
      assert.equal(statusBefore, '');
    }
  } finally {
    if (base) rmTree(base);
  }
});

function blobOf(ref, rel) {
  return g(['rev-parse', `${ref}:${rel}`]).trim();
}

test('lsTree lists blobs with -z, unusual names intact', () => {
  const items = git.lsTree(repo, 'HEAD');
  const byPath = new Map(items.map((i) => [i.path, i]));
  for (const p of ['a b.md', NL_NAME, UNI_NAME, 'docs/guide.md', 'docs/tool.sh', 'node_modules/pkg/README.md']) {
    assert.ok(byPath.has(p), JSON.stringify(p));
  }
  // The names were read from the commit: neither the newline name nor the link is in the checkout.
  assert.deepEqual(fs.readdirSync(repo).filter((n) => n.includes('\n') || n === 'link.md'), []);
  const ab = byPath.get('a b.md');
  assert.equal(ab.blob, blobOf('HEAD', 'a b.md'));
  // ls-tree runs without -l: a size would make git read every blob (and fetch each one in a partial clone).
  assert.equal(ab.size, null);
  assert.equal(byPath.get('link.md').mode, '120000');
  // At another ref
  const old = new Map(git.lsTree(repo, 'v1').map((i) => [i.path, i]));
  assert.equal(old.get('a b.md').blob, blobOf('v1', 'a b.md'));
  assert.ok(!old.has('link.md'));
  assert.throws(() => git.lsTree(repo, '--output=x'), /invalid git ref/);
  assert.throws(() => git.lsTree(repo, 'no-such-ref'));
});

test('catFiles reads blob contents, missing ids left out', () => {
  const items = git.lsTree(repo, 'HEAD');
  const nl = items.find((i) => i.path === NL_NAME);
  const uni = items.find((i) => i.path === UNI_NAME);
  const missing = '0123456789abcdef0123456789abcdef01234567';
  const map = git.catFiles(repo, [nl.blob, uni.blob, missing, nl.blob]);
  assert.equal(map.size, 2);
  assert.equal(map.get(nl.blob).toString('utf8'), 'newline name\n');
  assert.equal(map.get(uni.blob).toString('utf8'), 'unicode name\n');
  assert.equal(git.catFiles(repo, []).size, 0);
});

test('catFiles batches more than 500 blobs', () => {
  // Objects go straight into the object store from files outside the checkout, so the checkout stays clean.
  const dir = path.join(base, 'blobs');
  fs.mkdirSync(dir);
  const texts = [];
  const files = [];
  for (let i = 0; i < 1100; i++) {
    texts.push(`blob number ${i}\n${'x'.repeat(i % 7)}`);
    files.push(path.join(dir, `b${i}.txt`));
    fs.writeFileSync(files[i], texts[i]);
  }
  const ids = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin-paths'], {
    input: files.join('\n') + '\n', encoding: 'utf8',
  }).trim().split('\n');
  assert.equal(ids.length, 1100);
  catCalls.length = 0;
  const map = git.catFiles(repo, ids);
  assert.deepEqual(catCalls, [500, 500, 100]);
  assert.equal(map.size, 1100);
  ids.forEach((id, i) => assert.equal(map.get(id).toString('utf8'), texts[i]));
});

test('commitTimes gives the latest commit per path', () => {
  const times = git.commitTimes(repo, 'HEAD');
  assert.equal(times.get('a b.md'), Date.parse('2026-02-01T00:00:00Z'));
  assert.equal(times.get('docs/guide.md'), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(times.get(NL_NAME), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(times.get(UNI_NAME), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(times.get('link.md'), Date.parse('2026-02-01T00:00:00Z'));
  const old = git.commitTimes(repo, 'v1');
  assert.equal(old.get('a b.md'), Date.parse('2026-01-01T00:00:00Z'));
  assert.ok(!old.has('link.md'));
});

test('gitEntries: include, headers, deny on <repo>/<rel>, links skipped', () => {
  const cfg = config.normalize({
    indexDir: path.join(home, 'index'),
    sources: [{ name: 'app', kind: 'git', repo, ref: 'HEAD', headers: ['*.sh'] }],
  }, home);
  const src = cfg.sources[0];
  const stats = {};
  const entries = git.gitEntries(src, deny.makeDeny(cfg), stats);
  const rels = entries.map((e) => e.rel).sort();
  // A name with a newline is denied (0.1.2): it would reach the session as more than a path.
  assert.deepEqual(rels, ['a b.md', 'docs/guide.md', 'docs/tool.sh', UNI_NAME].sort());
  assert.deepEqual(stats.denied, { dirNames: 1, nameAny: 1, unsafeName: 1 });
  assert.deepEqual(stats.files, { app: 4 });
  const ab = entries.find((e) => e.rel === 'a b.md');
  assert.deepEqual(ab, {
    source: 'app', sourceName: 'app', kind: 'git', repo, ref: 'HEAD', rel: 'a b.md', abs: `${repo}@HEAD:a b.md`,
    blob: blobOf('HEAD', 'a b.md'), size: null, isHeader: false,
  });
  assert.equal(entries.find((e) => e.rel === 'docs/tool.sh').isHeader, true);

  // A prefix rule on the repo path denies by absolute path.
  const cfg2 = config.normalize({
    indexDir: path.join(home, 'index'),
    deny: { prefixes: [path.join(repo, 'docs')] },
    sources: [{ name: 'app', kind: 'git', repo, ref: 'v1' }],
  }, home);
  const stats2 = {};
  const e2 = git.gitEntries(cfg2.sources[0], deny.makeDeny(cfg2), stats2);
  assert.deepEqual(e2.map((e) => e.rel).sort(), ['a b.md', UNI_NAME].sort());
  assert.equal(e2[0].abs.startsWith(`${repo}@v1:`), true);
  assert.deepEqual(stats2.denied, { prefixes: 1, dirNames: 1, nameAny: 1, unsafeName: 1 });
});
