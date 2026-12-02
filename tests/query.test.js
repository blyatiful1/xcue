'use strict';
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const log = require('../scripts/lib/log');
const query = require('../scripts/lib/query');
const { caseFolds, rmTree } = require('./portable');

delete process.env.XCUE_DRY;

const DAY = 24 * 3600 * 1000;

// A fresh XCUE_HOME with its own config and indexDir; sources live next to it, outside the always-denied home.
function setup(t, raw = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  fs.mkdirSync(home);
  fs.mkdirSync(notes);
  process.env.XCUE_HOME = home;
  const env = { base, home, notes };
  env.raw = {
    indexDir: path.join(home, 'index'),
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }],
    ...raw,
  };
  env.reload = (patch = {}) => {
    env.raw = { ...env.raw, ...patch };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(env.raw));
    env.cfg = config.load();
    return env.cfg;
  };
  env.hook = (patch) => env.reload({ hook: { ...(env.raw.hook || {}), ...patch } });
  env.reload();
  env.file = (rel) => path.join(notes, ...rel.split('/'));
  env.write = (rel, text, mtimeMs) => {
    const f = env.file(rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    if (mtimeMs) fs.utimesSync(f, mtimeMs / 1000, mtimeMs / 1000);
    return f;
  };
  env.pass = () => {
    const r = indexer.runPass(env.cfg, { quiet: true });
    assert.deepEqual(r.errors, []);
    return r;
  };
  env.withDb = (fn) => {
    const db = store.openRead(store.dbPath(env.cfg));
    try { return fn(db); } finally { db.close(); }
  };
  env.search = (text, opts = {}) => env.withDb((db) => query.search(db, env.cfg, text, opts));
  env.exec = (sql, ...args) => {
    const db = store.openWrite(store.dbPath(env.cfg));
    try { db.prepare(sql).run(...args); } finally { db.close(); }
  };
  env.paths = (res) => res.hits.map((h) => path.relative(notes, h.path).split(path.sep).join('/'));
  t.after(() => {
    delete process.env.XCUE_DRY;
    rmTree(base);
  });
  return env;
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
}

test('OR mode matches any form, exact mode needs every token', (t) => {
  const e = setup(t);
  e.write('both.md', '# Both\n\nquokka wombat together\n');
  e.write('one.md', '# One\n\nonly the quokka here\n');
  e.write('none.md', '# None\n\nnothing relevant\n');
  e.pass();
  const or = e.search('quokka wombat');
  assert.deepEqual(or.hits.length, 2);
  assert.equal(e.paths(or)[0], 'both.md');
  assert.deepEqual(new Set(e.paths(or)), new Set(['both.md', 'one.md']));
  const ex = e.search('quokka wombat', { exact: true });
  assert.deepEqual(e.paths(ex), ['both.md']);
  // Exact mode keeps stop words, so they must be present too.
  assert.deepEqual(e.paths(e.search('only the quokka', { exact: true })), ['one.md']);
  assert.equal(e.search('the quokka wombat', { exact: true }).silent, 'no-hits');
});

test('exact mode: a hex id with a digit also matches as a prefix', (t) => {
  const e = setup(t);
  e.write('commit.md', '# Merge\n\nmerged as 8450a841c0ffee1234 yesterday\n');
  e.pass();
  assert.deepEqual(e.paths(e.search('8450a84', { exact: true })), ['commit.md']);
  // The OR query has no prefix match.
  assert.equal(e.search('8450a84').silent, 'no-hits');
});

test('budget: forms sorted by df, taken while the sum stays within hook.budget, at most 32', (t) => {
  const e = setup(t);
  for (let i = 0; i < 6; i++) e.write(`c${i}.md`, `# C${i}\n\ncommonterm ${i < 3 ? 'midterm' : ''} filler\n`);
  e.write('rare.md', '# R\n\nrareterm commonterm midterm\n');
  e.pass();
  // df: rareterm 1, midterm 4, commonterm 7.
  let r = e.search('commonterm midterm rareterm');
  assert.deepEqual(r.selected, ['rareterm', 'midterm', 'commonterm']);
  e.hook({ budget: 5 });
  r = e.search('commonterm midterm rareterm');
  assert.deepEqual(r.selected, ['rareterm', 'midterm']);
  assert.deepEqual(r.forms, ['commonterm', 'midterm', 'rareterm']);
  e.hook({ budget: 0 });
  r = e.search('commonterm midterm rareterm');
  // The rarest form is always taken.
  assert.deepEqual(r.selected, ['rareterm']);
  assert.deepEqual(e.paths(r), ['rare.md']);
  e.hook({ budget: 300000 });
  const many = Array.from({ length: 40 }, (_, i) => 'word' + String.fromCharCode(97 + (i % 26)) + Math.floor(i / 26)).join(' ');
  r = e.search(many);
  assert.equal(r.forms.length, 40);
  assert.equal(r.selected.length, query.MAX_FORMS);
});

