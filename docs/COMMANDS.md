# Commands

The command line is `node --no-warnings scripts/xcue.js <command>`, `xcue` below (see the alias under
[Running it](#running-it)). Inside Claude Code the skills `/xcue:find`, `/xcue:index` and `/xcue:doctor` run the
same commands.

```
xcue init [--force]
xcue index [--changed|--full|--list|--forget <source>] [--limit-files N] [--quiet]
xcue find <words> [--exact] [-k N] [--since YYYY-MM-DD] [--path part] [--source name] [--json]
xcue doctor [--names]
xcue verify
xcue stats [--days N]
xcue miss "<question>" <path:lines> "<how found>"
xcue eval [<file>] [--misses] [--prompts <file> [--before-prompt]] [--json]
```

| Command | Does |
|---|---|
| `init` | writes the config template to `XCUE_HOME`, with the index folder under it; `--force` overwrites an existing config |
| `index` | updates the index (`--changed`, the default), rebuilds it into `xcue.db.new` and swaps it in (`--full`; the old index is kept when the walk could not see every doc it holds; when the swap fails, `.new` is kept and swapped in by the next pass), or prints what a pass would read with the deny counts per rule and reads nothing (`--list`; a path whose name holds a key is shown as `[path withheld: ...]`); `--limit-files N` indexes at most N files as a trial run and keeps the docs not seen (with `--changed` only); `--forget <source>` removes every doc of a source whose folder is gone for good (a pass keeps them, and `--full` refuses to drop them), also of a source no longer in the config |
| `find` | ranked hits (default 8) with heading and snippet; `--exact` needs every word as a whole token; `--path` matches part of the path, case-insensitively, with `/` or `\` |
| `doctor` | Node and SQLite versions, FTS5 and tokenizer check, config errors and warnings, scopes, missing sources, sources that are links, git sources whose `repo` is not the top folder or whose `ref` names no commit, sources under an always-denied path (warn, naming it), a note on sources at or above Claude Code's projects folders that only their memory folders are indexed (naming each projects folder the source holds), an `info` line when a projects folder the hooks recorded is not the one this environment's `CLAUDE_CONFIG_DIR` names, a warning for a non-recursive source at the projects folder or a project folder (it reads nothing), index size and age, doc and chunk counts, sources whose folder is missing while the index keeps their docs (with the count and the `index --forget` command), deny counts, walk bounds hit, the files each record and header rule matched, FTS error count, the index lock (free, or held by which pid since when and its last heartbeat, or stale), `secrets.extra` patterns that are invalid, match the empty string or are slow, an index built with other secret patterns than the current ones (the next pass rebuilds it), hook latency of a sample query, the skill-cut size against the installed Claude Code; `--names` lists weak doc names |
| `verify` | checks every stored doc against the current deny rules and re-reads every indexed line range to scan it for secrets, and flags a range that overlaps a private-key block; prints doc, lines and pattern, never the value; a doc it cannot read fails the check, one deleted since the last pass is only listed |
| `stats` | from the pointer log and the transcripts: calls and how often the hook spoke per prompt kind, silence reasons, characters per epoch, pointers opened, latency, A/B arms |
| `miss` | appends `YYYY-MM-DD \| question \| path:lines \| how found` to `<XCUE_HOME>/MISSES.md`; refuses (and writes nothing) when an argument holds what the secret scan takes for a key |
| `eval` | retrieval eval of a question set; `--misses` reruns `MISSES.md`; `--prompts` dry-runs the hook over real prompts; `--before-prompt` (with `--prompts`) skips docs dated after each prompt |

## Running it

From a local checkout, for one session:

```
git clone https://github.com/blyatiful1/xcue.git
claude --plugin-dir /path/to/xcue
```

The command line works without Claude Code too. An alias saves typing:

```
alias xcue='node --no-warnings /path/to/xcue/scripts/xcue.js'                    # bash, zsh
function xcue { node --no-warnings C:\path\to\xcue\scripts\xcue.js @args }       # PowerShell
```

## Exit codes

0 success, 1 findings (`verify`, also when it could not read a doc; a `FAIL` in `doctor`) or errors,
2 usage errors.

## Reading `doctor`

`doctor` marks each line `ok`, `warn`, `FAIL`, `--` (a fact) or `info` (worth knowing, neither a problem nor a
warning). The skill-cut line is `info` when the installed Claude Code is not 2.1.335, the version the skill-cut model
was checked against: re-check `compact.skillCutChars` then. `XCUE_DOCTOR_CLAUDE=off` (any case) makes doctor run no
`claude --version`: the skill-cut line then shows the configured value only (`--`), followed by
`info  Claude Code version check skipped (XCUE_DOCTOR_CLAUDE=off)`. The test suite sets it for every doctor it runs,
so `npm test` never starts the Claude binary.

## Troubleshooting

- **`another pass is running; nothing done`:** a pass holds `<indexDir>/index.lock`. A lock left by a pass that died
  clears by itself within 10 minutes (no heartbeat); `xcue doctor` shows which pid holds the lock, since when, and its
  last heartbeat.
- **`new index kept as xcue.db.new`** after `xcue index --full` on Windows: another process (a session's hook, an
  editor, a scanner) had `xcue.db` open. The next pass swaps it in, and `xcue.log` has an `index-swap` line saying why.
- **A memory note is not found:** add its folder as a source (see [Memory notes](CONFIG.md#memory-notes)); `xcue index --list` shows what
  a pass would read and `xcue doctor` says when a source reads only memory folders or nothing.
