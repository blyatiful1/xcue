# Hooks: what the session sees

xcue has three hooks: one on each prompt, one at session start and after a compaction, and one after Claude edits a
file. This page says exactly what each adds to a session and how the index stays fresh.

## At a glance

| When | What |
|---|---|
| A prompt with a rare word the index knows | one line: `xcue pointers (unverified until read): <pointer> · <pointer>` |
| Any other prompt, a slash command, a subagent's prompt | nothing |
| After a compaction, if docs you read have changed | one line: `xcue changed since you read them: <path> · <path>` |
| Session start | nothing |

A pointer is a path and a 1-based line range, nothing else: at most 3 per prompt, one per doc, never repeated within
an epoch. The hooks never block a prompt: on any error they exit 0, print nothing and write a line to the log. The
exact rules are in [docs/HOOKS.md](HOOKS.md).

## Per prompt

UserPromptSubmit hook: one line or nothing, as `additionalContext`:
`xcue pointers (unverified until read): <pointer> · <pointer>`.

- At most `hook.k` (3) pointers, one per doc, at most `hook.maxChars` (500) characters.
- A pointer is a path and a 1-based line range, nothing else. Paths are relative to the session's cwd when the doc
  is under it, else absolute. A git doc reads `<repo>@<ref>:<relpath>:<first>-<last>` and is opened with
  `git -C '<repo>' show '<ref>:<relpath>'`, both arguments in single quotes: a file name may hold `$(...)` or
  backticks, which a shell runs inside double quotes.
- A path holding anything but letters, digits and `. _ - / \ : @ ~ + , = # % ( ) [ ] { }` (a space, a quote, `$`,
  `;`, the separator `·`) is shown in backticks, `` `notes/My notes.md`:3-9 ``, so its end is visible and a file name
  cannot pass for more pointers or for text. A control, format, bidi, tag or other invisible character, which only an
  index built before 0.1.3 can hold, is shown as `\uXXXX` (`\u{XXXXX}` above U+FFFF).
- No pointer is repeated within an epoch. After `hook.epochCapChars` characters only exact id matches (a version,
  an id, a path) are sent.
- No prompt is searched twice within an epoch: a prompt already searched (the same text after trimming and
  collapsing white space) is silent (`repeat`) before any query and never loads SQLite. A scheduled check-in fired
  again would otherwise get the next hits for the same words, and an exact id in it would pass the epoch cap every
  time. The session file keeps a 16-hex-character key per prompt, never the text, at most 2,000 per epoch (oldest
  dropped first): an HMAC-SHA256 of the prompt under a random salt the session file keeps, so the same prompt has
  other keys in other sessions and no precomputed table of short prompts matches them. A compaction or `/clear`
  starts a new epoch and clears the list; the salt stays for the session.
- Silence is normal: no searchable words, no rare word and no rare pair of words, no hit, only hits already given, a
  repeated prompt, or an FTS error (logged).
- Numbers are plain integers, never locale-formatted.

### Which prompts are searched

| Prompt | Rule |
|---|---|
| from a subagent (input has `agent_id`) | skipped |
| contains `<task-notification>` or starts with a tag in `hook.skipTags` | skipped unless `hook.notifications` is `"on"` |
| starts with `/` (a slash command) | skipped |
| everything else (typed prompts, scheduled wake-ups) | searched, once per epoch (see above) |

There is no switch for scheduled prompts: Claude Code 2.1.335 runs UserPromptSubmit for a scheduled task's fire with
the stored prompt as is, and the hook input has no field that tells it from a typed prompt (only the transcript row
does). So the first fire of a check-in in each epoch is searched and the repeats are silent.

## After a compaction

SessionStart hook, source `compact`, main session only: one line naming indexed docs that this
session read (Read, or loaded as a skill) before the compaction and that changed since, at most `compact.maxPaths`
docs and `compact.maxSkillCuts` cut skills:
`xcue changed since you read them: skills/release/SKILL.md · notes/RULINGS-0.9.0.md`. For a skill longer than
`compact.skillCutChars`, it also points at the lines after the cut, which the kept copy lost (Claude Code cuts the
copy it keeps of a skill at about that many characters, its header line included). A skill name is looked up in your
personal skills first, then in the project's, as Claude Code does. Nothing is printed when nothing changed.

