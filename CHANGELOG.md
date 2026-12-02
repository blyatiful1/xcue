# Changelog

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
