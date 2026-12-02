# Changelog

## 0.1.0 (2026-12-02)

Initial release.

- Prompt hook (UserPromptSubmit): at most 3 pointers (`path:first-last`) per prompt from a local SQLite FTS5 index
  ranked by BM25, never doc text. Silent when no prompt word is rare, on no hit, and for subagents, task
  notifications and slash commands. No repeats within an epoch; a per-epoch character cap after which only exact id
  matches are sent.
- Compaction hook (SessionStart): points at indexed docs the session read before a compaction that changed since,
  and at the part of a long skill that the kept copy lost.
- Post-edit hook: reindexes a doc inline when Claude writes or edits it; a busy index queues it in a pending file.
- Background `xcue index --changed` at session start, and query-time reindexing of changed hits.
- Sources: folders, single files and git refs (read from the object store, `ls-tree -z`, one `cat-file --batch`).
- Chunking ported from the reference engine, with record formats for append-only logs (appends redo only the tail)
  and overwritten status files, and indexed script headers.
- Deny rules with generic defaults, glob folder rules, always-denied paths, walk bounds, no symlinks or junctions.
- Secret scan before storing (key-shaped patterns, linear time), e-mail masking in terms and output.
- Contentless index: no chunk text stored; copies tracked by hash and repaired in the same transaction; `--full`
  builds into `xcue.db.new` and swaps it in.
- Command line: `init`, `index` (`--changed`, `--full`, `--list`), `find`, `doctor` (`--names`), `verify`, `stats`,
  `miss`, `eval` (`--misses`, `--prompts`).
- Skills `/xcue:find`, `/xcue:index`, `/xcue:doctor`.
- Measurement: pointer log without prompt words, A/B arms, retrieval eval with recall and MRR at 8 and 3.
