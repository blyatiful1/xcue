# xcue

xcue is a Claude Code plugin that hands a session pointers into your local Markdown docs. On each prompt it searches
a local full-text index with the prompt's words and adds at most three pointers (`path:first-last`) to the
context. It never adds text from the docs: Claude judges from the doc name whether a pointer matters and, if so,
reads those lines itself.

```
xcue pointers (unverified until read): notes/SPEC-SEARCH-ENGINE-2026-12-02.md:120-138 · /home/me/repos/app@v0.9:docs/RELEASE.md:12-30
```

## Why

The worst losses in a long session are not facts that were never written down. They are facts already on disk that
were not in front of the session when it needed them: a tool, a newer rule, a merged change. Compaction makes this
worse, because what the session had read is cut to a summary.

**What it costs.** Every injected token is written to the prompt cache once and read again on every later API call
until the next compaction, about 100 times on average. So xcue:

- keeps lines short (a location, about 15 tokens of prefix, at most 500 characters);
- stays silent when unsure, which is the normal case;
- never repeats a pointer within a compaction cycle (an "epoch");
- caps what it injects per epoch (3000 characters, then only exact id matches);
- injects no fixed text at session start or after a compaction.

A block of fixed text re-injected after every compaction costs more than it saves. xcue only speaks when a prompt
holds a rare word that the index knows (or, with `hook.rarePair` on, two words that are rare together).

**What it is not:** no embeddings, model, server or network. No summaries. It never writes to your docs, never
deletes or expires anything, and never injects doc text. Search is SQLite FTS5 ranked by BM25, the setup that found
37 of 40 answers in a blind test, ahead of the embedding models it was compared with.

## Requirements

- Node.js 22.13 or later (`node:sqlite` without a flag). Nothing is downloaded at install and no key is needed.
- Claude Code with plugin support.
- git, only for `git` sources.

## Install

From a local checkout, for one session:

```
claude --plugin-dir /path/to/xcue
```

Or from a marketplace that lists xcue, in one step inside Claude Code (2.1.275 or later):

```
/plugin install xcue --marketplace <owner>/<repo>
```

or from the shell:

```
claude plugin marketplace add <marketplace source>
claude plugin install xcue@<marketplace>
```

The command line works without Claude Code too. An alias saves typing:

```
alias xcue='node --no-warnings /path/to/xcue/scripts/xcue.js'                    # bash, zsh
function xcue { node --no-warnings C:\path\to\xcue\scripts\xcue.js @args }       # PowerShell
```

Inside Claude Code the skills `/xcue:find`, `/xcue:index` and `/xcue:doctor` run the same commands.

## Quick start

```
xcue init           # writes ~/.xcue/config.json (XCUE_HOME overrides ~/.xcue)
                    # edit it: scopes (where the hook runs) and sources (what is indexed)
xcue index --list   # what would be read, and what the deny rules keep out; reads nothing
xcue index          # build the index
xcue doctor         # check runtime, config, index and hook latency
xcue find release 0.9.0
```

With no scopes the hook is active nowhere. With no index it is silent.

## Config

`<XCUE_HOME>/config.json`. `XCUE_HOME` defaults to `~/.xcue` (`%USERPROFILE%\.xcue` on Windows). `~` is expanded
in every path. Keys left out take their defaults. Every path must be absolute after `~` expansion; a relative path,
a value of the wrong type or a number out of range is a config error that `xcue doctor` shows as `FAIL`, and the key
takes its default (a source or list entry with a bad path is dropped).

```json
{
  "indexDir": "~/.xcue/index",
  "scopes": ["~/work/project-a"],
  "sources": [
    { "name": "notes", "kind": "dir", "root": "~/notes", "recursive": true },
    { "name": "claude-md", "kind": "file", "path": "~/.claude/CLAUDE.md" },
    { "name": "tools", "kind": "dir", "root": "~/work/tools", "headers": ["*.ps1", "*.py", "*.sh", "*.js"] },
    { "name": "app", "kind": "git", "repo": "~/repos/app", "ref": "main" }
  ]
}
```

