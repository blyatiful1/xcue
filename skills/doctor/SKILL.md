---
name: doctor
description: Check the xcue setup (Node and SQLite versions, FTS5 tokenizer, config, scopes, sources, index age and size, deny counts, rule matches, logged errors, slow secret patterns, hook latency), or list weak doc names with --names. Use when xcue gives no pointers, find fails, or the user asks whether xcue works.
argument-hint: "[--names]"
---

# xcue doctor

The user's arguments: $ARGUMENTS

Run:

```bash
node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/xcue.js" doctor
```

or, when the user asks about doc names (`--names`):

```bash
node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/xcue.js" doctor --names
```

Reading the output:
- Each line starts with `ok`, `warn`, `FAIL` or `--` (information). The last line counts problems and warnings; the
  exit code is 1 when there is a `FAIL`.
- Common fixes: no config, run `xcue init` and edit it; no scopes, the hook is active nowhere, so add the project
  folders to `scopes`; a missing source, fix its path; a source whose root or path is a symlink or junction, put
  the target path in the config (links are not followed); a record or header rule that matched no file, check its
  `match` or glob; index older than a day, run `/xcue:index`; a FAIL on a `secrets.extra` pattern, rewrite it
  without nested or unbounded repeats; FTS errors, rerun the failing search with `xcue find` and report the error.
- `--names` lists docs whose names do not say what they are: a generic name (notes, todo, draft, ...) in a generic
  folder, or a name that is only a date. It is a report. Never rename files unless the user asks; if they do, the
  convention is `KIND-TOPIC[-PART][-QUALIFIER][-YYYY-MM-DD].md`, for example `SPEC-SEARCH-ENGINE-2026-12-02.md`.

Summarise the problems and warnings for the user with the fix for each.