test('ranking: superseded after current, tool_date newest first, missing last', (t) => {
  const e = setup(t);
  const now = Date.now();
  // Same token counts, so the same BM25 score: tool_date decides.
  e.write('aa1.md', '# T\n\npangolin alpha one\n', now - 3 * DAY);
  e.write('aa2.md', '# T\n\npangolin alpha two\n', now - 1 * DAY);
  e.write('aa3.md', '# T\n\npangolin alpha six\n', now - 2 * DAY);
  e.pass();
  let r = e.search('pangolin');
  assert.equal(new Set(r.hits.map((h) => h.score)).size, 1);
  assert.deepEqual(e.paths(r), ['aa2.md', 'aa3.md', 'aa1.md']);
  const aa2 = r.hits[0];
  e.exec('UPDATE chunk SET tool_date = NULL WHERE doc = ?', aa2.docId);
  r = e.search('pangolin');
  assert.deepEqual(e.paths(r), ['aa3.md', 'aa1.md', 'aa2.md']);

  // A superseded doc that scores better still ranks after the current ones.
  e.write('old.md', '---\nsuperseded_by: aa2.md\n---\n\npangolin pangolin pangolin\n', now);
  e.pass();
  r = e.search('pangolin');
  assert.equal(e.paths(r).at(-1), 'old.md');
  assert.equal(r.hits.at(-1).superseded, true);
  const cur = e.search('pangolin pangolin');
  assert.ok(cur.hits.every((h, i) => i === cur.hits.length - 1 || !h.superseded));
});

test('cmpToolDate: a date-only value counts as 00:00, missing sorts last', () => {
  assert.ok(query.cmpToolDate('2026-03-05 10:00', '2026-03-05') < 0);
  assert.ok(query.cmpToolDate('2026-03-05', '2026-03-05 00:01') > 0);
  assert.equal(query.cmpToolDate('2026-03-05', '2026-03-05 00:00'), 0);
  assert.ok(query.cmpToolDate(null, '2020-01-01') > 0);
  assert.ok(query.cmpToolDate('2020-01-01', '') < 0);
});

test('best chunk per doc', (t) => {
  const e = setup(t, { chunk: { chars: 120, overlap: 10, minChars: 40 } });
  const sections = [
    '# One\n\nfirst section mentions axolotl once and then talks about other things at some length here.',
    '# Two\n\nsecond section says axolotl axolotl axolotl axolotl, the best match by far in this file.',
    '# Three\n\nthird section mentions axolotl once more, among many other unrelated words to pad.',
  ];
  e.write('long.md', sections.join('\n\n') + '\n');
  e.write('short.md', '# S\n\naxolotl\n');
  e.pass();
  const chunks = e.withDb((db) => db.prepare('SELECT count(*) AS n FROM chunk c JOIN doc d ON d.id = c.doc WHERE d.relpath = ?').get('long.md').n);
  assert.ok(chunks >= 3);
  const r = e.search('axolotl');
  assert.equal(r.hits.length, 2);
  assert.equal(new Set(r.hits.map((h) => h.docId)).size, 2);
  const long = r.hits.find((h) => h.relpath === 'long.md');
  assert.equal(long.start, 5);
});