| Key | Default | Meaning |
|---|---|---|
| `indexDir` | `~/.xcue/index` | folder of `xcue.db`, the lock, the pending file and the per-session state. Not Claude Code's config folder (`~/.claude`, or `$CLAUDE_CONFIG_DIR`) or a folder in it: that is a config error, and `<XCUE_HOME>/index` is used (`~/.xcue/index` when `XCUE_HOME` is inside that folder too; the error names the folder used) |
| `scopes` | `[]` | the hook runs only when the session's cwd is under one of these folders |
| `sources` | `[]` | what is indexed (below) |
| `include` | `["*.md"]` | file globs for dir and git sources without their own `include` |
| `chunk.chars` | `1500` | chunk size in characters |
| `chunk.overlap` | `200` | a block up to this size is carried into the next chunk when a section is cut |
| `chunk.minChars` | `300` | a heading starts a new chunk only when the current one has this much |
| `deny.useDefaults` | `true` | apply the default deny entries below |
| `deny.allow` | `[]` | absolute paths that beat `prefixes` (never a name or folder rule) |
| `deny.nameAny` | `[]` | globs tested on every path segment, folders and the file |
| `deny.dirNames` | `[]` | globs tested on every folder name |
| `deny.fileNames` | `[]` | globs tested on the file name |
| `deny.prefixes` | `[]` | absolute paths, `*` per level; the path or any parent matching denies |
| `secrets.extra` | `[]` | your own secret patterns (regex source); they must run in linear time |
| `mask.email` | `true` | e-mail addresses become `[email]` in the indexed terms and in `find` output |
| `mask.phone` | `false` | numbers like `+44 20 7946 0958` become `[phone]` |
| `records` | `[]` | record formats for append-only logs and overwritten status files (below) |
| `dates.fromBody` | `[]` | globs (below the source root) of files whose chunks take the latest ISO date in their text |
| `limits.maxFilesPerSource` | `200000` | a walk stops a source after this many files |
| `limits.maxDepth` | `32` | and does not go deeper than this; a bound hit is logged (`index-bound` in `xcue.log`) and shown by `doctor` |
| `hook.k` | `3` | pointers per prompt, at most one per doc |
| `hook.maxChars` | `500` | characters per injected line |
| `hook.epochCapChars` | `3000` | after this many characters in an epoch, only exact id matches are sent |
| `hook.budget` | `300000` | postings an OR query may touch; the rarest forms are taken first. Words found in most chunks make a query slower; lower this if `xcue eval --prompts` shows a slow hook |
| `hook.rareDf` | `0.01` | a form is rare when it is in at most max(20, this share of all chunks) chunks |
| `hook.rarePair` | `false` | when no prompt word is rare alone, two words that are each in at most four times that many chunks count as rare together if at least one and at most that many chunks hold both; the hook then points only at chunks holding both. Off by default: in the owner's eval of 0.1.2 it answered 15 questions that were silent before, 7 right and 8 wrong |
| `hook.maxPromptChars` | `4000` | only the start of a long prompt is read |
| `hook.notifications` | `"off"` | `"on"` searches background-task notifications too |
| `hook.skipTags` | `["task-notification"]` | prompts starting with one of these tags are skipped |
| `hook.typo` | `false` | replace a word with no postings by its nearest indexed word (edit distance 1) |
| `hook.ab` | `false` | A/B test: half of the sessions (by a hash of the session id) get no pointers |
| `compact.changedSinceRead` | `true` | after a compaction, point at docs read before it that changed since |
| `compact.maxPaths` | `5` | at most this many changed docs |
| `compact.skillCut` | `true` | also point at the part of a long skill that the compacted copy lost |
| `compact.skillCutChars` | `20000` | where Claude Code cuts a skill's kept text (checked against Claude Code 2.1.335) |
| `compact.maxSkillCuts` | `5` | at most this many cut-skill items, counted apart from the changed docs; a whole number of at least 0 |

**Sources:**

- `dir`: `root`; `recursive` (default `false`); `include`; `includeDirs` (globs for subfolders at the root only;
  needs `recursive: true` and is ignored without it, which `xcue doctor` warns about);
  `headers` (script globs whose leading comment block is indexed, never the body); `sourceByName`
  (`{"glob": "name"}` gives matching files another source name, which record rules can target).
