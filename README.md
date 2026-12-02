# xcue

xcue is a Claude Code plugin that hands a session pointers into your local Markdown docs. On each prompt it searches
a local full-text index with the prompt's words and adds at most three pointers (`path:first-last`) to the
context. It never adds text from the docs: Claude judges from the doc name whether a pointer matters and, if so,
reads those lines itself.

```
xcue pointers (unverified until read): notes/SPEC-SEARCH-ENGINE-2026-12-02.md:120-138 · /home/me/repos/app@v0.9:docs/RELEASE.md:12-30
```

## Why

The worst losses in a long session are not facts that were never written down. They are facts already on disk that
were not in front of the session when it needed them: a tool, a newer rule, a merged change. Compaction makes this
worse, because what the session had read is cut to a summary.

**What it costs.** Every injected token is written to the prompt cache once and read again on every later API call
until the next compaction, about 100 times on average. So xcue:

- keeps lines short (a location, about 15 tokens of prefix, at most 500 characters);
- stays silent when unsure, which is the normal case;
- never repeats a pointer within a compaction cycle (an "epoch");
- caps what it injects per epoch (3000 characters, then only exact id matches);
- injects no fixed text at session start or after a compaction.

A block of fixed text re-injected after every compaction costs more than it saves. xcue only speaks when a prompt
holds a rare word that the index knows.

**What it is not:** no embeddings, model, server or network. No summaries. It never writes to your docs, never
deletes or expires anything, and never injects doc text. Search is SQLite FTS5 ranked by BM25, the setup that found
37 of 40 answers in a blind test, ahead of the embedding models it was compared with.

## Requirements

- Node.js 22.13 or later (`node:sqlite` without a flag). Nothing is downloaded at install and no key is needed.
- Claude Code with plugin support.
- git, only for `git` sources.

## Install

From a local checkout, for one session:

```
claude --plugin-dir /path/to/xcue
```

Or from a marketplace that lists xcue, in one step inside Claude Code (2.1.275 or later):

```
/plugin install xcue --marketplace <owner>/<repo>
```

or from the shell:

```
claude plugin marketplace add <marketplace source>
claude plugin install xcue@<marketplace>
```

The command line works without Claude Code too. An alias saves typing:

```
alias xcue='node --no-warnings /path/to/xcue/scripts/xcue.js'                    # bash, zsh
function xcue { node --no-warnings C:\path\to\xcue\scripts\xcue.js @args }       # PowerShell
```

Inside Claude Code the skills `/xcue:find`, `/xcue:index` and `/xcue:doctor` run the same commands.

## Quick start

```
xcue init           # writes ~/.xcue/config.json (XCUE_HOME overrides ~/.xcue)
                    # edit it: scopes (where the hook runs) and sources (what is indexed)
xcue index --list   # what would be read, and what the deny rules keep out; reads nothing
xcue index          # build the index
xcue doctor         # check runtime, config, index and hook latency
xcue find release 0.9.0
```

With no scopes the hook is active nowhere. With no index it is silent.

## Config

`<XCUE_HOME>/config.json`. `XCUE_HOME` defaults to `~/.xcue` (`%USERPROFILE%\.xcue` on Windows). `~` is expanded
in every path. Keys left out take their defaults. Every path must be absolute after `~` expansion; a relative path,
a value of the wrong type or a number out of range is a config error that `xcue doctor` shows as `FAIL`, and the key
takes its default (a source or list entry with a bad path is dropped).

```json
{
  "indexDir": "~/.xcue/index",
  "scopes": ["~/work/project-a"],
  "sources": [
    { "name": "notes", "kind": "dir", "root": "~/notes", "recursive": true },
    { "name": "claude-md", "kind": "file", "path": "~/.claude/CLAUDE.md" },
    { "name": "tools", "kind": "dir", "root": "~/work/tools", "headers": ["*.ps1", "*.py", "*.sh", "*.js"] },
    { "name": "app", "kind": "git", "repo": "~/repos/app", "ref": "main" }
  ]
}
```

