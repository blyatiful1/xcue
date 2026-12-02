# xcue internals: module contracts

This file fixes the contracts between the modules in `scripts/lib/`. `docs/DESIGN.md` says *what* xcue does; this
file says *which module does it and with what signature*. Section numbers (§) refer to DESIGN.md. It describes the
code as built; when the two disagree, fix one of them.

Conventions for all code:
- CommonJS, `'use strict'`, Node 22.13+, zero npm dependencies. `node:sqlite` is only ever required lazily through
  `store.requireSqlite()`, so a hook that has nothing to do exits before loading SQLite (§4). `child_process` is
  also loaded lazily on the prompt path (it costs a hook about 3 ms).
- Everything is synchronous (git via `execFileSync`/`spawnSync`), except reading hook stdin and writing hook stdout.
- Never format a number for a locale (no `toLocaleString`, no `Intl.NumberFormat`). Integers via `String(n)`,
  decimals via `toFixed`.
- Times in logs: ISO 8601 UTC with `Z` (`new Date().toISOString()`). Dates stored in the index: local time,
  `YYYY-MM-DD` or `YYYY-MM-DD HH:MM` (lib/dates.js).
- Line numbers are 1-based, counted after removing `\r`.
- Tests: `node --no-warnings --test "tests/*.test.js"` (never a bare `node --test` from a parent folder). A test sets
  `process.env.XCUE_HOME` to a fresh `fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'))` folder, writes a config there,
  and never touches the real home. Tests that depend on local time set `process.env.TZ = 'UTC'` first. Tests that
  spawn a hook or the CLI point `HOME`/`USERPROFILE` into the temp folder too. `tests/smoke.test.js` is §10 gate 2.
- Environment switches: `XCUE=off` (any case) turns every hook off. `XCUE_DRY=1` makes hooks and queries write
  nothing (no seen-set save, no pointer or error log, no inline reindex, no pending file, no background pass, no
  session cleanup); eval and doctor use it to time the hook. `xcue eval` itself still registers its question set.

## Files on disk

| Path | Written by | Content |
|---|---|---|
| `<XCUE_HOME>/config.json` | `xcue init` | config (§5.1) |
| `<XCUE_HOME>/logs/xcue.log` | log.error | one line per error: `<ISO> <where> <message>` (see below) |
| `<XCUE_HOME>/logs/pointers.jsonl` | log.pointer | one JSON line per in-scope hook call (§10; records below) |
| `<XCUE_HOME>/MISSES.md` | `xcue miss` | `YYYY-MM-DD \| question \| path:lines \| how found` (local date) |
| `<XCUE_HOME>/eval-sets.json` | `xcue eval` | JSON array of absolute paths of question sets; always denied |
| `<indexDir>/xcue.db` | indexer | the index (§5.7) |
| `<indexDir>/xcue.db.new` | indexer `--full` | build target, renamed over `xcue.db` when done; complete only with meta `built_at` |
| `<indexDir>/index.lock` | indexer | JSON `{"pid": n, "started": "<ISO>"}`; stale after 2 h, when the pid is gone, or unreadable for 60 s |
| `<indexDir>/index.last` | indexer | ISO time the last pass ended (read by the SessionStart hook without SQLite) |
| `<indexDir>/pending` | post-edit hook, query refresh | absolute paths, one per line, to reindex when the DB was busy or a `--full` build ran |
| `<indexDir>/pending.drain` | indexer | the pending paths a drain is working on; taken over by the next drain after a crash |
| `<indexDir>/sessions/<id>.json` | seen.js | seen-set and epoch state; ids sanitised to `[A-Za-z0-9_-]`, cut at 128 |

`xcue.log` `where` values: `index` (pass errors), `index-bound` (a walk bound hit, §5.2; not a pass error),
`fts-error` (counted by doctor), `query-refresh`, `hook-prompt`, `hook-session-start`, `hook-post-edit`. Messages are
one line, at most 2,000 characters, with the error name and its first stack frame. A hook with no config file writes
nothing at all.

`meta` keys: `schema` (`"1"`), `df_at` (ISO), `n_chunks` (at the last df refresh), `chunks_changed` (since the last
df refresh), `last_pass` (ISO), `built_at` (ISO, `--full` only, written last), `pass_stats` (JSON: `{denied: {rule:
n}, bounds: [{source, kind, at}], rules: {log: [paths], list: [paths], header: [paths]}, files: {source: n}}`; each
rules list holds at most 1,000 paths; `denied` rules are those of deny.js plus `always` and `symlink`).

## Library modules: config to records