test('filters: since, path part and source', (t) => {
  const e = setup(t);
  const other = path.join(e.base, 'other');
  fs.mkdirSync(other);
  e.reload({ sources: [...e.raw.sources, { name: 'other', kind: 'dir', root: other }] });
  const march5 = Date.UTC(2026, 2, 5, 10, 0);
  // Two folders whose names differ only in case, so the path part is shown to match without case. A file system
  // that folds case (NTFS, APFS) makes them one folder, Area, and the test then checks that the filter still finds
  // both docs (owner finding 6). Probed, not taken from the platform.
  const late = caseFolds(e.notes) ? 'Area/late.md' : 'area/late.md';
  e.write('Area/Early.md', '# E\n\nnarwhal early\n', Date.UTC(2026, 0, 10, 8, 0));
  e.write('area/late.md', '# L\n\nnarwhal late\n', march5);
  fs.writeFileSync(path.join(other, 'x.md'), '# X\n\nnarwhal elsewhere\n');
  e.pass();
  assert.equal(e.search('narwhal').hits.length, 3);
  assert.deepEqual(e.paths(e.search('narwhal', { since: '2026-03-05' })).sort(), ['../other/x.md', late]);
  assert.deepEqual(e.paths(e.search('narwhal', { since: '2026-03-05 10:00' })).sort(), ['../other/x.md', late]);
  assert.deepEqual(e.paths(e.search('narwhal', { since: '2026-03-05 10:01', source: 'notes' })), []);
  assert.deepEqual(e.paths(e.search('narwhal', { pathPart: 'AREA/' })).sort(), ['Area/Early.md', late]);
  assert.deepEqual(e.paths(e.search('narwhal', { pathPart: 'early' })), ['Area/Early.md']);
  assert.deepEqual(e.search('narwhal', { source: 'other' }).hits.map((h) => h.source), ['other']);
  assert.equal(e.search('narwhal', { source: 'nope' }).silent, 'no-hits');
  // find takes the first k.
  assert.equal(e.search('narwhal', { k: 2 }).hits.length, 2);
});

test('silence: no forms, no rare form, no hits, FTS error, no index', (t) => {
  const e = setup(t);
  for (let i = 0; i < 25; i++) e.write(`d${i}.md`, `# D\n\nubiquitous filler ${i}\n`);
  e.pass();
  assert.equal(query.run(e.cfg, 'anything').silent, 'no-hits');
  let r = e.search('the and of it', { mode: 'hook' });
  assert.equal(r.silent, 'no-forms');
  assert.deepEqual(r.hits, []);
  // 25 chunks contain it: df 25 > max(20, 1% of 25).
  r = e.search('ubiquitous', { mode: 'hook' });
  assert.equal(r.silent, 'no-rare');
  assert.deepEqual(r.rare, []);
  // find has no rare rule.
  assert.equal(e.search('ubiquitous').hits.length, 25);
  e.hook({ rareDf: 1 });
  assert.equal(e.search('ubiquitous', { mode: 'hook' }).silent, null);
  r = e.search('nonexistentword', { mode: 'hook' });
  assert.equal(r.silent, 'no-hits');
  assert.deepEqual(r.rare, ['nonexistentword']);

  // An FTS error is logged with where = fts-error and makes the hook silent.
  const failing = e.withDb((db) => {
    const proxy = {
      prepare(sql) {
        if (sql.includes('bm25')) return { all() { throw new Error('fts5: simulated failure'); } };
        return db.prepare(sql);
      },
      exec: (sql) => db.exec(sql),
    };
    return query.search(proxy, e.cfg, 'filler', { mode: 'hook' });
  });
  assert.equal(failing.silent, 'fts-error');
  assert.match(failing.error, /simulated failure/);
  const errors = log.readErrors(e.home).filter((x) => x.where === 'fts-error');
  assert.equal(errors.length, 1);

  rmTree(e.cfg.indexDir);
  assert.equal(query.run(e.cfg, 'filler', { mode: 'hook' }).silent, 'no-index');
});

test('hook mode keeps only hits that contain a rare form', (t) => {
  const e = setup(t);
  for (let i = 0; i < 24; i++) e.write(`c${i}.md`, `# C\n\nfrequentword padding ${i}\n`);
  e.write('target.md', '# T\n\nfrequentword okapiword\n');
  e.write('target2.md', '# T\n\nokapiword alone\n');
  e.pass();
  const hook = e.search('frequentword okapiword', { mode: 'hook' });
  assert.deepEqual(hook.rare, ['okapiword']);
  assert.deepEqual(hook.selected, ['okapiword', 'frequentword']);
  assert.deepEqual(new Set(e.paths(hook)), new Set(['target.md', 'target2.md']));
  assert.equal(e.paths(hook)[0], 'target.md');
  const find = e.search('frequentword okapiword');
  assert.equal(find.hits.length, 26);
});