| Key | Default | Meaning |
|---|---|---|
| `indexDir` | `~/.xcue/index` | folder of `xcue.db`, the lock, the pending file and the per-session state |
| `scopes` | `[]` | the hook runs only when the session's cwd is under one of these folders |
| `sources` | `[]` | what is indexed (below) |
| `include` | `["*.md"]` | file globs for dir and git sources without their own `include` |
| `chunk.chars` | `1500` | chunk size in characters |
| `chunk.overlap` | `200` | a block up to this size is carried into the next chunk when a section is cut |
| `chunk.minChars` | `300` | a heading starts a new chunk only when the current one has this much |
| `deny.useDefaults` | `true` | apply the default deny entries below |
| `deny.allow` | `[]` | absolute paths that beat `prefixes` (never a name or folder rule) |
| `deny.nameAny` | `[]` | globs tested on every path segment, folders and the file |
| `deny.dirNames` | `[]` | globs tested on every folder name |
| `deny.fileNames` | `[]` | globs tested on the file name |
| `deny.prefixes` | `[]` | absolute paths, `*` per level; the path or any parent matching denies |
| `secrets.extra` | `[]` | your own secret patterns (regex source); they must run in linear time |
| `mask.email` | `true` | e-mail addresses become `[email]` in the indexed terms and in `find` output |
| `mask.phone` | `false` | numbers like `+44 20 7946 0958` become `[phone]` |
| `records` | `[]` | record formats for append-only logs and overwritten status files (below) |
| `dates.fromBody` | `[]` | globs (below the source root) of files whose chunks take the latest ISO date in their text |
| `limits.maxFilesPerSource` | `200000` | a walk stops a source after this many files |
| `limits.maxDepth` | `32` | and does not go deeper than this; a bound hit is logged (`index-bound` in `xcue.log`) and shown by `doctor` |
| `hook.k` | `3` | pointers per prompt, at most one per doc |
| `hook.maxChars` | `500` | characters per injected line |
| `hook.epochCapChars` | `3000` | after this many characters in an epoch, only exact id matches are sent |
| `hook.budget` | `300000` | postings an OR query may touch; the rarest forms are taken first. Words found in most chunks make a query slower; lower this if `xcue eval --prompts` shows a slow hook |
| `hook.rareDf` | `0.01` | a form is rare when it is in at most max(20, this share of all chunks) chunks |
| `hook.maxPromptChars` | `4000` | only the start of a long prompt is read |
| `hook.notifications` | `"off"` | `"on"` searches background-task notifications too |
| `hook.skipTags` | `["task-notification"]` | prompts starting with one of these tags are skipped |
| `hook.typo` | `false` | replace a word with no postings by its nearest indexed word (edit distance 1) |
| `hook.ab` | `false` | A/B test: half of the sessions (by a hash of the session id) get no pointers |
| `compact.changedSinceRead` | `true` | after a compaction, point at docs read before it that changed since |
| `compact.maxPaths` | `5` | at most this many such paths |
| `compact.skillCut` | `true` | also point at the part of a long skill that the compacted copy lost |
| `compact.skillCutChars` | `20000` | where Claude Code cuts a skill's kept text (checked against Claude Code 2.1.334) |

**Sources:**

- `dir`: `root`; `recursive` (default `false`); `include`; `includeDirs` (globs for subfolders at the root only;
  needs `recursive: true` and is ignored without it, which `xcue doctor` warns about);
  `headers` (script globs whose leading comment block is indexed, never the body); `sourceByName`
  (`{"glob": "name"}` gives matching files another source name, which record rules can target).
- `file`: `path`.
- `git`: `repo`, `ref` (default `HEAD`), `include`, `headers`. Files are read from the object store at that ref;
  the checkout is never changed. `repo` is the repository's top folder (for a subfolder, use `include` globs such as
  `"docs/**/*.md"`) and `ref` names a commit (a branch, tag or commit id, not `HEAD:docs`); otherwise the pass
  reports an error and `xcue doctor` warns.

Files are read as UTF-8, or as UTF-16LE when they start with its byte order mark, as Claude Code's Read does, so line
numbers match. A pass never deletes docs it could not see: those beyond a walk bound, in a folder it could not read,
under a root that is missing (an unmounted drive) or in a git source whose listing failed.