- **config.js**: `load({file, home}) → cfg | null` (null when no config file; throws on invalid JSON).
  `normalize(raw, home)`, `xcueHome()`, `configPath()`, `homeDir()`, `expandHome(p)`, `resolvePath(p)` (a drive-letter
  or `\\server` path resolves with `path.win32` on every platform), `isUnder(child, parent)` (case-insensitive on
  win32), `inScope(cfg, cwd)`, `writeTemplate(force) → {file, written}`, `DEFAULTS`, `TEMPLATE`. A loaded cfg has:
  `xcueHome`, `indexDir` (absolute), `scopes` (absolute), `sources`, `include`, `chunk {chars, overlap, minChars}`,
  `deny` (`allow` resolved, `prefixes` `~`-expanded), `secrets.extra`, `mask`, `records`, `dates.fromBody`,
  `limits {maxFilesPerSource, maxDepth}`, `hook {...}`, `compact {...}`, `errors: []`. Normalised sources:
  - dir: `{name, kind: 'dir', root, recursive (default false), include, includeDirs, headers, sourceByName}`
  - file: `{name, kind: 'file', path}`
  - git: `{name, kind: 'git', repo, ref (default 'HEAD'), include, headers}` (a `sourceByName` is passed through)
- **deny.js**: `DEFAULT_DENY`, `normPath(p)`, `globRegex(glob)`, `globMatch(glob, s)` (case-insensitive; `*`/`?`
  within a segment, `**` across), `matchRel(glob, rel)` (a glob without `/` matches the file name, else the whole
  relative path), `makeDeny(cfg, {always: [absPaths]}) → {check(abs, rel, isDir) → null | 'always' | 'nameAny' |
  'dirNames' | 'fileNames' | 'prefixes', nameAny, dirNames, fileNames}`. `rel` is the path below the source root with
  `/` separators (`''` for the root). Name and folder rules test only segments of `rel`; prefix rules and the
  always-denied paths (XCUE_HOME, indexDir, `~/.claude/projects`, `opts.always`) test the absolute path. Windows
  paths resolve with `path.win32` on every platform. `allow` beats `prefixes` only; a folder on the way to an allowed
  path is not denied by `prefixes` (so the walk can reach it), but its own files are.
- **secrets.js**: `PATTERNS` (`[name, RegExp]`), `compile(extra) → patterns` (a bad user pattern is skipped),
  `scan(text, patterns) → {pattern, index} | null`, `scanAll(text, patterns) → [{pattern, index}]`. Never returns
  the matched value.
- **mask.js**: `makeMasker(cfg) → (text) => text` (e-mail → `[email]`, phone → `[phone]` if `mask.phone`),
  `maskEmails(text)` (a linear hand-written scan equal to the §5.6 regex), `maskPhones(text)`, `emailSpans(text)`.
- **terms.js**: `terms(text) → string` (forms joined by spaces), `termList(text)`, `pieces(text)`, `forms(piece)`,
  `clean(piece)`, `EXTENSIONS`.
- **query-tokens.js**: `STOP`, `promptForms(text, maxChars) → string[]` (unique, one FTS token each, stop words
  dropped), `ftsPieces(form)` (also replaces U+19B0–19C0, U+19C8–19C9 and U+1CF2–1CF3, which unicode61 treats as
  separators; drops one-code-point pieces), `quote(t)`, `orQuery(list)`, `exactQuery(text, maxChars) → {query,
  tokens}`, `isIdForm(f)`.
- **dates.js**: `findDates(text)`, `toStored(found, mtimeMs)`, `resolveYear(m, d, mtimeMs)`, `comparable(s)`,
  `clamp(stored, mtimeMs)`, `fmtMs(ms, withTime = true)`, `fmtParts(y, m, d, hh, mm)`, `firstDate(text, mtimeMs,
  {withYear})`, `latestIso(text)`, `nameDate(relpath)`, `chunkDate({text, trail, inHeadings, relpath, fromBody,
  headDate, toolMs, toolSrc, mtimeMs}) → {date, src}`. A year-less date must exist in a leap year (`29 Feb` yes,
  `30 Feb` no); an impossible time (`25:00`) keeps the day without a time.
- **chunk.js**: `splitLines(text)`, `parseBlocks(lines, {base, trail, frontMatter})`, `splitText(text, chars)`,
  `splitBlock(block, chars)`, `pack(blocks, {chars, overlap, minChars})`,
  `chunkMarkdown(textOrLines, opts, extra) → {chunks: [{start, end, text, trail: [titles], inHeadings: [titles]}],
  front}`, `parseFrontMatter(lines)`, `isSuperseded(front)`, `headingTitle(raw)`, `isTableSeparator(line)`, `FENCE`,
  `HEADING`, `fenceEnd`.

## records.js — record formats, script headers, the chunk dispatcher (§5.3, §5.4)

