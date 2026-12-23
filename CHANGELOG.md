# Changelog

## Unreleased

Speed, one fix to `init`, docs, tests and repository. What is indexed, denied and pointed at does not change.

- `xcue init` writes `<XCUE_HOME>/index` as `indexDir` when `XCUE_HOME` is set to another folder than `~/.xcue`. It
  wrote `~/.xcue/index` whatever `XCUE_HOME` was, so two homes shared one index, and deleting `XCUE_HOME` left the
  index behind. Existing configs keep their `indexDir`, and a config without one still uses `~/.xcue/index`.
- Hook runs are 1 to 4 ms shorter (measured on Linux): the Unicode regexes that find unsafe characters in a path are built only
  for a path that is not plain ASCII.
- The prompt hook drops candidates without a rare word before it reads their chunk and doc rows, not after.
- Indexing takes about 9% less CPU: a chunk that is its line range word for word is scanned for secrets once, not twice, and a
  heading once per doc, not once per chunk under it.
- The timing tests of the secret patterns decode each 1 MB input once, not once per pattern.

- The minimum Node.js is 22.16, not 22.13. Node 22.13 to 22.15 ship `node:sqlite` without FTS5, so every index and
  search failed there with `no such module: fts5`; the first run of the suite on 22.13.0 showed it. `doctor`,
  `package.json` and the docs now say 22.16.

- The README is a short front page. The reference it held moved, unchanged in substance, to `docs/CONFIG.md`,
  `docs/HOOKS.md`, `docs/COMMANDS.md`, `docs/PRIVACY.md` and `docs/MEASUREMENT.md`.
- The README follows xend's layout: the xcue wordmark as its header (light and dark variants in `docs/brand/`, with
  the app-icon tile), install, why it works, the first session, what it does, privacy. The design reasoning moved
  word for word to `docs/WHY.md`, the naming advice to `docs/NAMING.md`, the "what the session sees" table to the
  top of `docs/HOOKS.md`, and running from a checkout to `docs/COMMANDS.md`. The README now gives the current
  count of secret patterns, 46.
- `.claude-plugin/marketplace.json` lists the repository as a marketplace, so
  `/plugin install xcue --marketplace blyatiful1/xcue` installs it.
- `CONTRIBUTING.md`, `SECURITY.md`, a bug report template, and a workflow that runs the suite on Linux, macOS and
  Windows.
- `.gitattributes` keeps line endings LF on every checkout.
- The suite passes where the temp folder is reached through a link or a short name (macOS, where `/var` is a link;
  a Windows `TEMP` in 8.3 form): `tests/portable.js` sets the temp folder to its real spelling when it loads. Ten
  tests failed there before, on fixture paths only.
- The linear-time tests hold on shared CI runners. Their millisecond limits (50 ms per pattern on 1 MB, and the
  like) were measured on a developer machine; a GitHub runner took 64 ms and failed. `tests/portable.js` now gives
  one factor, 4 when `CI` is set (or `XCUE_TIME_FACTOR`), that widens those limits; a regex that backtracks is
  slower by orders of magnitude and still fails. On CI the doctor-order test also accepts a hook-latency warning,
  which a Windows runner gave in three tries out of three.
- Tests that compare two `doctor` summaries no longer fail when one run's hook-latency check warns and the other's
  does not. That warning depends on how busy the machine is (a CI runner beside the rest of the suite), not on the
  code, so `steadySummary` in `tests/portable.js` takes it out before comparing. After the 0.1.4 merge it failed
  the macOS run and, through finding 7's re-run of the CLI test files, an Ubuntu run. Finding 7 now names the child
  tests that failed, not only the tail of their output.
- The log-append test pins the journal's modified time. It compared the dates of an append with those of a full
  build, and failed when its run crossed a minute, since an undated head is dated by the file's modified time.

## 0.1.4 (2026-12-03)

Fixes after the owner's test of 0.1.3 (FINDINGS-FOR-XCUE-0.1.3, 3 Dec 2026).