- `file`: `path`.
- `git`: `repo`, `ref` (default `HEAD`), `include`, `headers`. Files are read from the object store at that ref;
  the checkout is never changed. `repo` is the repository's top folder (for a subfolder, use `include` globs such as
  `"docs/**/*.md"`) and `ref` names a commit (a branch, tag or commit id, not `HEAD:docs`); otherwise the pass
  reports an error and `xcue doctor` warns.

Files are read as UTF-8, or as UTF-16LE when they start with its byte order mark, as Claude Code's Read does, so line
numbers match. A pass never deletes docs it could not see: those beyond a walk bound, in a folder it could not read,
under a root that is missing (an unmounted drive), of a file source whose folder is missing, or in a git source whose
listing failed. The prompt hook, `find`, the post-edit hook and the pending drain keep those docs too: a hit under a
missing root is not taken for a deleted file. When a folder is gone for good, `xcue doctor` names the source and how
many docs the index keeps of it; `xcue index --forget <source>` removes them (their text is merged out of `xcue.db`),
and then remove the source from the config. Both count only the source's own docs: those stored under its name (or a
name its `sourceByName` map gives) that its walk would take, so a non-recursive source above other sources, or an
outer source around a nested one, never takes theirs.

**Names and links that are never indexed** (rules `unsafeName` and `hardlink` in the deny counts; `doctor` warns):
a file or folder whose name holds a control character (a newline included, which a git tree name may hold), DEL,
a line or paragraph separator, a format character (bidi controls, zero-width characters, the joiners ZWJ and ZWNJ,
the soft hyphen, U+180E, and the tag characters U+E0000 to U+E007F, which spell ASCII text invisibly), a variation
selector, a Hangul filler, any other default-ignorable code point (U+034F, U+17B4, U+17B5, U+180B to U+180F), or a
private-use or unassigned code point, since it could reach the session as more than a
path or as text no one sees; and a file with more than one name (a hard link), since its other name may be a
transcript or a `.env` in a denied folder, which no path rule can see. Names with emoji sequences or Persian text often
hold a joiner, so they are refused too; rename such a file to index it. Copy a note you want indexed instead of
linking it. `find`, `index --list` and `verify` print such characters escaped (`\u200d`, `\u{e0041}`), in paths and
in the text they show.

**Default deny entries** (`deny.useDefaults: false` drops them): `nameAny` `*secret*`, `*transcript*`, `*sealed*`;
`dirNames` `secrets`, `keys`, `.git`, `node_modules`, `tmp`, `build`, `archive*`, `backup*`; `fileNames` `.env*`,
`*.pem`, `*.key`, `*token*`, `*credential*`, `rclone.conf`, `*.vtt`, `*.srt`, `.dev.vars`, `id_rsa*`, `id_ed25519*`,
`id_ecdsa*`, `id_dsa*`, `*.kdbx`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `.netrc`, `.pgpass`, `.pypirc`.
A `nameAny` glob tests every path segment, so `sealed-bid.md` and anything in a folder named `unsealed` are denied.
`deny.allow` beats prefixes only, never a name rule: to index such a note, rename it, or set
`"deny": {"useDefaults": false}` and list again in `nameAny`, `dirNames` and `fileNames` the defaults you keep.

