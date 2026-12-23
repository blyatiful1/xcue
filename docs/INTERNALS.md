# xcue internals: module contracts

This file fixes the contracts between the modules in `scripts/lib/`. `docs/DESIGN.md` says *what* xcue does; this
file says *which module does it and with what signature*. Section numbers (§) refer to DESIGN.md. It describes the
code as built; when the two disagree, fix one of them.

Conventions for all code:
- CommonJS, `'use strict'`, Node 22.16+, zero npm dependencies. `node:sqlite` is only ever required lazily through
  `store.requireSqlite()`, so a hook that has nothing to do exits before loading SQLite (§4). `child_process` is
  also loaded lazily on the prompt path (it costs a hook about 3 ms), and so is `secrets.js` in query.js (only `find`
  prints text; compiling the patterns cost the hook about 2 ms).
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
  `tests/portable.js` (not a test file) holds the helpers that keep the suite runnable on every platform. Loading it
  sets the temp folder's environment variable (TMPDIR, or TEMP and TMP on Windows) to the folder's real spelling, for
  the process and its children: on macOS `/var` is a link to `/private/var`, and on Windows TEMP may be an 8.3 short
  name, and a fixture path of a third spelling fails the tests that print pointers relative to the cwd or compare the
  configured with the real spelling. So every test file that makes a temp folder requires it. For Windows: `requireOption`
  gives NODE_OPTIONS `--require` with forward slashes, quoted only for a space or quote, because Node unescapes
  backslashes inside a quoted NODE_OPTIONS value. `rmTree` is a recursive removal with `maxRetries` 10 and
  `retryDelay` 100. `linkDir` makes a junction. `tryLinkFile` and `linkFile` make file symlinks; EPERM on win32 skips
  the test that needs one, with the reason. `caseFolds` probes the folder. `killedHard` means SIGKILL on POSIX, and
  status 1 with no signal on Windows. `native` and `rx`: file pointers print with native separators, while relpaths,
  git paths and pointer keys keep `/`. `tests/regress-owner-tests.test.js` checks every test file for the patterns
  that broke the Windows run (a literal `--require` in NODE_OPTIONS, non-junction symlinks, `rmSync` without retries,
  SIGKILL by signal name, POSIX `file_path` fixtures). Every CLI helper sets `XCUE_DOCTOR_CLAUDE=off`; a test of the
  check itself sets `on` and puts a fake `claude` first on PATH. Git fixtures with names Windows cannot hold (a
  newline, a symlink) go in by plumbing (`hash-object`, `update-index --cacheinfo`, `skip-worktree`).
- Environment switches: `XCUE=off` (any case) turns every hook off. `XCUE_DRY=1` makes hooks and queries write
  nothing (no seen-set save, no pointer or error log, no inline reindex, no pending file, no background pass, no
  session cleanup); eval and doctor use it to time the hook. `xcue eval` itself still registers its question set.
  `XCUE_DOCTOR_CLAUDE=off` (any case, spaces trimmed) makes doctor start no `claude` process: the skill-cut line is
  `--` and an `info` line says the version check was skipped.

## Files on disk

| Path | Written by | Content |
|---|---|---|
| `<XCUE_HOME>/config.json` | `xcue init` | config (§5.1) |
| `<XCUE_HOME>/logs/xcue.log` | log.error | one line per error: `<ISO> <where> <message>` (see below) |
| `<XCUE_HOME>/logs/pointers.jsonl` | log.pointer | one JSON line per in-scope hook call (§10; records below) |
| `<XCUE_HOME>/logs/<file>.rotating` | log.js | exclusive marker of the process rotating `xcue.log` or `pointers.jsonl`; removed when done, or by anyone once older than 60 s |
| `<XCUE_HOME>/MISSES.md` | `xcue miss` | `YYYY-MM-DD \| question \| path:lines \| how found` (local date) |
| `<XCUE_HOME>/eval-sets.json` | `xcue eval` | JSON array of absolute paths of question sets; always denied |
| `<XCUE_HOME>/claude-projects.json` | SessionStart hook (deny.recordProjects) | `{"v": 1, "folders": [abs]}`: Claude Code's projects folders as its own environment names them, at most 32; every deny checker keeps them out too; folder paths only |
| `<indexDir>/xcue.db` | indexer | the index (§5.7) |
| `<indexDir>/xcue.db.new` | indexer `--full` | build target, renamed over `xcue.db` when done; complete only with meta `built_at` |
| `<indexDir>/index.lock` | indexer | JSON `{"pid", "started": "<ISO>", "host", "pidStart"? (Linux)}`; the mtime is the heartbeat, refreshed at least every 30 s by the pass; stale when the mtime is over 10 min old, when the pid is gone, when `pidStart` differs from /proc (Linux), or when it has been unreadable for 60 s; a lock from another host is judged by its heartbeat only |
| `<indexDir>/index.last` | indexer | ISO time the last pass ended (read by the SessionStart hook without SQLite) |
| `<indexDir>/pending` | post-edit hook, query refresh | absolute paths, one per line, to reindex when the DB was busy or a `--full` build ran; drained by the next pass (a changed pass first, a `--full` after its swap or refusal) |
| `<indexDir>/pending.drain` | indexer | the pending paths a drain is working on; taken over by the next drain after a crash |
| `<indexDir>/sessions/<id>.json` | seen.js | seen-set, epoch state, the session's salt and its prompt keys (never prompt text) and the transcript scan state; ids sanitised to `[A-Za-z0-9_-]`, cut at 128 |

`xcue.log` `where` values: `index` (pass errors, a pass that fails as a whole, and a pass that lost its lock),
`index-bound` (a walk bound hit or a folder the walk could not read, §5.2; not a pass error), `index-swap` (a `--full`
or leftover swap that failed; `.new` is kept for the next pass),
`fts-error` (counted by doctor), `query-refresh`, `hook-prompt`, `hook-session-start`, `hook-post-edit`. Messages are
one line, at most 2,000 characters, with the error name and its first stack frame. A hook with no config file writes
nothing at all.

`meta` keys: `schema` (`"1"`), `df_at` (ISO), `n_chunks` (at the last df refresh), `chunks_changed` (since the last
df refresh), `last_pass` (ISO), `built_at` (ISO, `--full` only, written last), `secrets_sig` (the
`secrets.signature` of the patterns the index was built with; see `runPass`), `secrets_rescan` (JSON list of the
sources whose docs still hold chunks scanned with older patterns, because they could not be read when the patterns
changed), `fts_deleted` (`'1'` after a chunk deletion until the next FTS merge), `pass_stats` (JSON: `{denied: {rule:
n}, bounds: [{source, kind, at, code?}], rules: {log: [paths], list: [paths], header: [paths]}, files: {source:
n}}`; bound kinds are `files`, `depth` and `unreadable` (with the error `code`); each rules list holds at most 1,000
paths; `denied` rules are those of deny.js plus `always` and `symlink`).

## Library modules: config to records

-  **config.js**: `load({file, home}) → cfg | null` (null when no config file; throws on invalid JSON).
  `normalize(raw, home)`, `xcueHome()`, `configPath()`, `homeDir()`, `expandHome(p)`, `resolvePath(p)` (a drive-letter
  or `\\server` path resolves with `path.win32` on every platform), `isUnder(child, parent)` (case-insensitive on win32;
  only a `..` segment leads out, so `..plan.md` is inside), `inScope(cfg, cwd)`,
  `writeTemplate(force) → {file, written}` (`TEMPLATE`, with `indexDir` under an `XCUE_HOME` set elsewhere, unless that
  is inside Claude Code's config folder), `DEFAULTS`, `TEMPLATE`. A loaded cfg has: `xcueHome`, `indexDir` (absolute),
  `scopes` (absolute), `sources`, `include`, `chunk {chars, overlap, minChars}`, `deny` (`allow` resolved, `prefixes`
  `~`-expanded), `secrets.extra`, `mask`, `records`, `dates.fromBody`, `limits {maxFilesPerSource, maxDepth}`,
  `hook {...}`, `compact {...}`, `errors: []` and `warnings: []` (strings; doctor prints errors as FAIL, warnings as
  warn). Every configured path (`indexDir`, `scopes`, `root`, `path`, `repo`, `deny.allow`, `deny.prefixes`) must be a
  string that is absolute after `~` expansion (a drive-letter or UNC path counts on every platform); otherwise it is an
  error and never resolved against the cwd: `indexDir` falls back to the default, a source or list entry is dropped.
  An `indexDir` the config names inside Claude Code's config folder (`~/.claude` or `$CLAUDE_CONFIG_DIR`, equal or
  below) is an error too, and falls back to `<XCUE_HOME>/index`, not the shared default, so two homes with such a
  config do not share one index and delete each other's docs.
  Also errors, each falling back to the default: a top-level config that is not an object, a section of the wrong type,
  the booleans `deny.useDefaults`, `mask.email`, `mask.phone`, `hook.typo`, `hook.ab`, `compact.changedSinceRead`,
  `compact.skillCut`, the whole numbers `limits.maxFilesPerSource` (≥ 1), `limits.maxDepth`, `compact.maxPaths` and
  `compact.maxSkillCuts` (≥ 0), `compact.skillCutChars` (≥ 0) and `hook.notifications` (`"off"` or `"on"`). Warnings: a
  dir source with `includeDirs` but not `recursive: true`, and `includeDirs` on a git source. Normalised sources:
  - dir: `{name, kind: 'dir', root, recursive (default false), include, includeDirs, headers, sourceByName}`
  - file: `{name, kind: 'file', path}`
  - git: `{name, kind: 'git', repo, ref (default 'HEAD'), include, headers}` (a `sourceByName` is passed through)
