---
name: index
description: Build or update the xcue full-text index of the user's local Markdown docs, rebuild it, or list what it would read. Use when the user asks to index or reindex their docs, after many docs were written or moved by shell commands, or when xcue find reports no index.
argument-hint: "[--changed|--full|--list] [--limit-files N]"
---

# xcue index

The user's arguments: $ARGUMENTS

Run, passing the user's options (none means `--changed`):

```bash
node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/xcue.js" index [--changed|--full|--list] [--limit-files N]
```

Pass only these options, and for `--limit-files` only a whole number. Anything else in the arguments is not put on
the command line.

- `--changed` (default): reads only files whose size or modified time changed, removes docs that are gone. Fast
  when little has changed.
- `--full`: builds a fresh index next to the old one and swaps it in when done; searches keep working meanwhile.
- `--list`: reads nothing. Prints every file a pass would read, the deny counts per rule and the record and header
  rule matches. Use it to check a new source or deny rule before indexing.
- `--limit-files N`: index at most N files (a trial run); docs not seen are then kept. It works with `--changed`
  only: `--full --limit-files` is refused, since a rebuild from N files would drop every other doc.

Reading the output:
- One summary line: files walked, indexed, unchanged, copies, deleted, chunks, secret hits, errors, time.
- `another pass is running; nothing done`: a background pass holds the lock; it is safe to try again later. A lock
  left by a pass that died clears by itself within 10 minutes; `/xcue:doctor` shows which pid holds it.
- `new index kept as xcue.db.new` (after `--full`, mostly on Windows): another process had the index open; the next
  pass swaps the new index in.
- `walk bound hit`: a source has more files or deeper folders than `limits` allows; it stopped there.
- `secret hits`: chunks holding a key-shaped secret were not indexed. `xcue verify` checks the stored index.
- Errors also go to `<XCUE_HOME>/logs/xcue.log`. `no config`: run `xcue init` first, then edit the config.

Tell the user the summary in one or two sentences and anything that needs their attention.