- `findRule(cfg, {name, rel, source}) → rule | null`. A rule matches when `matchRel(rule.match, rel)`, and
  `rule.atRoot` → `rel` has no `/`, and `rule.source` (optional) equals `source`, the effective source name (after
  `sourceByName`). `name` is used only when `rel` is missing. First match wins. Rule fields: `type` (`log`|`list`),
  `match`, `atRoot`, `source`, `entry` (log, regex source; default `DEFAULT_ENTRY`, the §5.3 example), `stamp` (list,
  regex source; capture group 1 is the date text, else the whole match), `stampWithin` (default 40).
- `headerChunk(lines) → {start, end, text} | null`: the leading comment block of a script, at most 80 lines: `#`,
  `//`, `::`, `REM` lines (a shebang counts), `/* ... */`, a Python docstring (which ends the header), a PowerShell
  `<# ... #>` block; leading blank lines, a leading `@echo off` and a leading `'use strict'` line are skipped. The
  header is whole lines; the body is never returned.
- `logTailStart(oldText, rule) → line | null`: 1-based start line of the last entry in the old content (§5.8).
- `chunkDoc(input) → {chunks, superseded, ruleType, rule}`, input:
  `{text, relpath, source, isHeader, cfg, mtimeMs, toolMs, toolSrc, fromLine?}` where `mtimeMs` is the file's
  modified time (git: commit time), `toolMs` the tool-made time (same values), `toolSrc` `'mtime'` or `'git'`.
  `fromLine` (1-based, optional): only chunks with `start >= fromLine` are returned; dates and titles are still
  computed from the whole text (log appends). A leading BOM is stripped. Each output chunk: `{start, end, text,
  heading, date, dateSrc, toolDate}`; `heading` is the trail joined with `' > '`. `ruleType` is `'header' | 'log' |
  'list' | 'markdown'`; `rule` is the applied log or list rule, else null.
  - header (`isHeader`): one chunk from `headerChunk`, or no chunk; heading `''`, dated like Markdown.
  - log: head part chunked as Markdown; when its first 12 lines hold a date, every head chunk gets that date as
    `date` and `toolDate` (`dateSrc` `'log'`), else it is dated like Markdown. Then one unit per entry (continuation
    lines stay, never merged, long entries split by lines then sentences); entry date from the first 20 characters
    of the entry line, else inherited (starting from the head date; with none, the tool date and `toolSrc`);
    heading = last `## ` title (cut at 120) + ` > ` + stamp (text before the first `: `, cut at 24); an entry that
    is itself a `## ` line has the title alone. `toolDate` = entry date, `dateSrc` = `'log'`.
  - list: only when the stamp yields a date in the first `stampWithin` lines, else Markdown. Front matter is its own
    unit; one unit per top-level list item with its indented lines; prose between items one unit per paragraph;
    headings build the trail; fenced code respected. Every chunk: `date` = `toolDate` = stamp date, `dateSrc` =
    `'list'`.
  - markdown: `chunkMarkdown`, then `dates.chunkDate` with `headDate` = first date with a year in the first 30
    lines; `toolDate` = `fmtMs(toolMs)`.
  - `superseded` from front matter (`chunk.isSuperseded`).
- Also exported: `DEFAULT_ENTRY`, `listUnits(lines)`, `listStamp(lines, rule, mtimeMs)`, `ruleRegex(src)` (null
  when it does not compile).

## store.js — SQLite (§5.7)

- `requireSqlite()` → the `node:sqlite` module (lazy, cached).
- `DB_FILE` (`'xcue.db'`), `dbPath(cfg)` → `<indexDir>/xcue.db`.
- `SCHEMA` — the SQL of §5.7 plus two lookup indexes the indexer needs: `doc_sha ON doc(sha256)` and `doc_dup ON
  doc(dup_of) WHERE dup_of IS NOT NULL` (the indexer adds them to an older index that lacks them).
- `openWrite(file)` → `DatabaseSync`; creates the folder, and the schema under `BEGIN IMMEDIATE` if missing (checked
  again inside the lock); `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=2000`.
- `openBuild(file)` → for `--full`: deletes the file and its `-wal`, `-shm`, `-journal`, then a fresh file with the
  schema, `journal_mode=DELETE`, `synchronous=OFF`.
- `openRead(file)` → `new DatabaseSync(file, {readOnly: true})` with `busy_timeout=2000`, or `null` when the file
  does not exist.
- `createSchema(db)` — `SCHEMA` plus `meta.schema = '1'`; joins a transaction the caller already holds.
- `getMeta(db, key)`, `setMeta(db, key, value)` (numbers and booleans as `String(v)`, objects as JSON, `undefined` as
  NULL).
