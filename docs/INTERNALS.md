# xcue internals: module contracts

This file fixes the contracts between the modules in `scripts/lib/`. `docs/DESIGN.md` says *what* xcue does; this
file says *which module does it and with what signature*. Section numbers (§) refer to DESIGN.md.

Conventions for all code:
- CommonJS, `'use strict'`, Node 22.13+, zero npm dependencies. `node:sqlite` is only ever required lazily through
  `store.requireSqlite()`, so a hook that has nothing to do exits before loading SQLite (§4).
- Everything is synchronous (git via `execFileSync`/`spawnSync`), except reading hook stdin.
- Never format a number for a locale (no `toLocaleString`, no `Intl.NumberFormat`). Integers via `String(n)`.
- Times in logs: ISO 8601 UTC with `Z` (`new Date().toISOString()`). Dates stored in the index: local time,
  `YYYY-MM-DD` or `YYYY-MM-DD HH:MM` (lib/dates.js).
- Line numbers are 1-based, counted after removing `\r`.
- Tests: `node --no-warnings --test "tests/*.test.js"` (never a bare `node --test` from a parent folder). A test sets
  `process.env.XCUE_HOME` to a fresh `fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'))` folder, writes a config there,
  and never touches the real home. Tests that depend on local time set `process.env.TZ = 'UTC'` first.
- Environment switches: `XCUE=off` turns every hook off. `XCUE_DRY=1` makes hooks and queries write nothing (no
  seen-set save, no pointer log, no inline reindex, no pending file); eval and doctor use it.

## Files on disk

| Path | Written by | Content |
|---|---|---|
| `<XCUE_HOME>/config.json` | `xcue init` | config (§5.1) |
| `<XCUE_HOME>/logs/xcue.log` | log.error | one line per error: `<ISO> <where> <message>`; FTS errors use where = `fts-error` |
| `<XCUE_HOME>/logs/pointers.jsonl` | log.pointer | one JSON line per in-scope hook call (§10) |
| `<XCUE_HOME>/MISSES.md` | `xcue miss` | `YYYY-MM-DD \| question \| path:lines \| how found` |
| `<XCUE_HOME>/eval-sets.json` | `xcue eval` | JSON array of absolute paths of question sets; always denied |
| `<indexDir>/xcue.db` | indexer | the index (§5.7) |
| `<indexDir>/xcue.db.new` | indexer `--full` | build target, renamed over `xcue.db` when done |
| `<indexDir>/index.lock` | indexer | JSON `{"pid": n, "started": "<ISO>"}`; stale after 2 h or when the pid is gone |
| `<indexDir>/index.last` | indexer | ISO time the last pass ended (read by the SessionStart hook without SQLite) |
| `<indexDir>/pending` | post-edit hook | absolute paths, one per line, to reindex when the DB was busy |
| `<indexDir>/sessions/<id>.json` | seen.js | seen-set and epoch state; ids sanitised to `[A-Za-z0-9_-]` |

`meta` keys: `schema` (`"1"`), `df_at` (ISO), `n_chunks`, `chunks_changed` (since the last df refresh),
`last_pass` (ISO), `pass_stats` (JSON: `{denied: {rule: n}, bounds: [{source, kind, at}], rules: {log: [paths],
list: [paths], header: [paths]}, files: {source: n}}`).

## Done modules (already written)

- **config.js**: `load({file, home}) → cfg | null` (null when no config file). `normalize(raw, home)`,
  `xcueHome()`, `configPath()`, `expandHome(p)`, `resolvePath(p)`, `isUnder(child, parent)`, `inScope(cfg, cwd)`,
  `writeTemplate(force) → {file, written}`, `DEFAULTS`, `TEMPLATE`. A loaded cfg has: `xcueHome`, `indexDir`
  (absolute), `scopes` (absolute), `sources`, `include`, `chunk {chars, overlap, minChars}`, `deny`, `secrets.extra`,
  `mask`, `records`, `dates.fromBody`, `limits {maxFilesPerSource, maxDepth}`, `hook {...}`, `compact {...}`,
  `errors: []`. Normalised sources:
  - dir: `{name, kind: 'dir', root, recursive (default false), include, includeDirs, headers, sourceByName}`
  - file: `{name, kind: 'file', path}`
  - git: `{name, kind: 'git', repo, ref (default 'HEAD'), include, headers}`