**Default deny entries** (`deny.useDefaults: false` drops them): `nameAny` `*secret*`, `*transcript*`; `dirNames`
`secrets`, `keys`, `.git`, `node_modules`, `tmp`, `build`, `archive*`, `backup*`; `fileNames` `.env*`, `*.pem`,
`*.key`, `*token*`, `*credential*`, `rclone.conf`, `*.vtt`, `*.srt`. **Always denied**, whatever the config says:
`XCUE_HOME`, the index folder, `~/.claude/projects` and `$CLAUDE_CONFIG_DIR/projects` (session transcripts) and
every question set named in `xcue eval`. Deny answer keys of blind reviews and big data folders up front. Symlinks
and junctions are never followed.

**Records:**

```json
"records": [
  { "type": "log", "match": "JOURNAL.md", "atRoot": true,
    "entry": "^(\\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) |## )" },
  { "type": "list", "match": "STATUS*.md", "stamp": "^\\*\\*Updated: (.+)\\*\\*", "stampWithin": 40 }
]
```

A `log` file is indexed one entry per unit, each with its own date, and appends redo only the tail. A `list` file
is indexed one top-level item per unit, all dated by the stamp; the rule applies only when the stamp is in the first
`stampWithin` lines. A rule may also name a `source`.

**Secrets.** Before a chunk is stored, its title, heading and text are scanned for key-shaped secrets (private
keys, GitHub, Anthropic, OpenAI, AWS, Slack, Google keys, client secrets, JWTs). A hit drops the chunk and records
the doc, line and pattern name, never the value. A chunk inside a private-key block is dropped too, even when none of
its lines looks like a key. Prose that only names a key format stays findable.

## Scopes and privacy

The hook gives pointers to whatever session runs in a scoped folder, so choose scopes and sources accordingly. Which
docs are indexed (`sources`) is independent of where the hook runs (`scopes`). Who may use the index is your
decision. The index, the logs and the config stay on your machine.

## What the session sees

**Per prompt** (UserPromptSubmit): one line or nothing, as `additionalContext`:
`xcue pointers (unverified until read): <pointer> · <pointer>`.

- At most `hook.k` (3) pointers, one per doc, at most `hook.maxChars` (500) characters.
- A pointer is a path and a 1-based line range, nothing else. Paths are relative to the session's cwd when the doc
  is under it, else absolute. A git doc reads `<repo>@<ref>:<relpath>:<first>-<last>` and is opened with
  `git -C <repo> show <ref>:<relpath>`.
- No pointer is repeated within an epoch. After `hook.epochCapChars` characters only exact id matches (a version,
  an id, a path) are sent.
- Silence is normal: no searchable words, no rare word, no hit, only hits already given, or an FTS error (logged).
- Numbers are plain integers, never locale-formatted.

Which prompts are searched:

| Prompt | Rule |
|---|---|
| from a subagent (input has `agent_id`) | skipped |
| contains `<task-notification>` or starts with a tag in `hook.skipTags` | skipped unless `hook.notifications` is `"on"` |
| starts with `/` (a slash command) | skipped |
| everything else (typed prompts, scheduled wake-ups) | searched |

**After a compaction** (SessionStart, source `compact`, main session only): one line naming indexed docs that this
session read (Read, or loaded as a skill) before the compaction and that changed since, at most `compact.maxPaths`:
`xcue changed since you read them: skills/release/SKILL.md · notes/RULINGS-0.9.0.md`. For a skill longer than
`compact.skillCutChars`, it also points at the lines after the cut, which the kept copy lost (Claude Code cuts the
copy it keeps of a skill at about that many characters, its header line included). A skill name is looked up in your
personal skills first, then in the project's, as Claude Code does. Nothing is printed when nothing changed.

**Explicit search** (`xcue find`, `/xcue:find`): ranked hits with heading and a 600-character snippet, both read
live from the file, e-mails masked. The last line is always: "Hits are pointers, not facts: open the file at the
lines shown before anything rests on them."

The hooks never block a prompt: on any error they exit 0, print nothing and append a line to
`<XCUE_HOME>/logs/xcue.log`. A hook with nothing to do exits before loading SQLite.