- `tx(db, fn)` — `BEGIN IMMEDIATE`, `fn()`, `COMMIT`; `ROLLBACK` and rethrow on error. Works before Node 22.16 (no
  `db.isTransaction`) by tracking its own transactions.
- `isBusy(err)` → true for SQLITE_BUSY / SQLITE_LOCKED (primary codes 5 and 6, extended codes included) or a
  "database is locked" message.
- `refreshDf(db)` — `DELETE FROM df; INSERT INTO df SELECT term, doc FROM vocab`; sets `df_at`, `n_chunks`,
  `chunks_changed = 0`; joins a caller's transaction.
- `nChunks(db)` → `meta.n_chunks`, else `SELECT count(*) FROM chunk`.
- `swapIn(indexDir) → boolean` — move `xcue.db.new` over `xcue.db` (§5.8): false when there is no `.new`;
  `wal_checkpoint(TRUNCATE)` on the old file and try `journal_mode=DELETE`; false (keeping `.new`) when the old WAL is
  still not empty after the busy timeout; unlink the old `-wal`, `-shm`, `-journal`; rename, retrying for 5 s on
  EPERM/EACCES/EBUSY only; remove any sidecar a connection to the old file left next to the new one; set the new
  file to WAL. Callers close their own connections to `xcue.db` first.
- `stemmer() → (forms: string[]) => string[]`, with `.close()` — stems exactly as the index has them: an in-memory
  FTS5 table with the same tokenizer and `fts5vocab(..., 'instance')` (§6.1 step 5). A form that yields several
  tokens maps to its first; one that yields none maps to itself.
- `TOKENIZE` — the tokenizer string `porter unicode61 tokenchars '.-_:\#@+%~'`.

## walk.js — file sources (§5.2)

- `walkSources(cfg, deny, stats) → entries[]` for `dir` and `file` sources (not git), in config order; a file
  reachable from two sources belongs to the first. Entry: `{source, sourceName, kind: 'file', abs, rel, root,
  isHeader, size, mtimeMs}`. `source` is the effective name after `sourceByName` (`{glob: name}`), `sourceName` the
  configured name; `rel` uses `/`; for a file source `rel` is the base name and `root` its folder. `isHeader` is true
  when the file matches the source's `headers` globs and not its `include` globs.
- Folders are checked before they are entered, files (include/headers first, then deny) before they are opened; a
  denied folder counts once. Symlinks and junctions are never followed (`Dirent.isSymbolicLink()`, `lstat`); a
  configured root or file path that is itself a link is not followed either and counts as denied `symlink`.
  `recursive` decides whether any subfolder is entered; `includeDirs` then limits which subfolders at the root are.
- Bounds: `limits.maxFilesPerSource` counts every regular file the walk meets and stops that source at the first file
  over it (`{source, kind: 'files', at: rel}`); `limits.maxDepth` skips deeper folders and is recorded once per
  source (`{source, kind: 'depth', at: rel}`); the rest of the source is still walked. A dir root that does not exist
  gives no entries.
- `stats` (mutated, added to): `{denied: {rule: n}, bounds: [{source, kind, at}], files: {source: n}}`.
- `resolveFile(cfg, abs, deny) → entry | null` — the walk's decision for one absolute path without walking (same
  recursion, includeDirs, depth, include/headers and deny on the root, every folder and the file, no link on the
  way); null for a path in no dir or file source, a denied path, a missing file or anything not a regular file. Used
  by post-edit, the pending drain and the query-time refresh.
- Also exported: `effectiveSource(src, rel)`, `headerFlag(src, rel) → false | true | null` (null: not in the source).

## git.js — git sources (§5.8)

Every git call drops the variables that point git elsewhere (`GIT_DIR`, `GIT_WORK_TREE`, ...) and sets
`GIT_OPTIONAL_LOCKS=0`; a ref starting with `-` is refused.

- `lsTree(repo, ref) → [{blob, size, path, mode}]` (blobs only, `ls-tree -r -l -z --full-tree`, so paths are
  relative to the repository root; `repo` should be the root).
- `catFiles(repo, blobs) → Map<blob, Buffer>` — one `git cat-file --batch` process per 500 blobs; missing ids are
  left out.
- `commitTimes(repo, ref) → Map<relpath, ms>` — one `git log --format=%x01%ct --name-only --no-renames --root -z
  <ref>` pass; the latest commit time per path.
- `gitEntries(src, deny, stats) → entries[]`: `{source, sourceName, kind: 'git', repo, ref, rel, abs:
  '<repo>@<ref>:<rel>', blob, size, isHeader}`, links (mode 120000) skipped, filtered by include/headers globs and
  `deny.check(path.join(repo, rel), rel, false)` (a denied folder counts once). `source` follows `sourceByName` when
  set. Throws when the repository or ref is missing. The checkout is never changed.