- **deny.js**: `normPath(p)`, `globMatch(glob, s)` (case-insensitive; `*`/`?` within a segment, `**` across),
  `matchRel(glob, rel)` (a glob without `/` matches the file name, else the whole relative path),
  `makeDeny(cfg, {always: [absPaths]}) → {check(abs, rel, isDir) → null | 'always' | 'nameAny' | 'dirNames' |
  'fileNames' | 'prefixes'}`. `rel` is the path below the source root with `/` separators (`''` for the root).
  Name and folder rules test only segments of `rel`; prefix rules and the always-denied paths (XCUE_HOME, indexDir,
  `~/.claude/projects`, `opts.always`) test the absolute path.
- **secrets.js**: `compile(extra) → patterns`, `scan(text, patterns) → {pattern, index} | null`,
  `scanAll(text, patterns) → [{pattern, index}]`. Never returns the matched value.
- **mask.js**: `makeMasker(cfg) → (text) => text` (e-mail → `[email]`, phone → `[phone]` if `mask.phone`),
  `maskEmails(text)`, `maskPhones(text)`.
- **terms.js**: `terms(text) → string` (forms joined by spaces), `termList(text)`, `pieces(text)`, `forms(piece)`,
  `clean(piece)`.
- **query-tokens.js**: `STOP`, `promptForms(text, maxChars) → string[]` (unique, one FTS token each, stop words
  dropped), `ftsPieces(form)`, `quote(t)`, `orQuery(list)`, `exactQuery(text, maxChars) → {query, tokens}`,
  `isIdForm(f)`.
- **dates.js**: `findDates(text)`, `toStored(found, mtimeMs)`, `resolveYear(m, d, mtimeMs)`, `comparable(s)`,
  `clamp(stored, mtimeMs)`, `fmtMs(ms, withTime = true)`, `firstDate(text, mtimeMs, {withYear})`, `latestIso(text)`,
  `nameDate(relpath)`, `chunkDate({text, trail, inHeadings, relpath, fromBody, headDate, toolMs, toolSrc, mtimeMs})
  → {date, src}`.
- **chunk.js**: `splitLines(text)`, `parseBlocks(lines, {base, trail, frontMatter})`, `splitText(text, chars)`,
  `splitBlock(block, chars)`, `pack(blocks, {chars, overlap, minChars})`,
  `chunkMarkdown(textOrLines, opts, extra) → {chunks: [{start, end, text, trail: [titles], inHeadings: [titles]}],
  front}`, `parseFrontMatter(lines)`, `isSuperseded(front)`, `headingTitle(raw)`, `FENCE`, `HEADING`, `fenceEnd`.

## records.js — record formats, script headers, the chunk dispatcher (§5.3, §5.4)

- `findRule(cfg, {name, rel, source}) → rule | null`. A rule matches when `matchRel(rule.match, rel)`, and
  `rule.atRoot` → `rel` has no `/`, and `rule.source` (optional) equals the effective source name. First match wins.
  Rule fields: `type` (`log`|`list`), `match`, `atRoot`, `source`, `entry` (log, regex source), `stamp` (list, regex
  source; capture group 1 is the date text, else the whole match), `stampWithin` (default 40).
- `headerChunk(lines) → {start, end, text} | null`: the leading comment block of a script, at most 80 lines: `#`,
  `//`, `::`, `REM` lines (a shebang counts), `/* ... */`, a Python docstring, a PowerShell `<# ... #>` block; leading
  blank lines and a leading `@echo off` are skipped. The body is never returned.
- `logTailStart(oldText, rule) → line | null`: 1-based start line of the last entry in the old content (append
  support, §5.8).