## Naming docs

A pointer carries only the location, so the folder and file name are what Claude decides on. Recommended, not
enforced:

`KIND-TOPIC[-PART][-QUALIFIER][-YYYY-MM-DD].md`, upper case, with hyphens.

- KIND: SPEC, DESIGN, PLAN, CHECK (a review of another doc), FACTS, RULINGS (decisions), BUILD (a build log),
  RESULT, HOWTO, NOTES, LOG.
- TOPIC: 1 to 4 words naming the subject. PART: the number in a series. QUALIFIER: a version or a scope. The date
  when the doc is a dated snapshot. A review names what it reviews.
- Examples: `SPEC-SEARCH-ENGINE-2026-12-02.md`, `CHECK-SPEC-SEARCH-ENGINE-2026-12-02.md`, `RULINGS-0.9.0.md`,
  `FACTS-RUNTIME.md`, `PLAN-RELEASE-1.4.md`.
- A generic name in a telling folder is fine (`skills/deploy/SKILL.md`, `api/README.md`).
- A doc replaced by a newer one says so in its front matter (`superseded_by: <path>` or `status: superseded`) and
  is ranked after current docs. It is never deleted.

`xcue doctor --names` lists weak names: a generic file name (notes, todo, log, draft, untitled, misc, temp,
scratch, new, index, readme) in a generic folder, or a name that is only a date. It never renames anything.

## Commands

```
xcue init [--force]
xcue index [--changed|--full|--list] [--limit-files N] [--quiet]
xcue find <words> [--exact] [-k N] [--since YYYY-MM-DD] [--path part] [--source name] [--json]
xcue doctor [--names]
xcue verify
xcue stats [--days N]
xcue miss "<question>" <path:lines> "<how found>"
xcue eval [<file>] [--misses] [--prompts <file>] [--json]
```