## indexer.js — passes and single files (§5.8)

- `runPass(cfg, opts) → result`, opts `{full, limitFiles, quiet, log, onFile}` (`log(text)` prints progress and
  errors unless `quiet`; `onFile(status, entry)` after each file). Steps: take the lock (`acquireLock`; if held,
  return `{skipped: 'locked', ...zero counts}`); swap in a leftover `xcue.db.new` only when it has meta `built_at`,
  else delete it; a changed pass drains `pending` (moved to `pending.drain`, an empty `pending` left behind, busy
  paths appended back); walks (`walk.walkSources` plus `git.gitEntries` per git source; a failing git source and a
  missing dir root keep their docs that pass); logs each walk bound (`index-bound`); deletes docs not seen (not with
  `limitFiles`); then per file: unchanged when source, relpath, size and mtime (within 1 ms) are equal (git: source,
  relpath, blob and ref), else read and hash; same sha256 updates size and time only; a sha256 equal to another
  doc's (lowest id with `n_chunks > 0` and no `dup_of`) stores a copy (`dup_of`, `n_chunks` 0, the target's
  `superseded`); a grown `log` file whose first old-size bytes hash to the stored sha256 redoes only the chunks from
  `logTailStart` on; else the doc is reindexed. One transaction per file, every decision made on a fresh row under
  `BEGIN IMMEDIATE`. Copies of a doc that changed or went away are repaired in the same transaction: repointed to
  another doc with the old content, else the first is reindexed in its place and the others point to it. Git blobs
  come from one `cat-file --batch` per 500, commit times from one `git log` per repo and ref. Then `df` is refreshed
  (df empty, more than 5% of chunks changed, or `df_at` older than 24 h), `meta.pass_stats` and `meta.last_pass` are
  written, session files older than 7 days are removed (`seen.cleanup`), `index.last` is written, and the lock is
  released. `full` builds `xcue.db.new` with `store.openBuild` (refreshes df, writes `built_at` last), closes it,
  calls `store.swapIn`, and on success drains `pending` into the new index; on failure `.new` is kept for the next
  pass.
  Result: `{files, indexed (appends included), appended, unchanged, copies, deleted (every doc removed), chunks
  (inserted), secretHits, denied, bounds, errors: [strings], ms, pending (paths drained), swapped, dfRefreshed,
  sessionsRemoved, skipped?: 'locked'}`.
- `listPass(cfg) → {files: [{source, path, kind, rel, repo?, ref?}], denied: {rule: n}, bounds, rules: {log, list,
  header}, errors}` — what a pass would read; reads no content and opens no index.
- `indexPath(db, cfg, abs, ctx?) → 'indexed' | 'unchanged' | 'copy' | 'removed' | 'skipped'` — one file by absolute
  path (via `walk.resolveFile`) on a write connection; removes the doc when the file is gone or no longer belongs to
  a source; `'skipped'` for git docs (passes only) and paths that are not docs; copy handling as in a pass.
- `reindexOrPend(cfg, abs, opts?) → status | 'pending'` — post-edit entry point, opts `{busyTimeout}`. `'skipped'`
  under `XCUE_DRY`, for an existing file outside every source (before SQLite loads) and when no `xcue.db` exists yet;
  `'pending'` (path appended to `<indexDir>/pending`) while `building()` or when the DB is busy; else `indexPath`.
- `removeDoc(db, docId, ctx?)` — deletes chunks, FTS rows and secret hits in one transaction, repairs copies.
- `acquireLock(indexDir) → boolean`, `releaseLock(indexDir)`, `lockHeld(indexDir) → boolean` (stale rules applied),
  `lastPassMs(indexDir) → ms | 0` (from `index.last`), `building(indexDir) → boolean` (lock held and `xcue.db.new`
  present: writes to `xcue.db` would race the swap), `pendingPath(indexDir)`.
- `evalSets(cfg) → [abs]`, `addEvalSet(cfg, file)` (atomic write of `eval-sets.json`).
- Indexing one doc: title = `<source>/<rel>`; for each chunk from `records.chunkDoc`: scan title, heading and text
  with the secret patterns (raw, before masking) — a hit drops the chunk and inserts
  `secret_hit(doc, line, pattern, found_at)` (never the value); else insert the `chunk` row and the `fts` row
  (`rowid = chunk.id`, `terms = terms.terms(mask(title) + '\n' + mask(heading) + '\n' + mask(text))`). The doc row:
  `path` = absolute file path (native separators) or `<repo>@<ref>:<rel>`; `relpath` = rel; `size` = bytes hashed;
  `mtime_ms` = rounded mtime (git: commit time at the ref, now if unknown); `superseded` from front matter;
  `dropped` = chunks dropped by the secret scan; `meta.chunks_changed` += chunks deleted + inserted.