To find those reads, the hook scans the session's transcript incrementally. The session file keeps only paths a pass
could index (under a dir source as the walk takes it, or a file source, and allowed by the deny rules, never a denied
path, and as the walk never through a link or junction below the source root) plus the `SKILL.md` files of loaded
skills; older entries that fail this are dropped at the next compaction. The
first scan of a transcript reads at most its last 64 MB, so the hook stays within its 5 s timeout; reads before that
are no candidates, and the compact record in `pointers.jsonl` then carries `scanSkipped`, the number of bytes never
read. The scan takes at most 3 of the hook's 5 seconds, less when the hook started late, and the index read waits at
most 300 ms on a locked index; when the index stays locked the changed docs are left for the next compaction, and
the new epoch is saved either way.

## Explicit search

`xcue find` and `/xcue:find` give ranked hits with heading and a 600-character snippet, both read
live from the file, then scanned for secrets (the patterns plus private-key blocks over the range) and e-mail masked
before they are printed, in text and `--json` output. A range with a secret shows
`[snippet withheld: secret in lines a-b]` and a heading trail with one `[heading withheld: secret]`; the hit stays
listed by path and lines. The last line is always: "Hits are pointers, not facts: open the file at the lines shown
before anything rests on them."

## Errors

The hooks never block a prompt: on any error they exit 0, print nothing and append a line to
`<XCUE_HOME>/logs/xcue.log`. A hook with nothing to do exits before loading SQLite.

## Keeping the index fresh

1. **On edit:** when Claude writes or edits an indexed file (Write, Edit, MultiEdit), the post-edit hook reindexes
   it inline. If the index is busy, or the file is over 8 MB, the path goes to `<indexDir>/pending` and the next pass
   takes it.
2. **At session start and after a compaction** (`startup`, `resume`, `clear`, `compact`): a background
   `xcue index --changed --quiet`, unless one is running (`index.lock`) or one ended less than 10 minutes ago. On
   `compact` it starts after the new epoch is saved and the compact line is printed. A session that runs for weeks
   starts few sessions but compacts often, so files written by shell commands or other processes are found within
   one epoch. A running pass refreshes its lock's modified time at least every 30 s (a heartbeat); a lock without a
   heartbeat for 10 minutes, or whose process is gone, is stale and the next pass replaces it.
   A pass also removes session files not written for 7 days from `<indexDir>/sessions`: only files named and shaped
   as xcue writes them, so another program's files there are left alone.
3. **At query time:** the files of the hits about to be shown are checked; a changed file is reindexed and the query
   runs again, a file that is gone is dropped, and so is one that became a hard link or whose path now goes through
   a link or junction (a folder swapped for one keeps the file's size and time). `find` reindexes a changed file of
   any size, the prompt hook only under 1 MB, to stay within its latency budget. After a refresh changes the index,
   the hits now shown are checked as well, for up to 3 rounds. If the index is busy or a `--full` rebuild is running,
   the paths go to `<indexDir>/pending` instead; a prompt never waits on a pass. The prompt hook reindexes for at most
   1.5 s and queues the rest; it does not show a hit whose file changed and was not reindexed (the time was up, the
   index was busy or being rebuilt), and it checks the hits the last round moved into the shown ones before showing
   them. Silence costs less than a pointer to text that moved.
4. **Optional scheduled run**, which the plugin never installs:

   cron (Linux, macOS), with absolute paths because cron's `PATH` is short:

   ```
   17 3 * * * /usr/bin/node --no-warnings /path/to/xcue/scripts/xcue.js index --changed --quiet
   ```

   Windows Task Scheduler:

   ```
   schtasks /Create /TN "xcue index" /SC DAILY /ST 03:17 /TR "\"C:\Program Files\nodejs\node.exe\" --no-warnings \"C:\path\to\xcue\scripts\xcue.js\" index --changed --quiet"
   ```

   Set `XCUE_HOME` in the job's environment if you do not use `~/.xcue`, and `CLAUDE_CONFIG_DIR` if Claude Code runs
   with one, so the job keeps the same projects folder out (the hooks record it too, once a session has started; see
   [Always denied](PRIVACY.md#always-denied)). For a long session that seldom compacts, run it hourly instead (`17 * * * *` in cron,
   `/SC HOURLY` with `schtasks`).

Files written by shell commands (here-documents, `sed -i`) are not seen by the post-edit hook; items 2 to 4 cover
them. `xcue index --full` rebuilds without a gap: searches use the old index until the new one is swapped in. When
the walk cannot see docs the index holds (a missing root, a failed git listing, an unreadable file), `--full` keeps
the old index, says so and exits 1. On Windows the swap's rename fails while another process has `xcue.db` open; it
is retried up to 10 times within about 2 s, and if it still fails the new index is kept as `xcue.db.new`, one
`index-swap` line goes to `xcue.log`, and the next pass swaps it in.