1. Credentials without a known prefix are caught. A new rule, `credential-assignment`, takes a value assigned to a
   credential-like name in any format (env files, YAML, TOML, JSON, INI, code: `=`, `:`, `=>`, `:=`): the name ends in
   secret, password, passwd, passphrase, token, API key, access key, private key, auth key or pass (`DB_PASS`, not
   `bypass`), with at most two short suffixes (`SECRET_KEY_BASE`, `password2`), and the value is at least 12
   characters (8 for a password) and looks random. That covers `BETTER_AUTH_SECRET=`, `DISCORD_CLIENT_SECRET=`,
   `"clientSecret": "..."`, `CLOUDFLARE_API_TOKEN=`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD=`, `RESEND_API_KEY=`, an
   `rclone config show` dump (token JSON, `password`, `password2`), `aws_secret_access_key = `, npm's `_authToken=`
   and a Better Auth `session_token` cookie. A reference (`process.env.X`, `${VAR}`, `<...>`, a function call), a name
   (`generateRandomToken`, `github_token_v2`), a number, a date, a version, a path or a placeholder is not a hit, and
   a name that goes on (`token_type`, `tokenizer`, `passwordHash`) is not one either. New patterns also catch Google
   OAuth access tokens (`ya29.`) and refresh tokens (`1//0`), Resend keys (`re_`, with upper- and lower-case letters
   and digits), `Bearer` tokens that look random, and `Basic` values that decode to `user:password`. On 1 MB of npm's
   bundled Markdown the new rules hit one line (a base64 example password); on 5.3 MB of its JavaScript, none.
2. `index --forget` and doctor's count of a missing source take only the source's own docs: those stored under its
   name, or a name its `sourceByName` map gives, that its walk would take (recursion, `includeDirs`, `include`). A
   non-recursive source above other sources (`records` at `D:\data`) no longer takes theirs, an outer source
   no longer takes a nested source's docs, and a drive that drops out makes doctor count each source by its own.
3. The prompt hook's freshness work has a budget: no file is reindexed after 1.5 s, and the rest go to the pending
   list. A hit whose file changed and was not reindexed (the budget ran out, the index was busy, a `--full` build was
   running) is not shown; before, it was shown as indexed. The hits the last round moves into the shown ones are
   checked by a stat, and queued and dropped when stale, so no shown hit goes out unchecked.
4. Split and encoded keys are caught: a text that may hold one is scanned again decoded, with HTML entities, `%XX` of
   ASCII characters (also twice encoded), `\u`, `\x`, `\/` and quoted-printable escapes decoded, invisible
   characters dropped, fullwidth and mathematical letters made ASCII, and line ends inside a token joined (a key
   wrapped over lines, also indented or quoted). Runs of base64 that decode to printable text are scanned decoded. A
   PEM body above an END line without its BEGIN line, and a bare OpenSSH key body (`openssh-key-body`), are key
   blocks. In a URL, a password with a capital or digits (`Password1`, `Supersecret2024`, `MyPassword123`) is no
   longer a placeholder; lower-case placeholder words (`password`, `mysecretpassword`) still are. A Telegram bot token
   in its API URL (`/bot<id>:<token>/`) is caught (`telegram-bot-url`). 46 built-in patterns; the pattern signature
   changes, so the first pass after the upgrade rebuilds the index.
5. Every Default_Ignorable_Code_Point is unsafe in a name and escaped in a pointer, which adds the seven invisible
   marks no category held: U+034F, U+17B4, U+17B5, U+180B to U+180D and U+180F.
6. A hit whose file became hard-linked, or whose path from its source root now goes through a link or junction (a
   folder swapped for one keeps the file's size and mtime), is stale at any size: the query-time refresh removes its
   doc, so `find` no longer prints a file from outside every source and the hook drops the pointer. `find` also
   withholds the snippet of such a path when the index cannot be refreshed.
7. A Claude Code config folder no hooked session recorded is known by its shape when a walk meets it:
   `history.jsonl` beside a `projects` folder, or a `projects` folder whose project folders hold a transcript
   (`<uuid>.jsonl`) beside its session folder. The config folder rules then hold for it (its plans, todos and session
   data stay out; `CLAUDE.md`, skills and memory folders are indexed), and the pass records its projects folder in
   `claude-projects.json` for the hooks and later passes. A walk that starts inside a projects folder knows a project
   folder the same way and reads only its memory folder.

Nits:
- `hf_` and `xai-` right after `_` or `-` need a digit in the token, so `load_hf_<CamelCase>` and
  `provider-xai-<CamelCase>` names stay findable.
- With `XCUE_HOME` inside Claude Code's config folder, a refused `indexDir` falls back to `~/.xcue/index` (when that is
  outside), and the config error says where the index went.