## query.js — search, freshness, snippets (§6, §5.8 item 3, §2.3)

- `search(db, cfg, text, opts) → result`, opts `{mode: 'hook'|'find', exact, k, since, pathPart, source, typo}`.
  Result: `{mode, forms, selected, rare, hits, silent, error, typo: [{from, to}], postings}`. `silent` is `null` or one
  of `'no-forms'`, `'no-rare'` (hook mode only; decided before any FTS query), `'no-hits'`, `'fts-error'` (logged with
  where = `fts-error`). OR mode: forms from `promptForms` (cut at `hook.maxPromptChars`), stemmed with one cached
  `store.stemmer()` for the df lookup (a term missing from df counts 0, so rare); sorted by df and taken while the
  df sum stays within `hook.budget`, at most 32 — the rarest form is always taken. A selected form is rare when its
  df is at most `max(20, hook.rareDf × chunks)`. Exact mode: `exactQuery`. Ranking
  (§6.3): `bm25` with `LIMIT 50` (1,000 in find mode with filters), joined to chunk and doc, sorted superseded last,
  score rounded to 6 decimals, `tool_date` newest first (missing last), FTS order; best chunk per doc (copies have no
  chunks, so they fold into their original). Filters: `since` (chunk date), `pathPart` (case-insensitive), `source`.
  Hook mode keeps only hits holding a rare form (a second MATCH restricted to the candidate rowids, skipped when every
  selected form is rare) and returns up to 50 docs; find mode slices to `opts.k` when given. `exactId` is set by the
  same restricted MATCH over the selected id forms (`isIdForm`). Typo fallback (§6.6) when `opts.typo` or
  `hook.typo`. Hit: `{chunkId, docId, path, kind, repo, ref, relpath, source, start, end, score, date, toolDate,
  superseded, size, mtimeMs, exactId}`.
- `run(cfg, text, opts) → result` — opens the read DB (`{silent: 'no-index'}` with empty arrays if missing),
  `search`, then, unless `XCUE_DRY`, `opts.fresh === false` or `indexer.building()`, stats the files of the first `k`
  hits (`opts.k`, else `hook.k` in hook mode, 8 in find mode): a changed file under 1 MB, or a file that is gone, goes
  to `indexer.indexPath` on a write DB with `busy_timeout` 500 ms, and the search runs once more. Busy errors are
  ignored; others are logged as `query-refresh`.
- `snippet(hit, forms, cfg) → {heading, snippet}` — read live from the file (git: `git cat-file blob <ref>:<rel>`):
  `heading` is the trail at `hit.start`, else of the first heading inside the range (empty for non-prose files);
  `snippet` starts at the first line holding a query form (whole token, else by stem), at most 600 characters,
  whitespace collapsed, masked with `mask.makeMasker(cfg)` before cutting. Empty strings when the doc is unreadable.
- Also exported: `refresh(cfg, hits)`, `within1(a, b)`, `typoWords(text, maxChars)`, `cmpToolDate(a, b)` and the
  constants `FTS_LIMIT`, `MAX_FORMS`, `MIN_RARE_DF`, `REFRESH_MAX_BYTES`, `SNIPPET_CHARS`.

## pointer.js, eval.js (§2.1, §10)

- `pointer.display(hit, cwd) → 'path:first-last'` (relative to `cwd` when under it, else absolute; git:
  `<absolute repo>@<ref>:<relpath>:<first>-<last>`). `pointer.docDisplay(abs, cwd)` (Windows path rules when either
  path is a Windows path). `pointer.line(prefix, items, maxChars) → string | null` (items joined with `SEP` = ` · `,
  whole line ≤ maxChars, an item that does not fit is dropped and later ones still tried; no cap when maxChars is not
  a number; null when no item fits). `PREFIX_PROMPT = 'xcue pointers (unverified until read): '`,
  `PREFIX_CHANGED = 'xcue changed since you read them: '`, `PREFIX_CUT = 'xcue cut from your copy: '`.
