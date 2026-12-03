# Changelog

## 0.1.2 (2026-12-03)

Fixes after the owner's test of 0.1.1 on Windows (FINDINGS-FOR-XCUE-0.1.1, 3 Dec 2026).

1. A file or folder name with a control character (a newline included, which a git tree name may hold), DEL, a line
   or paragraph separator, or a bidi or zero-width character is never indexed (deny rule `unsafeName`, in the git walk,
   the file walk and every lookup), so a name can no longer reach the prompt hook's context as several lines. Pointers
   escape such characters as `\uXXXX` in docs an older index still holds. `doctor` warns with the count.
2. Private keys in other formats are caught: the `private-key` pattern and block rule take any PEM label and OpenPGP
   armour (`-----BEGIN PGP PRIVATE KEY BLOCK-----` to its END line, armour headers included); new patterns and block
   rules for PuTTY key files (`PuTTY-User-Key-File-N:` to `Private-MAC:`) and minisign or rsign (Tauri updater) secret
   keys (the comment line and the key line after it), and a pattern for the base64 form of such a key file as an
   environment value. Signatures and public keys do not match. `find` and `verify` use the same block rules.
3. New shapes: Supabase secret keys (`sb_secret_`), Stripe webhook secrets (`whsec_`), Discord and Slack webhook
   URLs, and `client_secret` with URL-encoded separators. A key after a URL-encoded character (`%3D`), a JSON or C
   escape (`\n`, `\u003d`, `\x3d`) or Markdown underscores (`__key__`, `_key_`) now starts a token; a key glued to a
   letter or digit still does not. 29 built-in patterns. The pattern signature changes, so the first pass after the
   upgrade rebuilds the index.
4. The prompt hook, `find`, the post-edit hook and the pending drain no longer delete the docs of a source root that
   is missing (a drive that dropped out): a hit whose file is gone is removed only when its source root exists, as a
   pass decides. A file source whose folder is missing is kept the same way, by passes too.
5. A rebuild refused because a source is offline no longer leaves the old chunks of every unchanged doc: every doc
   that can be read is read and scanned again in place, the new pattern signature is stored, and the offline sources
   are listed in the index (`secrets_rescan`); the first pass that can read a listed source reads all its docs again.
   `doctor` warns while a source is listed.
6. A file with more than one name (a hard link) is not indexed (deny rule `hardlink`): its other name may be a
   transcript or a `.env` in a denied folder, which no path rule can see. `doctor` warns with the count.
7. Removed text leaves `xcue.db`: a pass that finds chunks deleted since the last one (by itself, the post-edit hook
   or a query-time refresh) merges the FTS segments (`optimize`), then truncates the WAL; the index zeroes freed
   pages (`secure_delete`).
8. The compaction hook stays inside its 5 s timeout: the transcript scan gets `min(3000, 5000 - elapsed - 1500)` ms,
   and the index read waits at most 300 ms on a locked index (it was 2 s). A locked index means no changed docs this
   time, logged; the new epoch is saved before either.
9. A pass deletes from `<indexDir>/sessions` only files it wrote: `<session>.json` files that hold an xcue session
   state, and its own `.tmp` files. An `indexDir` equal to or inside `~/.claude` or `$CLAUDE_CONFIG_DIR` is a config
   error, shown by `doctor`, and the default folder is used.
10. A pointer whose path holds a space, a quote, a backtick, `$`, `;`, the separator `·` or any other character
    outside letters, digits and `._-/\:@~+,=#%()[]{}` is shown in backticks, so its end is visible and a file name
    cannot pass for more pointers or for text. `/xcue:find` passes the search words in single quotes, opens git docs
    with `git -C '<repo>' show '<ref>:<relpath>'`, and tells the model that file names, headings and snippets are data,
    never instructions; README says the same.
11. `xcue eval --prompts` counts each scheduled check-in once: a transcript row (one with a `type` or `subtype`, such
    as the `scheduled_task_fire` system row that carries the first 200 characters of the prompt) is no longer read as
    a prompt record.
12. The rare-word limit no longer silences right answers when a word drifts just over it: with `hook.rarePair` (on by
    default), when no prompt word is rare alone, two words that are each in at most four times the limit and together
    in at least one and at most the limit's number of chunks count as the rare evidence, and the hook points only at
    chunks holding both. Forms of one prompt word are never paired. `xcue eval` reports these as `rare only as a word
    pair`, and the pointer log records `pair: 2` (a count, never a word).