**Always denied**, whatever the config says: `XCUE_HOME`, the index folder, every question set named in
`xcue eval`, Claude Code's config folders (`~/.claude` and `$CLAUDE_CONFIG_DIR`) except Markdown files directly in
them (`CLAUDE.md`) and their `skills`, `agents`, `commands`, `rules` and `output-styles` folders, so `history.jsonl`,
`plans`, `todos`, file history, settings and whatever Claude Code adds later stay out; and in them `projects`
(session transcripts and all other session data) except its memory folders. A config folder no session recorded
(another `CLAUDE_CONFIG_DIR`, a copy on another drive) is known by its shape when a walk meets it: `history.jsonl`
beside a `projects` folder, or a `projects` folder whose project folders hold a transcript (`<uuid>.jsonl`) beside its
session folder; the same rules hold for it, and the pass records it for the hooks. A walk that starts inside a
projects folder knows a project folder the same way and reads only its memory folder. A config folder that is the home folder
itself (`CLAUDE_CONFIG_DIR=~`) only loses the known session data (`history.jsonl`, `plans`, `todos`, `file-history`,
settings and the like). Below such a projects folder only `<project>/memory` and what is under it is
indexed, minus `.jsonl` files, `memory/logs`, `memory/sessions`, `memory/proposals` (reserved by Claude Code) and
names starting with a dot; `memory/team` (team memory) is included. `deny.allow` cannot lift the rest. The other deny
rules, the secret scan and e-mail masking apply inside memory as everywhere. Always-denied folders are matched by
their configured spelling and by their real one (links, junctions, 8.3 short names), and paths are compared with `.`
and `..` resolved, `\\?\` prefixes, trailing dots and spaces, and the drive's admin share on this computer
(`\\localhost\c$\Users` is `C:\Users`) folded. Deny answer keys of blind reviews and big data folders up front.
Symlinks and junctions are never followed.

**Claude Code's projects folder in a run without its `CLAUDE_CONFIG_DIR`.** Which projects folder holds the session
data depends on Claude Code's `CLAUDE_CONFIG_DIR`. A shell or a scheduled run may not have the variable, so the
SessionStart hook (which runs in Claude Code's environment) records the folder Claude Code uses in
`XCUE_HOME/claude-projects.json`, and every xcue process keeps the recorded folders denied as well, memory folders
apart. The file holds folder paths only; it is written when a new folder appears. Until a first session has started
with the plugin enabled there is no record, so give a scheduled run the same `CLAUDE_CONFIG_DIR` (see item 4 below).
`xcue doctor` shows an `info` line when a recorded folder is not the one this environment names.

**Memory notes.** Claude Code's auto-memory notes (`MEMORY.md` and the notes it links) live in
`~/.claude/projects/<project>/memory`. To index one project's notes, add a dir source with that folder as its root,
on Windows for example `C:\Users\<you>\.claude\projects\C--Users-<you>-<project>\memory`:

```json
{ "name": "memory", "kind": "dir", "root": "~/.claude/projects/-home-me-app/memory", "recursive": true }
```

To take every project's notes, use the projects folder (or `~/.claude`) as the root with `"recursive": true`; the
walk passes through it and reads only the memory folders, which `xcue doctor` notes. A source at the projects folder
or a project folder without `"recursive": true` reads nothing, and doctor warns. If Claude Code's
`autoMemoryDirectory` setting moves memory elsewhere, configure that folder instead.

**Records:**

```json
"records": [
  { "type": "log", "match": "JOURNAL.md", "atRoot": true,
    "entry": "^(\\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) |## )" },
  { "type": "list", "match": "STATUS*.md", "stamp": "^\\*\\*Updated: (.+)\\*\\*", "stampWithin": 40 }
]
```

A `log` file is indexed one entry per unit, each with its own date, and appends redo only the tail. A `list` file
is indexed one top-level item per unit, all dated by the stamp; the rule applies only when the stamp is in the first
`stampWithin` lines. A rule may also name a `source`.

**Secrets.** Before a chunk is stored, its title, heading and text are scanned for key-shaped secrets: private
keys (PEM of any kind, OpenPGP `PRIVATE KEY BLOCK` and the older `SECRET KEY BLOCK`, ssh.com keys, and a PEM key
encoded in base64), PuTTY key files, minisign and rsign (Tauri updater) secret keys (also their base64 form and a key
line without its comment line), age identities, GitHub (personal, fine-grained, OAuth and app tokens), Anthropic,
OpenAI (project, service-account and admin keys included), OpenRouter, Groq, AWS, Slack tokens and webhook URLs,
Discord bot tokens and webhook URLs (also with an API version), Google API keys and OAuth client secrets,
`client_secret` values (also URL-encoded), JWTs, Stripe keys and webhook secrets (`whsec_`), Supabase secret keys
(`sb_secret_`) and personal access tokens (`sbp_`), Riot, Hugging Face, GitLab, npm, PyPI, SendGrid, Telegram bot,
xAI and ntfy (`tk_`) tokens, Google OAuth access (`ya29.`) and refresh (`1//0`) tokens, Resend keys (`re_`), Telegram
bot tokens in their API URL (`/bot<id>:<token>/`), the body of an OpenSSH private key without its BEGIN line,
`Authorization: Bearer` tokens that look random and `Basic` user:password values, passwords in URLs
(`scheme://user:password@host`; placeholders such as `password`, `changeme`, `<password>`, `$VAR`, `${VAR}`,
`{{...}}`, `xxxx`, `****`, an upper-case name or the user name again are not hits, so
`postgres://user:password@localhost/db` stays findable; a word with a capital or digits, such as `Password1` or
`Supersecret2024`, is a password), and any value assigned to a credential-like name, whatever its format
(`BETTER_AUTH_SECRET=...`, `"clientSecret": "..."`, `CLOUDFLARE_API_TOKEN=...`, `password2 = ...` in an rclone dump,
`aws_secret_access_key = ...`, `_authToken=...`, `session_token=...`): a name ending in secret, password, passwd,
passphrase, token, API key, access key, private key, auth key or pass, then `=`, `:`, `=>` or `:=`, then a value of at
least 12 characters (8 for a password) that looks random; a reference (`process.env.X`, `${VAR}`, `<...>`), a name
(`generateRandomToken`, `github_token_v2`), a number, a date, a version, a path or a placeholder is not one (46
patterns). A key is also found when it is written so that no pattern sees it as it stands: with an HTML entity, `%`,
`\u`, `\x` or quoted-printable encoding in it, with an invisible character or fullwidth letters in it, wrapped over two
lines, or in base64; such text is scanned again decoded. A prefix must start a token: it
may follow a space or punctuation, a URL-encoded character, also encoded twice (`key%3Dsk-...`, `key%253Dsk-...`), a
quoted-printable `=3D`, a JSON or C escape (`\nsk-...`, `\u003dsk-...`, `\"`) or Markdown underscores
(`__sk-...__`), but not a letter or digit. A distinctive prefix (`ghp_`, `sk-ant-`, `glpat-`, `AKIA` and the like)
may also follow `-` or `_`, so `deploy-ghp_...` and `MY_KEY_sk-ant-...` are caught; a short one (plain `sk-`, `SG.`,
`tk_`, Discord and Telegram bot tokens) may not, so `task-...` and `risk_...` names stay findable. A hit drops the
chunk and records the doc, line and pattern name, never the value. A chunk inside a key block is dropped too, even
when none of its lines looks like a key: a PEM or OpenPGP block or an ssh.com key from BEGIN to END, a PEM body above
an END line without its BEGIN line, a PuTTY key from its first line to `Private-MAC`, a minisign key's comment line and
the key line after it, and a wrapped base64 key (also a bare OpenSSH body) from its first line through the pure base64
lines after it. A block quoted in Markdown (`> ` before every line) is one
block.
Prose that only names a key format stays findable. `secrets.extra` adds your own patterns.