- `chunkDoc(input) → {chunks, superseded, ruleType}`, input:
  `{text, relpath, source, isHeader, cfg, mtimeMs, toolMs, toolSrc}` where `mtimeMs` is the file's modified time
  (git: commit time), `toolMs` the tool-made time (same values), `toolSrc` `'mtime'` or `'git'`.
  Each output chunk: `{start, end, text, heading, date, dateSrc, toolDate}`; `heading` is the trail joined with
  `' > '`. `ruleType` is `'header' | 'log' | 'list' | 'markdown'`.
  - header (`isHeader`): one chunk from `headerChunk`, or no chunk.
  - log: head part chunked as Markdown and dated by the first date in its first 12 lines; then one unit per entry
    (continuation lines stay, never merged, long entries split by lines then sentences); entry date from the first
    20 characters of the entry line, else inherited (starting from the head date); heading = last `## ` title (cut
    at 120) + ` > ` + stamp (text before the first `: `, cut at 24). `toolDate` = entry date, `dateSrc` = `'log'`.
  - list: only when the stamp is found in the first `stampWithin` lines, else Markdown. One unit per top-level
    list item with its indented lines; prose between items one unit per paragraph; headings build the trail; fenced
    code respected. Every chunk: `date` = `toolDate` = stamp date, `dateSrc` = `'list'`.
  - markdown: `chunkMarkdown`, then `dates.chunkDate` with `headDate` = first date with a year in the first 30
    lines; `toolDate` = `fmtMs(toolMs)`.
  - `superseded` from front matter (`chunk.isSuperseded`).

## store.js — SQLite (§5.7)

- `requireSqlite()` → the `node:sqlite` module (lazy).
- `dbPath(cfg)` → `<indexDir>/xcue.db`.
- `openWrite(file)` → `DatabaseSync`; creates the folder and schema if missing; `journal_mode=WAL`,
  `synchronous=NORMAL`, `busy_timeout=2000`.
- `openBuild(file)` → for `--full`: fresh file, schema, `journal_mode=DELETE`, `synchronous=OFF`.
- `openRead(file)` → `new DatabaseSync(file, {readOnly: true})` with `busy_timeout=2000`, or `null` when the file
  does not exist.
- `createSchema(db)` — exactly the SQL of §5.7, plus `meta.schema = '1'`.
- `getMeta(db, key)`, `setMeta(db, key, value)`.
- `tx(db, fn)` — `BEGIN IMMEDIATE`, `fn()`, `COMMIT`; `ROLLBACK` and rethrow on error.
- `isBusy(err)` → true for SQLITE_BUSY / SQLITE_LOCKED ("database is locked").
- `refreshDf(db)` — `DELETE FROM df; INSERT INTO df SELECT term, doc FROM vocab`; sets `df_at`, `n_chunks`,
  `chunks_changed = 0`.
- `nChunks(db)` → `meta.n_chunks`, else `SELECT count(*) FROM chunk`.
- `swapIn(indexDir) → boolean` — move `xcue.db.new` over `xcue.db` (§5.8): checkpoint the old DB
  (`wal_checkpoint(TRUNCATE)`) and set it to `journal_mode=DELETE` so no `-wal`/`-shm` stays behind, rename with
  retries for 5 s, then set the new file to `journal_mode=WAL`. On failure keep `.new` and return false.
- `stemmer() → (forms: string[]) => string[]` — stems exactly as the index has them: an in-memory FTS5 table with
  the same tokenizer and `fts5vocab(..., 'instance')` (§6.1 step 5). A form that yields no token maps to itself.
- `TOKENIZE` — the tokenizer string `porter unicode61 tokenchars '.-_:\#@+%~'`.

## walk.js — file sources (§5.2)

- `walkSources(cfg, deny, stats) → entries[]` for `dir` and `file` sources (not git). Entry:
  `{source, sourceName, kind: 'file', abs, rel, root, isHeader, size, mtimeMs}`. `source` is the effective name after
  `sourceByName` (`{glob: name}`); `rel` uses `/`; for a file source `rel` is the base name and `root` its folder.
  `isHeader` is true when the file matches the source's `headers` globs and not its `include` globs.
- Folders are checked before they are entered, files before they are opened. Symlinks and junctions are never
  followed (`Dirent.isSymbolicLink()`, `lstat`). `includeDirs` limits which subfolders at the root are entered.
  Bounds `limits.maxFilesPerSource` and `limits.maxDepth` stop that source (or that depth) and are recorded.