| Command | Does |
|---|---|
| `init` | writes the config template to `XCUE_HOME`; `--force` overwrites an existing config |
| `index` | updates the index (`--changed`, the default), rebuilds it into `xcue.db.new` and swaps it in (`--full`; the old index is kept when the walk could not see every doc it holds), or prints what a pass would read with the deny counts per rule and reads nothing (`--list`); `--limit-files N` indexes at most N files as a trial run and keeps the docs not seen (with `--changed` only) |
| `find` | ranked hits (default 8) with heading and snippet; `--exact` needs every word as a whole token; `--path` matches part of the path, case-insensitively, with `/` or `\` |
| `doctor` | Node and SQLite versions, FTS5 and tokenizer check, config errors and warnings, scopes, missing sources, sources that are links, git sources whose `repo` is not the top folder or whose `ref` names no commit, index size and age, doc and chunk counts, deny counts, walk bounds hit, the files each record and header rule matched, FTS error count, `secrets.extra` patterns that are invalid, match the empty string or are slow, hook latency of a sample query; `--names` lists weak doc names |
| `verify` | checks every stored doc against the current deny rules and re-reads every indexed line range to scan it for secrets, and flags a range that overlaps a private-key block; prints doc, lines and pattern, never the value; a doc it cannot read fails the check, one deleted since the last pass is only listed |
| `stats` | from the pointer log and the transcripts: calls and how often the hook spoke per prompt kind, silence reasons, characters per epoch, pointers opened, latency, A/B arms |
| `miss` | appends `YYYY-MM-DD \| question \| path:lines \| how found` to `<XCUE_HOME>/MISSES.md` |
| `eval` | retrieval eval of a question set; `--misses` reruns `MISSES.md`; `--prompts` dry-runs the hook over real prompts |

Exit codes: 0 success, 1 findings (`verify`, also when it could not read a doc; a `FAIL` in `doctor`) or errors,
2 usage errors.

## Keeping the index fresh

1. **On edit:** when Claude writes or edits an indexed file (Write, Edit, MultiEdit), the post-edit hook reindexes
   it inline. If the index is busy, the path goes to `<indexDir>/pending` and the next pass takes it.
2. **At session start** (`startup`, `resume`, `clear`): a background `xcue index --changed --quiet`, unless a pass
   is running or the last one ended less than 10 minutes ago.
3. **At query time:** the files of the hits about to be shown are checked; a changed file under 1 MB is reindexed and
   the query runs again, a file that is gone is dropped. If the index is busy or a `--full` rebuild is running, the
   paths go to `<indexDir>/pending` instead; a prompt never waits on a pass.
4. **Optional nightly run**, which the plugin never installs:

   cron (Linux, macOS), with absolute paths because cron's `PATH` is short:

   ```
   17 3 * * * /usr/bin/node --no-warnings /path/to/xcue/scripts/xcue.js index --changed --quiet
   ```

   Windows Task Scheduler:

   ```
   schtasks /Create /TN "xcue index" /SC DAILY /ST 03:17 /TR "\"C:\Program Files\nodejs\node.exe\" --no-warnings \"C:\path\to\xcue\scripts\xcue.js\" index --changed --quiet"
   ```

   Set `XCUE_HOME` in the job's environment if you do not use `~/.xcue`.

Files written by shell commands (here-documents, `sed -i`) are not seen by the post-edit hook; items 2 to 4 cover
them. `xcue index --full` rebuilds without a gap: searches use the old index until the new one is swapped in. When
the walk cannot see docs the index holds (a missing root, a failed git listing, an unreadable file), `--full` keeps
the old index, says so and exits 1.

## Measurement

Decide first what number would change a decision.

**Pointer log.** `<XCUE_HOME>/logs/pointers.jsonl` gets one JSON line per in-scope hook call, silent or not: the time
(UTC), session id, epoch, prompt kind, silence reason, the number of query forms and rare forms, each pointer (path,
lines, rank), characters injected, latency and the A/B arm. A record of the A/B off arm has 0 characters injected and
the length of the line it would have given as `wouldChars`. It never holds prompt words. Errors go to
`<XCUE_HOME>/logs/xcue.log`; FTS errors are logged as `fts-error`. Both files rotate to `.1` past 10 MB.

**`xcue stats [--days N]`** reads the pointer log and the session transcripts under `$CLAUDE_CONFIG_DIR/projects`
when that is set, else `~/.claude/projects`. A pointer counts as opened when the transcript shows a Read or Grep on
that doc, or a Bash command naming it, after the call that gave it and before the next compaction.

**`xcue eval <file>`** runs a question set:

```json
{"questions": [{"q": "how is a release tagged?", "answers": ["notes/HOWTO-RELEASE.md", "notes/RULINGS-0.9.0.md:12-30"]}],
 "exact": ["<question ids or texts to run in exact mode>"]}
```

A hit counts when its path ends with the answer path and, when lines are given, the ranges overlap. It reports
recall and MRR at k=8 and k=3, and the hook policy as right, silent or wrong. The file is denied from then on and
dropped from the index, because a question set holds its questions word for word next to their answers. Add a
second set written from real prompts, not from the files.

**Misses.** When a question was answered by other means after two rewordings failed, record it:

```
xcue miss "how is a release tagged?" notes/HOWTO-RELEASE.md:12-30 "grep for tag"
```

`xcue eval --misses` reruns them. Set the number of misses that triggers a rethink before the first run.

**Real prompts.** `xcue eval --prompts <file or folder>` dry-runs the hook over prompts extracted from transcripts
(`.jsonl`): how often it would speak by prompt kind, characters per epoch, and search and hook-process latency. As
the hook does, it stays silent for a prompt whose folder is outside every scope (`out-of-scope`); a prompt with no
known folder counts as in scope. Keep such extracts local.

**A/B.** With `hook.ab: true`, half of the sessions, chosen by a hash of the session id, get no pointers; the arm is
logged with every record, and `xcue stats` reports the arms side by side. The off arm never counts as spoken (silence
reason `ab-off`) or in the totals; its line says how often it would have spoken and how many characters it would
have injected.

## Turning it off

`XCUE=off` in the environment turns every hook off. With no `scopes`, no session gets pointers. Uninstalling the
plugin leaves `XCUE_HOME` in place; delete it to remove the index, logs and config.

## License

MIT, see [LICENSE](LICENSE).