test('exactId marks hits holding an id form as a whole token', (t) => {
  const e = setup(t);
  e.write('ver.md', '# Release notes\n\nshipped release 0.9.0 today\n');
  e.write('other.md', '# Other\n\nanother release without a number\n');
  e.write('path.md', '# Paths\n\nsee docs/guide.md for the release\n');
  e.pass();
  const r = e.search('release 0.9.0 docs/guide.md', { mode: 'hook' });
  const by = Object.fromEntries(r.hits.map((h) => [h.relpath, h.exactId]));
  assert.deepEqual(by, { 'ver.md': true, 'other.md': false, 'path.md': true });
  assert.ok(r.hits.every((h) => typeof h.exactId === 'boolean'));
});

test('freshness: an edited file is reindexed, a deleted file is dropped', (t) => {
  const e = setup(t);
  const f = e.write('fresh.md', '# Fresh\n\nmongoose oldword\n', Date.now() - DAY);
  e.write('keep.md', '# Keep\n\nmongoose stays\n', Date.now() - DAY);
  e.pass();
  fs.writeFileSync(f, '# Fresh\n\nmongoose newword appended text\n');

  // Under XCUE_DRY nothing is written.
  process.env.XCUE_DRY = '1';
  query.run(e.cfg, 'mongoose newword');
  delete process.env.XCUE_DRY;
  assert.equal(e.search('newword').silent, 'no-hits');
  // fresh: false skips the refresh too.
  query.run(e.cfg, 'mongoose newword', { fresh: false });
  assert.equal(e.search('newword').silent, 'no-hits');

  const r = query.run(e.cfg, 'mongoose newword');
  assert.equal(e.paths(r)[0], 'fresh.md');
  assert.equal(r.hits[0].end, 3);
  assert.deepEqual(e.paths(e.search('newword')), ['fresh.md']);
  assert.equal(e.search('oldword').silent, 'no-hits');

  fs.unlinkSync(f);
  const gone = query.run(e.cfg, 'mongoose', { mode: 'hook' });
  assert.deepEqual(e.paths(gone), ['keep.md']);
  assert.equal(e.withDb((db) => db.prepare('SELECT count(*) AS n FROM doc').get().n), 1);
});

test('freshness: the hook skips files of 1 MB or more, find reindexes them', (t) => {
  const e = setup(t);
  const f = e.write('big.md', '# Big\n\nmeerkat first\n', Date.now() - DAY);
  e.pass();
  fs.writeFileSync(f, '# Big\n\nmeerkat bigword\n\n' + 'filler words here\n'.repeat(70000));
  assert.ok(fs.statSync(f).size >= query.REFRESH_MAX_BYTES);
  query.run(e.cfg, 'meerkat', { mode: 'hook' });
  assert.equal(e.search('bigword').silent, 'no-hits');
  query.run(e.cfg, 'meerkat');
  assert.deepEqual(e.paths(e.search('bigword')), ['big.md']);
});

test('typo fallback: off by default, replaces plain words only, at most two', (t) => {
  const e = setup(t);
  e.write('zoo.md', '# Zoo\n\nzebrafish lemming capybara walrus\n');
  e.write('rel.md', '# Rel\n\nthe release is ready\n');
  e.pass();
  let r = e.search('zebrafsh', { mode: 'hook' });
  assert.equal(r.silent, 'no-hits');
  assert.deepEqual(r.typo, []);
  e.hook({ typo: true });
  r = e.search('zebrafsh', { mode: 'hook' });
  assert.deepEqual(r.typo, [{ from: 'zebrafsh', to: 'zebrafish' }]);
  assert.deepEqual(e.paths(r), ['zoo.md']);
  // opts.typo overrides the config.
  assert.deepEqual(e.search('zebrafsh', { typo: false }).typo, []);
  // Never ids, versions or paths; short words are left alone.
  assert.deepEqual(e.search('zebrafsh2 notes/zebrafsh.md zebr').typo, []);
  // Five letters is enough.
  assert.deepEqual(e.search('walrs').typo, [{ from: 'walrs', to: 'walru' }]);
  // At most two words.
  r = e.search('zebrafsh capybra walrs');
  assert.deepEqual(r.typo.map((x) => x.from), ['zebrafsh', 'capybra']);
  // 'relese' is one edit from the stem 'releas', but 'releas' stems again to 'relea': skipped.
  assert.deepEqual(e.search('relese').typo, []);
  // A word that has postings is kept.
  assert.deepEqual(e.search('walrus').typo, []);
});

