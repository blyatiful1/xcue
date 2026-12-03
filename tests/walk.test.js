'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { linkDir, tryLinkFile, NO_FILE_LINKS, rmTree } = require('./portable');

let base;
let home;
let docs;
let config;
let deny;
let walk;
// Whether this machine lets the suite make file symlinks (Windows needs a privilege for them; junctions need none).
let fileLinks;

function write(rel, text = '# t\n') {
  const f = path.join(docs, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
}

test.before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  home = path.join(base, 'home');
  docs = path.join(base, 'docs');
  fs.mkdirSync(home);
  process.env.XCUE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
  config = require('../scripts/lib/config');
  deny = require('../scripts/lib/deny');
  walk = require('../scripts/lib/walk');

  write('a.md');
  write('b.txt');
  write('tool.sh', '#!/bin/sh\n# usage: tool\n');
  write('secret-plan.md');
  write('notes-token.md');
  write('JOURNAL-2026.md');
  write('sub/c.md');
  write('sub/deep/d.md');
  write('other/e.md');
  write('node_modules/x.md');
  write('archive-old/y.md');
  write('archive-old/z.md');
  linkDir(path.join(docs, 'sub'), path.join(docs, 'link-dir'));
  fs.writeFileSync(path.join(base, 'single.md'), 'x');
  // Without the right to make file links the cases that need one skip; the folder link (a junction) is always here.
  fileLinks = tryLinkFile(path.join(docs, 'a.md'), path.join(docs, 'link.md'))
    && tryLinkFile(path.join(base, 'single.md'), path.join(base, 'single-link.md'));
});

test.after(() => {
  rmTree(base);
});

function setup(sources, extra = {}) {
  const cfg = config.normalize({ indexDir: path.join(home, 'index'), sources, ...extra }, home);
  assert.deepEqual(cfg.errors, []);
  return { cfg, d: deny.makeDeny(cfg) };
}

function run(sources, extra) {
  const { cfg, d } = setup(sources, extra);
  const stats = {};
  const entries = walk.walkSources(cfg, d, stats);
  return { entries, stats, rels: entries.map((e) => e.rel).sort(), cfg, d };
}

test('not recursive by default; include, headers and deny on files', () => {
  const { entries, stats, rels } = run([{ name: 'notes', kind: 'dir', root: docs, headers: ['*.sh'] }]);
  assert.deepEqual(rels, ['JOURNAL-2026.md', 'a.md', 'tool.sh']);
  assert.deepEqual(stats.denied, { nameAny: 1, fileNames: 1 });
  assert.deepEqual(stats.bounds, []);
  assert.deepEqual(stats.files, { notes: 3 });
  const a = entries.find((e) => e.rel === 'a.md');
  const st = fs.statSync(path.join(docs, 'a.md'));
  assert.deepEqual(a, {
    source: 'notes', sourceName: 'notes', kind: 'file', abs: path.join(docs, 'a.md'), rel: 'a.md', root: docs,
    isHeader: false, size: st.size, mtimeMs: st.mtimeMs,
  });
  assert.equal(entries.find((e) => e.rel === 'tool.sh').isHeader, true);
});

test('recursive: denied folders counted once and not entered, links never followed', () => {
  const { entries, stats, rels } = run([{ name: 'notes', kind: 'dir', root: docs, recursive: true }]);
  assert.deepEqual(rels, ['JOURNAL-2026.md', 'a.md', 'other/e.md', 'sub/c.md', 'sub/deep/d.md']);
  assert.deepEqual(stats.denied, { nameAny: 1, fileNames: 1, dirNames: 2 });
  assert.ok(!entries.some((e) => e.abs.includes('link')));
  assert.equal(entries.find((e) => e.rel === 'sub/deep/d.md').abs, path.join(docs, 'sub', 'deep', 'd.md'));
});

test('deny.allow under a denied prefix: the folders on the way are entered, their own files stay denied', () => {
  const { rels, stats, cfg, d } = run([{ name: 'notes', kind: 'dir', root: docs, recursive: true }],
    { deny: { prefixes: [path.join(docs, 'sub')], allow: [path.join(docs, 'sub', 'deep')] } });
  assert.deepEqual(rels, ['JOURNAL-2026.md', 'a.md', 'other/e.md', 'sub/deep/d.md']);
  assert.deepEqual(stats.denied, { nameAny: 1, fileNames: 1, dirNames: 2, prefixes: 1 });
  assert.ok(walk.resolveFile(cfg, path.join(docs, 'sub', 'deep', 'd.md'), d));
  assert.equal(walk.resolveFile(cfg, path.join(docs, 'sub', 'c.md'), d), null);
});