**When the patterns change** (an upgrade that adds key shapes, such as 0.1.0 to 0.1.1, or an edit of
`secrets.extra`), the next index pass rebuilds the index, because unchanged docs are not read again and would keep
chunks the new patterns drop. The index stores a signature of the patterns it was built with; a changed pass that
finds another one, or none (an index built by 0.1.0), runs as `--full`, and searches use the old index until the new
one is swapped in. If a source is offline, a rebuild would drop its docs, so instead every doc that can be read is read
and scanned again in place, and the offline sources are listed in the index and read again in full by the first pass
that can read them. `doctor` warns until the rebuild is done and while a source is listed; to do it at once, run
`xcue index`. Docs that the new default deny entries cover are removed by the next pass.

**Deleted text.** The full-text index only marks a deleted chunk as deleted; its terms stay as bytes in the index
segments until they are merged. A pass that finds chunks deleted since the last one (by itself, the post-edit hook or
a query-time refresh) merges the segments, then refreshes the word counts (`df`), so a removed word leaves them in the
same pass, and the index zeroes freed pages (`secure_delete`) and truncates its WAL after. A value edited out of a
doc, or a deleted doc, leaves no trace in `xcue.db` after the next pass; until then (an edit the post-edit hook
reindexed, a query-time refresh) the merge waits for that pass. An index created by 0.1.3 or later also gives the
freed pages back, so merging does not grow the file; an older one reuses them, and `xcue index --full` rebuilds it
with that setting.