test('within1 is edit distance exactly 1', () => {
  assert.equal(query.within1('relas', 'releas'), true);
  assert.equal(query.within1('zebrafsh', 'zebrafish'), true);
  assert.equal(query.within1('walrus', 'walrue'), true);
  assert.equal(query.within1('walrus', 'walrus'), false);
  assert.equal(query.within1('abcd', 'bacd'), false);
  assert.equal(query.within1('abc', 'abcde'), false);
});

test('snippet: heading trail, first line with a form, whitespace collapsed, e-mails masked', (t) => {
  const e = setup(t);
  const body = [
    '# Guide', '', 'intro text', '', '## Setup', '', '### Mail', '',
    'plain     first line', 'contact   bob.smith@example.com about the   ocelot setup', 'more ocelot text',
  ].join('\n');
  e.write('guide.md', body + '\n');
  e.pass();
  const hit = e.search('ocelot').hits[0];
  const s = query.snippet({ ...hit, start: 9, end: 11 }, ['ocelot'], e.cfg);
  assert.equal(s.heading, 'Guide > Setup > Mail');
  assert.equal(s.snippet, 'contact [email] about the ocelot setup more ocelot text');
  // Matching by stem when no line has the exact form.
  assert.match(query.snippet({ ...hit, start: 9, end: 11 }, ['ocelots'], e.cfg).snippet, /^contact/);
  // No line with a form: start at the first line.
  assert.match(query.snippet({ ...hit, start: 9, end: 11 }, ['zzz'], e.cfg).snippet, /^plain first line/);
  // Masking off.
  e.reload({ mask: { email: false } });
  assert.match(query.snippet({ ...hit, start: 9, end: 11 }, ['ocelot'], e.cfg).snippet, /bob\.smith@example\.com/);
});

test('snippet: heading of the first heading inside the range, 600 characters, missing file', (t) => {
  const e = setup(t);
  e.write('pre.md', 'preface line with tapir\n\n# Later\n\ntext\n');
  const long = Array.from({ length: 60 }, (_, i) => `line ${i} has the tapir word and some more filler`).join('\n');
  e.write('long.md', '# Long\n\n' + long + '\n');
  e.pass();
  const pre = e.search('tapir').hits.find((h) => h.relpath === 'pre.md');
  const s = query.snippet({ ...pre, start: 1, end: 5 }, ['tapir'], e.cfg);
  assert.equal(s.heading, 'Later');
  assert.match(s.snippet, /^preface line with tapir/);
  const lh = e.search('tapir').hits.find((h) => h.relpath === 'long.md');
  const ls = query.snippet(lh, ['tapir'], e.cfg);
  assert.equal(ls.snippet.length, query.SNIPPET_CHARS);
  assert.equal(ls.heading, 'Long');
  assert.ok(!/\s{2}/.test(ls.snippet));
  fs.unlinkSync(e.file('pre.md'));
  assert.deepEqual(query.snippet(pre, ['tapir'], e.cfg), { heading: '', snippet: '' });
});

test('snippet of a git doc is read at the ref, and scripts have no heading', (t) => {
  const e = setup(t);
  const repo = path.join(e.base, 'repo');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  git(repo, ['init', '-q']);
  fs.writeFileSync(path.join(repo, 'docs', 'RELEASE.md'), '# Release\n\n## Steps\n\nrun the iguana script\n');
  fs.writeFileSync(path.join(repo, 'tool.sh'), '#!/bin/sh\n# Usage: tool.sh --iguana\n# Prints things.\necho body\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  e.reload({ sources: [{ name: 'app', kind: 'git', repo, ref: 'HEAD', headers: ['*.sh'] }] });
  e.pass();
  // The working tree changes; the snippet still comes from the ref.
  fs.writeFileSync(path.join(repo, 'docs', 'RELEASE.md'), 'changed\n');
  const r = e.search('iguana');
  const md = r.hits.find((h) => h.relpath === 'docs/RELEASE.md');
  assert.equal(md.kind, 'git');
  assert.deepEqual(query.snippet(md, ['iguana'], e.cfg), { heading: 'Release', snippet: 'run the iguana script' });
  assert.equal(query.snippet({ ...md, start: 5 }, ['iguana'], e.cfg).heading, 'Release > Steps');
  const sh = r.hits.find((h) => h.relpath === 'tool.sh');
  const s = query.snippet(sh, ['iguana'], e.cfg);
  assert.equal(s.heading, '');
  assert.equal(s.snippet, '# Usage: tool.sh --iguana # Prints things.');
  // run() never refreshes git docs.
  assert.equal(query.run(e.cfg, 'iguana').hits.length, 2);
});