- `xcue miss` refuses an argument that holds what the secret scan takes for a key, and writes nothing.
- `index --list` prints `[path withheld: its name holds a secret (<pattern>)]` for a path whose name holds a key.
- `--forget` of an outer source no longer takes a nested source's docs (item 2).

Not changed, by decision:
- A name that reads as an instruction, or that looks like another name (homoglyphs), still shows in a pointer, escaped
  and in backticks when it holds more than path characters, as decided for 0.1.3.

Tests: the timing tests time each pattern on the text and on its decoded copies, made beforehand; the decoding has a
timing test of its own. Three tests of 0.1.2 that expected a stale hit to be shown while the index was busy or being
rebuilt now expect it dropped (item 3), and the hard-link nit test of 0.1.3 expects the hit gone from `find`.

## 0.1.3 (2026-12-03)

Fixes after the owner's test of 0.1.2 (FINDINGS-FOR-XCUE-0.1.2, 3 Dec 2026).

1. Invisible characters in names no longer reach the hook. The rule for unsafe names and for escaping in pointers is
   now based on Unicode properties: the general categories Cc, Cf, Zl, Zp, Co, Cs and Cn (controls, format
   characters, line and paragraph separators, private-use, surrogate and unassigned code points), plus the Hangul
   fillers and the variation selectors, astral ranges included. Tag characters (U+E0000 to U+E007F, which spell ASCII
   text invisibly), variation selectors U+E0100 to U+E01EF, U+00AD, U+180E and U+3164 are caught; a name with such a
   character is denied (`unsafeName`) in the file walk, the git walk and every lookup, and a pointer from an older
   index escapes it as `\uXXXX` or `\u{XXXXX}`. ZWJ and ZWNJ are format characters, so names with emoji sequences or
   Persian text are refused too; `doctor` counts them. `find` (text and `--json`), `index --list` and `verify` print
   heading, snippet and path with the same escaping.
2. A key with a distinctive prefix is caught after `-` or `_` too (`deploy-ghp_...`, `ANTHROPIC_KEY_sk-ant-...`):
   `ghp_`, `gh[ousr]_`, `github_pat_`, `sk-ant-`, `sk-proj-` and the other OpenAI shapes with a dash, `glpat-`,
   `xox?-`, `AKIA`, `AIza`, `GOCSPX-`, `hf_`, `npm_`, `pypi-`, `RGAPI-`, `sb_secret_`, `whsec_`, `xai-`, JWTs, the
   minisign base64 form and the new prefixes of item 6 but `tk_`. A short or ambiguous one (plain `sk-`, `SG.`,
   `tk_`, Discord and Telegram bot tokens) keeps the strict start, so `task-...` and `risk_...` names stay findable.
   A letter or digit before a prefix still refuses it.
3. A key block quoted in Markdown (`> ` before each line, bare `>` on its blank lines) is dropped as one block: the
   markers are stripped before any line test. Before, an OpenPGP block ended at its first bare `>` line and the rest
   was indexed.
