# Changelog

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