- **deny.js**: `DEFAULT_DENY`, `normPath(p)`, `globRegex(glob)`, `globMatch(glob, s)` (case-insensitive; `*`/`?` within
  a segment, `**` across), `matchRel(glob, rel)` (a glob without `/` matches the file name, else the whole relative
  path), `realSpelling(p)` (the path as the file system spells it: links and junctions resolved by
  `fs.realpathSync.native`, 8.3 short names expanded on Windows; a missing tail is kept below the deepest folder that
  exists; null when nothing resolves), `makeDeny(cfg, {always: [absPaths]}) → {check(abs, rel, isDir) → null |
  'always' | 'nameAny' | 'dirNames' | 'fileNames' | 'prefixes', alwaysDenied(abs, isDir) → {path, projects} | null,
  projectsLevel(abs) → [{path, inside}] | null, nameAny, dirNames, fileNames}`. `rel` is the path below the source root
  with `/` separators (`''` for the root). A backslash in a glob is a separator too (`docs\*.md` is `docs/*.md`). Name
  and folder rules test only segments of `rel`; prefix rules and the always-denied paths (XCUE_HOME, indexDir,
  `opts.always`, and the projects folders: `$CLAUDE_CONFIG_DIR/projects` when that variable is set in the process,
  `~/.claude/projects`, and those recorded in `<XCUE_HOME>/claude-projects.json`) test the absolute path. The record
  exists because a process outside Claude Code (a shell, a scheduled run) may lack Claude Code's `CLAUDE_CONFIG_DIR`:
  `recordProjects(xcueHome, folders) → boolean` adds folders (deduplicated by `normPath`, at most 32, the newest kept)
  with a temp file and a rename retried on EPERM, EACCES and EBUSY, writing only when one is new;
  `recordedProjects(xcueHome) → [abs]` reads it (`[]` when missing or unreadable; non-absolute entries dropped);
  0.1.4: `claudeShape(dir, entries) → 'config' | 'project' | null` knows a Claude Code folder by its entries
  (`history.jsonl` beside `projects`, or `projects` whose first 16 project folders include one with `<uuid>.jsonl`
  beside a `<uuid>` folder: config; `<uuid>.jsonl` beside `<uuid>` in the folder itself: project), and the checker's
  `learn(dir, dirents)`, which walk.js calls for every folder it lists before checking its entries, adds a config
  folder to the config and projects rules (and to `learned()`, which `indexer.collect` records with `recordProjects`)
  or a project folder's parent to the projects rule (this checker only);
  `envProjects()` gives this process's two, `$CLAUDE_CONFIG_DIR`'s first; `claudeProjects()` the one Claude Code uses
  in this environment; `PROJECTS_FILE`. `normPath` lower-cases, uses `/`, drops doubled and trailing slashes,
  strips a `\\?\` or `\\.\` prefix (`\\?\UNC\` becomes `//`), folds a drive's admin share on this computer
  (`//<host>/<letter>$` becomes `<letter>:` when host is `localhost`, a `127.x.x.x` address, `0--1.ipv6-literal.net` or
  `os.hostname()`, also with a domain after it), and, only when a segment ends in a dot or space,
  drops trailing dots and spaces per segment (as Windows opens it) and resolves `.` and `..` (never above `/` or a
  drive letter). Each always-denied path is matched by its configured spelling and by `realSpelling` when that
  differs. A projects folder R is denied but for its memory folders: a path below R passes only as R or `R/<project>`
  when it is a folder (so a walk can pass through), or as `R/<project>/memory` and anything below it, except `.jsonl`
  files (also spelled `x.jsonl.` or `x.jsonl:stream`), the `logs/`, `sessions/` and `proposals/` subtrees of memory
  and any segment starting with `.`. Files directly in R or `R/<project>`, session folders (`R/<project>/<uuid>/...`,
  a `memory` folder in one included) and anything Claude Code adds later stay `always`. `alwaysDenied` and
  `projectsLevel` are for doctor: the always path that denies a source root or file (`projects: true` for a projects
  folder), and every projects folder a root is (or is a project folder in: `inside`) or lies above, so doctor names
  each one a source holds. Windows
  paths resolve with `path.win32` on every platform. `allow` beats `prefixes` only, never a name rule or an always
  path; a folder on the way to an allowed path is not denied by `prefixes` (so the walk can reach it), but its own
  files are.