- `stats` (mutated): `{denied: {rule: n}, bounds: [{source, kind: 'files'|'depth', at}], files: {source: n}}`.
- `resolveFile(cfg, abs, deny) → entry | null` — the entry for one absolute path if it belongs to a dir or file
  source, matches include/headers, and is not denied (used by post-edit, the pending drain and query-time refresh).

## git.js — git sources (§5.8)

- `lsTree(repo, ref) → [{blob, size, path}]` (blobs only, `ls-tree -r -l -z`).
- `catFiles(repo, blobs) → Map<blob, Buffer>` — `git cat-file --batch`, batches of at most 500 blobs.
- `commitTimes(repo, ref) → Map<relpath, ms>` — one `git log --format=%x01%ct --name-only -z <ref>` pass; the
  first time a path appears is its latest commit.
- `gitEntries(src, deny, stats) → entries[]`: `{source, sourceName, kind: 'git', repo, ref, rel, abs:
  '<repo>@<ref>:<rel>', blob, size, isHeader}`, filtered by include/headers globs and
  `deny.check(path.join(repo, rel), rel, false)`. The checkout is never changed.

## indexer.js — passes and single files (§5.8)

- `runPass(cfg, opts) → stats` with opts `{full, limitFiles, quiet, log}`. Takes the lock (`acquireLock`), swaps
  in a leftover `.new`, drains `pending`, walks, detects changes (size + mtime within 1 ms; git: blob + ref), hashes,
  stores copies (`dup_of`, copy target = any doc with that sha256 and at least one chunk), indexes changed files in
  one transaction each, deletes docs not seen (not with `limitFiles`), repairs copies of changed or deleted docs in
  the same transaction, redoes only the tail of grown `log` files, refreshes `df` (more than 5% of chunks changed, df
  older than 24 h, or df empty), removes session files older than 7 days, writes `meta.pass_stats`, `meta.last_pass`
  and `index.last`, and releases the lock. `full` builds `xcue.db.new` with `store.openBuild` and swaps it in.
  Returns `{files, indexed, unchanged, copies, deleted, chunks, secretHits, denied, bounds, ms, skipped: 'locked'?}`.
- `listPass(cfg) → {files: [{source, path}], denied: {rule: n}, bounds}` — what a pass would read; reads no
  content.
- `indexPath(db, cfg, abs, ctx) → 'indexed' | 'unchanged' | 'copy' | 'removed' | 'skipped'` — one file by absolute
  path (via `walk.resolveFile`); removes the doc when the file is gone; copy handling as in a pass.
- `reindexOrPend(cfg, abs) → status | 'pending'` — post-edit entry point: opens the write DB, `indexPath`; when the DB
  is busy, appends `abs` to `<indexDir>/pending`.
- `removeDoc(db, docId)` — deletes chunks, FTS rows and secret hits, repairs copies.
- `acquireLock(indexDir) → boolean`, `releaseLock(indexDir)`, `lockHeld(indexDir) → boolean` (stale rules applied),
  `lastPassMs(indexDir) → ms | 0` (from `index.last`).
- `evalSets(cfg) → [abs]`, `addEvalSet(cfg, file)`.
- Indexing one doc: title = `<source>/<rel>`; for each chunk from `records.chunkDoc`: scan title, heading and text
  with the secret patterns (raw, before masking) — a hit drops the chunk and inserts
  `secret_hit(doc, line, pattern, found_at)` (never the value); else insert the `chunk` row and the `fts` row
  (`rowid = chunk.id`, `terms = terms.terms(mask(title) + '\n' + mask(heading) + '\n' + mask(text))`). The doc row:
  `path` = absolute file path (native separators) or `<repo>@<ref>:<rel>`; `relpath` = rel; `superseded` from
  front matter; `dropped` = chunks dropped by the secret scan; `meta.chunks_changed` += chunks deleted + inserted.

## query.js, pointer.js, eval.js (§6, §2.3, §10)