## Scopes and privacy

The hook gives pointers to whatever session runs in a scoped folder, so choose scopes and sources accordingly. Which
docs are indexed (`sources`) is independent of where the hook runs (`scopes`). Who may use the index is your
decision. The index, the logs and the config stay on your machine.

## What the session sees

**Per prompt** (UserPromptSubmit): one line or nothing, as `additionalContext`:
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

Which prompts are searched:

| Prompt | Rule |
|---|---|
| from a subagent (input has `agent_id`) | skipped |
| contains `<task-notification>` or starts with a tag in `hook.skipTags` | skipped unless `hook.notifications` is `"on"` |
| starts with `/` (a slash command) | skipped |
| everything else (typed prompts, scheduled wake-ups) | searched, once per epoch (see above) |

There is no switch for scheduled prompts: Claude Code 2.1.335 runs UserPromptSubmit for a scheduled task's fire with
the stored prompt as is, and the hook input has no field that tells it from a typed prompt (only the transcript row
does). So the first fire of a check-in in each epoch is searched and the repeats are silent.

**After a compaction** (SessionStart, source `compact`, main session only): one line naming indexed docs that this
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

**Explicit search** (`xcue find`, `/xcue:find`): ranked hits with heading and a 600-character snippet, both read
live from the file, then scanned for secrets (the patterns plus private-key blocks over the range) and e-mail masked
before they are printed, in text and `--json` output. A range with a secret shows
`[snippet withheld: secret in lines a-b]` and a heading trail with one `[heading withheld: secret]`; the hit stays
listed by path and lines. The last line is always: "Hits are pointers, not facts: open the file at the lines shown
before anything rests on them."

The hooks never block a prompt: on any error they exit 0, print nothing and append a line to
`<XCUE_HOME>/logs/xcue.log`. A hook with nothing to do exits before loading SQLite.

## Naming docs

A pointer carries only the location, so the folder and file name are what Claude decides on. Recommended, not
enforced:

`KIND-TOPIC[-PART][-QUALIFIER][-YYYY-MM-DD].md`, upper case, with hyphens.

- KIND: SPEC, DESIGN, PLAN, CHECK (a review of another doc), FACTS, RULINGS (decisions), BUILD (a build log),
  RESULT, HOWTO, NOTES, LOG.
- TOPIC: 1 to 4 words naming the subject. PART: the number in a series. QUALIFIER: a version or a scope. The date
  when the doc is a dated snapshot. A review names what it reviews.
- Examples: `SPEC-SEARCH-ENGINE-2026-12-02.md`, `CHECK-SPEC-SEARCH-ENGINE-2026-12-02.md`, `RULINGS-0.9.0.md`,
  `FACTS-RUNTIME.md`, `PLAN-RELEASE-1.4.md`.
- A generic name in a telling folder is fine (`skills/deploy/SKILL.md`, `api/README.md`).
- A doc replaced by a newer one says so in its front matter (`superseded_by: <path>` or `status: superseded`) and
  is ranked after current docs. It is never deleted.

`xcue doctor --names` lists weak names: a generic file name (notes, todo, log, draft, untitled, misc, temp,
scratch, new, index, readme) in a generic folder, or a name that is only a date. It never renames anything.