- **secrets.js**: `PATTERNS` (`[name, RegExp, check?]`, 46 of them: `private-key` (PEM and OpenPGP first lines, `PRIVATE`
  or `SECRET`), `github-pat`, `github-fine-pat`, `anthropic-key`, `openai-key` (also `sk-proj-`, `sk-svcacct-`,
  `sk-admin-` keys, whose body holds `-` and `_`), `aws-access-key`, `slack-token`, `client-secret`, `jwt`,
  `google-oauth-secret`, `google-api-key`, `github-token` (`gho_`, `ghu_`, `ghs_`, `ghr_`), `stripe-key`, `riot-key`,
  `huggingface-token`, `discord-bot-token`, `gitlab-token`, `npm-token`, `pypi-token`, `sendgrid-key`,
  `telegram-bot-token`, `xai-key`, `putty-key`, `minisign-key`, `minisign-key-b64`, `supabase-secret`,
  `stripe-webhook-secret`, `discord-webhook` (`/api/` with an optional `v<n>/`), `slack-webhook`, `ssh2-key`,
  `private-key-b64` (the base64 of `-----BEGIN ` at each of its three alignments, then within 64 characters that of
  `PRIVATE KEY` or `SECRET KEY`; the cores are computed at load by `b64Cores`; no boundary, as in a bundle the key's
  first line sits inside the base64 text), `minisign-key-line`, `age-key`, `supabase-pat`, `openrouter-key`,
  `groq-key`, `ntfy-token`, `url-password` (from the literal `://`: user up to 64 characters, a password of 3 to 100
  without `:`, `@` or white space that is no placeholder (`PLACEHOLDER`: lower-case placeholder words joined by `-`,
  `_` or `.`, no digits after (0.1.4: `Password1` is a password), runs of `x`, `*` or `.`, numbers, upper-case names
  (`-` allowed), `$VAR`, `%VAR%`, `[..]`, the user name again), then a host that is no `sha256:`/`sha512:` digest);
  0.1.4: `credential-assignment` (`CREDENTIAL`, flag `i`: a name ending in secret, passw(or)d, passphrase, token,
  api key, access key, private key, auth key or pass (`(?<![a-z])pass`), at most two suffixes of key, base, value,
  b64, base64, hex or a short number, a separator of an optional quote, spaces, `=`, `:`, `=>` or `:=` and an optional
  quote, all on one line, then a value of 8 to 256 characters without white space, quotes, brackets, `$`, `%`, `:`,
  `=`, `&`, `|`, `,`, `;` or `\`, taken whole by a lookahead and a back reference so it stays linear, not followed by
  `(`; check `credentialValue`: 12 characters at least, 8 for a password, and `looksSecret`), `google-oauth-token`
  (`ya29.`), `google-refresh-token` (`1//0`), `resend-key` (`re_`, strict boundary; check: upper, lower and digit
  after it), `bearer-token` (check `looksSecret`), `basic-auth` (check: the base64 decodes to printable `user:pass`
  whose password is 3 characters or more, no placeholder and not the user name), `telegram-bot-url` (`/bot<id>:AA`),
  `openssh-key-body` (the base64 of `openssh-key-v1\0`, also a `keySpans` first line). `looksSecret(v, loose)`
  refuses placeholders (`PLACEHOLDER_VALUE`), numbers, versions, dates, paths from `~/`, `./`, `../` or a usual root,
  dotted names (`process.env.X`) unless a part is random (16 characters with upper, lower and digit), and, unless
  `loose` (a password), names (`WORDY`: snake, kebab, camel, Pascal and upper-case words with at most a 3-digit
  number); then it wants a digit and a letter, or, without a digit, 16 characters of mixed case with `+`, `/` or two
  capitals together (a password also takes a letter and a symbol). `huggingface-token` and `xai-key` have the check
  `digitAfterJoin`: right after `_` or `-` the token must hold a digit (`load_hf_<CamelCase>` is a name). A check is
  `check(m, text)`; a match it refuses is skipped (`lastIndex = m.index + 1`), and its source is part of
  `signature()`. Names are stable, since `secret_hit` rows and verify output carry them. Two token boundaries, each a
  single look-behind: `B` (`(?<![A-Za-z0-9_-])`, strict) for the short or ambiguous prefixes (plain `sk-`, `SG.`, `tk_`, Discord and Telegram bot tokens), `L`
  (`(?<![A-Za-z0-9])`, loose) for the distinctive ones, which may follow `-` or `_`; `openai-key` takes `L` and keeps
  the strict rule for its plain shape by a second look-behind after the literal `sk-`. Every pattern has only bounded
  repeats before its first unbounded one; `client-secret` uses the §5.6 unbounded separator run (spaces, tabs, quotes,
  `:`, `=` and their URL-encoded forms, no line end), linear because prefix, separators and value share no
  character), `compile(extra) → patterns` (a bad user pattern is skipped; an empty-matching one is kept and drops every
  chunk, which doctor fails),
  `scan(text, patterns) → {pattern, index} | null`, `scanAll(text, patterns) → [{pattern, index}]`,
  `keySpans(lines) → [[start, end, pattern]]` (1-based inclusive line spans of key blocks, Markdown blockquote markers
  stripped from every line before any test: a PEM or OpenPGP block (`private-key`) from BEGIN to END, without an END
  line up to the last key-body line: blank, a PEM or armour header (`Proc-Type`, `DEK-Info`, `Comment`, `Version`,
  `Hash`, `Charset`, `MessageID`), or base64; an ssh.com key (`ssh2-key`) from `---- BEGIN SSH2` to its END line, its
  body being RFC 4716 headers (`Comment`, `Subject`, `x-...`, a trailing backslash continuing one), base64 or blank; a
  PuTTY key (`putty-key`) from its `PuTTY-User-Key-File-N:` line to `Private-MAC:`, its body being `Name:` lines and
  base64; a minisign or rsign secret key (`minisign-key`) as its comment line and the next line that is not blank,
  continued over wrapped base64 lines; a wrapped base64 value (`private-key-b64`, `minisign-key-b64`,
  `minisign-key-line`, `openssh-key-body`, by the pattern its first line matches) over the lines after it that are
  pure base64, a line under 20 characters being its last; 0.1.4: an END line with no BEGIN line before it (`endOnly`)
  takes the body above it, pure base64 lines of 20 characters or more (the line right above the END line may be
  shorter) and PEM headers, up to the first line that is not; with no body line above it, none), `mayHoldKey(text)` (the cheap test before keySpans, the fixed text of every
  block's first line). `scan` and `scanAll` scan a text a second time with each escape blanked out (same length; an
  escaped `\n` or `\r` becomes line ends), when it holds one (`MAY_ESCAPE`): a URL-encoded character, also encoded
  twice or more (`%253D`), quoted-printable `=3D`, `=20`, `=22`, `=27`, a JSON or C escape (`\uXXXX`, `\xXX`, `\n`,
  `\"`, `\'`), and one to four underscores after no word character, so a key after any of them starts a token.
  0.1.4, a third scan of a decoded copy (`normalized(text) → {text, from(i)} | null`, `from` mapping an index back to
  the text, built only when a hit asks for it): entities (`&#95;`, `&#x5f;`, a few named ones such as `&lowbar;`),
  `%XX` of an ASCII character (`unescape()` when the text has no other escape), `\u`, `\u{}`, `\x`, `\/`,
  quoted-printable `=3D` and a soft line break inside a token, up to three times (twice encoded); then
  Default_Ignorable_Code_Point characters dropped, fullwidth ASCII and mathematical letters and digits made ASCII
  (`WIDE`); then line ends inside a token joined (`WRAP`: the runs of key characters before and after, indentation and
  `>` markers skipped, together at least 16 long with a letter and a digit, each walked at most 256 characters). A
  fourth scan reads every run of 24 or more base64 or base64url characters that decodes to printable text, all of them
  joined in one text (`b64Decoded`; a hit's index is its run's start). `variants(text)` lists the texts a scan reads,
  for the timing tests. `signature(patterns) → 16 hex` (sha256 of each name, source, flags and check source; `PATTERNS`
  when omitted). Never returns the matched value.
- **mask.js**: `makeMasker(cfg) → (text) => text` (e-mail → `[email]`, phone → `[phone]` if `mask.phone`),
  `maskEmails(text)` (a linear hand-written scan equal to the §5.6 regex), `maskPhones(text)`, `emailSpans(text)`.
- **terms.js**: `terms(text) → string` (forms joined by spaces), `termList(text)`, `pieces(text)`, `forms(piece)`,
  `clean(piece)`, `EXTENSIONS`. Path prefixes (§5.5) are kept only up to 260 characters (Windows MAX_PATH), so a token
  of many segments gives linear output; index and query cut alike. Version numbers start only at the start of a digit
  run (same matches, linear time).
- **query-tokens.js**: `STOP`, `promptForms(text, maxChars) → string[]` (unique, one FTS token each, stop words
  dropped), `ftsPieces(form)` (also replaces U+19B0–19C0, U+19C8–19C9 and U+1CF2–1CF3, which unicode61 treats as
  separators; drops one-code-point pieces), `quote(t)`, `orQuery(list)`, `exactQuery(text, maxChars) → {query,
  tokens}`, `isIdForm(f)`.
- **dates.js**: `findDates(text)`, `toStored(found, mtimeMs)`, `resolveYear(m, d, mtimeMs)`, `comparable(s)`,
  `clamp(stored, mtimeMs)`, `fmtMs(ms, withTime = true)`, `fmtParts(y, m, d, hh, mm)`, `firstDate(text, mtimeMs,
  {withYear})`, `latestIso(text)`, `nameDate(relpath)`, `chunkDate({text, trail, inHeadings, relpath, fromBody,
  headDate, toolMs, toolSrc, mtimeMs}) → {date, src}`. A year-less date must exist in a leap year (`29 Feb` yes,
  `30 Feb` no); an impossible time (`25:00`) keeps the day without a time.
- **chunk.js**: `decodeText(buf)` (UTF-16LE when the bytes start with FF FE, else UTF-8; a leading BOM dropped; as
  Claude Code's Read decodes a file, so line numbers match), `splitLines(text)`,
  `parseBlocks(lines, {base, trail, frontMatter})`, `splitText(text, chars)`, `splitBlock(block, chars)`,
  `pack(blocks, {chars, overlap, minChars})`, `chunkMarkdown(textOrLines, opts, extra) → {chunks: [{start, end, text,
  trail: [titles], inHeadings: [titles]}], front}` (all-blank pieces of a long fenced block are dropped),
  `parseFrontMatter(lines)` (basic YAML: a quoted value is read inside its quotes, an unquoted `#` comment after a space
  is dropped, `null`/`~`/`[]`/`{}` read as empty, a key with no value takes the first item of a block list under it),
  `isSuperseded(front)`, `headingTitle(raw)` (trims spaces, tabs and a closing run of `#`; cuts at `TITLE_MAX` = 200
  characters, never inside a surrogate pair), `isTableSeparator(line)` (GFM: every cell `:?-+:?`, one hyphen is enough),
  `FENCE` (a backtick fence's info string may not hold a backtick, CommonMark), `HEADING` (group 2 keeps the raw title;
  pass it through `headingTitle`), `fenceEnd`, `TITLE_MAX`. Every pattern runs in time linear in the line.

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
- Fences are recognised as `chunk.FENCE` at any indentation (no backtick in a backtick fence's info string); a split
  piece of a long unit that holds only blank lines is dropped; a `## ` title loses a closing run of `#` as in
  `headingTitle`.

## store.js — SQLite (§5.7)

- `requireSqlite()` → the `node:sqlite` module (lazy, cached).
- `DB_FILE` (`'xcue.db'`), `dbPath(cfg)` → `<indexDir>/xcue.db`.
- `SCHEMA` — the SQL of §5.7 plus two lookup indexes the indexer needs: `doc_sha ON doc(sha256)` and `doc_dup ON
  doc(dup_of) WHERE dup_of IS NOT NULL` (the indexer adds them to an older index that lacks them).
- `openWrite(file)` → `DatabaseSync`; creates the folder, and the schema under `BEGIN IMMEDIATE` if missing (checked
  again inside the lock); `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=2000`, `secure_delete=ON`; a new
  (empty) file gets `auto_vacuum=INCREMENTAL` first, before WAL mode writes its first page (it takes effect only then,
  and on an existing file it would wait for the write lock), so `indexer.settle` can give freed pages back. An index
  created before 0.1.3 keeps `auto_vacuum=NONE` (its freed pages are zeroed and reused, the file does not shrink)
  until a `--full` rebuild.
- `openBuild(file)` → for `--full`: deletes the file and its `-wal`, `-shm`, `-journal`, then a fresh file with the
  schema, `auto_vacuum=INCREMENTAL`, `journal_mode=MEMORY`, `secure_delete=ON`, `synchronous=OFF`. The rollback journal stays in memory so no `xcue.db.new-journal`
  exists: a pass resumed after a takeover would otherwise delete the new holder's live journal by name at its next
  commit (that pass then fails with `disk I/O error`). Rollback still works; a build that crashes has no `built_at`
  and is discarded, and `built_at` is written by the last, one-row commit.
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
- `swapIn(indexDir, report?) → boolean` — move `xcue.db.new` over `xcue.db` (§5.8): false when there is no `.new`;
  fsync `.new` (the build ran with `synchronous=OFF`); release the old file: a read (which rolls back a hot journal),
  `wal_checkpoint(TRUNCATE)`, try `journal_mode=DELETE`, close in `finally`; false, removing nothing and keeping
  `.new`, while the old `-wal` or `-journal` still holds data (SQLite would apply a leftover `-wal` or hot journal to
  the new file); else remove the old `-wal`, `-shm`, `-journal` (a damaged old file is replaced all the same); rename,
  up to 10 tries with growing waits (50 to 300 ms, 1.8 s in total) on EPERM/EACCES/EBUSY only, any other code failing
  at once; before each try, stop with false if the old `-wal` or `-journal` holds data again (a writer committed
  meanwhile); no sidecar is removed between tries; after the rename, remove any sidecar next to the new file while it
  is still in rollback mode, then set it to WAL. On failure `report.why` says why (`the rename failed with EPERM after
  10 tries`, `xcue.db was written to during the swap`, ...). Callers close their own connections to `xcue.db` first.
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
- Folders are checked before they are entered, files (include/headers first, then deny) before they are opened; a denied
  folder counts once. Symlinks and junctions are never followed: a dirent that reports a link is `lstat`-ed and skipped
  only when `lstat` also says symlink (or junction); otherwise it is walked as the file or folder `lstat` says (on
  Windows readdir calls every reparse point a link, OneDrive placeholders included). A configured root or file path that
  is itself a link is not followed either and counts as denied `symlink` (doctor names it and its target). `recursive`
  decides whether any subfolder is entered; `includeDirs` then limits which subfolders at the root are (without
  `recursive: true` it has no effect, and config warns).
- Bounds: `limits.maxFilesPerSource` counts every regular file the walk meets and stops that source at the first file
  over it (`{source, kind: 'files', at: rel}`); `limits.maxDepth` skips deeper folders and is recorded once per source
  (`{source, kind: 'depth', at: rel}`); the rest of the source is still walked. A folder (or the root) whose readdir
  fails with anything but ENOENT/ENOTDIR adds `{source, kind: 'unreadable', at: rel or '.', code}`; the walk goes on. A
  dir root that does not exist gives no entries. Any bounds entry makes the pass keep the source's unseen docs (see
  indexer.js).
- `stats` (mutated, added to): `{denied: {rule: n}, bounds: [{source, kind, at, code?}], files: {source: n}}`.
- `resolveFile(cfg, abs, deny) → entry | null` — the walk's decision for one absolute path without walking (same
  recursion, includeDirs, depth, include/headers and deny on the root, every folder and the file, no link on the way);
  null for a path in no dir or file source, a denied path, a missing file or anything not a regular file. Used by
  post-edit, the pending drain and the query-time refresh. The entry has the walk's spelling: `abs` is
  `path.join(src.root, ...names)`, so the root part is the configured one; on win32 the names are the tail of
  `fs.realpathSync.native(file)` (the on-disk case; safe as no folder below the root is a link), else the caller's names
  (an 8.3 short name, an error).
-  Real spelling: the rules on absolute paths (always, prefixes) are tested on a dir root's or file source's real
  spelling too (`deny.realSpelling`, when it differs from the configured one), so a root such as
  `D:\links\home\.claude`, where `D:\links\home` is a junction, cannot reach an always-denied folder under another name;
  names below the root come from the folder listing and are the same in both. On win32, `resolveFile` also checks the
  long names (the tail of `realpathSync.native`) of a path written with 8.3 short names (`PROJEC~1`, `SECRET~1`), folder
  by folder. Links are still never followed.
- 0.1.4: `walkDir` calls `deny.learn(dir, dirents)` for every folder it lists, before it checks the entries, so a
  Claude Code config or project folder no session recorded is known by its shape (deny.js). `linkFree(cfg, p) →
  boolean`: false when the root of a dir source holding `p`, or a folder between it and `p`, is now a link, a junction
  or no folder (a swap keeps the file's size and mtime); true when no dir source holds `p` or its root is missing. The
  query-time refresh and `find`'s snippet use it. `sourceHolds(src, row)` (index --forget, doctor): the row is stored
  under one of `sourceNames(src)` (its name and its `sourceByName` values) and is a file its walk takes (recursion,
  `includeDirs`, `include`/`headers`; no depth bound), its file, or a blob of its repo and ref its globs take.
- Also exported: `checkerFor(deny, root) → (abs, rel, isDir) → rule | null` (the deny check of paths below a root,
  real spelling included; git.js and the transcript keeper use it), `fileDenied(deny, file)` (a file source by its own
  path and its real spelling), `effectiveSource(src, rel)`, `headerFlag(src, rel) → false | true | null` (null: not in
  the source),
  `boundText(b)` (the one line the log, `index` and doctor show for a bounds entry:
  `source "x" stopped at the files limit (rel)`, or `source "x" could not read rel (EIO)`).

## git.js — git sources (§5.8)

Every git call drops the variables that point git elsewhere (`GIT_DIR`, `GIT_WORK_TREE`, ...), sets
`GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1` (Git 2.44+: a partial clone reports missing blobs instead of fetching
them), `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`, and runs with `cwd` = Node's own folder
(`path.dirname(process.execPath)`): on Windows a bare `git` is looked up in the child's cwd before PATH. A ref
starting with `-` is refused. `find`'s git read (query.js) uses the same env and cwd.

- `checkSource(repo, ref)` — one `git rev-parse --show-prefix --is-inside-git-dir --is-bare-repository --verify --quiet
  <ref>^{commit}`; throws for a repo path that is a subfolder of its repository (the message suggests include globs such
  as `"docs/**/*.md"`), a non-bare `.git` folder, or a ref that names no commit (such as `HEAD:docs`). `gitEntries`
  calls it first; doctor uses it for its git source line.
- `lsTree(repo, ref) → [{blob, size: null, path, mode}]` (blobs only, `ls-tree -r -z --full-tree` without `-l`, so
  listing a partial clone fetches nothing; paths are relative to the repository root).
- `catFiles(repo, blobs) → Map<blob, Buffer>` — one `git cat-file --batch` process per 500 blobs; missing ids are
  left out.
- `commitTimes(repo, ref) → Map<relpath, ms>` — one `git log --format=%x01%ct --name-only --no-renames --root -z
  <ref>` pass; the latest commit time per path.
- `gitEntries(src, deny, stats) → entries[]`: `{source, sourceName, kind: 'git', repo, ref, rel, abs:
  '<repo>@<ref>:<rel>', blob, size: null, isHeader}`, links (mode 120000) skipped, filtered by include/headers globs and
  the deny check of `path.join(repo, rel)` through `walk.checkerFor(deny, repo)`, so the repo's real spelling is
  checked too (a denied folder counts once). `source` follows `sourceByName` when
  set. Throws when the repository or ref is missing and when `checkSource` refuses. No walk bound applies to a git
  source (one `ls-tree` lists it; no links, cycles or recursive search). The checkout is never changed.

## indexer.js — passes and single files (§5.8)

- `runPass(cfg, opts) → result`, opts `{full, limitFiles, quiet, log, onFile}` (`log(text)` prints progress and errors
  unless `quiet`; `onFile(status, entry)` after each file). Throws before taking the lock when `full` and `limitFiles`
  are both set (a rebuild of some files would drop the others). A pass that throws as a whole (corrupt or locked DB,
  pending I/O, ...) writes one `xcue.log` line (where `index`) and rethrows; the lock is released. Steps: take the lock
  (`acquireLock`; if held, return `{skipped: 'locked', ...zero counts}`); swap in a leftover `xcue.db.new` only when it
  has meta `built_at`, else delete it; a changed pass whose `xcue.db` holds docs and whose `meta.secrets_sig` is not
  `scanSignature(cfg)` (other patterns, or none: built by 0.1.0) runs as `full` (`result.rebuilt: 'secret-patterns'`),
  except with `limitFiles`; a rebuild refused as `incomplete-walk` runs the changed pass after it in rescan mode (with
  its errors, `refused` and `rescanned: true`): every entry the walk sees, and every kept doc of a bounded source, is
  read and chunked again although unchanged, `secrets_sig` is written, and the sources whose docs could not be read go
  to `secrets_rescan`. A later changed pass reads every doc of a listed source again once the source can be read, and
  drops it from the list. A `full` build writes `secrets_sig`; a
  changed pass writes it only when the index was current or empty; a changed pass drains `pending` (moved to `pending.drain`, an empty `pending`
  left behind, busy paths appended back); walks (`walk.walkSources` plus `git.gitEntries` per git source); logs each
  walk bound (`index-bound`, `walk.boundText`); deletes docs not seen (not with `limitFiles`), except those the keep
  rules below protect; then per file: unchanged when source, relpath, size and mtime (within 1 ms) are equal (git:
  source, relpath, blob and ref), else read and hash; same sha256 updates size and time only; a sha256 equal to another
  doc's (lowest id with `n_chunks > 0` and no `dup_of`) stores a copy (`dup_of`, `n_chunks` 0, the target's
  `superseded`); a grown `log` file whose first old-size bytes hash to the stored sha256 redoes only the chunks from
  `logTailStart` on, provided the stored chunks were cut as a log there (no stored chunk spans the tail start, and the
  chunk at it has `date_src` `'log'`; else, as for a doc chunked as Markdown before a log rule matched it, the full
  path); else the doc is reindexed. One transaction per file, every decision made on a fresh row under
  `BEGIN IMMEDIATE`. A file is `lstat`-ed, then read, outside the transaction; under the lock it is `lstat`-ed again,
  and read again when its size or mtime changed, so a writer that read it before another writer's newer commit (a pass
  racing post-edit) never stores the older text last; the stored size and mtime are those of the read. Copies of a doc
  that changed or went away are repaired in the same transaction: repointed to another doc with the old content, else
  the first is reindexed in its place and the others point to it. Git blobs come from one `cat-file --batch` per 500,
  commit times from one `git log` per repo and ref. Then `settle(db, indexDir, dfForce)`: the FTS segments are merged
  (`optimize`) when chunks were deleted since the last merge (`meta.fts_deleted`, set by every chunk deletion); `df`
  is refreshed after that merge, so a term of a removed chunk (a key a new pattern now drops) leaves `df` in the same
  pass, and otherwise when it is due (df empty, more than 5% of chunks changed, or `df_at` older than 24 h); after a
  merge `PRAGMA incremental_vacuum` gives the freed pages back (an index created with `auto_vacuum=INCREMENTAL`) and
  `wal_checkpoint(TRUNCATE)` truncates the WAL (a busy reader keeps it; the next merge does it). Then `meta.pass_stats` and
  `meta.last_pass` are written, session files older than 7 days are removed (`seen.cleanup`), `index.last` is written, and the lock is released (heartbeats throughout, see the lock
  below). Keep rules (a pass does not delete these
  unseen docs, because the walk could not see all of their source): docs under a dir root that is missing (an unmounted
  drive); docs of a git source whose listing failed; and, of a dir source with any bounds entry (`files`, `depth`,
  `unreadable`), a doc that `walk.resolveFile` still takes with `limits.maxDepth` lifted (so a doc the depth bound hid
  is kept) or whose file cannot be `lstat`-ed now (an error other than ENOENT/ENOTDIR). No kept doc may match the deny
  list. `full` builds `xcue.db.new` with `store.openBuild`. The walk runs while `.new` exists, so edits meanwhile go to
  `pending`. Kept docs of a bounded source that have an entry are read again into `.new`; if any other kept doc cannot
  be read now (a missing root, a failed git listing, an unreadable file), nothing is built: `.new` is removed,
  `pending` is drained into the live index, the old index stays, and the result has `refused: 'incomplete-walk'`,
  `swapped: false` and one error per source. Else it refreshes df, writes `built_at` last, closes it, calls
  `store.swapIn`, and on success drains `pending` into the new index; on failure `.new` is kept for the next pass.
  Result: `{files, indexed (appends included), appended, unchanged, copies, deleted (every doc removed), chunks
  (inserted), secretHits, denied, bounds, errors: [strings], ms, pending (paths drained), swapped, dfRefreshed,
  sessionsRemoved, skipped?: 'locked', refused?: 'incomplete-walk'}`.