- `query.search(db, cfg, text, opts) → result`, opts `{mode: 'hook'|'find', exact, k, since, pathPart, source}`.
  Result: `{forms, selected, rare, hits, silent, error}`. `silent` is `null` or one of `'no-forms'`, `'no-rare'`,
  `'no-hits'`, `'fts-error'` (FTS errors are logged with where = `fts-error`). Hits are ranked (§6.3), best chunk per
  doc; in hook mode only hits containing a rare form are kept (§6.4) and up to 50 docs are returned so the hook can
  skip seen pointers. Hit: `{chunkId, docId, path, kind, repo, ref, relpath, source, start, end, score, date,
  toolDate, superseded, size, mtimeMs, exactId}`.
- `query.run(cfg, text, opts) → result` — opens the read DB (`{silent: 'no-index'}` if missing), `search`, then, unless
  `XCUE_DRY` or `opts.fresh === false`, stats the files of the first `k` hits: a changed file under 1 MB is reindexed
  inline (`indexer.indexPath` on a write DB), a gone file is removed, and the search runs once more.
- `pointer.display(hit, cwd) → 'path:first-last'` (relative to `cwd` when under it, else absolute; git:
  `<absolute repo>@<ref>:<relpath>:<first>-<last>`). `pointer.docDisplay(abs, cwd)`.
  `pointer.line(prefix, items, maxChars) → string | null` (items joined with ` · `, whole line ≤ maxChars, items that
  do not fit are dropped). `PREFIX_PROMPT = 'xcue pointers (unverified until read): '`,
  `PREFIX_CHANGED = 'xcue changed since you read them: '`, `PREFIX_CUT = 'xcue cut from your copy: '`.
- `eval.runEval(cfg, file, opts)`, `eval.runMisses(cfg, opts)`, `eval.runPrompts(cfg, file, opts)` — §10 items 4 to
  6; each returns a report object; the CLI prints it.

## seen.js, transcript.js, log.js, hookio.js, hooks (§2, §6.5, §10)

- `seen.load(indexDir, sessionId) → state`:
  `{v: 1, session, epoch: 0, chars: 0, pointers: [], offset: 0, touched: {abs: ms}, skills: {name: {path, ms}},
  reported: {abs: mtimeMs}, updated}`. `seen.save(indexDir, state)` (atomic tmp + rename; no-op under `XCUE_DRY`),
  `seen.newEpoch(state)` (epoch + 1, pointers and chars reset), `seen.cleanup(indexDir, maxAgeMs)`.
- `transcript.scan(file, state, {cwd})` — incremental from `state.offset` (reset to 0 if the file shrank; first scan
  limited to the last 64 MB; time budget 3 s). Records `Read`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit` paths
  into `state.touched` and `Skill` names into `state.skills` (path resolved to `<cwd>/.claude/skills/<name>/SKILL.md`
  or `~/.claude/skills/<name>/SKILL.md`; names with `:` are plugin skills and skipped; the resolved path is also
  touched). The time of a touch is the timestamp of the line holding the matching `tool_result`, else of the
  `tool_use`. Lines with `isSidechain: true` are ignored.
- `log.error(home, where, err)`, `log.pointer(home, record)`, `log.readPointers(home, sinceMs)`; both files rotate to
  `.1` past 10 MB; nothing is written under `XCUE_DRY`.
- `hookio.readInput() → Promise<object>`, `hookio.emit(eventName, text)` (prints the `hookSpecificOutput` JSON),
  `hookio.classify(input, cfg) → 'subagent' | 'notification' | 'slash' | 'empty' | 'prompt'` (§2.4),
  `hookio.arm(cfg, sessionId) → 'on' | 'off'` (FNV-1a of the session id when `hook.ab`, else `'on'`).
- `scripts/hook-prompt.js`, `scripts/hook-session-start.js`, `scripts/hook-post-edit.js`: on any error, exit 0,
  print nothing, `log.error`.

## CLI (scripts/xcue.js)

`init`, `index [--changed|--full|--list] [--limit-files N] [--quiet]`, `find <words> [--exact] [-k N] [--since
YYYY-MM-DD] [--path part] [--source name] [--json]`, `doctor [--names]`, `verify`, `stats [--days N]`,
`miss "<question>" <path:lines> "<how found>"`, `eval <file> [--misses] [--prompts <file>]`. Exit code 0 on success,
1 on findings (`verify`) or errors, 2 on usage errors.
