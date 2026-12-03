---
name: doctor
description: Check the xcue setup (Node and SQLite versions, FTS5 tokenizer, config, scopes, sources, index age and size, deny counts, rule matches, the index lock, logged errors, slow secret patterns, hook latency), or list weak doc names with --names. Use when xcue gives no pointers, find fails, or the user asks whether xcue works.
argument-hint: "[--names]"
---

# xcue doctor

The user's arguments: $ARGUMENTS

Run:

```bash
XCUE_DOCTOR_CLAUDE=off node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/xcue.js" doctor
```

`XCUE_DOCTOR_CLAUDE=off` keeps doctor from starting a second Claude Code (`claude --version`) inside this session; the
skill-cut line then says the version check was skipped. When the user asks about the Claude Code version, run
`claude --version` yourself and compare it with the version that line names.

or, when the user asks about doc names (`--names`):

```bash
node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/xcue.js" doctor --names
```

Reading the output:
- Each line starts with `ok`, `warn`, `FAIL`, `--` (a fact) or `info` (worth knowing, neither a problem nor a
  warning). The last line counts problems and warnings; the exit code is 1 when there is a `FAIL`.
- Common fixes: no config, run `xcue init` and edit it; no scopes, the hook is active nowhere, so add the project
  folders to `scopes`; a missing source, fix its path; a source whose root or path is a symlink or junction, put
  the target path in the config (links are not followed); a source under an always-denied path reads nothing there
  (Claude Code's projects folder is denied but for its `<project>/memory` folders, so point the source at a memory
  folder, or make a source at the projects folder recursive); a stale index lock is replaced by the next pass (a lock
  without a heartbeat for 10 minutes, or whose process is gone); a skill-cut `info` line about another Claude Code
  version means `compact.skillCutChars` may need a re-check; a record or header rule that matched no file, check its
  `match` or glob; index older than a day, run `/xcue:index`; an index built with other secret patterns (after an
  upgrade or a `secrets.extra` edit), run `/xcue:index`, which rebuilds it; a FAIL on a `secrets.extra` pattern,
  rewrite it without nested or unbounded repeats; FTS errors, rerun the failing search with `xcue find` and report
  the error.
- `--names` lists docs whose names do not say what they are: a generic name (notes, todo, draft, ...) in a generic
  folder, or a name that is only a date. It is a report. Never rename files unless the user asks; if they do, the
  convention is `KIND-TOPIC[-PART][-QUALIFIER][-YYYY-MM-DD].md`, for example `SPEC-SEARCH-ENGINE-2026-12-02.md`.

Summarise the problems and warnings for the user with the fix for each.