- `eval.runEval(cfg, file, {k, cwd})` — §10 item 4: registers the set (`indexer.addEvalSet`, even under `XCUE_DRY`)
  and removes it from the index if it was indexed (its hits are ignored either way); recall and MRR at k (default 8)
  and at 3 in find mode (exact mode for questions named in `"exact"`), and the hook policy (hook-mode search plus
  `speak`) as right / silent / wrong. `eval.runMisses(cfg, {k, cwd})` — §10 item 5, from `<XCUE_HOME>/MISSES.md`.
  `eval.runPrompts(cfg, file, {cwd, hookSample, hookScript})` — §10 item 6: a transcript `.jsonl`, a folder of them,
  a one-prompt-per-line file or JSONL of `{prompt, session_id, agent_id}`; classifies with `hookio.classify`,
  simulates seen-set and epoch cap per session and epoch, and times the real hook process on up to 20 prompts
  (`XCUE_DRY=1`). Each returns a report (`type: 'eval' | 'misses' | 'prompts'`); `eval.format(report)` renders it.
  `runEval` and `runMisses` throw when `xcue.db` is missing. `eval.speak(cfg, res, {pointers: Set, chars}, cwd) →
  {silent} | {line, items, hits}` is the hook's choice (seen, epoch cap with the exactId exception, `hook.k`,
  `pointer.line`, `too-long`); `hook-prompt.js` keeps an inline copy so a prompt never loads the indexer. Also
  exported: `evaluate`, `parseAnswer`, `pathMatches`, `answerMatches`, `loadQuestions`, `parseMisses`,
  `collectPrompts`, `recordOf`, `typedText`, `pct`.

## seen.js, transcript.js, log.js, hookio.js (§2, §6.5, §10)

- `seen.load(indexDir, sessionId) → state`:
  `{v: 1, session, epoch: 0, chars: 0, pointers: [], offset: 0, touched: {abs: ms}, skills: {name: {path, ms}},
  reported: {abs: mtimeMs}, updated}`; a fresh state when the file is missing, corrupt, another version, or holds
  another session id. `seen.save(indexDir, state) → boolean` (atomic tmp + rename with a short retry; false and
  nothing written under `XCUE_DRY`), `seen.newEpoch(state)` (epoch + 1, pointers and chars reset),
  `seen.cleanup(indexDir, maxAgeMs = 7 days) → removed` (by file age, stray `.tmp` too; nothing under `XCUE_DRY`).
  Also exported: `MAX_AGE_MS`, `sanitize`, `sessionsDir`, `fileFor`, `fresh`.
