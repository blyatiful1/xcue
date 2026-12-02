'use strict';
// Query (section 6): prompt to FTS query, budget, ranking, silence, query-time freshness, typo fallback, and the
// heading and snippet that find shows.

const fs = require('fs');
const store = require('./store');
const qt = require('./query-tokens');
const { pieces, termList } = require('./terms');
const { comparable } = require('./dates');
const { makeMasker } = require('./mask');
const chunk = require('./chunk');
const log = require('./log');
const config = require('./config');

const FTS_LIMIT = 50;
const FTS_LIMIT_FILTERED = 1000;
const MAX_FORMS = 32;
const MIN_RARE_DF = 20;
const REFRESH_MAX_BYTES = 1024 * 1024;
const REFRESH_BUSY_MS = 500;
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
      // The second MATCH (rare forms, id forms) only over the candidates of the first.
      within: db.prepare('SELECT rowid FROM fts WHERE fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))'),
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
  return { mode, forms: [], selected: [], rare: [], hits: [], silent: null, error: null, typo: [] };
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

function passesFilters(c, opts) {
  if (opts.since && !(c.date && comparable(c.date) >= comparable(String(opts.since)))) return false;
  if (opts.pathPart && !String(c.path).toLowerCase().includes(String(opts.pathPart).toLowerCase())) return false;
  if (opts.source && c.source !== opts.source) return false;
  return true;
}

function withinIds(s, query, cands) {
  const ids = JSON.stringify(cands.map((c) => c.chunkId));
  return new Set(s.within.all(query, ids).map((r) => Number(r.rowid)));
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
  return qt.orQuery(res.selected);
}

// opts: {mode: 'hook'|'find', exact, k, since, pathPart, source, typo}.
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
  if (mode === 'hook' && !opts.exact && !res.rare.length) {
    res.silent = 'no-rare';
    return res;
  }

  const filtered = !!(opts.since || opts.pathPart || opts.source);
  let cands = [];
  try {
    const rows = s.fts.all(query, mode === 'find' && filtered ? FTS_LIMIT_FILTERED : FTS_LIMIT);
    rows.forEach((r, order) => {
      const h = s.hit.get(r.rowid);
      if (!h) return;
      cands.push({ ...h, chunkId: Number(r.rowid), score: round6(r.s), order, superseded: !!h.superseded, exactId: false });
    });
    if (filtered) cands = cands.filter((c) => passesFilters(c, opts));
    // When every selected form is rare, each hit already holds one and the second MATCH is not needed.
    if (mode === 'hook' && !opts.exact && cands.length && res.rare.length < res.selected.length) {
      const keep = withinIds(s, qt.orQuery(res.rare), cands);
      cands = cands.filter((c) => keep.has(c.chunkId));
    }
    const idForms = res.selected.filter(qt.isIdForm);
    if (idForms.length && cands.length) {
      const ids = withinIds(s, qt.orQuery(idForms), cands);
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

// Paths among the hits whose file changed since indexing (under 1 MB) or is gone.
function staleFiles(hits) {
  const out = [];
  for (const h of hits) {
    if (h.kind !== 'file' || !h.path) continue;
    let st;
    try {
      st = fs.lstatSync(h.path);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') out.push(h.path);
      continue;
    }
    if (!st.isFile()) {
      out.push(h.path);
      continue;
    }
    const changed = st.size !== h.size || !(Math.abs(Math.round(st.mtimeMs) - Number(h.mtimeMs)) <= 1);
    if (changed && st.size < REFRESH_MAX_BYTES) out.push(h.path);
  }
  return out;
}

// Reindexes or removes stale hits inline. true when the index changed, so the search should run again.
function refresh(cfg, hits) {
  const todo = staleFiles(hits);
  if (!todo.length) return false;
  const indexer = require('./indexer');
  // A --full build is about to swap its own file in; writes to xcue.db now would be lost.
  if (indexer.building(cfg.indexDir)) return false;
  let db = null;
  let changed = false;
  try {
    db = store.openWrite(store.dbPath(cfg));
    db.exec(`PRAGMA busy_timeout=${REFRESH_BUSY_MS}`);
    for (const p of todo) {
      const status = indexer.indexPath(db, cfg, p);
      if (status !== 'unchanged' && status !== 'skipped') changed = true;
    }
  } catch (e) {
    // A busy index only means the hit stays as indexed until the next pass.
    if (!store.isBusy(e)) log.error(cfg.xcueHome, 'query-refresh', e);
  } finally {
    if (db) db.close();
  }
  return changed;
}

function run(cfg, text, opts = {}) {
  const mode = opts.mode === 'hook' ? 'hook' : 'find';
  const db = store.openRead(store.dbPath(cfg));
  if (!db) return { ...emptyResult(mode), silent: 'no-index' };
  try {
    let res = search(db, cfg, text, opts);
    if (opts.fresh !== false && !log.isDry() && res.hits.length) {
      const k = Number.isInteger(opts.k) && opts.k > 0 ? opts.k : mode === 'hook' ? hookOpts(cfg).k : FIND_K;
      if (refresh(cfg, res.hits.slice(0, k))) res = search(db, cfg, text, opts);
    }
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
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const k of GIT_REDIRECTS) delete env[k];
  // Loaded here: child_process costs a prompt hook about 3 ms, and only find reads git docs.
  const { execFileSync } = require('child_process');
  return execFileSync('git', ['-C', hit.repo, 'cat-file', 'blob', `${ref}:${hit.relpath}`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env, maxBuffer: 512 * 1024 * 1024,
  });
}

function readDoc(hit) {
  try {
    const text = hit.kind === 'git' ? readGitDoc(hit) : fs.readFileSync(hit.path, 'utf8');
    return text === null ? null : text.replace(/^﻿/, '');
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

// {heading, snippet}: both read live from the file, e-mails masked, whitespace runs collapsed.
function snippet(hit, forms, cfg) {
  const text = hit ? readDoc(hit) : null;
  if (text === null) return { heading: '', snippet: '' };
  const lines = chunk.splitLines(text);
  const start = Math.max(1, Math.trunc(Number(hit.start)) || 1);
  const end = Math.min(lines.length, Math.max(start, Math.trunc(Number(hit.end)) || start));
  if (start > lines.length) return { heading: '', snippet: '' };
  const mask = makeMasker(cfg);
  const name = hit.kind === 'git' ? hit.relpath : hit.path;
  const heading = PROSE.test(String(name || '')) ? collapse(mask(headingTrail(lines, start, end))) : '';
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
  FTS_LIMIT, MAX_FORMS, MIN_RARE_DF, REFRESH_MAX_BYTES, SNIPPET_CHARS,
  search, run, snippet, refresh, within1, typoWords, cmpToolDate,
};