test('a header glob does not make an included file a header', () => {
  const { entries } = run([{ name: 'n', kind: 'dir', root: docs, headers: ['*.md', '*.sh'] }]);
  assert.equal(entries.find((e) => e.rel === 'a.md').isHeader, false);
  assert.equal(entries.find((e) => e.rel === 'tool.sh').isHeader, true);
});

test('includeDirs limits the folders entered at the root', () => {
  const { rels } = run([{ name: 'n', kind: 'dir', root: docs, recursive: true, includeDirs: ['su*'] }]);
  assert.deepEqual(rels, ['JOURNAL-2026.md', 'a.md', 'sub/c.md', 'sub/deep/d.md']);
});

test('maxDepth stops that depth and is recorded once', () => {
  const { rels, stats } = run([{ name: 'n', kind: 'dir', root: docs, recursive: true }],
    { limits: { maxDepth: 1, maxFilesPerSource: 1000 } });
  assert.deepEqual(rels, ['JOURNAL-2026.md', 'a.md', 'other/e.md', 'sub/c.md']);
  assert.deepEqual(stats.bounds, [{ source: 'n', kind: 'depth', at: 'sub/deep' }]);
});

test('maxFilesPerSource stops the source and is recorded; other sources go on', () => {
  const { rels, stats } = run([
    { name: 'n', kind: 'dir', root: docs, recursive: true },
    { name: 'one', kind: 'file', path: path.join(base, 'single.md') },
  ], { limits: { maxDepth: 32, maxFilesPerSource: 3 } });
  // Files seen in name order: JOURNAL-2026.md, a.md, b.txt; the fourth stops the source.
  assert.deepEqual(rels, ['JOURNAL-2026.md', 'a.md', 'single.md']);
  assert.deepEqual(stats.bounds, [{ source: 'n', kind: 'files', at: 'notes-token.md' }]);
  assert.deepEqual(stats.files, { n: 2, one: 1 });
});

test('sourceByName gives matching files another source name', () => {
  const { entries } = run([{ name: 'notes', kind: 'dir', root: docs, sourceByName: { 'JOURNAL*.md': 'journal' } }]);
  const j = entries.find((e) => e.rel === 'JOURNAL-2026.md');
  assert.equal(j.source, 'journal');
  assert.equal(j.sourceName, 'notes');
  assert.equal(entries.find((e) => e.rel === 'a.md').source, 'notes');
});

test('file sources: entry, deny and missing files', () => {
  const single = path.join(base, 'single.md');
  const { entries, stats } = run([
    { name: 'one', kind: 'file', path: single },
    { name: 'gone', kind: 'file', path: path.join(base, 'missing.md') },
    { name: 'tok', kind: 'file', path: path.join(docs, 'notes-token.md') },
  ]);
  const st = fs.statSync(single);
  assert.deepEqual(entries, [{
    source: 'one', sourceName: 'one', kind: 'file', abs: single, rel: 'single.md', root: base, isHeader: false,
    size: st.size, mtimeMs: st.mtimeMs,
  }]);
  assert.deepEqual(stats.denied, { fileNames: 1 });
  assert.deepEqual(stats.files, { one: 1, gone: 0, tok: 0 });
});

// A test of its own, so a machine that cannot make file links skips only this (owner finding 6).
test('file links: a linked file source is denied as a symlink, a linked file in a folder is no doc', (t) => {
  if (!fileLinks) {
    t.skip(NO_FILE_LINKS);
    return;
  }
  const { entries, stats } = run([
    { name: 'one', kind: 'file', path: path.join(base, 'single.md') },
    { name: 'linked', kind: 'file', path: path.join(base, 'single-link.md') },
  ]);
  assert.deepEqual(entries.map((e) => e.source), ['one']);
  assert.deepEqual(stats.denied, { symlink: 1 });
  assert.deepEqual(stats.files, { one: 1, linked: 0 });
  const { cfg, d } = setup([{ name: 'notes', kind: 'dir', root: docs, recursive: true }]);
  assert.equal(walk.resolveFile(cfg, path.join(docs, 'link.md'), d), null, 'a link');
  assert.ok(fs.lstatSync(path.join(docs, 'link.md')).isSymbolicLink());
});

