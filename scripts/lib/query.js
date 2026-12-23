'use strict';
// Query (section 6): prompt to FTS query, budget, ranking, silence, query-time freshness, typo fallback, and the
// heading and snippet that find shows.

const fs = require('fs');
const path = require('path');
const store = require('./store');
const qt = require('./query-tokens');
const { pieces, termList, forms: termForms } = require('./terms');
const { comparable } = require('./dates');
const { makeMasker } = require('./mask');
const chunk = require('./chunk');
const log = require('./log');
const config = require('./config');

const FTS_LIMIT = 50;
const FTS_LIMIT_FILTERED = 1000;
const MAX_FORMS = 32;
const MIN_RARE_DF = 20;
// A word pair (section 6.4): words up to this many times the rare limit can be rare together, and the rarest this
// many of them are tried.
const PAIR_NEAR = 4;
const PAIR_WORDS = 3;
const REFRESH_MAX_BYTES = 1024 * 1024;
const REFRESH_BUSY_MS = 50;
const REFRESH_ROUNDS = 3;
// The prompt hook's freshness work stops reindexing after this long (its timeout is 5 s); what is left goes to the
// pending list, and its hits are not shown.
const REFRESH_BUDGET_MS = 1500;
const FIND_K = 8;
const SNIPPET_CHARS = 600;
const TYPO_MIN_LETTERS = 5;
const TYPO_MAX_WORDS = 2;
const LETTERS = /^\p{L}+$/u;
// Files whose '#' lines are Markdown headings; in a script header they are comments.
const PROSE = /\.(md|markdown|mdx|txt|rst)$/i;

const HIT_SQL = `SELECT c.doc AS docId, c.line_start AS start, c.line_end AS "end", c.date AS date,
  c.tool_date AS toolDate, d.path AS path, d.kind AS kind, d.repo AS repo, d.ref AS ref, d.relpath AS relpath,
  d.source AS source, d.size AS size, d.mtime_ms AS mtimeMs, d.superseded AS superseded
  FROM chunk c JOIN doc d ON d.id = c.doc WHERE c.id = ?`;

const stmtCache = new WeakMap();

function stmts(db) {
  let s = stmtCache.get(db);
  if (!s) {
    s = {
      df: db.prepare('SELECT n FROM df WHERE term = ?'),
      fts: db.prepare('SELECT rowid, bm25(fts) AS s FROM fts WHERE fts MATCH ? ORDER BY s LIMIT ?'),
      // The second MATCH (rare forms, id forms) over the rowid range of the candidates of the first, intersected
      // with the candidates in JS. A rowid list (IN, =) would make FTS5 set up the whole MATCH once per candidate;
      // one scan reads the same posting lists the first MATCH read, once.
      within: db.prepare('SELECT rowid FROM fts WHERE fts MATCH ? AND rowid BETWEEN ? AND ?'),
      // Counts at most the limit: only "few or many" is asked.
      upTo: db.prepare('SELECT count(*) AS n FROM (SELECT rowid FROM fts WHERE fts MATCH ? LIMIT ?)'),
      hit: db.prepare(HIT_SQL),
      vocab: db.prepare('SELECT doc FROM vocab WHERE term = ?'),
      near: db.prepare('SELECT term, n FROM df WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ?'),
    };
    stmtCache.set(db, s);
  }
  return s;
}

// One in-memory stemmer per process; eval runs many queries.
let stemFn = null;

function stems(forms) {
  if (!forms.length) return [];
  if (!stemFn) stemFn = store.stemmer();
  return stemFn(forms);
}

function hookOpts(cfg) {
  return { ...config.DEFAULTS.hook, ...((cfg && cfg.hook) || {}) };
}

function emptyResult(mode) {
  return { mode, forms: [], selected: [], rare: [], rarePair: [], hits: [], silent: null, error: null, typo: [] };
}

function dfOf(s, term) {
  const row = s.df.get(term);
  return row ? Number(row.n) : 0;
}

// ---- typo fallback (section 6.6) ----