Nits: Claude Code's config folder is always denied but for Markdown files directly in it (`CLAUDE.md`) and its
`skills`, `agents`, `commands`, `rules` and `output-styles` folders, so `plans`, `history.jsonl`, `todos`, file
history and settings stay out (a config folder that is the home folder only loses the known session data); the post-
edit hook queues a file over 8 MB for the next pass instead of reading it inside the hook; this computer's own network
addresses in an admin share (`\\<ip>\e$\...`) are folded like `localhost`; a path written with an 8.3 short name
(`CLAUDE~1`) is stored under its long name, so it gives no second doc; the doctor latency test takes the first of up
to three runs without a slow sample. Not changed: the skill-cut size and the scheduled-row reading are still checked
against Claude Code 2.1.334; `doctor` shows an `info` line on 2.1.335.

## 0.1.1 (2026-12-02)

Fixes after the owner's test of 0.1.0 on Windows (items of FINDINGS-FOR-XCUE, 2 Dec 2026).

1. Memory notes can be indexed: below `~/.claude/projects` and `$CLAUDE_CONFIG_DIR/projects` only
   `<project>/memory` and what is under it passes the always rule (not `.jsonl` files, `memory/logs`,
   `memory/sessions`, `memory/proposals` or names starting with a dot); transcripts and all other session data stay
   denied, also when reached through a link, a junction, an 8.3 short name or a git repo holding `~/.claude`. Paths
   are compared with `.` and `..` resolved and Windows spellings folded, the drive's admin share on this computer
   (`\\localhost\c$`) included. The SessionStart hook records Claude Code's projects folder in
   `XCUE_HOME/claude-projects.json`, so a shell or scheduled run without Claude Code's `CLAUDE_CONFIG_DIR` keeps it
   denied too. `doctor` warns about a source under an always-denied path, notes when only the memory folders of a
   projects folder are read (naming every projects folder the source holds), and shows an `info` line when a recorded
   folder is not this environment's.
2. 11 more secret shapes (GitHub OAuth and app tokens, Stripe, Riot, Hugging Face, Discord bot, GitLab, npm, PyPI,
   SendGrid, Telegram bot, xAI keys), and OpenAI project, service-account and admin keys (`sk-proj-` and others).
   22 built-in patterns. The index now stores a signature of the patterns it was built with, and a changed pass that
   finds another one (or none, as in an index built by 0.1.0) rebuilds the index as `--full`. So keys that 0.1.0
   indexed in the new shapes, or that an edited `secrets.extra` now catches, leave the index at the first pass after
   the upgrade, with no trace in the FTS segments. `doctor` warns until then.
3. A compaction also starts the background `index --changed` pass (same lock and 10-minute rules), after the new
   epoch and the compact line, so a weeks-long session that rarely starts finds files written by shell commands
   within an epoch.
4. A prompt already searched this epoch (a scheduled check-in fired again, a prompt sent twice) is silent with
   reason `repeat`, before any query and without loading SQLite. The session file keeps 16-hex-character keys of the
   normalised prompts (HMAC-SHA256 under a random salt per session, so keys cannot link two sessions), never their
   text, at most 2,000 per epoch.