test('a root under XCUE_HOME is always denied; a linked root is not followed', () => {
  fs.mkdirSync(path.join(home, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(home, 'notes', 'q.md'), 'x');
  linkDir(docs, path.join(base, 'docs-link'));
  const { entries, stats } = run([
    { name: 'h', kind: 'dir', root: path.join(home, 'notes') },
    { name: 'l', kind: 'dir', root: path.join(base, 'docs-link') },
  ]);
  assert.deepEqual(entries, []);
  assert.deepEqual(stats.denied, { always: 1, symlink: 1 });
});

test('a file reachable from two sources belongs to the first', () => {
  const { entries } = run([
    { name: 'sub', kind: 'dir', root: path.join(docs, 'sub') },
    { name: 'all', kind: 'dir', root: docs, recursive: true },
  ]);
  const c = entries.filter((e) => e.abs === path.join(docs, 'sub', 'c.md'));
  assert.equal(c.length, 1);
  assert.equal(c[0].source, 'sub');
  assert.equal(c[0].rel, 'c.md');
});

test('stats are added to, not replaced', () => {
  const { cfg, d } = setup([{ name: 'n', kind: 'dir', root: docs }]);
  const stats = { denied: { nameAny: 5 }, bounds: [], files: {} };
  walk.walkSources(cfg, d, stats);
  assert.equal(stats.denied.nameAny, 6);
});

test('resolveFile follows the walk rules', () => {
  const { cfg, d } = setup([
    { name: 'notes', kind: 'dir', root: docs, recursive: true, headers: ['*.sh'], includeDirs: ['sub', 'node_modules'],
      sourceByName: { 'JOURNAL*.md': 'journal' } },
    { name: 'one', kind: 'file', path: path.join(base, 'single.md') },
    { name: 'flat', kind: 'dir', root: path.join(base, 'flat') },
  ]);
  const r = (p) => walk.resolveFile(cfg, p, d);
  const a = r(path.join(docs, 'a.md'));
  assert.equal(a.rel, 'a.md');
  assert.equal(a.source, 'notes');
  assert.equal(a.isHeader, false);
  assert.equal(r(path.join(docs, 'tool.sh')).isHeader, true);
  assert.equal(r(path.join(docs, 'JOURNAL-2026.md')).source, 'journal');
  assert.equal(r(path.join(docs, 'sub', 'deep', 'd.md')).rel, 'sub/deep/d.md');
  // Relative input is resolved.
  assert.equal(r(path.relative(process.cwd(), path.join(docs, 'sub', 'c.md'))).rel, 'sub/c.md');

  assert.equal(r(path.join(docs, 'b.txt')), null, 'not included');
  assert.equal(r(path.join(docs, 'secret-plan.md')), null, 'denied file');
  assert.equal(r(path.join(docs, 'node_modules', 'x.md')), null, 'denied folder');
  assert.equal(r(path.join(docs, 'other', 'e.md')), null, 'not in includeDirs');
  assert.equal(r(path.join(docs, 'link-dir', 'c.md')), null, 'through a link');
  assert.equal(r(path.join(docs, 'missing.md')), null, 'missing');
  assert.equal(r(path.join(base, 'elsewhere.md')), null, 'outside every source');
  assert.equal(r(docs), null, 'the root itself');
  assert.equal(r(''), null);

  const one = r(path.join(base, 'single.md'));
  assert.equal(one.source, 'one');
  assert.equal(one.rel, 'single.md');
  assert.equal(one.root, base);

  fs.mkdirSync(path.join(base, 'flat', 'inner'), { recursive: true });
  fs.writeFileSync(path.join(base, 'flat', 'top.md'), 'x');
  fs.writeFileSync(path.join(base, 'flat', 'inner', 'low.md'), 'x');
  assert.equal(r(path.join(base, 'flat', 'top.md')).source, 'flat');
  assert.equal(r(path.join(base, 'flat', 'inner', 'low.md')), null, 'not recursive');

  const deep = setup([{ name: 'n', kind: 'dir', root: docs, recursive: true }], { limits: { maxDepth: 1 } });
  assert.equal(walk.resolveFile(deep.cfg, path.join(docs, 'sub', 'c.md'), deep.d).rel, 'sub/c.md');
  assert.equal(walk.resolveFile(deep.cfg, path.join(docs, 'sub', 'deep', 'd.md'), deep.d), null, 'too deep');
});

test('resolveFile agrees with the walk on every fixture file', () => {
  const sources = [{ name: 'notes', kind: 'dir', root: docs, recursive: true, headers: ['*.sh'] }];
  const { entries, cfg, d } = run(sources);
  const all = [];
  const visit = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else all.push(p);
    }
  };
  visit(docs);
  const walked = new Set(entries.map((e) => e.abs));
  for (const p of all) {
    const e = walk.resolveFile(cfg, p, d);
    assert.equal(!!e, walked.has(p), p);
  }
});