function within1(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  return a.slice(i) === b.slice(i + 1);
}

// Plain words only: a piece that is letters alone, so never part of an id, a version or a path.
function typoWords(text, maxChars) {
  const out = [];
  for (const p of pieces(String(text || '').slice(0, maxChars || undefined))) {
    if (p.length >= TYPO_MIN_LETTERS && LETTERS.test(p) && !qt.STOP.has(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

function bestNeighbour(s, stem) {
  const first = String.fromCodePoint(stem.codePointAt(0));
  const next = String.fromCodePoint(stem.codePointAt(0) + 1);
  const len = [...stem].length;
  const rows = s.near.all(first, next, len - 1, len + 1)
    .filter((r) => LETTERS.test(r.term) && !qt.STOP.has(r.term) && within1(stem, r.term))
    .sort((a, b) => Number(b.n) - Number(a.n) || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
  for (const r of rows) {
    // Porter is not idempotent ('releas' stems to 'relea'), so a stem that moves again would not match itself.
    if (stems([r.term])[0] === r.term) return { term: r.term, n: Number(r.n) };
  }
  return null;
}

// Replaces up to two plain words that have no postings with their most frequent neighbour at edit distance 1.
function applyTypo(s, q, text, maxChars) {
  const typo = [];
  for (const w of typoWords(text, maxChars)) {
    if (typo.length >= TYPO_MAX_WORDS) break;
    const i = q.forms.indexOf(w);
    if (i < 0 || q.dfs[i] > 0 || s.vocab.get(q.stems[i])) continue;
    const best = bestNeighbour(s, q.stems[i]);
    if (!best) continue;
    typo.push({ from: w, to: best.term });
    if (q.forms.includes(best.term)) {
      for (const k of ['forms', 'stems', 'dfs']) q[k].splice(i, 1);
    } else {
      q.forms[i] = best.term;
      q.stems[i] = best.term;
      q.dfs[i] = best.n;
    }
  }
  return typo;
}

// ---- ranking (section 6.3) ----

function round6(x) {
  return Math.round(Number(x) * 1e6) / 1e6;
}

// Newest first, a missing date last; a date-only value counts as 00:00.
function cmpToolDate(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const ca = comparable(a);
  const cb = comparable(b);
  return ca < cb ? 1 : ca > cb ? -1 : 0;
}

function cmpRows(a, b) {
  return (a.superseded ? 1 : 0) - (b.superseded ? 1 : 0)
    || a.score - b.score
    || cmpToolDate(a.toolDate, b.toolDate)
    || a.order - b.order;
}

// --path compares with either separator and without letter case: file doc paths hold backslashes on Windows, git doc
// paths (repo@ref:docs/x.md) forward slashes after the colon, and the skill and README write sub/plan.
function slashed(s) {
  return String(s).replace(/\\/g, '/').toLowerCase();
}

function passesFilters(c, opts) {
  if (opts.since && !(c.date && comparable(c.date) >= comparable(String(opts.since)))) return false;
  if (opts.pathPart && !slashed(c.path).includes(slashed(opts.pathPart))) return false;
  if (opts.source && c.source !== opts.source) return false;
  return true;
}

// Those of the chunk ids (a non-empty list) that match query.
function withinIds(s, query, chunkIds) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const id of chunkIds) {
    if (id < lo) lo = id;
    if (id > hi) hi = id;
  }
  const want = new Set(chunkIds);
  const out = new Set();
  for (const r of s.within.all(query, lo, hi)) {
    const id = Number(r.rowid);
    if (want.has(id)) out.add(id);
  }
  return out;
}

function toHit(c) {
  return {
    chunkId: c.chunkId, docId: c.docId, path: c.path, kind: c.kind, repo: c.repo, ref: c.ref, relpath: c.relpath,
    source: c.source, start: c.start, end: c.end, score: c.score, date: c.date, toolDate: c.toolDate,
    superseded: c.superseded, size: c.size, mtimeMs: c.mtimeMs, exactId: c.exactId,
  };
}

function ftsError(res, cfg, err) {
  log.error(cfg && cfg.xcueHome, 'fts-error', err);
  res.error = err && err.message ? err.message : String(err);
  res.silent = 'fts-error';
  res.hits = [];
  return res;
}

// ---- rare as a pair (section 6.4) ----

function andQuery(list) {
  return list.map(qt.quote).join(' AND ');
}

// form -> index of the first prompt word it comes from. One word gives several forms ("go-live": go-live, go, live,
// golive) that are in the same chunks by construction, so two of them say nothing together.
function wordOf(text, maxChars) {
  const out = new Map();
  pieces(maxChars ? String(text || '').slice(0, maxChars) : String(text || '')).forEach((p, n) => {
    for (const f of termForms(p)) for (const t of qt.ftsPieces(f)) if (!out.has(t)) out.set(t, n);
  });
  return out;
}

// The rare limit sits at a fixed share of the corpus, so a word just under it goes over with a few new chunks and the
// hook would go silent on a question it answered. Two words of the prompt that are each a little too common can still
// be rare together. Tried only when no selected form is in the index and rare: the rarest form of each of up to three
// prompt words whose df is at most PAIR_NEAR times the limit, pairs in order of rarity, and the first pair that at
// least one and at most rareMax chunks hold both of. Returns {forms, chunks} or null. At most three bounded counts
// over short posting lists.
function rarePair(s, cfg, text, q, picked, rareMax, maxChars) {
  const near = picked.filter((i) => q.dfs[i] > rareMax && q.dfs[i] <= PAIR_NEAR * rareMax);
  if (near.length < 2) return null;
  const word = wordOf(text, maxChars);
  const words = new Set();
  const stemsSeen = new Set();
  const cand = [];
  // picked is rarest first, so each word is taken by its rarest form.
  for (const i of near) {
    // A form the typo fallback put in comes from no prompt word; it stands for itself.
    const w = word.has(q.forms[i]) ? word.get(q.forms[i]) : q.forms[i];
    if (words.has(w) || stemsSeen.has(q.stems[i])) continue;
    words.add(w);
    stemsSeen.add(q.stems[i]);
    cand.push(q.forms[i]);
    if (cand.length >= PAIR_WORDS) break;
  }
  const limit = Math.floor(rareMax) + 1;
  try {
    for (let b = 1; b < cand.length; b++) {
      for (let a = 0; a < b; a++) {
        const n = Number(s.upTo.get(andQuery([cand[a], cand[b]]), limit).n);
        if (n >= 1 && n <= rareMax) return { forms: [cand[a], cand[b]], chunks: n };
      }
    }
  } catch (e) {
    log.error(cfg && cfg.xcueHome, 'fts-error', e);
  }
  return null;
}

// Forms, budget and rare forms of an OR query. Returns null when no form remains.
function planOr(s, db, cfg, text, opts, res) {
  const hook = hookOpts(cfg);
  const forms = qt.promptForms(text, hook.maxPromptChars);
  if (!forms.length) return null;
  const q = { forms, stems: stems(forms), dfs: [] };
  q.dfs = q.stems.map((t) => dfOf(s, t));
  const typoOn = opts.typo === undefined ? hook.typo === true : opts.typo === true;
  if (typoOn) res.typo = applyTypo(s, q, text, hook.maxPromptChars);
  res.forms = q.forms;
  // Rarest first; the rarest is always taken, so the budget alone never empties a query.
  const order = q.forms.map((_, i) => i).sort((a, b) => q.dfs[a] - q.dfs[b] || a - b);
  const picked = [];
  let postings = 0;
  for (const i of order) {
    if (picked.length >= MAX_FORMS) break;
    if (picked.length && postings + q.dfs[i] > hook.budget) break;
    picked.push(i);
    postings += q.dfs[i];
  }
  const rareMax = Math.max(MIN_RARE_DF, hook.rareDf * store.nChunks(db));
  res.selected = picked.map((i) => q.forms[i]);
  res.rare = picked.filter((i) => q.dfs[i] <= rareMax).map((i) => q.forms[i]);
  res.postings = postings;
  // A form with no postings counts as rare (and finds nothing); it is no evidence, so the pair is still tried.
  if (opts.mode === 'hook' && hook.rarePair !== false && !picked.some((i) => q.dfs[i] > 0 && q.dfs[i] <= rareMax)) {
    const pair = rarePair(s, cfg, text, q, picked, rareMax, hook.maxPromptChars);
    if (pair) {
      res.rarePair = pair.forms;
      res.pairChunks = pair.chunks;
      // Only chunks holding both words, ranked over every selected form (bm25 counts the two pair words twice, alike
      // for every candidate).
      return `(${andQuery(pair.forms)}) AND (${qt.orQuery(res.selected)})`;
    }
  }
  return qt.orQuery(res.selected);
}

// opts: {mode: 'hook'|'find', exact, k, since, pathPart, source, typo}. In hook mode res.rarePair holds the two forms
// that were rare together when none was rare alone (else []), and res.pairChunks the chunks holding both.
function search(db, cfg, text, opts = {}) {
  const mode = opts.mode === 'hook' ? 'hook' : 'find';
  const hook = hookOpts(cfg);
  const res = emptyResult(mode);
  const s = stmts(db);
  let query;
  if (opts.exact) {
    const ex = qt.exactQuery(text, hook.maxPromptChars);
    res.forms = ex.tokens;
    res.selected = ex.tokens;
    query = ex.query;
  } else {
    query = planOr(s, db, cfg, text, opts, res);
  }
  if (!query) {
    res.silent = 'no-forms';
    return res;
  }
  if (mode === 'hook' && !opts.exact && !res.rare.length && !res.rarePair.length) {
    res.silent = 'no-rare';
    return res;
  }

  const filtered = !!(opts.since || opts.pathPart || opts.source);
  let cands = [];
  try {
    let rows = s.fts.all(query, mode === 'find' && filtered ? FTS_LIMIT_FILTERED : FTS_LIMIT);
    // Before the chunk and doc rows are read, since most candidates usually go here. When every selected form is rare,
    // each hit already holds one and the second MATCH is not needed; with a rare pair the query itself keeps only the
    // chunks holding both words.
    if (mode === 'hook' && !opts.exact && rows.length && !res.rarePair.length
      && res.rare.length < res.selected.length) {
      const keep = withinIds(s, qt.orQuery(res.rare), rows.map((r) => Number(r.rowid)));
      rows = rows.filter((r) => keep.has(Number(r.rowid)));
    }
    rows.forEach((r, order) => {
      const h = s.hit.get(r.rowid);
      if (!h) return;
      cands.push({ ...h, chunkId: Number(r.rowid), score: round6(r.s), order, superseded: !!h.superseded, exactId: false });
    });
    if (filtered) cands = cands.filter((c) => passesFilters(c, opts));
    const idForms = res.selected.filter(qt.isIdForm);
    if (idForms.length && cands.length) {
      const ids = withinIds(s, qt.orQuery(idForms), cands.map((c) => c.chunkId));
      for (const c of cands) c.exactId = ids.has(c.chunkId);
    }
  } catch (e) {
    return ftsError(res, cfg, e);
  }

  cands.sort(cmpRows);
  const docs = new Set();
  for (const c of cands) {
    if (docs.has(c.docId)) continue;
    docs.add(c.docId);
    res.hits.push(toHit(c));
  }
  if (mode === 'find' && Number.isInteger(opts.k) && opts.k > 0) res.hits = res.hits.slice(0, opts.k);
  if (!res.hits.length) res.silent = 'no-hits';
  return res;
}

// ---- query-time freshness (section 5.8, item 3) ----

// Paths among the hits whose file changed since indexing (under maxBytes) or is gone. A file under a source root that
// is missing (a drive that dropped out) is not gone: the index keeps it, as a pass does, and it is not checked. A file
// that became hard-linked, or whose path now goes through a link or junction (a folder swapped for one keeps the
// file's size and time), is stale at any size: a pass would not read it, and the refresh removes its doc.
function staleFiles(cfg, hits, maxBytes) {
  const walk = require('./walk');
  const out = [];
  for (const h of hits) {
    if (h.kind !== 'file' || !h.path) continue;
    let st;
    try {
      st = fs.lstatSync(h.path);
    } catch (e) {
      if ((e.code === 'ENOENT' || e.code === 'ENOTDIR') && !walk.missingRoot(cfg, h.path)) out.push(h.path);
      continue;
    }
    if (!st.isFile() || walk.hardLinked(st) || !walk.linkFree(cfg, h.path)) {
      out.push(h.path);
      continue;
    }
    const changed = st.size !== h.size || !(Math.abs(Math.round(st.mtimeMs) - Number(h.mtimeMs)) <= 1);
    if (changed && st.size < maxBytes) out.push(h.path);
  }
  return out;
}

// Paths the index could not take now go to <indexDir>/pending, which the next pass (or the swap) drains.
function pend(cfg, indexer, paths) {
  try {
    fs.mkdirSync(cfg.indexDir, { recursive: true });
    fs.appendFileSync(indexer.pendingPath(cfg.indexDir), paths.map((p) => p + '\n').join(''));
  } catch (e) {
    log.error(cfg.xcueHome, 'query-refresh', e);
  }
}

// Reindexes or removes stale hits inline. {changed, deferred}: changed when the index changed, so the search should
// run again; deferred, the stale paths left for the pending list (the deadline passed, the index was busy or being
// rebuilt), whose hits still show what was indexed: find shows them (it reads the live text), the hook drops them. maxBytes: the largest changed file reindexed inline (default: any
// size). deadline: a Date.now() after which no file is reindexed.
function refresh(cfg, hits, maxBytes = Infinity, deadline = Infinity) {
  const todo = staleFiles(cfg, hits, maxBytes);
  if (!todo.length) return { changed: false, deferred: [] };
  const indexer = require('./indexer');
  // A --full build is about to swap its own file in; writes to xcue.db now would be lost.
  if (indexer.building(cfg.indexDir) || Date.now() >= deadline) {
    pend(cfg, indexer, todo);
    return { changed: false, deferred: todo };
  }
  let db = null;
  let changed = false;
  let deferred = [];
  try {
    db = store.openWrite(store.dbPath(cfg));
    db.exec(`PRAGMA busy_timeout=${REFRESH_BUSY_MS}`);
    for (let i = 0; i < todo.length; i++) {
      if (Date.now() >= deadline) {
        deferred = todo.slice(i);
        pend(cfg, indexer, deferred);
        break;
      }
      const status = indexer.indexPath(db, cfg, todo[i]);
      if (status !== 'unchanged' && status !== 'skipped') changed = true;
    }
  } catch (e) {
    // A busy index only means the hit stays as indexed until the pending path is drained.
    if (store.isBusy(e)) {
      pend(cfg, indexer, todo);
      deferred = todo;
    } else log.error(cfg.xcueHome, 'query-refresh', e);
  } finally {
    if (db) db.close();
  }
  return { changed, deferred };
}

// opts as search, plus fresh (false: no freshness check) and shown(res) → the hits the caller will show, whose files
// are the ones checked (default: the first k). The prompt hook passes its seen-set and epoch-cap choice.
// A refresh can move other hits into the shown ones, so they are checked in turn, for a few rounds. find reindexes a
// changed file of any size, since it prints the file's text; the hook, which prints only pointers within a latency
// budget, only files under 1 MB, and only for REFRESH_BUDGET_MS. In the hook, a hit whose file is stale but was not
// reindexed (the budget ran out, the index was busy) is dropped, and so is one the last round moved into the shown hits
// that a stat finds stale: the hook never points at a file it has not looked at since the search.
function run(cfg, text, opts = {}) {
  const mode = opts.mode === 'hook' ? 'hook' : 'find';
  const db = store.openRead(store.dbPath(cfg));
  if (!db) return { ...emptyResult(mode), silent: 'no-index' };
  try {
    let res = search(db, cfg, text, opts);
    if (opts.fresh === false || log.isDry()) return res;
    const k = Number.isInteger(opts.k) && opts.k > 0 ? opts.k : mode === 'hook' ? hookOpts(cfg).k : FIND_K;
    const maxBytes = mode === 'hook' ? REFRESH_MAX_BYTES : Infinity;
    const deadline = mode === 'hook' ? Date.now() + (Number.isFinite(opts.budgetMs) ? opts.budgetMs : REFRESH_BUDGET_MS)
      : Infinity;
    const shownOf = (r) => {
      const top = typeof opts.shown === 'function' ? opts.shown(r) : r.hits.slice(0, k);
      return Array.isArray(top) ? top.filter(Boolean) : [];
    };
    const checked = new Set();
    const stale = new Set();
    for (let round = 0; round < REFRESH_ROUNDS && res.hits.length; round++) {
      const todo = shownOf(res).filter((h) => !checked.has(h.path));
      if (!todo.length) break;
      for (const h of todo) checked.add(h.path);
      const r = refresh(cfg, todo, maxBytes, deadline);
      for (const p of r.deferred) stale.add(p);
      if (!r.changed) break;
      res = search(db, cfg, text, opts);
    }
    if (mode !== 'hook') return res;
    // Unchecked shown hits after the last round: stat only, no reindex. Each pass drops at least one hit or ends.
    for (;;) {
      if (stale.size) res = { ...res, hits: res.hits.filter((h) => !stale.has(h.path)) };
      const todo = shownOf(res).filter((h) => !checked.has(h.path));
      if (!todo.length) break;
      for (const h of todo) checked.add(h.path);
      const found = staleFiles(cfg, todo, maxBytes);
      if (!found.length) break;
      pend(cfg, require('./indexer'), found);
      for (const p of found) stale.add(p);
    }
    if (!res.hits.length && !res.silent) res.silent = 'no-hits';
    return res;
  } finally {
    db.close();
  }
}

// ---- heading and snippet for find (section 2.3), read live from the file ----

const GIT_REDIRECTS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'];

function readGitDoc(hit) {
  const ref = hit.ref || 'HEAD';
  if (!hit.repo || !hit.relpath || ref.startsWith('-')) return null;
  // As git.js: no lazy fetch in a partial clone, no credential prompt, and git run from Node's folder (on Windows a
  // bare "git" is looked up in the cwd before PATH).
  const env = {
    ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
  };
  for (const k of GIT_REDIRECTS) delete env[k];
  // Loaded here: child_process costs a prompt hook about 3 ms, and only find reads git docs.
  const { execFileSync } = require('child_process');
  const buf = execFileSync('git', ['-C', hit.repo, 'cat-file', 'blob', `${ref}:${hit.relpath}`], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env, maxBuffer: 512 * 1024 * 1024,
    cwd: path.dirname(process.execPath),
  });
  return chunk.decodeText(buf);
}

function readDoc(hit, cfg) {
  try {
    if (hit.kind === 'git') return readGitDoc(hit);
    // A file that became hard-linked since it was indexed may now hold another file's text, and a path that now goes
    // through a link or junction leads out of the source: neither is read, as a pass would not read it
    // (walk.hardLinked, walk.linkFree).
    if (cfg && !require('./walk').linkFree(cfg, hit.path)) return null;
    const fd = fs.openSync(hit.path, 'r');
    try {
      if (require('./walk').hardLinked(fs.fstatSync(fd))) return null;
      // Decoded as the indexer decodes it, so the line numbers are the same.
      return chunk.decodeText(fs.readFileSync(fd));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function collapse(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

function cut(s, n) {
  if (s.length <= n) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

// The heading trail in effect at the first line, else the trail of the first heading inside the range.
function headingTrail(lines, start, end) {
  const { blocks } = chunk.parseBlocks(lines.slice(0, end));
  let atStart = [];
  let inside = null;
  for (const b of blocks) {
    if (b.type !== 'heading') continue;
    if (b.start <= start) atStart = b.trail;
    else if (!inside) inside = b.trail;
  }
  return (atStart.length ? atStart : inside || []).join(' > ');
}

function lineTokens(line) {
  const out = [];
  for (const t of termList(line)) for (const p of qt.ftsPieces(t)) out.push(p);
  return out;
}

// Index of the first line holding a query form: as a whole token, else by stem.
function firstFormLine(range, forms) {
  const want = new Set((forms || []).map((f) => String(f).toLowerCase()));
  if (!want.size) return 0;
  const tokens = range.map(lineTokens);
  for (let i = 0; i < tokens.length; i++) if (tokens[i].some((t) => want.has(t))) return i;
  try {
    const wantStems = new Set(stems([...want]));
    const uniq = [...new Set(tokens.flat())];
    const stemOf = new Map(stems(uniq).map((st, i) => [uniq[i], st]));
    for (let i = 0; i < tokens.length; i++) if (tokens[i].some((t) => wantStems.has(stemOf.get(t)))) return i;
  } catch { /* no SQLite: start at the first line */ }
  return 0;
}

// The live text can differ from what was indexed and scanned: a write that kept size and time, a stale hit the index
// could not refresh (busy, a --full build), a git ref that moved. So it is scanned again before it is shown, as the
// indexer scans a chunk: the secret patterns, and a private-key block over the range. A range with a secret is
// withheld; the hit stays listed by path and lines.
function secretInRange(text, lines, start, end, patterns) {
  const secrets = require('./secrets');
  if (secrets.scan(lines.slice(start - 1, end).join('\n'), patterns)) return true;
  // Most docs hold no key block; only those pay for the walk over every line.
  if (!secrets.mayHoldKey(text)) return false;
  return secrets.keySpans(lines).some(([s, e]) => start <= e && end >= s);
}

// {heading, snippet}: both read live from the file, scanned for secrets, e-mails masked, whitespace runs collapsed.
function snippet(hit, forms, cfg) {
  const text = hit ? readDoc(hit, cfg) : null;
  if (text === null) return { heading: '', snippet: '' };
  const lines = chunk.splitLines(text);
  const start = Math.max(1, Math.trunc(Number(hit.start)) || 1);
  const end = Math.min(lines.length, Math.max(start, Math.trunc(Number(hit.end)) || start));
  if (start > lines.length) return { heading: '', snippet: '' };
  // Loaded here, not at the top: only find prints text, and the prompt hook should not pay for compiling the patterns.
  const secrets = require('./secrets');
  const patterns = secrets.compile(cfg && cfg.secrets && cfg.secrets.extra);
  const mask = makeMasker(cfg);
  const name = hit.kind === 'git' ? hit.relpath : hit.path;
  // The trail is made of heading lines at or before the range, which the range scan does not cover.
  const trail = PROSE.test(String(name || '')) ? headingTrail(lines, start, end) : '';
  const heading = secrets.scan(trail, patterns) ? '[heading withheld: secret]' : collapse(mask(trail));
  if (secretInRange(text, lines, start, end, patterns)) {
    return { heading, snippet: `[snippet withheld: secret in lines ${start}-${end}]` };
  }
  const range = lines.slice(start - 1, end);
  const parts = [];
  let size = 0;
  for (let i = firstFormLine(range, forms); i < range.length && size <= SNIPPET_CHARS; i++) {
    parts.push(range[i]);
    size += collapse(range[i]).length + 1;
  }
  // Mask whole lines before cutting, so a cut never leaves half an address unmasked.
  return { heading, snippet: cut(collapse(mask(parts.join('\n'))), SNIPPET_CHARS) };
}

module.exports = {
  FTS_LIMIT, MAX_FORMS, MIN_RARE_DF, PAIR_NEAR, PAIR_WORDS, REFRESH_MAX_BYTES, REFRESH_BUDGET_MS, SNIPPET_CHARS,
  search, run, snippet, refresh, within1, typoWords, cmpToolDate,
};