4. Discord webhook URLs with an API version (`discord.com/api/v10/webhooks/...`) are caught.
5. A refused `indexDir` (inside Claude Code's config folder) falls back to `<XCUE_HOME>/index`, not the shared
   `~/.xcue/index`, so two homes with such a config no longer share one index and delete each other's docs. The
   config error names the folder used.
6. More key formats are caught: `-----BEGIN PGP SECRET KEY BLOCK-----` (old armour, as a block), ssh.com keys
   (`---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----` to its END line), a PEM key encoded in base64 (also inside a base64
   bundle after a certificate, and wrapped over lines), a wrapped base64 minisign key, a minisign key line without its
   comment line, age identities (`AGE-SECRET-KEY-1`, also the post-quantum kind), Supabase personal access tokens
   (`sbp_`), OpenRouter (`sk-or-v1-`), Groq (`gsk_`) and ntfy (`tk_`) tokens, and passwords in URLs
   (`scheme://user:password@host`; placeholders such as `password`, `changeme`, `<password>`, `$VAR`, `xxxx`, an
   upper-case name or the user name again are not hits, so example connection strings stay findable). A key after
   double URL encoding (`%253D`), a quoted-printable `=3D`, `=20`, `=22` or `=27`, or `\"` starts a token. 38
   built-in patterns; the pattern signature changes, so the first pass after the upgrade rebuilds the index.
7. A pass that merges deleted chunks out of the FTS segments refreshes `df` right after, so a removed word (also a
   key a new pattern now drops) leaves the word counts in the same pass, not up to 24 h later. A new index is created
   with `auto_vacuum=INCREMENTAL` and gives the pages a merge frees back to the file system (`optimize` grew the
   owner's copy from 28.7 to 32.8 MB); an index created before 0.1.3 gets this with its next `xcue index --full`.
8. `xcue index --forget <source>` removes every doc of a source, under the index lock, and merges their text out:
   for a folder that is gone for good, whose docs a pass keeps (it cannot tell it from an unmounted drive) and `--full`
   refuses to drop. It takes a configured source (by its stored name and by its root, file or repo and ref, so docs a
   `sourceByName` map renamed go too) or a name only the index still holds. `doctor` warns for each source whose folder
   is missing while the index keeps docs of it, with the count and the command.

Nits:
- `client_secret` at the end of a line no longer takes the first word of the next line as its value (the separators
  are spaces, tabs, quotes, `:` and `=`, no line end).
- The compaction keeper no longer records a hard-linked file, and `find` withholds the snippet of a file that became
  hard-linked since it was indexed, as a pass would not read either.
- Session cleanup deletes a `.tmp` file only when its content is xcue's own (empty, or the start of a session state of
  the session its name names); a file of another program with a name of the same shape stays.
- `doctor`'s line for a source at or above Claude Code's config folder says that the `*.md` files directly in it and
  its skills, agents, commands, rules and output-styles folders are indexed too, not only the memory folders.
- The unsafe-name test runs on Windows for the names NTFS can hold (bidi, zero-width, tag, variation-selector, filler);
  only the line-break names are skipped there.
- The doctor skill runs doctor with `XCUE_DOCTOR_CLAUDE=off`, so it starts no second Claude Code inside the session.
- The skill-cut model and the scheduled-task rows were read again in the code of Claude Code 2.1.335 and still hold
  (the cut at 5000 tokens of `length / 4`, the kept 19,900 characters plus the 100-character marker, personal skills
  before project skills; the fire's meta row with `wakeupSource`, `scheduledTaskId` and `turnOrigin: "scheduled"`, and
  hook input like a typed prompt's). `doctor` now compares against 2.1.335. Two things the model does not cover, noted
  for later: Claude Code keeps at most 25,000 tokens of skills in all, most recent first, and drops (does not cut) a
  skill over that budget; and the kept copy is the rendered skill, `$ARGUMENTS` expanded, so its length can differ from
  SKILL.md's.

Changed default:
- `hook.rarePair` is off. In the owner's eval of 0.1.2 the word-pair rule made the hook speak on 15 questions that
  were silent before: 7 right, 8 wrong (pooled 49 right, 17 silent, 25 wrong, against 42, 32 and 17 without it). A
  wrong pointer costs a read and attention; silence costs nothing. Set it to `true` to keep the 0.1.2 behaviour.

Not changed, by decision:
- A file name that reads as an instruction sentence still adds its words to its chunks' title, which is searched.
  Name words are what makes a well-named doc findable (the `KIND-TOPIC` convention relies on them), and they never
  reach the session as text: a name is shown only inside a pointer, escaped and in backticks when it holds more than
  path characters.
- A chunk the post-edit hook removes, or a query-time refresh drops, is merged out of the FTS segments by the next
  pass, not at once: a merge rewrites the segments and is too slow for a hook. The README says so.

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
