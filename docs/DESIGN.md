# xcue design

Status: design, revision 2, 2 Dec 2026, built as xcue 0.1.0; revision 2.1 (below) is built as 0.1.1. Written for
the agent that creates the repository.
Points still open are in section 12. Unless stated otherwise, "measured" means run on Node 22.23 with SQLite 3.54.1
on Linux (4 cores, warm file cache), and "checked in Claude Code" means read in the code of Claude Code 2.1.334 (the skill cut, the skill order and scheduled fires were read again in 2.1.335).
Appendix B summarises the field evidence this revision draws on. That evidence comes from one long-running
orchestrator session: weeks long, compacted many times, with many subagents.

Revision 2.1, 2 Dec 2026: changes after the 0.1.0 test on the owner's PC (see CHANGELOG 0.1.1).

## 1. What xcue is

xcue is a Claude Code plugin that hands a session pointers into a local collection of Markdown docs. On a prompt it
searches a local full-text index with the prompt's words and adds at most three pointers (`path:first-last`) to the
context. It never adds text from the docs. Claude judges from the doc name whether a pointer is relevant and, if so,
reads those lines with the Read tool.

**Why.** The worst losses in a long session are not facts that were never written down. They are facts already on
disk that were not in front of the session when it needed them: a tool, a newer rule, a merged change. Compaction
makes this worse, because what the session had read is cut to a summary.

**What it costs.** Every injected token is written to the prompt cache once and then read again on every later API
call until the next compaction. One compaction cycle ("epoch") is about 200 main-thread calls, so an injected line is
re-read about 100 times on average. xcue therefore:
- keeps lines short;
- stays silent when unsure;
- never repeats a pointer within an epoch;
- caps what it injects per epoch;
- injects no fixed text at session start or after a compaction.

A checkpoint block re-injected after each compaction cost more than everything it saved. That case is in
appendix B.

**What it is not:** no embeddings, model, server or network. No summaries. It never writes to the docs, never
deletes or expires anything, and never injects doc text.

**Lineage.** xcue is a port of a keyword engine in daily use, called "the reference engine" below: Python, SQLite
FTS5 ranked by BM25, about 30,000 chunks from about 1,700 Markdown files.
- In a blind test of 40 questions (30 plain, 10 exact ids), with pass marks frozen before any run, keyword search
  found 37 answers, with MRR 0.750, at 0.28 s per query.
- A small embedding model with a reranker found 34, at 6.45 s per query. A larger one, without its reranker, found
  35.
- The models were removed.

xcue keeps the parts that test proved, fixes the reference's known gaps (appendix A), and changes the runtime and
the output for a hook that runs on every prompt.

## 2. The contract with the session

### 2.1 Per prompt (UserPromptSubmit)

Output is one line, or nothing, through
`{"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": "..."}}`:

```
xcue pointers (unverified until read): notes/SPEC-SEARCH-ENGINE-2026-12-02.md:120-138 · /home/me/repos/app@v0.9:docs/RELEASE.md:12-30
```

- **Count:** at most 3 pointers (`hook.k`), one per doc, and at most 500 characters in all.
- **Content:** a pointer is a location and nothing else, a path and a 1-based line range. No snippet, heading,
  score, date or source name.
- **Path:** relative to the session's cwd when the doc is under it, else absolute.
- **Git docs:** `<repo>@<ref>:<relpath>:<first>-<last>`, read with `git -C <repo> show <ref>:<relpath>`.
- **The prefix is the whole contract.** There is no separate instruction block at session start. A fixed block is
  rent paid on every call, even when the hook never speaks. The prefix costs about 15 tokens, and only when there
  are pointers.
- **Silence is the normal case** (section 6.4).
- **No repeats:** a pointer already given in this epoch is not given again (section 6.5).
- **Output format:** integers and ASCII separators only. Never format a number for a locale: on one machine,
  23,283 printed as "23.283" was read as 23 and cost a night of work.

### 2.2 After a compaction (SessionStart, source `compact`)

After a compaction this hook runs once, and only in the main session. It is not keyword-driven. It points at
indexed docs that the session had read and that changed since:

```
xcue changed since you read them: skills/release/SKILL.md · notes/RULINGS-0.9.0.md
```

- **Candidates** are paths this session read (Read) or loaded (Skill) before the compaction, found by scanning the
  transcript at `transcript_path`. The scan is incremental: a byte offset is kept in the seen-set file, so a
  weeks-long transcript is not re-read each time.
- **A candidate is reported** when the doc is in the index and its modified time is later than the last time this
  session read or wrote it.
- **Skills:** a skill name resolves to `<cwd>/.claude/skills/<name>/SKILL.md` or `~/.claude/skills/<name>/SKILL.md`.
  Plugin skills are skipped.
- **Skill cut (option `compact.skillCut`, default on):**
  - Field evidence shows that after a compaction the harness keeps a skill's text as last invoked, cut at about
    20,000 characters.
  - So for a skill file longer than `compact.skillCutChars` (20,000), xcue also points at the lines after the cut:
    `skills/ops/SKILL.md:412-1180 (cut from your copy)`.
  - Check the cut size against the Claude Code version at build time.
- **Limits:** at most 5 changed docs (`compact.maxPaths`) and, separately, 5 cut skills (`compact.maxSkillCuts`).
  The output counts against the epoch cap. Nothing is printed when no candidate is found.

### 2.3 Explicit search (/xcue:find)