## Commands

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
| `init` | writes the config template to `XCUE_HOME`; `--force` overwrites an existing config |
| `index` | updates the index (`--changed`, the default), rebuilds it into `xcue.db.new` and swaps it in (`--full`; the old index is kept when the walk could not see every doc it holds; when the swap fails, `.new` is kept and swapped in by the next pass), or prints what a pass would read with the deny counts per rule and reads nothing (`--list`; a path whose name holds a key is shown as `[path withheld: ...]`); `--limit-files N` indexes at most N files as a trial run and keeps the docs not seen (with `--changed` only); `--forget <source>` removes every doc of a source whose folder is gone for good (a pass keeps them, and `--full` refuses to drop them), also of a source no longer in the config |
| `find` | ranked hits (default 8) with heading and snippet; `--exact` needs every word as a whole token; `--path` matches part of the path, case-insensitively, with `/` or `\` |
| `doctor` | Node and SQLite versions, FTS5 and tokenizer check, config errors and warnings, scopes, missing sources, sources that are links, git sources whose `repo` is not the top folder or whose `ref` names no commit, sources under an always-denied path (warn, naming it), a note on sources at or above Claude Code's projects folders that only their memory folders are indexed (naming each projects folder the source holds), an `info` line when a projects folder the hooks recorded is not the one this environment's `CLAUDE_CONFIG_DIR` names, a warning for a non-recursive source at the projects folder or a project folder (it reads nothing), index size and age, doc and chunk counts, sources whose folder is missing while the index keeps their docs (with the count and the `index --forget` command), deny counts, walk bounds hit, the files each record and header rule matched, FTS error count, the index lock (free, or held by which pid since when and its last heartbeat, or stale), `secrets.extra` patterns that are invalid, match the empty string or are slow, an index built with other secret patterns than the current ones (the next pass rebuilds it), hook latency of a sample query, the skill-cut size against the installed Claude Code; `--names` lists weak doc names |
| `verify` | checks every stored doc against the current deny rules and re-reads every indexed line range to scan it for secrets, and flags a range that overlaps a private-key block; prints doc, lines and pattern, never the value; a doc it cannot read fails the check, one deleted since the last pass is only listed |
| `stats` | from the pointer log and the transcripts: calls and how often the hook spoke per prompt kind, silence reasons, characters per epoch, pointers opened, latency, A/B arms |
| `miss` | appends `YYYY-MM-DD \| question \| path:lines \| how found` to `<XCUE_HOME>/MISSES.md`; refuses (and writes nothing) when an argument holds what the secret scan takes for a key |
| `eval` | retrieval eval of a question set; `--misses` reruns `MISSES.md`; `--prompts` dry-runs the hook over real prompts; `--before-prompt` (with `--prompts`) skips docs dated after each prompt |

Exit codes: 0 success, 1 findings (`verify`, also when it could not read a doc; a `FAIL` in `doctor`) or errors,
2 usage errors.

`doctor` marks each line `ok`, `warn`, `FAIL`, `--` (a fact) or `info` (worth knowing, neither a problem nor a
warning). The skill-cut line is `info` when the installed Claude Code is not 2.1.335, the version the skill-cut model
was checked against: re-check `compact.skillCutChars` then. `XCUE_DOCTOR_CLAUDE=off` (any case) makes doctor run no
`claude --version`: the skill-cut line then shows the configured value only (`--`), followed by
`info  Claude Code version check skipped (XCUE_DOCTOR_CLAUDE=off)`. The test suite sets it for every doctor it runs,
so `npm test` never starts the Claude binary.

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
   "Always denied"). For a long session that seldom compacts, run it hourly instead (`17 * * * *` in cron,
   `/SC HOURLY` with `schtasks`).

Files written by shell commands (here-documents, `sed -i`) are not seen by the post-edit hook; items 2 to 4 cover
them. `xcue index --full` rebuilds without a gap: searches use the old index until the new one is swapped in. When
the walk cannot see docs the index holds (a missing root, a failed git listing, an unreadable file), `--full` keeps
the old index, says so and exits 1. On Windows the swap's rename fails while another process has `xcue.db` open; it
is retried up to 10 times within about 2 s, and if it still fails the new index is kept as `xcue.db.new`, one
`index-swap` line goes to `xcue.log`, and the next pass swaps it in.

## Measurement

Decide first what number would change a decision.

**Pointer log.** `<XCUE_HOME>/logs/pointers.jsonl` gets one JSON line per in-scope hook call, silent or not: the time
(UTC), session id, epoch, prompt kind, silence reason, the number of query forms and rare forms (and `pair: 2` when a
word pair was the rare evidence), each pointer (path, lines, rank), characters injected, latency and the A/B arm. A record of the A/B off arm has 0 characters injected and
the length of the line it would have given as `wouldChars`. A prompt record may carry the silence reason `repeat`;
a compact record carries `scanSkipped` when the first transcript scan skipped bytes. It never holds prompt words.
Errors go to `<XCUE_HOME>/logs/xcue.log`; FTS errors are logged as `fts-error`, a failed `--full` swap as
`index-swap`. Both files rotate to `.1` past 10 MB; when two processes find a file past the limit at once, only one
rotates it.

**`xcue stats [--days N]`** reads the pointer log and the session transcripts under `$CLAUDE_CONFIG_DIR/projects`
when that is set, else `~/.claude/projects`. A pointer counts as opened when the transcript shows a Read or Grep on
that doc, or a Bash command naming it, after the call that gave it and before the next compaction.

**`xcue eval <file>`** runs a question set:

```json
{"questions": [{"q": "how is a release tagged?", "answers": ["notes/HOWTO-RELEASE.md", "notes/RULINGS-0.9.0.md:12-30"]}],
 "exact": ["<question ids or texts to run in exact mode>"]}