- `transcript.scan(file, state, {cwd, home, budgetMs, firstBytes, readBytes}) → {start, offset, bytes, parsed,
  touches, skills, stopped: 'eof' | 'budget' | 'missing'}` — incremental from `state.offset` (reset to 0 if the file
  shrank; an offset inside a line skips to the next line; first scan limited to the last 64 MB; time budget 3 s; a
  partial last line is left for the next scan). Records `Read`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit` paths
  (resolved against cwd) into `state.touched` and `Skill` names into `state.skills` (path resolved to
  `<cwd>/.claude/skills/<name>/SKILL.md`, else `~/.claude/skills/<name>/SKILL.md`; not recorded when neither exists;
  names with `:` or path separators are skipped; the resolved path is also touched). The time of a touch is the
  timestamp of the line holding the matching `tool_result` (a result with `is_error: true` records nothing); a
  `tool_use` still waiting for its result rewinds the offset to its line, unless it is at the scan's start, when its
  own time is used. Times only go up. Lines with `isSidechain: true` are ignored. A missing file changes nothing.
- `log.error(home, where, err)`, `log.pointer(home, record)` (adds `time` first when missing),
  `log.readPointers(home, sinceMs)` (the rotated `.1` first, bad lines skipped), `log.readErrors(home, sinceMs) →
  [{time, where, message}]`; both files rotate to `.1` past 10 MB; nothing is written under `XCUE_DRY`; nothing here
  throws. `home` falls back to `config.xcueHome()`. Also exported: `isDry()`, `logsDir`, `errorFile`, `pointerFile`,
  `MAX_BYTES`.
- `hookio.readInput(stream = stdin) → Promise<object>` (`{}` for empty input, a terminal or a non-object; rejects on
  invalid JSON), `hookio.emit(eventName, text, out = stdout) → Promise<boolean>` (prints the `hookSpecificOutput`
  JSON; nothing for empty text; resolves when written), `hookio.classify(input, cfg) → 'subagent' | 'empty' |
  'notification' | 'slash' | 'prompt'` (§2.4, checked in that order: `agent_id`, a blank prompt, `<task-notification>`
  or a leading `hook.skipTags` tag, a first word `/name` with no second `/`; a notification is `'prompt'` when
  `hook.notifications` is `'on'`), `hookio.arm(cfg, sessionId) → 'on' | 'off'` (32-bit
  FNV-1a of the UTF-8 session id, even → on, when `hook.ab`, else `'on'`), `hookio.fnv1a(s)`.

## Hooks (scripts/hook-*.js)

Each hook returns at once on `XCUE=off`, reads stdin, returns when `config.load()` is null, and on any error exits
0, prints nothing and writes one `xcue.log` line under its own name (none when there is no config file). Latency in
records is `Math.round(performance.now())`, Node's start included.

- `hook-prompt.js`: out of scope → nothing, not even a record. A kind other than `'prompt'` → record with silent
  `skip-<kind>`, no SQLite. Else `query.run(cfg, prompt, {mode: 'hook', k: hook.k})`, then the `eval.speak` rules
  inline; the seen state is saved before printing; the A/B off arm records and logs but prints nothing. Record:
  `{time, session, epoch, kind, silent, forms (count), rare (count), pointers: [{path, doc, lines: 'a-b', rank}],
  chars, ms, arm, event: 'prompt', cwd}`; `path` is the doc as shown (relative, absolute or `repo@ref:relpath`),
  `doc` the stored path, `rank` the 1-based position in the hits. Silence reasons: `skip-notification`,
  `skip-slash`, `skip-subagent`, `skip-empty`, `no-index`, `no-forms`, `no-rare`, `no-hits`, `fts-error`, `seen`,
  `epoch-cap`, `too-long`. Never a prompt word.
- `hook-session-start.js`: `agent_id` or out of scope → nothing. `startup`, `resume`, `clear` start a detached
  `node --no-warnings xcue.js index --changed --quiet` (`detached`, `stdio: 'ignore'`, `windowsHide`, `unref`) unless
  `XCUE_DRY`, `indexer.lockHeld`, or `index.last` is under 10 minutes old (no SQLite); `clear` also starts a new
  epoch. `compact`: `seen.load`, `transcript.scan` (errors logged, the hook goes on), `seen.newEpoch`; changed items
  are touched `'file'` docs in the index (`COLLATE NOCASE` on win32) whose current mtime is later than touch + 1 s and
  not already reported at that mtime, newest first; cut items are loaded skills whose SKILL.md (CR removed) is longer
  than `compact.skillCutChars`, from the line holding character `max(0, cut − 200)` to the last line, newest load
  first, none for a path already changed. At most `compact.maxPaths` items, changed first, one line with
  `PREFIX_CHANGED` (cut items then end ` (cut from your copy)`) or, with cut items only, `PREFIX_CUT`; no character
  cap. The line counts against the new epoch; reported mtimes are kept. Record: `{time, session, epoch (the new
  one), kind: 'compact', silent: null | 'no-changes', pointers: [{path, doc, lines? (cut items), rank, type:
  'changed' | 'cut'}], chars, ms, arm, event: 'compact', cwd}`.
- `hook-post-edit.js`: runs for subagents too; nothing under `XCUE_DRY`. Before anything heavy loads it lets a path
  through only when it ends in `.md`, or a source has `headers` globs, or a dir source includes non-`.md` globs, or a
  file source has that base name; then `walk.resolveFile(cfg, abs, makeDeny(cfg))` (null → exit before the indexer
  and SQLite load), then `indexer.reindexOrPend(cfg, abs)`, which checks again with the eval sets denied too.

## CLI (scripts/xcue.js)

`init [--force]`, `index [--changed|--full|--list] [--limit-files N] [--quiet]`, `find <words> [--exact] [-k N]
[--since YYYY-MM-DD] [--path part] [--source name] [--json]`, `doctor [--names]`, `verify`, `stats [--days N]`,
`miss "<question>" <path:lines> "<how found>"`, `eval [<file>] [--misses] [--prompts <file>] [--json]` (a file, or
at least one of the flags). Options are strict (an unknown option or bad value is a usage error before the config
loads); `--` ends them. Exit code 0 on success, 1 on findings (`verify`, `doctor` with a FAIL line) or errors (no
config, no index for `find`/`verify`/`eval`, an FTS error, a pass with errors), 2 on usage errors. Details:
- The CLI filters node:sqlite's ExperimentalWarning itself, so running it through its shebang is quiet.
- `init` with an existing config prints `config exists: <path> (use --force to overwrite)` and exits 0.
- `index`: one summary line (`--quiet` prints nothing); a pass skipped because another holds the lock exits 0.
  `--changed`, `--full` and `--list` are mutually exclusive.
- `find --json` prints `{hits: [{rank, pointer, path, kind, repo, ref, relpath, source, start, end, score, date,
  toolDate, superseded, heading, snippet}], note}`; text mode ends with the note line; `no hits` exits 0.
- `doctor --names` prints only the weak-names report (from the index, or from `listPass` before any index).
- `verify` lists docs gone from disk as `not checked`, not as findings.
- `stats` reads transcripts under `$CLAUDE_CONFIG_DIR/projects` when set, else `~/.claude/projects`; a pointer
  counts as opened by a Read or Grep of its path, or a Bash command naming it (git docs: `ref:relpath`), after the
  record and before the next `compact_boundary`.
- `eval --json` prints the reports keyed `eval`, `misses`, `prompts`.