`xcue find <words>` gives a person or an agent ranked hits with their heading and a 600-character snippet. Both are
read live from the file, not from the index, and e-mail masking is applied on output. What is read live is also
scanned for secrets (the patterns of section 5.6 on the hit's whole line range): a snippet with a match is printed as
`[snippet withheld: secret in lines a-b]`, a heading as `[heading withheld: secret]`, and the hit keeps its pointer.
Every hit shown is checked for changes first, whatever its size (section 5.8). The last line is always "Hits
are pointers, not facts: open the file at the lines shown before anything rests on them."

Options as in the reference: `--exact`, `-k` (default 8), `--since YYYY-MM-DD`, `--path <part>`, `--source <name>`,
`--json`.

### 2.4 Which prompts and sessions get pointers

Checked in Claude Code:
- UserPromptSubmit fires for background-task notifications as well as typed prompts. Such a prompt's text contains
  `<task-notification>`.
- For a prompt inside a subagent the hook input carries `agent_id`.
- The hook input has no field that says where a prompt came from, so xcue classifies by the text.

Field evidence: in one orchestrator session, over 32 hours, 99 prompts were task notifications, 12 were scheduled
wake-ups and 34 came from the person.

| Prompt | Rule |
|---|---|
| Input has `agent_id` (a subagent) | Skip. Each agent already starts with about 71,000 tokens; its brief names its files; agents re-read files they have anyway. |
| Text contains `<task-notification>`, or starts with a tag in `hook.skipTags` | Skip (`hook.notifications: "off"`, the default). Notifications are long result texts, and an any-word query on them matches most of the corpus. |
| Starts with `/` (a slash command) | Skip. |
| Everything else (typed prompts and scheduled wake-ups) | Search, once per epoch. A prompt already searched this epoch (the same text after trimming and collapsing white space) is silent (`repeat`) before any query. The pointer dedupe alone did not absorb repeated scheduled prompts: each fire got the next hits, and an exact id in it passed the epoch cap every time. The session file keeps a 16-hex-character key per prompt (HMAC-SHA256 under a random salt of the session, so keys cannot link sessions), never the text, at most 2,000 per epoch. The hook input of a scheduled fire is that of a typed prompt (checked in 2.1.335: only the transcript row says `scheduled`), so there is no switch to skip them; the first fire in each epoch is searched. |

`hook.skipTags` defaults to `["task-notification"]`; the user can add the wrappers their setup uses.

### 2.5 Where the hook is active

- **Scopes:** the hook runs only when the session's cwd is under one of the config's `scopes`. With no scopes it is
  active nowhere. A plugin enabled for the user reaches every session on the machine, so scope is the default
  boundary. Which docs are indexed (`sources`) is independent of where the hook runs.
- **Switch:** `XCUE=off` in the environment turns every hook off.
- **README privacy note, neutral:** the hook gives pointers to whatever session runs in a scoped folder, so choose
  scopes and sources accordingly. Who may use the index is the user's decision.

## 3. Naming convention

A pointer carries only the location, so the folder and file name are what Claude decides on. The convention below
is recommended, not enforced:

`KIND-TOPIC[-PART][-QUALIFIER][-YYYY-MM-DD].md`, in upper case, with hyphens.

- KIND says what the doc is, from a short list: SPEC, DESIGN, PLAN, CHECK (a review of another doc), FACTS,
  RULINGS (decisions), BUILD (a build log), RESULT, HOWTO, NOTES, LOG.
- TOPIC is 1 to 4 words naming the subject.
- PART is the number in a series.
- QUALIFIER is a version or a scope.
- The date is added when the doc is a dated snapshot. A review names what it reviews.

Examples: `SPEC-SEARCH-ENGINE-2026-12-02.md`, `CHECK-SPEC-SEARCH-ENGINE-2026-12-02.md`, `RULINGS-0.9.0.md`,
`FACTS-RUNTIME.md`, `BUILD-INDEX-2-KEYWORD.md`, `PLAN-RELEASE-1.4.md`.

- A generic name in a telling folder is fine (`skills/deploy/SKILL.md`, `api/README.md`): the pointer shows the
  path.
- Append-only logs and overwritten status files (section 5.3) are the exception. Their names are generic, but each
  line range lands on one entry.
- **Supersession:** a doc that a newer doc replaces says so in its front matter (`superseded_by: <path>`, or
  `status: superseded`). It is never deleted. xcue ranks it after current docs (section 6.3).
- `xcue doctor --names` lists weak names: the file name is on a generic list (notes, todo, log, draft, untitled,
  misc, temp, scratch, new, index, readme) and its folder is generic too, or the name is only a date. It reports and
  never renames.

## 4. Runtime and layout

- Node 22.16 or later (`node:sqlite` without a flag, built with FTS5; 22.13 to 22.15 have the module without FTS5)
  and zero npm dependencies. Nothing is downloaded at install and
  no key is needed. Measured on Node 22.23: FTS5, the `porter` and `unicode61 tokenchars` tokenizers,
  `contentless_delete` and `fts5vocab` all work.
- Hook commands run `node --no-warnings ...`, because on Node 22 `node:sqlite` prints an ExperimentalWarning to
  stderr.
- Time per hook call:
  - Node start plus opening the DB: about 23 ms (measured, Linux);
  - Windows adds an estimated 30 to 60 ms for the Node start;
  - the FTS step took 1 to 17 ms on the reference corpus.

  Target: p95 under 100 ms on Windows.
- A hook exits before loading SQLite when it has nothing to do: a non-`.md` path in post-edit, a skipped prompt
  kind, or an out-of-scope cwd.
- Layout:

```
.claude-plugin/plugin.json
.claude-plugin/marketplace.json  lists this repository as a marketplace with the one plugin
hooks/hooks.json
scripts/xcue.js                 CLI: init, index, find, doctor, eval, verify, stats, miss
scripts/hook-prompt.js          UserPromptSubmit
scripts/hook-session-start.js   SessionStart
scripts/hook-post-edit.js       PostToolUse on Write|Edit|MultiEdit
scripts/lib/                    config deny secrets mask terms query-tokens chunk records dates walk git
                                store indexer query pointer seen transcript log eval
skills/find/SKILL.md  skills/index/SKILL.md  skills/doctor/SKILL.md
tests/*.test.js                 node --test
docs/DESIGN.md (this file)  docs/INTERNALS.md (module contracts)
docs/CONFIG.md  docs/HOOKS.md  docs/COMMANDS.md  docs/PRIVACY.md  docs/MEASUREMENT.md   the user reference
README.md  CHANGELOG.md  CONTRIBUTING.md  SECURITY.md  LICENSE (MIT)
```

- `hooks/hooks.json`:
  - UserPromptSubmit → `hook-prompt.js`, timeout 5 s.
  - SessionStart, matcher `^(startup|resume|clear|compact)$` → `hook-session-start.js`, timeout 5 s.
  - PostToolUse, matcher `^(Write|Edit|MultiEdit)$` → `hook-post-edit.js`, timeout 10 s.
- Every hook skips when the input has `agent_id`, with one exception: post-edit reindexes no matter who wrote the
  file.
- Failure rule for every hook: on any error, exit 0, print nothing, and append one line to
  `<XCUE_HOME>/logs/xcue.log`. A broken or missing index never blocks a prompt.
- Encoding: stdout in UTF-8, JSON without ASCII escaping (Node's defaults). Times in logs are ISO 8601 UTC with `Z`.

## 5. Corpus and index

### 5.1 Config (local, never in the repo)

The config is `<XCUE_HOME>/config.json`. `XCUE_HOME` defaults to `~/.xcue` (`%USERPROFILE%\.xcue` on Windows).
`xcue init` writes a template, and `~` is expanded in every path.

```json
{
  "indexDir": "~/.xcue/index",
  "scopes": ["~/work/project-a"],
  "sources": [
    { "name": "notes", "kind": "dir", "root": "~/notes", "recursive": true },
    { "name": "claude-md", "kind": "file", "path": "~/.claude/CLAUDE.md" },
    { "name": "tools", "kind": "dir", "root": "~/work/tools", "headers": ["*.ps1", "*.py", "*.sh", "*.js"] },
    { "name": "app", "kind": "git", "repo": "~/repos/app", "ref": "main" }
  ],
  "include": ["*.md"],
  "chunk": { "chars": 1500, "overlap": 200, "minChars": 300 },
  "deny": { "useDefaults": true, "allow": [], "nameAny": [], "dirNames": [], "fileNames": [], "prefixes": [] },
  "secrets": { "extra": [] },
  "mask": { "email": true, "phone": false },
  "records": [],
  "dates": { "fromBody": [] },
  "limits": { "maxFilesPerSource": 200000, "maxDepth": 32 },
  "hook": { "k": 3, "maxChars": 500, "epochCapChars": 3000, "budget": 300000, "rareDf": 0.01,
            "maxPromptChars": 4000, "notifications": "off", "skipTags": ["task-notification"],
            "typo": false, "ab": false },
  "compact": { "changedSinceRead": true, "maxPaths": 5, "skillCut": true, "skillCutChars": 20000, "maxSkillCuts": 5 }
}
```

- **Per-source options:**
  - `include`: globs;
  - `includeDirs`: globs for subfolders at the root only;
  - `recursive`;
  - `sourceByName`: gives matching files another source name, which record rules can target;
  - `headers`: script globs whose leading comment block is indexed (section 5.3).
- **Default deny entries shipped with xcue** (generic only; `useDefaults: false` drops them):
  - `nameAny`: `*secret*`, `*transcript*`, `*sealed*`;
  - `dirNames`: `secrets`, `keys`, `.git`, `node_modules`, `tmp`, `build`, `archive*`, `backup*`;
  - `fileNames`: `.env*`, `*.pem`, `*.key`, `*token*`, `*credential*`, `rclone.conf`, `*.vtt`, `*.srt`, `.dev.vars`,
    `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*`, `*.kdbx`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`,
    `.netrc`, `.pgpass`, `.pypirc`.
- **Always denied,** whatever the config says:
  - `XCUE_HOME` (config, logs, eval questions, the misses file);
  - `~/.claude/projects` and `$CLAUDE_CONFIG_DIR/projects` (session transcripts and all other session data), except
    their memory folders. Below such a folder only `<project>/memory` and what is under it is indexed, minus `.jsonl`
    files, `memory/logs`, `memory/sessions`, `memory/proposals` (reserved by Claude Code) and names starting with a
    dot. `memory/team` (team memory) is included. `deny.allow` cannot lift the rest. The other deny rules, the secret
    scan and e-mail masking apply inside memory as everywhere. A process without Claude Code's `CLAUDE_CONFIG_DIR` (a
    shell, a scheduled run) also denies the projects folders the SessionStart hook recorded from Claude Code's
    environment;
  - any file named in `xcue eval` as a question set.

  Question sets hold questions word for word next to their answers and would outrank real hits.

  Always-denied folders are matched by their configured spelling and by their real one (links, junctions, 8.3
  names). Paths are compared with `.` and `..` resolved, `\\?\` prefixes and trailing dots and spaces folded.
- The README recommends denying answer keys of blind reviews and big data folders up front.

### 5.2 Walk and deny

- Normalise every path first: lower case, `/` as separator, no doubled or trailing slash, `.` and `..` resolved,
  `\\?\` and `\\.\` prefixes removed, and trailing dots and spaces dropped from each segment (Windows ignores them).
- Rule order:
  - `nameAny` is tested on every segment, folders and the file;
  - `dirNames` on every folder;
  - `fileNames` on the file name;
  - `prefixes` are absolute paths with `*` per level, and a match on the path or any parent denies;
  - `allow` beats `prefixes` only, never a name or folder rule.
- A folder is checked before it is entered, and a file before it is opened. Git files are checked as
  `<repo>/<relpath>`.
- Symlinks and Windows junctions are never followed (`lstat`). Test the junction case on Windows. Following a
  junction indexes twice and can step past the deny list.
- `dirNames` entries are globs. The reference matched `archive` exactly, so `archive-old` was indexed.
- Walks are bounded by `limits.maxFilesPerSource` and `limits.maxDepth`. Hitting a bound stops that source, logs
  it, and shows in `doctor`. An unbounded recursive search from a data root once ran 50 minutes and took 7 GB.
- `xcue index --list` prints what would be read and the deny counts per rule, and reads nothing.

### 5.3 Chunking

The ported chunker should produce the same line ranges as the reference, so the two can be compared on the blind
set.

**General Markdown:**
1. Lines become blocks:
   - a fenced code block (``` or ~~~) is one block;
   - a heading line (`#` to `######`) is its own block;
   - consecutive table lines (starting `|`) are one block;
   - each list item (`-`, `*`, `+`, `1.`, `1)`) starts a block, and the lines after it join it;
   - other lines form paragraphs;
   - a blank line ends a block.
2. The heading trail is a stack by level, written `A > B > C`.
3. Blocks are packed until the next one would pass `chars` (1,500), then the chunk is emitted. A heading starts a
   new chunk only when the current one has at least `minChars` (300). A short section is packed with the next one.
4. Overlap: when a chunk is cut inside a section, the previous block is carried into the new chunk if it has at
   most `overlap` (200) characters and is not a heading. The reference then sets the size to `len(prev) + 2` and
   appends the next piece without a second size test. A chunk can therefore reach about `chars + overlap + 2`
   characters (the reference's maximum was 1,682). Keep this for parity (section 12).
5. A block longer than `chars` is split:
   - every multi-line block is split by lines; for tables the header (first two lines, when the second is a
     separator) is repeated;
   - a single-line block, or a single line over the limit, is split by sentences;
   - a sentence over the limit is split at a space.
6. A chunk holding only headings is dropped unless it is the first.
7. Line range: from the first line of the first block to the last line of the last block, 1-based, counted after
   removing CR.
8. Front matter (`---` lines at the top) is part of the first chunk. Its `superseded_by` and `status` keys are
   stored on the doc (section 5.7).

**Record formats.** Configurable in `records`; the reference hard-coded these rules.

- `log`, an append-only file:

  ```json
  { "type": "log", "match": "JOURNAL.md", "atRoot": true,
    "entry": "^(\\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) |## )" }
  ```

  - The part before the first entry is chunked as Markdown and dated by the first date in its first 12 lines.
  - After that there is one unit per entry line. Continuation lines stay with their entry, and entries are never
    merged.
  - A long entry is split by lines, then sentences. Every piece keeps the entry's date.
  - The entry date is read from the first 20 characters of the entry line. If none is found, the entry inherits the
    previous entry's date, starting from the head date.
  - Heading = the last `## ` title (cut at 120 characters) + ` > ` + the entry stamp. The stamp is the text before
    the first `: `, cut at 24 characters.
  - Appends are indexed as appends (section 5.8).
- `list`, an overwritten status file:

  ```json
  { "type": "list", "match": "STATUS*.md", "stamp": "^\\*\\*Updated: (.+)\\*\\*", "stampWithin": 40 }
  ```

  - One unit per top-level list item, with its indented lines.
  - Prose between items is chunked by paragraph; headings build the trail; fenced code is respected.
  - Every chunk gets the stamp's date.
  - The rule applies only when the stamp is found in the first `stampWithin` lines.
- **Script headers,** per source `headers` globs: one chunk per script.
  - The chunk holds the leading comment block: up to 80 lines of `#`, `//`, `::` or `REM` lines, a Python
    docstring, or a PowerShell `<# ... #>` block.
  - The script body is never indexed.
  - Why: the top failure in the field was a tool that existed but that no doc named at the moment it was needed.
    Its usage lived in a script header, which a Markdown-only index cannot see.
- `xcue doctor` lists which files each record and header rule matched.

### 5.4 Dates

Dates serve `find --since`, the tie-break in ranking and the log appends. The hook never shows them.

- **Stored per chunk:** the date and its source (`date_src`).
- **Stored format:** `YYYY-MM-DD` or `YYYY-MM-DD HH:MM`.
- **Forms read:**
  - ISO, with an optional time;
  - `24 Nov 2026`, with an optional `, 13:24`;
  - `24 Nov` without a year.
- **Year-less dates:** the year is the latest one that puts the date no later than the file's modified time plus one
  day. This replaces the reference's fixed default year.
- **Order of sources for the stored date:**
  1. `body`: files matching `dates.fromBody` (globs on the path below the source root) take the latest ISO date in
     the chunk.
  2. `heading`: the nearest date in the heading trail or in a heading inside the chunk.
  3. `name`: the last `YYYY-MM-DD` in the file or folder names below the root.
  4. `head`: the first date with a year in the first 30 lines.
  5. `git`: the commit date at the ref; for files, the file's modified time.
- **Clamp:** a date later than the file's modified time plus one day becomes that modified time. The reference had
  19 future-dated chunks.
- **Tie-break:** only tool-made dates break ties: the git commit date, the file's modified time, or a `log` or
  `list` stamp. Dates read from free text can be wrong (one body line dated a doc five days early), so they serve
  `--since` only.
- **Comparison:** a date-only value counts as `00:00` of that day, and a missing date sorts last.

### 5.5 Terms (what is indexed)

The indexed string of a chunk is `terms(title + "\n" + heading trail + "\n" + text)`, where title is
`<source>/<relpath>`. Words of the file name therefore match every chunk of that file; this is how the name ranks.

1. Split on white space, `"`, `'`, the backtick and `< > ( ) [ ] { } | , ; * ! ? = ^ $ &`.
2. Clean each piece:
   - strip `. : - _ / \ # @ + % ~` at both ends;
   - turn `/` into `\` and collapse repeated `\`;
   - lower-case it.
3. A piece of only letters and digits is one term. Any other piece is stored in all of these forms:
   - the whole token;
   - for a path, its prefixes of 2 or more segments, and every segment;
   - the parts split at `- _ : \`;
   - a file name without its extension (a list of about 19 extensions);
   - the parts split at `:` alone;
   - every version number `\d+(\.\d+)+`;
   - every run of letters and digits.
4. Changes from the reference:
   - **One-character forms are dropped,** digits included, at index time and at query time. The reference kept
     one-digit query forms, so `0.9.0` became `"0.9.0" OR "0" OR "9"` and matched 19,828 of 29,530 chunks.
   - **The joined form of a hyphenated or underscored name is added** (`call-name` and `call_name` also give
     `callname`). In the bake-off a hyphenated call name gave zero hits in exact mode.
5. FTS5 tokenizer: `porter unicode61 tokenchars '.-_:\#@+%~'`. Each form stays one token, and `release`,
   `released` and `releases` meet. Measured: `"0.9.0"`, `"rulings-0.9.0.md"`, `"d:\a\b\c.md"` and the prefix query
   `"8450a841"*` all match.

Examples after the changes:
- `RULINGS-0.9.0.md` → `rulings-0.9.0.md rulings 0.9.0.md rulings-0.9.0 0.9.0 md`
- `D:\a\b\c.md` → `d:\a\b\c.md d:\a d:\a\b c.md d:\a\b\c a\b\c.md md`
- `build-cache` → `build-cache build cache buildcache`

### 5.6 Masking and secrets

- **E-mail addresses** become `[email]` in the indexed terms of the text, the heading and the title (the reference
  masked text and heading only). Pattern: `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`. `@types/node` and `a@b`
  stay as they are.
- **The stored doc path stays real,** because the pointer needs it. It is never searchable.
- **Phone masking** is optional (`mask.phone`); see section 12.
- **Secret scan:** before a chunk is stored, title, heading and text are scanned. A hit drops the chunk and records
  doc, line and pattern name, never the value.
- **Patterns require key-shaped content after the prefix,** so prose that only names a key format stays findable.
  The reference matched bare prefixes and dropped such prose.

  ```
  -----BEGIN [A-Z ]*PRIVATE KEY-----      ghp_[A-Za-z0-9]{36}            github_pat_[A-Za-z0-9_]{60,}
  sk-ant-[A-Za-z0-9_-]{20,}                AKIA[0-9A-Z]{16}               xox[abprs]-[A-Za-z0-9-]{10,}
  sk-((proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})
  client_secret["'\s:=]+[A-Za-z0-9_-]{8,}  eyJ[A-Za-z0-9_-]{20,}\.        GOCSPX-[A-Za-z0-9_-]{20,}
  AIza[0-9A-Za-z_-]{35}                    gh[ousr]_[A-Za-z0-9]{36}       [rs]k_(live|test)_[A-Za-z0-9]{16,}
  RGAPI-<uuid>                             hf_[A-Za-z0-9]{30,}            glpat-[A-Za-z0-9_-]{20,}
  npm_[A-Za-z0-9]{36}                      xai-[A-Za-z0-9]{20,}           SG\.<22>\.<43>
  [0-9]{8,10}:AA[A-Za-z0-9_-]{33}          pypi-AgE(IcHlwaS5vcmc|NdGVzdC5weXBpLm9yZw)[A-Za-z0-9_-]{50,}
  [MNO][TjzD][AEIMQUYcgk][w-z0-5][A-Za-z0-9_-]{19,24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}
  ```

  Every pattern starts at a token boundary (no letter, digit, `_` or `-` before it). The names (github-token,
  stripe-key, riot-key, huggingface-token, discord-bot-token, gitlab-token, npm-token, pypi-token, sendgrid-key,
  telegram-bot-token and xai-key next to the first eleven) are stable, because stored secret hits carry them.

  `secrets.extra` adds the user's own patterns.
- **Every pattern must run in linear time,** with no nested quantifiers. A test runs each on a 1 MB adversarial
  input within 50 ms. In the field, one pattern with an unbounded repeat took 25 s on a 200,000-character output.
- **`xcue verify`:**
  - checks that no stored doc matches the deny list;
  - re-reads every indexed line range from disk and confirms no secret pattern matches.

  It exits non-zero on any finding.

### 5.7 Store

The index is one SQLite file, `<indexDir>/xcue.db`: WAL, `synchronous=NORMAL`, `busy_timeout` 2000 ms. Readers open
it with `new DatabaseSync(path, { readOnly: true })`, which avoids the URI quoting bug the reference had with `?`,
`#` and `%` in paths.

```sql
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE doc(
  id INTEGER PRIMARY KEY,
  source TEXT, kind TEXT,                    -- kind: 'file' | 'git'
  path TEXT UNIQUE,                          -- absolute file path, or repo@ref:relpath
  repo TEXT, ref TEXT, relpath TEXT,
  size INTEGER, mtime_ms INTEGER, sha256 TEXT, blob TEXT,
  n_chunks INTEGER, dropped INTEGER, dup_of INTEGER, superseded INTEGER DEFAULT 0, indexed_at TEXT);
CREATE TABLE chunk(id INTEGER PRIMARY KEY, doc INTEGER, line_start INTEGER, line_end INTEGER,
  date TEXT, date_src TEXT, tool_date TEXT);
CREATE INDEX chunk_doc ON chunk(doc);
CREATE VIRTUAL TABLE fts USING fts5(terms, content='', contentless_delete=1,
  tokenize = 'porter unicode61 tokenchars ''.-_:\#@+%~''');
CREATE VIRTUAL TABLE vocab USING fts5vocab(fts, 'row');
CREATE TABLE df(term TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID;
CREATE TABLE secret_hit(doc INTEGER, line INTEGER, pattern TEXT, found_at TEXT);
```

- **Nothing stored but the index.** No chunk text, no heading and no second copy of the terms. In the reference,
  296 MB were: chunk text 47.7 MB, term copy 59.7 MB, unused vectors 114 MB, FTS index 64.8 MB. `find` reads heading
  and snippet from the file.
- **Contentless (`content=''`) needs the default `detail=full`.** Measured: with `detail=column` or `detail=none` on
  a contentless table, `bm25()` returns 0 for every row, so the results come back unranked. Phrase queries also fail
  with `detail` other than full. With `detail=full`, ranking and term frequency work, and `contentless_delete=1`
  allows DELETE and INSERT OR REPLACE by rowid (measured).
- **Size at that setting,** measured on a 1 GB synthetic corpus: 945 MB of index, against 380 MB unranked. At the
  reference's 30 MB corpus this is a few tens of MB.
- **`df` holds term document counts,** copied from `vocab` with `INSERT INTO df SELECT term, doc FROM vocab`. It is
  refreshed after an index pass that changed more than 5% of chunks, or when it is older than 24 h. A `vocab` lookup
  walks the term's whole posting list, which gets slow for common terms at scale. A term missing from `df` counts as
  rare.
- **`tool_date`** is the tie-break date (section 5.4). `superseded` is 1 when front matter says so.
- **Chunk ids churn.** They never appear in a pointer.

### 5.8 Indexing and freshness

**Commands:** `xcue index` (same as `--changed`), `--full`, `--list`, `--limit-files N`, `--quiet`.

**Change detection** (ported):
1. A file is unchanged when its size is equal and its modified time is within 1 ms. A git file is unchanged when its
   blob id and ref are equal.
2. Otherwise read it and hash it. If the sha256 is the same, only size and time are updated.
3. If the sha256 equals another doc's, the file is stored as a copy: `dup_of` is set and `n_chunks` is 0.
4. Otherwise delete its chunk and FTS rows and index it again, in one transaction per file.
5. Docs not seen in the walk are deleted, except with `--limit-files`.

**Appends to a `log` file.** In the field the history file was over 1 MB, and every change re-inserted all its
chunks. Instead:
- When the file grew and the sha256 of its first old-size bytes equals the stored sha256, only the tail is redone.
- The tail runs from the start line of the last stored entry: its chunks are deleted, and the file is chunked from
  that line on.

**Fixes to the reference:**
- **Copy target:** any doc with that sha256 and at least one chunk, not "the first row returned".
- **When a doc with copies changes or disappears,** its copies are handled in the same transaction: the first
  remaining copy is indexed in its place and the others point to it. In the reference a copy stayed unsearchable
  until a full rebuild.
- **`--full` builds `xcue.db.new` and renames it over the old file when done,** so a search never sees a half-built
  index, and a restart in the middle leaves the old index whole. On Windows the rename fails while a reader has the
  file open: retry the rename up to 10 times in about 2 s, else keep `.new`, write one `index-swap` line to
  `xcue.log` and swap at the start of the next pass. An old WAL that still holds a write is never removed, and its
  frames can never reach the new file.
- **An index built with other secret patterns is rebuilt.** The index stores a signature of the patterns it was built
  with (the built-in ones and `secrets.extra`). A changed pass that finds another signature, or none (an index from
  0.1.0), runs as `--full`. Unchanged docs are not read again, so without this a doc indexed before a pattern existed
  would keep the chunk it now drops, and only a rebuild leaves no trace of its terms in the FTS segments. A rebuild
  refused because a source is offline becomes an in-place rescan of every doc that can be read; the offline sources
  are listed in the index and read again in full by the first pass that can read them. `--limit-files` keeps a
  changed pass. `doctor` warns while the signatures differ or a source is listed.
- **A source whose folder is missing keeps its docs.** A pass cannot tell an unmounted drive from a folder deleted
  for good, so it keeps the docs of a missing root, and `--full` refuses to drop them. The way out is explicit:
  `doctor` names such a source with the number of docs the index keeps of it, and `xcue index --forget <source>`
  removes them under the index lock and merges their text out of the file.

**What keeps the index fresh.** The reference ran nightly, so the most important records, written during the day,
were not found until the next night.
1. **PostToolUse on Write, Edit and MultiEdit:** if `tool_input.file_path` is a `.md` file (or matches a `headers`
   glob) inside a source and not denied, that file is reindexed inline, which takes milliseconds. If the DB is busy,
   the path is appended to `<indexDir>/pending` and the hook exits.
2. **SessionStart (`startup`, `resume`, `clear`, `compact`):**
   - Start a background `xcue index --changed --quiet` with
     `spawn(..., {detached: true, stdio: 'ignore', windowsHide: true}).unref()`. Verify on Windows that the hook
     returns at once and that no window appears.
   - Skip it when one is running or the last pass ended less than 10 minutes ago. The lock file is
     `<indexDir>/index.lock`, holding pid, start time and host (on Linux also the pid's start time from /proc). The
     pass refreshes the lock's mtime at least every 30 s; this heartbeat comes from its loops, since the work is
     synchronous. The lock is stale when its mtime is over 10 minutes old, when its pid is gone, or on Linux when the
     pid's start time differs (pid reused). A pass whose lock was taken over (it missed its heartbeats, for example
     while the computer slept) stops.
   - On `compact` the pass starts after the new epoch is saved and the compact line is printed: a session that runs
     for weeks starts few sessions but compacts often.
   - The pass drains `pending` first.
3. **At query time:** stat the files of the top hits. A file changed since indexing is reindexed inline, and the
   query runs once more. The hook reindexes only files under 1 MB (latency); `find` reindexes any size and checks
   the hits it then shows, for up to 3 rounds. A file that is gone is removed from the index and its hit dropped, and
   so is one that became a hard link or whose path now goes through a link or junction. The hook reindexes for at
   most 1.5 s; a hit whose file changed and was not reindexed (time up, index busy, a rebuild running) is queued in
   `pending` and not shown, and a hit the last round moved into the shown ones is stat-checked first (0.1.4).
4. **Optional nightly run:** a cron or Task Scheduler job running `xcue index --changed`, documented in the README
   and never installed by the plugin.

Files written by shell commands (here-documents, `sed -i`) are not caught by item 1. Items 2 and 3 cover them.

**Git sources:**
- `git -C <repo> ls-tree -r -l -z <ref>` lists the files. `-z` keeps unusual names, which the reference skipped.
- Blob text comes from one `git cat-file --batch` process, not one process per file.
- Dates come from one `git log --format=%ct --name-only <ref>` pass: the first time a path appears is its latest
  commit.
- The checkout is never changed.

## 6. Query

### 6.1 From prompt to FTS query

1. **Classify the prompt** (section 2.4) and skip if needed.
2. **Read** only the first `hook.maxPromptChars` (4,000) characters, because pasted logs can be long.
3. **Split, clean and expand** the prompt as in section 5.5 steps 1 to 4. Drop stop words (an English list of about
   80 words, the reference's if available) and repeats.
4. **Make every form exactly one FTS token:** replace each character that is not a letter, a digit or one of the
   tokenchars with a space, split, and drop one-character pieces. Each form is quoted, so FTS syntax in a prompt
   cannot break the query.
5. **Stem the forms for the `df` lookup** by inserting them into an in-memory FTS5 table with the same tokenizer and
   reading `fts5vocab(<table>, 'instance')`. This gives the stems exactly as the index has them (measured: `released`
   → `releas`, while `d:\a\b.md`, `0.9.0` and `c++` are unchanged). MATCH still uses the quoted forms.
6. **OR query** (the hook and `find`): the forms joined with ` OR `. This is the mode the 37 of 40 came from.
7. **Exact query** (`find --exact` only): whole tokens joined with ` AND `, stop words kept. A hex token of 7 to 40
   characters that contains a digit gets a `*` prefix match, so a short commit id finds the long one.

### 6.2 Budget

The cost of an OR query grows with the posting lists of all its terms, not just the rarest.
- Sort the forms by `df`, lowest first.
- Take forms while the sum of `df` stays within `hook.budget` (300,000 postings) and there are at most 32.
- At the reference's size the budget never binds. It exists for large corpora (section 9).

### 6.3 Ranking

```sql
SELECT rowid, bm25(fts) AS s FROM fts WHERE fts MATCH ? ORDER BY s LIMIT 50
```

Join to `chunk` and `doc`, then sort by:
1. superseded docs after current ones;
2. score rounded to 6 decimals;
3. `tool_date`, newest first, missing last;
4. FTS order.

Keep the best chunk per doc, and fold copies into their original. The hook takes the first `hook.k`; `find` takes
the first `-k`.

### 6.4 Silence

BM25 scores cannot be compared between queries: the reference scored about 3.4 for a one-word query and about 7.7
for a version number. So there is no score threshold. The hook stays silent when:
- the prompt is skipped by kind (section 2.4);
- no forms remain after stop words;
- no form is rare, where rare means `df ≤ max(20, hook.rareDf × number of chunks)` (default 1%);
- there is no hit, or every hit is already in the seen-set;
- the epoch cap is reached (section 6.5) and no hit is an exact id match;
- FTS raises an error. The error is logged, and `doctor` reports the count;
- the prompt was already searched this epoch (`repeat`, section 2.4). This is decided before SQLite loads.

When it does speak, it shows only hits that contain at least one rare form. The check is a second MATCH of the rare
forms restricted to the candidate rowids.

A word just under the rare limit goes over it with a few new chunks, so a fixed share of the corpus silences right
answers as the corpus grows (0.1.1 owner test: 79 memory notes pushed two answered words over). With `hook.rarePair`
on, when no prompt word is rare alone, two words each in at most four times the limit count as rare together when at
least one and at most the limit chunks hold both; the hook then shows only chunks holding both. It is off by default
since 0.1.3: in the owner's eval of 0.1.2 it made the hook speak on 15 questions that were silent before, 7 right and
8 wrong, so pooled answers went from 42 right, 32 silent and 17 wrong to 49, 17 and 25. A wrong pointer costs a read
and attention; silence costs nothing, so a rule right about half the time does not pay. Section 12 keeps the open
question of a better second test.

**Exact id match:** a query form that is an id, a version or a path (it contains a digit, `.`, `\` or `:`) and
matches a whole indexed token.

The defaults are tuned on the eval (section 10). A second test, the matched-term count or the gap between the top
score and the k-th, is open (section 12).

### 6.5 Seen-set and epoch accounting

The file is `<indexDir>/sessions/<session_id>.json`. It holds:
- the pointers already given this epoch (`path:first-last`);
- the characters injected this epoch;
- the epoch number;
- the transcript byte offset of the compaction scan (section 2.2), and whether the first scan skipped the start of a
  transcript over 64 MB (`scanSkipped`, shown in the compact record);
- the keys of the prompts searched this epoch (section 2.4) and the session's random salt for them.

SessionStart with `compact` or `clear` starts a new epoch: pointers and characters are reset, and the epoch number
goes up by one. A pointer sent before a compaction is gone from the context afterwards, so it may be sent once more.

**Epoch cap:** after `hook.epochCapChars` (3,000) characters in an epoch, only exact id matches are sent. 3,000
characters is about the size of the checkpoint block that cost more than it saved.

The index pass removes session files older than 7 days.

### 6.6 Typo fallback (option `hook.typo`, default off until measured)

- **When:** a query word of 5 or more letters, only letters, with no postings.
- **What:** it is replaced by the index term at edit distance 1 that has the highest `df`. Candidates are the `df`
  rows with the same first letter and a length within 1.
- **Limits:** never applied to ids, versions or paths, and to at most 2 words per prompt.
- **Why it is off by default:** in the field the person's prompts were short (median 63 characters, a quarter under
  25), but typo robustness was never measured. The eval decides.

## 7. Commands and skills

| Command | Does |
|---|---|
| `xcue init` | writes the config template to `XCUE_HOME` |
| `xcue index [--changed\|--full\|--list]` | builds or updates the index |
| `xcue find <words> [opts]` | explicit search with snippets (section 2.3) |
| `xcue doctor [--names]` | Node and SQLite version, FTS5 and tokenizer check, config check, index age and size, deny counts, rule matches, walk bounds hit, FTS error count, hook latency of a sample query; with `--names`, the weak doc names |
| `xcue verify` | deny and secret check of the stored index (section 5.6) |
| `xcue stats [--days N]` | from the pointer log and the transcripts: how often the hook spoke, by prompt kind; characters per epoch; how many pointers were opened; latency |
| `xcue miss "<question>" <path:lines> "<how found>"` | appends a line to `<XCUE_HOME>/MISSES.md` |
| `xcue eval <file>` | retrieval eval (section 10) |

Skills `/xcue:find`, `/xcue:index` and `/xcue:doctor` run these commands.

## 8. Not in xcue

The field evidence names further hook moments. They belong to other tools, and xcue stays a doc-pointer plugin:
- **Before an outward step** (publish, deploy, push, delete): the procedure for that step and the list of open
  decisions.
- **Before a write to a record file:** a refusal that sends the write through the records tool. A PreToolUse
  refusal is stronger than a pointer.
- **When an agent is started:** checking the brief's ids and paths against newer docs.
- **A launch ledger:** processes and agents started, reported after a compaction.
- **Contradiction detection** between a newer low-rank note and an older high-rank doc. xcue covers part of this
  with supersession (section 3) and changed-since-read (section 2.2).

## 9. Scale headroom (not v1)

Measured on a synthetic corpus: Zipf-distributed words, file names in `area/topic-topic-n.kind.md` form, planted
facts about once per 4,000 files.

| Corpus | Files | Index setting | Build | Index size | Query p50 / p95 | Planted facts found |
|---|---|---|---|---|---|---|
| 1 GB | 45,587 | contentless, detail=full (ranked) | 246 s | 945 MB | 30 / 46 ms | 12/12 |
| 1 GB | 45,587 | contentless, detail=none (unranked) | 94 s | 380 MB | 28 / 44 ms | 12/12 |
| 4 GB | 183,430 | contentless, detail=none (unranked) | 433 s | 1,301 MB | 35 / 56 ms | 37/37 |

- Queries were 18 per run, one fresh Node process each, as a hook would run.
- The unranked rows found every planted fact because each fact was the only match for its rare words. Order did not
  matter for those, but it matters for real questions, so ranked is the v1 setting.
- A pass over 4 GB with no changes took 1.4 s.
- For comparison, scanning 1 GB of text: Node 3.1 s, ripgrep 120 to 180 ms.
- Query cost follows the posting lists of common terms. On the 4 GB unranked index, a query for the single common
  word "build" took 83 ms; with a budget of 300,000 postings, p50 was 34 ms and p95 46 ms.

**Projection to 200 GB of Markdown** (about 9 million files):
- The ranked index would be about the corpus size again, about 190 GB at 945 MB per GB.
- The first build takes hours; the per-pass file walk takes over a minute on Linux and longer on Windows. So that
  scale needs file watching instead of walks, sharding by source, and an SSD.
- A prompt takes 30 to 50 ms with the budget, and seconds without it.
- Generic prompts would rarely get a pointer.

None of this is needed at the reference's size. The design keeps the budget and the `df` table so the path stays
open.

## 10. Measurement and quality gates

**Pointer log.** `<XCUE_HOME>/logs/pointers.jsonl` gets one JSON line per hook call that spoke, and one per silent
call. Each line holds:
- the time in UTC;
- the session id;
- the epoch number;
- the prompt kind;
- the reason for silence, if silent;
- the number of query forms and rare forms;
- each pointer (path, lines, rank);
- the characters injected;
- the latency;
- the A/B arm.

It never holds prompt words, which can contain pasted secrets. `xcue stats` counts a pointer as opened when the
session transcript shows a Read or Grep on that path later in the same epoch.

**Gates:**
1. **Unit tests** (`node --test`):
   - deny rules, including the always-denied paths and walk bounds;
   - secret patterns: key-shaped versus prose, and linear time on 1 MB;
   - terms: dropped one-character forms and joined forms;
   - dates: year from the modified time, the future clamp, tie-break on tool dates only;
   - the Markdown, log, list and header chunkers and their line ranges;
   - log appends;
   - FTS round trip: porter, tokenchars, contentless delete, non-zero ranking;
   - the query builder: never a multi-token form, and only stop words gives an empty query;
   - prompt classification: `agent_id`, `<task-notification>`, slash commands;
   - budget, silence, the epoch cap and the seen-set reset on compact;
   - changed-since-read from a fixture transcript, including the skill cut;
   - copies when the first file changes or is deleted;
   - the full-rebuild swap;
   - git names with `-z`;
   - Windows paths (`\`, drive letters, junctions skipped);
   - output with no locale-formatted numbers.
2. **Smoke test:** build a fixture folder, index it, query, edit a file through the post-edit hook, query again, run
   a compact SessionStart on a fixture transcript.
3. **`xcue verify`** passes on the real index.
4. **Retrieval eval:** `xcue eval questions.json`, in the reference's format:

   ```json
   {"questions": [{"q": "...", "answers": ["path", "path:12-30"]}], "exact": ["<ids>"]}
   ```

   - A hit counts when the path matches and, if lines are given, the ranges overlap.
   - It reports recall and MRR at k=8 (parity with the reference) and at k=3, plus the hook policy (budget, silence,
     one pointer per doc) as right / silent / wrong.
   - Gate: at least 37 of 40 on the frozen blind set at k=8. The hook-policy target is set after the first run.
   - Add a second set written from real prompts, not from the files. Word overlap between question and answer
     favoured keyword search in the first set.
5. **Misses:** `xcue eval --misses` reruns `MISSES.md`. A line is `YYYY-MM-DD | question as first asked |
   path:lines | how found`, written only after two rewordings failed. The threshold that triggers a rethink (for
   example 10 misses) is set before the first run.
6. **Real-prompt dry run:** `xcue eval --prompts <file>`, with the owner's recent prompts extracted locally from
   `~/.claude/projects/*/*.jsonl` and never committed.
   - It reports how often the hook would speak, by prompt kind, characters per epoch, and p50 and p95 latency.
   - Gate: p95 under 100 ms on Windows.
7. **With and without** (`hook.ab: true`): each session's arm is a hash of its session id, logged with every pointer
   line. The comparison covers:
   - tokens per epoch;
   - compactions per day;
   - re-reads of the same file and range;
   - incidents of a stale fact or a forgotten tool.

   xend's paired bench can run the same comparison on fixed tasks (`--arms-file` with
   `"args": ["--plugin-dir", "<path to xcue>"]`). The checkpoint plugin in appendix B could never show a benefit,
   because it had no control run.
8. **Decide first what number would change a decision.** Accounting for one plugin cost more than the daily saving
   it was meant to decide on.

## 11. Build order

1. `lib`: config, deny, secrets, mask, terms, query tokens, chunker, record and header rules, dates, with their
   tests.
2. Store, walk, git and indexer, including log appends; `xcue index`, `--list` and `verify`; smoke test.
3. Query, `xcue find`, `xcue eval`.
4. The three hooks:
   - prompt classification;
   - the seen-set and epoch cap;
   - changed-since-read;
   - freshness;
   - the pointer log.

   Then `plugin.json` and `hooks.json`; `claude plugin validate . --strict`.
5. `xcue stats` and `xcue miss`; README, skills, CHANGELOG 0.1.0.
6. Eval on the owner's machine against the blind set, the real-prompt set and real prompts. Tune `hook.budget`,
   `hook.rareDf`, `hook.k` and `hook.epochCapChars`. Then the A/B run and the xend bench.

## 12. Open points

1. **Chunk size cap:** keep the reference's overflow to about `chars + overlap` for parity, or cap hard at `chars`.
   Decide after the parity eval.
2. **A date on the pointer:** the field input suggests a tool-made date per pointer, so a session can see that its
   compacted copy is older. That costs about 5 tokens per pointer. The owner's rule is pointer and doc name only. v1
   follows the owner's rule, and covers the stale-copy case with changed-since-read (section 2.2).
3. **Notifications in "ids" mode:** match only a notification's own ids (run name, branch, commit) and point at the
   items that wait on them. Default off; build it only if the eval shows forgotten follow-ups.
4. **Phone masking:** default off, or on with a strict pattern (leading `+` and 8 to 15 digits).
5. **Near-duplicates:** whether the hook should fold docs with the same file name in different folders (archives,
   copies of a status file). The reference let them take several of its 8 slots.
6. **Silence defaults and a second test:** `hook.rareDf`, `hook.budget`, and whether to add a matched-term count or a
   top-to-k-th score gap. Decided from the eval.
7. **Typo fallback:** on or off, from the eval (section 6.6).
8. **One index or several:** at the reference's size, one index with `scopes` is enough. Per-project indexes only if
   the eval shows cross-project noise.
9. **Pointer path form:** relative to the cwd under it, else absolute. Check in the eval that Claude opens relative
   pointers correctly.
10. **Skill cut size:** check the 20,000-character cut against the Claude Code version at build time.

## Appendix A. Reference gaps and what xcue does

| Gap in the reference | xcue |
|---|---|
| Up to 0.43 s per search, mostly Python start and loading every chunk row with its text | Node, selects only location columns; target p95 under 100 ms |
| Version digits widen the OR query (`"0" OR "9"`) | one-character forms dropped (5.5) |
| Hyphenated names missed in exact mode | joined forms added (5.5) |
| Fixed default year for year-less dates | year from the file's modified time (5.4) |
| Future dates win ties; an empty date wins every tie; text dates break ties | clamp; tool-made dates only break ties; empty last (5.4) |
| Stale copies after the first file changes or is deleted; repaired only by a full rebuild | copies handled in the same transaction (5.8) |
| A full rebuild is visible half done | build into `.new` and swap (5.8) |
| Index up to a day old | reindex on edit, background pass at session start, stat at query time (5.8) |
| Every change to the history file re-inserts all its chunks | appends redo only the tail (5.8) |
| Script usage lines cannot be found (`.md` only) | script headers (5.3) |
| E-mail addresses masked in text and heading only | also in the title and path terms (5.6) |
| Secret patterns drop prose that only names a key format | patterns require key-shaped content (5.6) |
| `archive` folder rule matches exactly | folder rules are globs (5.2) |
| Git names with unusual characters skipped; one process per file | `-z`, `cat-file --batch`, one `git log` pass (5.8) |
| Git pointer missing repo and relpath | `repo@ref:relpath:lines` (2.1) |
| Only stop words or one-character pieces give silent "no hits"; FTS errors swallowed | explicit silence rule; errors logged and counted (6.4) |
| Second copy of terms, unused vectors, stored chunk text (about 220 of 296 MB) | contentless index, nothing else stored (5.7) |
| Project-specific record formats, paths and key prefixes in code | all in the local config (5.1, 5.3) |
| Windows-only process code | plain Node; Windows-specific behaviour tested (10) |

## Appendix B. Field evidence this design uses

From one long-running Claude Code orchestrator session: weeks long, many subagents, memory kept in plain files (a
rules file, a living state file, an append-only history, rulings, procedure skills, memory notes). It was written up
by a read-only review agent on 2 Dec 2026.

**What got lost:**
1. **Known but not surfaced.** A tool existed that answered the night's question, but no skill named it, so each
   hourly check-in wrote its own probe. About 6 h of work was lost that night.
2. **Cut copies after compaction.** The kept copy of a 47,388-character handbook skill ended inside section 2. Its
   sections 6 to 9, including "what to do after a compaction", stayed out of context for about 7.5 h.
3. **Newer rule versus older text.** A new rule went into a memory note only, while the handbook, which outranks
   memory, still said the opposite.
4. **Stale facts in briefs.** A brief said part of the repository did not exist, 11 h after the session itself had
   merged it.
5. **An open decision forgotten.** Work went ahead on the default of a choice the owner had not yet made.

**Costs:**
- **The cache rule.** An injected token is written once and re-read on every later call until the next compaction.
  About 200 main-thread calls lie between compactions (2,976 calls over 15 epochs in one session). The context at
  compaction averaged 475k to 521k tokens.
- **Characters per token** for paths, hex ids and Windows output are 2.3 to 2.5, not 4.
- **The cautionary case.** A checkpoint plugin re-injected a session block and a checkpoint (up to 2,500 characters)
  after every compaction.
  - That happened 177 times in 33 days: 67 in main threads and 110 inside workflow agents.
  - The re-injections cost 13.4 M tokens, more than the plugin's output shaping saved (8.0 M).
  - About 3,300 characters per epoch acted as a fixed rent. Injected blocks are never cleared, unlike old tool
    results.
- **Features that never fire still cost.** A dedupe feature ran 44 checks and had 0 hits.
- **Already loaded before any hook speaks:**
  - the rules file, about 19.6 KB, goes to every session and subagent;
  - a memory index of 15.2 KB goes to every session;
  - every agent's first turn holds a median 71,079 tokens before its brief.
- **Estimate for pointers** (arithmetic, not measured): 3 pointers of 150 characters each, injected on all 145
  prompts of 32 h, cost about 1.2% of the main thread's tokens. With a 600-character snippet per hit it was about
  6%. Injected only on the person's prompts and wake-ups, it was about 0.4%. xcue's pointer-only lines are shorter
  still.

**Prompt mix** (32 h): 99 task notifications, 12 scheduled wake-ups, 34 from the person (median 63 characters),
3 compaction summaries.

**Windows traps carried into the design:**
- locale-formatted numbers;
- here-documents that turn `\r`, `\t` and `\f` in paths into control bytes;
- a test runner started from the home folder that searched the whole tree;
- unbounded walks;
- junctions;
- restarts that cut a running job;
- slow process queries inside hooks.