- `listPass(cfg) → {files: [{source, path, kind, rel, repo?, ref?}], denied: {rule: n}, bounds, rules: {log, list,
  header}, errors}` — what a pass would read; reads no content and opens no index.
- `forgetSource(cfg, name, opts?) → {removed, configured, purged, errors, ms} | {skipped: 'locked' | 'no-index'}` —
  `index --forget`: under the index lock, removes every doc stored under source `name` and, when `name` is a configured
  source, every doc `walk.sourceHolds(src, row)` gives it (0.1.4: stored under `src.name` or a name its `sourceByName`
  map gives, and a file its walk takes: under its root within its recursion, `includeDirs` and `include`/`headers`
  globs, its file, or its repo and ref and globs; so not the docs of another source below its root); copies first, then originals, 500 per transaction with
  a heartbeat between, each through `removeDocIn` (a copy in another source is repointed or reindexed in its place);
  drops `name` from `meta.secrets_rescan`; then `settle` (merge, df refresh, freed pages, WAL). For a source whose
  folder is gone for good, which a pass keeps (`walk.missingRoot`) and `--full` refuses to drop.
- `indexPath(db, cfg, abs, ctx?) → 'indexed' | 'unchanged' | 'copy' | 'removed' | 'skipped'` — one file by absolute path
  (via `walk.resolveFile`, which gives the walk's spelling) on a write connection; removes the doc when the file is gone
  or no longer belongs to a source (on win32 a path that is no longer a file is also looked up `COLLATE NOCASE`, so a
  gone file named in another letter case still removes its doc), except a doc the passes keep beyond `limits.maxDepth`
  (the walk would take it with the depth bound lifted), which is read again; `'skipped'` for git docs (passes only)
  and paths that are not docs; copy handling as in a pass.
- `reindexOrPend(cfg, abs, opts?) → status | 'pending'` — post-edit entry point, opts `{busyTimeout}`. `'skipped'`
  under `XCUE_DRY`, for an existing file outside every source (before SQLite loads) and when no `xcue.db` exists yet;
  `'pending'` (path appended to `<indexDir>/pending`) while `building()` or when the DB is busy; else `indexPath`.
- `removeDoc(db, docId, ctx?)` — deletes chunks, FTS rows and secret hits in one transaction, repairs copies.
- The lock (§5.8 item 2): `index.lock` holds `{pid, started, host, pidStart?}` (`pidStart`: field 22 of
  `/proc/<pid>/stat`, Linux only), and its mtime is the heartbeat. A pass is synchronous, so its loops call a cheap
  `heartbeat()` instead of a timer: one clock read until a beat is due (10 s after the last), then a re-read of the
  lock to check it is still this pass's (pid and `started`) and `utimesSync`. Beats come from the walk and the git
  listing (the pass's deny object is wrapped so every `deny.check` beats first, with no hook in walk.js or git.js),
  the per-file loop, the `cat-file` batches, both sides of `git log`, the delete-unseen loop, the pending drain, both
  sides of `refreshDf`, the swap and `seen.cleanup`. A lock is stale (`staleWhy`) when its mtime is over
  `LOCK_STALE_MS` (10 min) old (`no-heartbeat`), its pid is gone (`pid-gone`), on Linux its pid's start time differs
  (`pid-reused`), or it has been unparsable for 60 s (`unreadable`); a lock from another host is judged by its
  heartbeat only. A pass whose lock was taken over (it missed 10 minutes of beats, say while the computer slept)
  throws an error with code `XCUE_LOCK_LOST` at the next point where it can stop cleanly (logged as `index`), never
  removes the other pass's lock and leaves `xcue.db.new` alone; a forced ownership check runs before the `--full`
  swap, and before a `--full` removes its own build after any error or a refusal (`removeOwnBuild`): a pass resumed
  after a takeover fails with SQLite's `attempt to write a readonly database` (its file was replaced), not with a lost
  lock, and must not delete the build of the pass that took over; it throws the `XCUE_LOCK_LOST` error instead and
  does not drain `pending`. Both the `--full` swap and the leftover swap write one `xcue.log` line (where
  `index-swap`, the reason from `store.swapIn`'s report) when they fail; `.new` is kept for the next pass.
- `acquireLock(indexDir) → boolean`, `releaseLock(indexDir)` (never another pass's lock: pid and `started` must be
  this pass's), `lockHeld(indexDir) → boolean` (stale rules applied), `lockInfo(indexDir) → null | {pid, started,
  host, heartbeatAgeMs, stale: null | 'no-heartbeat' | 'pid-gone' | 'pid-reused' | 'unreadable'}` (for doctor),
  `LOCK_STALE_MS`,
  `lastPassMs(indexDir) → ms | 0` (from `index.last`), `building(indexDir) → boolean` (lock held and `xcue.db.new`
  present: writes to `xcue.db` would race the swap), `pendingPath(indexDir)`, `scanSignature(cfg) → 16 hex`
  (`secrets.signature` of `secrets.compile(cfg.secrets.extra)`), `scanOutdated(cfg, sig) → boolean` (`xcue.db` has
  docs and its `meta.secrets_sig` is not `sig`; false when there is no index or it cannot be read; doctor warns on it).
- `evalSets(cfg) → [abs]`, `addEvalSet(cfg, file)` (atomic write of `eval-sets.json`).
- Indexing one doc: the bytes are decoded with `chunk.decodeText` (UTF-16LE BOM, else UTF-8; BOM dropped), as Read
  decodes them; hashes and sizes stay on the raw bytes. Title = `<source>/<rel>`; for each chunk from
  `records.chunkDoc`: scan the title, the heading, the chunk's line range in the file (each distinct range once, as
  `xcue verify` reads it back) and then the chunk text (text from outside the range, such as a repeated table header; skipped when the text is the range word for word)
  with the secret patterns (raw, before masking); a chunk that overlaps a private-key block (`secrets.keySpans`) counts
  as a hit too (pattern `private-key`). A hit drops the chunk and inserts `secret_hit(doc, line, pattern, found_at)`
  (never the value; `line` is the file line of the hit, the block start for a key block, else the chunk's first line);
  else insert the `chunk` row and the `fts` row (`rowid = chunk.id`, `terms = terms.terms(mask(title) + '\n' +
  mask(heading) + '\n' + mask(text))`). The doc row: `path` = absolute file path (native separators, the walk's
  spelling) or `<repo>@<ref>:<rel>`; `relpath` = rel; `size` = bytes hashed; `mtime_ms` = rounded mtime of the read
  (git: commit time at the ref, now if unknown); `superseded` from front matter; `dropped` = chunks dropped by the
  secret scan; `meta.chunks_changed` += chunks deleted + inserted.

## query.js — search, freshness, snippets (§6, §5.8 item 3, §2.3)

- `search(db, cfg, text, opts) → result`, opts `{mode: 'hook'|'find', exact, k, since, pathPart, source, typo}`. Result:
  `{mode, forms, selected, rare, hits, silent, error, typo: [{from, to}], postings}`. `silent` is `null` or one of
  `'no-forms'`, `'no-rare'` (hook mode only; decided before the main FTS query; with `hook.rarePair` on, when no form
  in the index is rare, the rarest forms of up to `PAIR_WORDS` = 3 prompt words whose df is at most `PAIR_NEAR` = 4
  times the rare limit are tried in pairs, with one bounded count each; a pair that at least one and at most the limit
  chunks hold both of is the rare evidence: `res.rarePair = [a, b]`, `res.pairChunks`, and the query becomes
  `(a AND b) AND (<OR of the selected forms>)`), `'no-hits'`, `'fts-error'` (logged with
  where = `fts-error`). OR mode: forms from `promptForms` (cut at `hook.maxPromptChars`), stemmed with one cached
  `store.stemmer()` for the df lookup (a term missing from df counts 0, so rare); sorted by df and taken while the df
  sum stays within `hook.budget`, at most 32 — the rarest form is always taken. A selected form is rare when its df is
  at most `max(20, hook.rareDf × chunks)`. Exact mode: `exactQuery`. Ranking (§6.3): `bm25` with `LIMIT 50` (1,000 in
  find mode with filters), joined to chunk and doc, sorted superseded last, score rounded to 6 decimals, `tool_date`
  newest first (missing last), FTS order; best chunk per doc (copies have no chunks, so they fold into their original).
  Filters: `since` (chunk date), `pathPart` (case-insensitive, either separator: `sub/plan` matches a Windows path
  `...\sub\PLAN.md` and a git path `repo@ref:sub/plan.md`), `source`. Hook mode keeps only hits holding a rare form (before
  their chunk and doc rows are read: a second MATCH over the candidates' rowid range, `rowid BETWEEN min AND max`, intersected with the candidates in JS: one
  range scan of the posting lists the first MATCH read, where a rowid list would run the MATCH once per candidate;
  skipped when every selected form is rare) and returns up to 50 docs; find mode slices to `opts.k` when given.
  `exactId` is set by the same second MATCH over the selected id forms (`isIdForm`). Typo fallback (§6.6) when
  `opts.typo` or `hook.typo`. Hit: `{chunkId, docId, path, kind, repo, ref, relpath, source, start, end, score, date,
  toolDate, superseded, size, mtimeMs, exactId}`.
- `run(cfg, text, opts) → result` — opens the read DB (`{silent: 'no-index'}` with empty arrays if missing), `search`,
  then, unless `XCUE_DRY` or `opts.fresh === false`, stats the files of the hits `opts.shown(res)` returns (the prompt
  hook: its picks after the seen-set and the epoch cap), else of the first `k` hits (`opts.k`, else `hook.k` in hook
  mode, 8 in find mode): a changed file (any size in find mode, which prints its text; under 1 MB in hook mode, for
  its latency budget), or a file that is gone, goes to `indexer.indexPath` on a write DB with `busy_timeout` 50 ms (a
  prompt never waits long on a pass's write lock), and the search runs once more. A refresh can move other hits into
  the shown ones, so those not checked yet are checked in turn, for up to 3 rounds (`REFRESH_ROUNDS`); the loop stops
  early when a round changes nothing. While `indexer.building()`, or when the DB is busy, the stale paths are
  appended to `<indexDir>/pending` instead, for the next pass; busy errors are not logged, others are logged as
  `query-refresh`. A file that became hard-linked, or whose path from its source root now goes through a link or
  junction (`walk.linkFree`), is stale at any size, and its doc is removed by the refresh. 0.1.4, hook mode only: no
  file is reindexed after `REFRESH_BUDGET_MS` (1500 ms, `opts.budgetMs` overrides it); the rest go to pending. Every
  stale path not reindexed (budget, busy, building) leaves `res.hits`, and the hits the shown ones then hold that no
  round checked are stat-checked (`staleFiles`, no reindex), queued and dropped when stale, until every shown hit is
  checked; `res.silent` becomes `no-hits` when none is left. `refresh(cfg, hits, maxBytes, deadline) → {changed,
  deferred}`. The DB is closed before any snippet is read.
- `snippet(hit, forms, cfg) → {heading, snippet}` — read live from the file and decoded as the indexer decodes it
  (`chunk.decodeText`; git: `git cat-file blob <ref>:<rel>` with git.js's env and cwd): `heading` is the trail at
  `hit.start`, else of the first heading inside the range (empty for non-prose files); `snippet` starts at the first
  line holding a query form (whole token, else by stem), at most 600 characters, whitespace collapsed, masked with
  `mask.makeMasker(cfg)` before cutting. Empty strings when the doc is unreadable, and when a file doc now has more
  than one name (`walk.hardLinked` on the open file: it may now hold another file's text, which a pass would not
  read). The live text is scanned before
  anything is printed, since it can differ from what was indexed (a write that kept size and mtime, a refresh blocked
  by a busy DB or a `--full`, a moved git ref): the secret patterns plus `secrets.extra` over the hit's whole line
  range, and any private-key block overlapping it (`secrets.keySpans`). A hit with a secret gets the snippet
  `[snippet withheld: secret in lines a-b]` and keeps its pointer; a heading trail with one becomes
  `[heading withheld: secret]`. `find --json` uses the same values.
- Also exported: `refresh(cfg, hits, maxBytes = Infinity) → boolean` (true when the index changed),
  `within1(a, b)`, `typoWords(text, maxChars)`, `cmpToolDate(a, b)` and the
  constants `FTS_LIMIT`, `MAX_FORMS`, `MIN_RARE_DF`, `REFRESH_MAX_BYTES`, `SNIPPET_CHARS`. `find` reads a heading trail
  with `parseBlocks`, so trail titles are cut at `TITLE_MAX` as in the index.

## pointer.js, eval.js (§2.1, §10)

- `pointer.display(hit, cwd) → 'path:first-last'` (relative to `cwd` when under it, else absolute; git:
  `<absolute repo>@<ref>:<relpath>:<first>-<last>`; the path part through `pointer.quote`: a character `hasUnsafe` finds
  (the general categories Cc, Cf, Zl, Zp, Co, Cs and Cn: controls, DEL, line and paragraph separators, format
  characters such as bidi controls, zero-width characters, ZWJ and ZWNJ, U+00AD, U+180E and the tag characters
  U+E0000 to U+E007F, private-use, surrogate and unassigned code points; plus the Hangul fillers U+115F, U+1160,
  U+3164, U+FFA0 and the variation selectors U+FE00 to U+FE0F and U+E0100 to U+E01EF; since 0.1.4 every
  Default_Ignorable_Code_Point too, which adds U+034F, U+17B4, U+17B5, U+180B to U+180D and U+180F) becomes `\uXXXX`, or
  `\u{XXXXX}` above U+FFFF (`pointer.escape`), and a path that holds
  anything outside letters, marks, digits and `._/\:@~+,=#%()[]{}-` goes in a Markdown code span). `pointer.key(hit) → display(hit, '')`, the seen-set key: the
  location without the cwd (the stored absolute path, or `repo@ref:relpath`, plus `:first-last`), so a `cd` in the
  session does not make a pointer new again. `pointer.docDisplay(abs, cwd)` (Windows path rules when either path is a
  Windows path). `pointer.line(prefix, items, maxChars) → string | null` (items joined with `SEP` = ` · `, whole line ≤
  maxChars, an item that does not fit is dropped and later ones still tried; no cap when maxChars is not a number; null
  when no item fits). `PREFIX_PROMPT = 'xcue pointers (unverified until read): '`,
  `PREFIX_CHANGED = 'xcue changed since you read them: '`, `PREFIX_CUT = 'xcue cut from your copy: '`.
- `eval.runEval(cfg, file, {k, cwd})` — §10 item 4: registers the set (`indexer.addEvalSet`, even under `XCUE_DRY`) and
  removes it from the index if it was indexed (its hits are ignored either way); recall and MRR at k (default 8) and at
  3 in find mode (exact mode for questions named in `"exact"`), and the hook policy (hook-mode search plus `speak`) as
  right / silent / wrong. `eval.runMisses(cfg, {k, cwd})` — §10 item 5, from `<XCUE_HOME>/MISSES.md`.
  `eval.runPrompts(cfg, file, {cwd, hookSample, hookScript, beforePrompt})` — §10 item 6: a transcript `.jsonl`, a
  folder of them, a one-prompt-per-line file or JSONL of `{prompt, session_id, agent_id, timestamp | time}`;
  classifies with `hookio.classify`. A transcript's typed prompts are its user rows (not meta rows, except a scheduled
  task's fire: a meta row with `wakeupSource`, `scheduledTaskId` or `turnOrigin: 'scheduled'`, which the hook searches
  and the report counts under byKind `scheduled`; not compaction summaries, local-command output, interrupts or
  `!` bash-mode rows: `<bash-input>`, `<bash-stdout>`, `<bash-stderr>`, `<bash-exit-code>`, which do not go through
  UserPromptSubmit) and its `queued_command` attachments (a prompt typed mid-turn or a task notification, read from
  `attachment.prompt`; not `isMeta`, not `carriedByCompaction`, `commandMode` `prompt` or `task-notification`). Scope
  gates like the hook: a searchable prompt whose cwd is known and outside every scope is silent `out-of-scope` and not
  searched, changes no seen state and is not timed; a prompt with no known cwd counts as in scope; the report keeps
  `scope {in, out, unknown}`. It simulates the repeat rule (a prompt key already searched in the session and epoch is
  silent `repeat`, neither searched nor timed), seen-set and epoch cap per session and epoch, and times the real hook
  process on up to 20 searched prompts (`XCUE_DRY=1`). Each prompt's time is the transcript row's `timestamp` (or
  `timestamp`/`time` in the JSONL format; none for plain text). A pointer counts as `later` when its doc date (the
  chunk date, else the file mtime, compared as local `YYYY-MM-DD HH:MM`, a date-only value read as 00:00) is after the
  prompt's time; the report gains `later {pointers, prompts, undated, dropped}` and the line `docs dated after their
  prompt: N of G pointers, on M prompts[; U searched prompts have no time and were not checked]`. With
  `beforePrompt` (CLI `--before-prompt`, which needs `--prompts`, else exit 2) those hits are dropped before the
  choice, so the next hit takes the slot, or the prompt is silent `no-hits` when none is left; every other number is
  unchanged without it. Each returns a report (`type: 'eval' | 'misses' | 'prompts'`);
  `eval.format(report)` renders it. `runEval` and `runMisses` throw when `xcue.db` is missing. A question set's path is
  compared case-insensitively with either separator on win32 when it is excluded from hits and removed from the index.
  `eval.speak(cfg, res, {pointers: Set of pointer.key, chars}, cwd) → {silent} | {line, items, keys, hits}` is the
  hook's choice (seen by `pointer.key`, epoch cap with the exactId exception, `hook.k`, `pointer.line`, `too-long`);
  `hook-prompt.js` keeps an inline copy so a prompt never loads the indexer. Also exported: `evaluate`, `parseAnswer`,
  `pathMatches`, `answerMatches`, `loadQuestions`, `parseMisses`, `collectPrompts`, `recordOf`, `typedText`, `pct`.

## seen.js, transcript.js, log.js, hookio.js (§2, §6.5, §10)

-  `seen.load(indexDir, sessionId) → state`: `{v: 1, session, epoch: 0, chars: 0, pointers: [pointer.key], prompts:
  [key], salt: null | hex32, offset: 0, scanSkipped: 0, touched: {abs: ms}, skills: {name: {path, ms}}, reported:
  {abs: mtimeMs}, updated}`;
  a fresh state when the file is missing, corrupt, another version, or holds another session id; `prompts` keeps only
  16-hex-character keys. `seen.save(indexDir, state) → boolean` (atomic tmp + rename with a short retry; false and
  nothing written under `XCUE_DRY`), `seen.newEpoch(state)` (epoch + 1, pointers, prompts and chars reset; `scanSkipped`
  and the scan state kept; the salt stays), `seen.saltOf(state)` (the session's salt, 16 random bytes as 32 hex
  characters, made on first use and saved with the state; a state loaded without a valid salt keeps no prompt keys),
  `seen.promptKey(text, salt)` (HMAC-SHA256 under the salt of the prompt trimmed, every white-space run one space,
  first 16 hex characters; never the text; throws without a valid salt; the repeat rule needs equal keys within one
  session only, so keys of the same prompt differ between sessions and no precomputed table matches them),
  `seen.isRepeat(state, key)`, `seen.addPrompt(state, key)` (at most
  `MAX_PROMPTS` = 2,000 per epoch, the oldest dropped first), `seen.cleanup(indexDir, maxAgeMs = 7 days) → removed` (by
  file age; only names this module writes, `<id>.json` and its `.tmp` files, and only when their content is its own:
  a `.json` that parses as a session state of its own name, a `.tmp` that is empty, a prefix of `{"v":1,"session":"`,
  or starts `{"v":1,"session":"<id>"` for the id its name names; nothing under `XCUE_DRY`). Also exported: `MAX_AGE_MS`, `MAX_PROMPTS`, `sanitize`,
  `sessionsDir`, `fileFor`, `fresh`.
-  `transcript.scan(file, state, {cwd, home, configDir, budgetMs, firstBytes, readBytes, keep}) → {start, offset, bytes,
  parsed, touches, skills, skipped, stopped: 'eof' | 'budget' | 'missing'}` — incremental from `state.offset` (reset to
  0 if the file shrank; an offset inside a line skips to the next line; first scan limited to the last 64 MB; time
  budget 3 s; a partial last line is left for the next scan). A first scan (from offset 0) stores the bytes it never
  read in `state.scanSkipped` (0 when it started at byte 0) and returns them as `skipped`; incremental scans keep the
  number. Records `Read` paths (resolved against cwd; a drive-letter or UNC path, or a relative path in a session whose
  cwd is one, with `path.win32` on every platform) into `state.touched`, only when `keep(abs)` accepts them; `Write`,
  `Edit`, `MultiEdit`, `NotebookEdit` only move the time of a path already there (a path the session only wrote is not a
  candidate, §2.2); on win32 that path is matched without letter case and its time moves under the spelling it was read
  with. `Skill` names go into `state.skills` (path resolved to `<configDir>/skills/<name>/SKILL.md`, configDir being
  `opts.configDir`, else `$CLAUDE_CONFIG_DIR`, else `<home>/.claude`, before `<cwd>/.claude/skills/<name>/SKILL.md`: on
  a name clash Claude Code 2.1.335 loads the personal skill; not recorded when neither exists; names with `:` or path
  separators are skipped; the resolved path is also touched). The time of a touch is the timestamp of the line holding
  the matching `tool_result` (a result with `is_error: true` records nothing); a `tool_use` still waiting for its result
  rewinds the offset to its line, unless it is at the scan's start, when its own time is used. Times only go up. Lines
  with `isSidechain: true` are ignored. A missing file changes nothing. Keys of `state.touched` that `keep` refuses
  (from an older state file, or a config since narrowed) are dropped at the start of a scan, except skill files.
-  `transcript.keeper(cfg, {always}) → keep(abs) → boolean` — true only when a pass could index the path: under a dir
  source as the walk takes it (recursive, `includeDirs` on the first segment, include/headers globs) or equal to a file
  source, and allowed by the walk's deny check (`makeDeny(cfg, {always})`, so XCUE_HOME, the index, the projects folders
  and the eval sets passed in `always` are denied; the root's real spelling through `walk.checkerFor`), and, as the
  walk and `resolveInDir` refuse links, reached through no link or junction below the root: the path's `realSpelling`
  must equal the root's real spelling joined with rel (compared with `normPath` on win32, exactly elsewhere), so a link
  to `~/.claude` under the root or a session folder linked into memory is refused. A file with more than one name
  (`walk.hardLinked`) is refused too, as the walk refuses it. A root that is itself a link keeps
  nothing; a file source that is a link neither. A path that does not exist yet is compared below its deepest existing
  folder. Windows rules (no letter case, either separator, drive letters, UNC) on win32 or for Windows-shaped paths.
  One realpath per source root on first use and one per path the lexical rules keep; each path is decided once and
  cached. Git sources are never matched (read at a ref).
- `log.error(home, where, err)`, `log.pointer(home, record)` (adds `time` first when missing),
  `log.readPointers(home, sinceMs)` (the rotated `.1` first, bad lines skipped), `log.readErrors(home, sinceMs) →
  [{time, where, message}]`; both files rotate to `.1` past 10 MB; nothing is written under `XCUE_DRY`; nothing here
  throws. `home` falls back to `config.xcueHome()`. Rotation is serialised by an exclusive `<file>.rotating` marker
  (`openSync(..., 'wx')`): the holder checks the size again, renames to `.1` and removes the marker in `finally`; a
  process that finds the marker (or any open error other than EEXIST) only appends; a marker over `ROTATE_STALE_MS`
  (60 s) old is removed and tried once more; a failed rename (a Windows reader without delete sharing) still appends
  the line, and a later append rotates. Also exported: `isDry()`, `logsDir`, `errorFile`, `pointerFile`, `MAX_BYTES`,
  `ROTATE_STALE_MS`.
- `hookio.readInput(stream = stdin) → Promise<object>` (`{}` for empty input, a terminal or a non-object; rejects on
  invalid JSON with `hook input is not valid JSON (N bytes)`, never quoting the input, which is the prompt),
  `hookio.emit(eventName, text, out = stdout) → Promise<boolean>` (prints the `hookSpecificOutput` JSON; nothing for
  empty text; resolves when written), `hookio.classify(input, cfg) → 'subagent' | 'empty' | 'notification' | 'slash' |
  'prompt'` (§2.4, checked in that order: `agent_id`, a blank prompt, `<task-notification>` or a leading `hook.skipTags`
  tag, a first word `/name` with no second `/`; a notification is `'prompt'` when `hook.notifications` is `'on'`),
  `hookio.arm(cfg, sessionId) → 'on' | 'off'` (32-bit FNV-1a of the UTF-8 session id, even → on, when `hook.ab`, else
  `'on'`), `hookio.fnv1a(s)`.

## Hooks (scripts/hook-*.js)

Each hook returns at once on `XCUE=off`, reads stdin, returns when `config.load()` is null, and on any error exits
0, prints nothing and writes one `xcue.log` line under its own name (none when there is no config file). Latency in
records is `Math.round(performance.now())`, Node's start included.

- `hook-prompt.js`: out of scope → nothing, not even a record. A kind other than `'prompt'` → record with silent
  `skip-<kind>`, no SQLite. A prompt whose `seen.promptKey` is already in this epoch's `prompts` → record with silent
  `repeat`, no SQLite (§2.4); else the key is added and saved with the state, also when the prompt then stays silent.
  Then `query.run(cfg, prompt, {mode: 'hook', k: hook.k, shown})`, where `shown` runs the
  choice below, so freshness checks the hits this prompt would show; then the `eval.speak` rules inline (the seen-set
  holds `pointer.key`, the line shows `pointer.display` relative to the cwd); the seen state is saved before printing.
  The A/B off arm computes, records and logs the same and prints nothing: its record keeps the pointers it would have
  given, `chars: 0`, and the line length as `wouldChars`. Record: `{time, session, epoch, kind, silent, forms (count),
  rare (count), pointers: [{path, doc, lines: 'a-b', rank}], chars (injected), wouldChars? (off arm), ms, arm, event:
  'prompt', cwd}`; `path` is the doc as shown (relative, absolute or `repo@ref:relpath`), `doc` the stored path, `rank`
  the 1-based position in the hits. Silence reasons: `skip-notification`, `skip-slash`, `skip-subagent`, `skip-empty`,
  `repeat`, `no-index`, `no-forms`, `no-rare`, `no-hits`, `fts-error`, `seen`, `epoch-cap`, `too-long`. Never a prompt
  word.
-  `hook-session-start.js`: `agent_id` → nothing. Then, before the scope check (the folder is the same for every
  session), `deny.recordProjects(cfg.xcueHome, [deny.claudeProjects(), <projects folder of transcript_path>])` (the
  latter when the transcript's grandparent folder is named `projects`; nothing under `XCUE_DRY`; errors logged). Out of
  scope → nothing more. `startup`, `resume`, `clear` and `compact` start a
  detached `node --no-warnings xcue.js index --changed --quiet` (`detached`, `stdio: 'ignore'`, `windowsHide`, `unref`)
  unless `XCUE_DRY`, `indexer.lockHeld`, or `index.last` is under 10 minutes old (no SQLite); `clear` also starts a new
  epoch; `compact` starts the pass last, after the epoch is saved, the line is printed and the record is logged, so the
  compaction output never waits on it. `compact`: `seen.load`, `transcript.scan` with `keep: transcript.keeper(cfg,
  {always: indexer.evalSets(cfg)})` (errors logged, the hook goes on), `seen.newEpoch`, then `seen.save` (the new epoch
  holds even if the hook is stopped at its timeout later); changed items are touched `'file'` docs in the index (doc
  paths read once; on win32 matched lower-cased, a doc touched under several spellings counting its latest touch) whose
  current mtime is later than touch + 1 s and not already reported at that mtime, newest first; cut items are loaded
  skills whose kept copy Claude Code cuts (2.1.335: the copy is `Base directory for this skill: <dir>\n\n` plus SKILL.md
  after a BOM and the front matter, CRs kept, cut when `Math.round(length / 4) > compact.skillCutChars / 4` to its first
  `skillCutChars − 100` characters), from the line holding the file character 200 before the cut to the last line,
  newest load first, none for a path already changed. Not modelled: the 25,000-token budget across all loaded skills,
  skills still in the kept message tail, and `$ARGUMENTS`/`${CLAUDE_SKILL_DIR}` substitution; the 200-character overlap
  absorbs small shifts. A cut item is given again at every compaction while the skill stays loaded (the harness
  re-attaches the cut copy each time). At most `compact.maxPaths` changed docs and, counted apart,
  `compact.maxSkillCuts` cut items, changed first, one line with `PREFIX_CHANGED` (cut items then end
  ` (cut from your copy)`) or, with cut items only, `PREFIX_CUT`; no character cap. The line counts against the new
  epoch; reported mtimes are kept. Record: `{time, session, epoch (the new one), kind: 'compact', silent: null |
  'no-changes', pointers: [{path, doc, lines? (cut items), rank, type: 'changed' | 'cut'}], chars (injected; 0 for the
  A/B off arm), wouldChars? (off arm), scanSkipped? (only when above 0: the bytes the first transcript scan never read),
  ms, arm, event: 'compact', cwd}`. Required (by tests) it runs nothing and exports `{changedDocs, skillCuts, compact}`.
- `hook-post-edit.js`: runs for subagents too; nothing under `XCUE_DRY`. Before anything heavy loads it lets a path
  through only when it ends in `.md`, or a source has `headers` globs, or a dir source includes non-`.md` globs, or a
  file source has that base name; then `walk.resolveFile(cfg, abs, makeDeny(cfg))` (null → exit before the indexer
  and SQLite load), then `indexer.reindexOrPend(cfg, abs)`, which checks again with the eval sets denied too.

## CLI (scripts/xcue.js)

`init [--force]`, `index [--changed|--full|--list|--forget <source>] [--limit-files N] [--quiet]`, `find <words> [--exact] [-k N] [--since
YYYY-MM-DD] [--path part] [--source name] [--json]`, `doctor [--names]`, `verify`, `stats [--days N]`,
`miss "<question>" <path:lines> "<how found>"`, `eval [<file>] [--misses] [--prompts <file> [--before-prompt]] [--json]`
(a file, or at least one of the flags; `--before-prompt` without `--prompts` is a usage error). Options are strict (an
unknown option or bad value is a usage error before the config loads); `--` ends them. Exit code 0 on success, 1 on
findings (`verify`, `doctor` with a FAIL line) or errors (no config, no index for `find`/`verify`/`eval`, an FTS error,
a pass with errors), 2 on usage errors. Details:
- The CLI filters node:sqlite's ExperimentalWarning itself, so running it through its shebang is quiet.
- At load it sets `NoDefaultCurrentDirectoryInExePath=1` when absent (Claude Code sets it for its own children), so on
  Windows a bare `git` or `claude` is never taken from the current folder, by the CLI or by anything it starts; doctor's
  `claude --version` also runs with `cwd` = Node's folder.
- `init` with an existing config prints `config exists: <path> (use --force to overwrite)` and exits 0.
- `index`: one summary line (`--quiet` prints nothing), then one `walk bound hit: <walk.boundText>` line per bound; a
  pass skipped because another holds the lock exits 0. `--changed`, `--full`, `--list` and `--forget` are mutually
  exclusive; `--full` or `--forget` with `--limit-files` is a usage error. `--list` prints each path through
  `pointer.quote`. `--forget <source>` (`indexer.forgetSource`) prints `xcue index: forgot N docs of source "<name>"`,
  with `; their text is merged out` when chunks were merged out, and, for a source still in the config, a line saying a
  pass reads its folder again once it exists; exit 1 when the name is neither configured nor stored in the index, when
  there is no index, or when another pass holds the lock. A `--full` summary ends `new index swapped in`,
  `new index kept as xcue.db.new` (the swap failed) or `old index kept` (refused: the walk could not see docs the index
  holds; its errors exit 1).
- `find --json` prints `{hits: [{rank, pointer, path, kind, repo, ref, relpath, source, start, end, score, date,
  toolDate, superseded, heading, snippet}], note}`; text mode ends with the note line; `no hits` exits 0. `heading` and
  `snippet` go through `pointer.escape` line by line (after masking), in both modes, so a file's control, format, bidi,
  tag or other invisible characters print as `\uXXXX` or `\u{XXXXX}`. `verify` prints git docs through
  `pointer.quote` and a read error through the same escape.
- `doctor`: status words `ok`, `warn`, `FAIL`, `--` and `info` (worth knowing; counted as neither a problem nor a
  warning). Order: runtime (node, sqlite, fts5), the config line, then each `cfg.warnings` entry as a `warn` line
  (never FAIL; a missing field is fine), scopes; per source an `ok` line, or `warn` when it is missing, when a dir root
  or file path is itself a symlink or junction (naming its target from readlink, else realpath, and suggesting the
  target path), when `git.checkSource` refuses a git source (first line of its message), or when its root or file
  (configured or real spelling) falls under an always-denied path (naming it), or when it is a non-recursive dir
  source at a Claude Code projects folder or a project folder in it (it reads nothing); a source without a problem at
  or above a projects folder gets a second, `--` line saying only the memory folders below it are indexed (naming
  every projects folder it holds, `$CLAUDE_CONFIG_DIR`'s first; when the source is at or above the config folder that
  holds the projects folder, the line adds that the `*.md` files directly in it and its skills, agents, commands,
  rules and output-styles folders are indexed, and nothing else); after the sources, an `info` line when a projects
  folder recorded in `claude-projects.json` is not one this process's environment names (a shell or scheduled run
  without Claude Code's `CLAUDE_CONFIG_DIR`; the folder stays denied all the same); then the index lines, and a `warn`
  line per source whose folder is missing (a dir root, a file source's folder, a git repo) while the index keeps docs
  of it (by stored source name or `walk.sourceHolds`), with the count and the `xcue index --forget <name>` command;
  then the
  index lock (`ok index lock: free, no pass running`, `ok index lock: held by pid N[ on <host>] since <ISO> (x ago),
  last heartbeat N s ago`, or `warn index lock: stale, <no heartbeat for over 10 min | its process is gone | its pid
  now belongs to another process | unreadable for over 60 s>: ..., last heartbeat ...; the next pass replaces it`);
  then the logs, the secret patterns, the hook latency and the skill cut. The index is closed right after the index
  lines, before the slow checks (pattern probes, three hook runs): on Windows an open reader makes a `--full` swap
  fail. In detail: walk bounds from `pass_stats`; one line per record rule (`records[i]` and its match)
  and per headers glob of each source with its count and up to 20 paths, from the index's doc table with the
  indexer's attribution (headers first, then the first matching record rule; a record rule with no file is `warn`, a
  headers glob with none is `--`); a `secrets.extra` pattern that is invalid, matches the empty string or is not linear
  on 1 MB is FAIL; the skill cut line names the 100-character marker, is `ok` when the installed Claude Code is
  2.1.335, `info` (re-check `compact.skillCutChars`) for another version and `--` when none is found; with
  `XCUE_DOCTOR_CLAUDE=off` no claude process starts: the line is `--` and an `info` line says the version check was
  skipped. Without a config (missing or unparsable) it still checks the logs under the default `XCUE_HOME`, prints a
  `--` line naming the skipped checks, ends with the `N problems, M warnings` summary and exits 1.
- `doctor --names` prints only the weak-names report (from the index, or from `listPass` before any index), with the §3
  generic list exactly; a folder is generic when its name is on that list or is only a date (a numeric date needs a
  19xx/20xx year, a real month and day and a valid time).
- `verify` re-reads each doc decoded as the indexer decodes it and reports a stored range that holds a secret, or that
  overlaps a key block (`secrets.keySpans`, the block's pattern name). It lists docs gone from disk (ENOENT,
  ENOTDIR) as `not checked`, not as findings; a doc it cannot read (EISDIR, EACCES, EBUSY, a git source whose `cat-file`
  failed, reported as `git source unreadable: <cause>`) is listed as `not checked` too, the summary adds
  `; N docs could not be read`, and it exits 1.
- `stats` reads transcripts under `$CLAUDE_CONFIG_DIR/projects` when set, else `~/.claude/projects`; a pointer counts as
  opened by a Read or Grep of its path, or a Bash command naming it (git docs: `ref:relpath`), after the record and
  before the next `compact_boundary`. A record of the A/B off arm never counts as spoken (silence reason `ab-off`) and
  adds no characters per epoch; the totals count only printed pointers, while the per-arm lines also count the off arm's
  would-be pointers and their opens, and add `would have spoken N times, M chars` (from `wouldChars`, else `chars` for
  records written before it existed).
- `eval --json` prints the reports keyed `eval`, `misses`, `prompts`.