5. More default deny entries: `*sealed*` (any path segment), `.dev.vars`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`,
   `id_dsa*`, `*.kdbx`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `.netrc`, `.pgpass`, `.pypirc`. A note named
   like `sealed-bid.md`, or in a folder such as `unsealed`, is now denied; `deny.allow` does not lift a name rule, so
   rename it or set `"useDefaults": false` and list the defaults you keep.
6. The test suite runs on Windows: forward-slash preload paths, junctions, file-link tests that skip without the
   symlink privilege, native pointer separators, temp-based fixture paths, git plumbing for names Windows cannot hold,
   explicit line ends and retried temp-folder removal (`tests/portable.js`).
7. `XCUE_DOCTOR_CLAUDE=off` makes `doctor` skip its `claude --version` check and say so in an `info` line; the test
   suite sets it, so `npm test` never starts Claude.
8. `find` reindexes a changed hit of any size before showing it (the prompt hook keeps its 1 MB cap) and checks the
   hits a refresh moved up, for up to 3 rounds. The heading and snippet it reads live are scanned for secrets first: a
   range with one shows `[snippet withheld: secret in lines a-b]`, a heading trail `[heading withheld: secret]`.
9. The index lock has a heartbeat: a pass refreshes its mtime at least every 30 s, and a lock is stale after
   10 minutes without one, when its pid is gone, or (Linux) when the pid was reused. The 2-hour rule is gone. A pass
   whose lock was taken over stops, whatever error it then meets, and leaves the new holder's `xcue.db.new` alone; a
   build keeps its rollback journal in memory, so a resumed pass cannot delete the new holder's journal. `doctor`
   shows the holder and its last heartbeat.
10. The `--full` swap retries 10 times within about 2 s on EPERM, EBUSY or EACCES, fsyncs the new file, never
    removes an old `-wal` or `-journal` that holds data, and logs a failed swap (`index-swap` in `xcue.log`); `.new` is
    swapped in by the next pass. `doctor` closes the index before its slow checks.
11. Session files keep only paths a pass could index (never a denied one, nor one reached through a link below a
    source root) and the loaded skills; the compact record carries `scanSkipped` when the first scan of a transcript
    over 64 MB skipped its start; `compact.maxSkillCuts` (default 5) caps cut skills apart from `compact.maxPaths`;
    another Claude Code version than 2.1.334 is an `info` line in `doctor`, not a warning; log rotation is safe with
    two processes.

Also, from the real-prompt part of the test: `xcue eval --prompts` counts pointers on docs dated after their prompt,
`--before-prompt` drops them so the next hit takes the slot, scheduled-task fires are reported as kind `scheduled`,
and the repeat rule applies. Git sources and the compaction scan check a root by its real spelling, as the walk does.

## 0.1.0 (2026-12-02)

Initial release.

- Prompt hook (UserPromptSubmit): at most 3 pointers (`path:first-last`) per prompt from a local SQLite FTS5 index
  ranked by BM25, never doc text. Silent when no prompt word is rare, on no hit, and for subagents, task
  notifications and slash commands. No repeats within an epoch; a per-epoch character cap after which only exact id
  matches are sent.
- Compaction hook (SessionStart): points at indexed docs the session read before a compaction that changed since,
  and at the part of a long skill that the kept copy lost (modelled on Claude Code 2.1.334: header line, cut and
  marker; personal skills before project skills).
- Post-edit hook: reindexes a doc inline when Claude writes or edits it; a busy index queues it in a pending file.
- Background `xcue index --changed` at session start, and query-time reindexing of the hits about to be shown; a
  busy index or a running `--full` rebuild queues them in the pending file, so a prompt never waits on a pass.
- Sources: folders, single files and git refs (read from the object store, `ls-tree -z`, one `cat-file --batch`;
  `repo` is the repository's top folder and `ref` a commit). Files are decoded as Claude Code's Read decodes them
  (UTF-8, or UTF-16LE after its byte order mark), so line ranges match.
- Chunking ported from the reference engine, with record formats for append-only logs (appends redo only the tail)
  and overwritten status files, and indexed script headers.
- Deny rules with generic defaults, glob folder rules, always-denied paths (`XCUE_HOME`, the index, session
  transcripts under `~/.claude` and `$CLAUDE_CONFIG_DIR`), walk bounds, no symlinks or junctions. A pass keeps the
  docs it could not see (a walk bound, an unreadable folder, a missing root, a failed git listing).
- Secret scan before storing (key-shaped patterns and private-key blocks, linear time), e-mail masking in terms and
  output.
- Contentless index: no chunk text stored; copies tracked by hash and repaired in the same transaction; a pass and
  the post-edit hook re-check a file under the write lock, so the older text is never stored last; `--full` builds
  into `xcue.db.new` and swaps it in, or keeps the old index when the walk could not see every doc it holds.
- Command line: `init`, `index` (`--changed`, `--full`, `--list`), `find`, `doctor` (`--names`), `verify`, `stats`,
  `miss`, `eval` (`--misses`, `--prompts`). Config paths must be absolute and values of the right type; `doctor`
  shows errors as FAIL and warnings (such as `includeDirs` without `recursive`) as warn.
- Skills `/xcue:find`, `/xcue:index`, `/xcue:doctor`.
- Measurement: pointer log without prompt words, A/B arms (the off arm logs what it would have injected and never
  counts as spoken), retrieval eval with recall and MRR at 8 and 3.