```

A hit counts when its path ends with the answer path and, when lines are given, the ranges overlap. It reports
recall and MRR at k=8 and k=3, and the hook policy as right, silent or wrong; questions where no word was rare alone
and a word pair was are counted apart (`rare only as a word pair`) and marked `(pair)`. The file is denied from then on and
dropped from the index, because a question set holds its questions word for word next to their answers. Add a
second set written from real prompts, not from the files.

**Misses.** When a question was answered by other means after two rewordings failed, record it:

```
xcue miss "how is a release tagged?" notes/HOWTO-RELEASE.md:12-30 "grep for tag"
```

`xcue eval --misses` reruns them. Set the number of misses that triggers a rethink before the first run.

**Real prompts.** `xcue eval --prompts <file or folder>` dry-runs the hook over prompts extracted from transcripts
(`.jsonl`): how often it would speak by prompt kind, characters per epoch, and search and hook-process latency. As
the hook does, it stays silent for a prompt whose folder is outside every scope (`out-of-scope`); a prompt with no
known folder counts as in scope. It applies the repeat rule per epoch: a `repeat` is neither searched nor timed. It
reads scheduled-task fires from the transcripts and reports them under the kind `scheduled`, once per fire (the
transcript's `scheduled_task_fire` system row is not a prompt); they are searched as the hook searches them (the hook
logs them as kind `prompt`, since its input cannot tell them apart). It also counts the searched prompts that were
rare only as a word pair and how many of them spoke. Keep such extracts local.

The dry run uses today's index, so it can point at docs that did not exist, or were not dated so, when a prompt was
sent. The line `docs dated after their prompt: N of G pointers, on M prompts` counts pointers on docs whose date
(the chunk date, else the file's modified time, both local; a date-only date counts as 00:00) is later than the
prompt's timestamp; prompts without a time are counted as not checked. `--before-prompt` drops those hits so the next
hit takes the slot, which approximates the index as it was; without it, every number is as before.

**A/B.** With `hook.ab: true`, half of the sessions, chosen by a hash of the session id, get no pointers; the arm is
logged with every record, and `xcue stats` reports the arms side by side. The off arm never counts as spoken (silence
reason `ab-off`) or in the totals; its line says how often it would have spoken and how many characters it would
have injected.

## Troubleshooting

- **`another pass is running; nothing done`:** a pass holds `<indexDir>/index.lock`. A lock left by a pass that died
  clears by itself within 10 minutes (no heartbeat); `xcue doctor` shows which pid holds the lock, since when, and its
  last heartbeat.
- **`new index kept as xcue.db.new`** after `xcue index --full` on Windows: another process (a session's hook, an
  editor, a scanner) had `xcue.db` open. The next pass swaps it in, and `xcue.log` has an `index-swap` line saying why.
- **A memory note is not found:** add its folder as a source (see Memory notes above); `xcue index --list` shows what
  a pass would read and `xcue doctor` says when a source reads only memory folders or nothing.

## Turning it off

`XCUE=off` in the environment turns every hook off. With no `scopes`, no session gets pointers. Uninstalling the
plugin leaves `XCUE_HOME` in place; delete it to remove the index, logs and config.

## License

MIT, see [LICENSE](LICENSE).
