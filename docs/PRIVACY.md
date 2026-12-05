# Privacy and safety

xcue runs on your machine only: no network, no model, no server. This page says who gets pointers, what is never
indexed, how secrets are kept out, and what is left in the index after a deletion.

## Scopes

The hook gives pointers to whatever session runs in a scoped folder, so choose scopes and sources accordingly. Which
docs are indexed (`sources`) is independent of where the hook runs (`scopes`). Who may use the index is your
decision. The index, the logs and the config stay on your machine.

## Names and links that are never indexed

Two kinds of file are never indexed (rules `unsafeName` and `hardlink` in the deny counts; `doctor` warns):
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

## Default deny entries

The defaults (`deny.useDefaults: false` drops them): `nameAny` `*secret*`, `*transcript*`, `*sealed*`;
`dirNames` `secrets`, `keys`, `.git`, `node_modules`, `tmp`, `build`, `archive*`, `backup*`; `fileNames` `.env*`,
`*.pem`, `*.key`, `*token*`, `*credential*`, `rclone.conf`, `*.vtt`, `*.srt`, `.dev.vars`, `id_rsa*`, `id_ed25519*`,
`id_ecdsa*`, `id_dsa*`, `*.kdbx`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `.netrc`, `.pgpass`, `.pypirc`.
A `nameAny` glob tests every path segment, so `sealed-bid.md` and anything in a folder named `unsealed` are denied.
`deny.allow` beats prefixes only, never a name rule: to index such a note, rename it, or set
`"deny": {"useDefaults": false}` and list again in `nameAny`, `dirNames` and `fileNames` the defaults you keep.

## Always denied

Denied whatever the config says: `XCUE_HOME`, the index folder, every question set named in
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

### Claude Code's projects folder in a run without its `CLAUDE_CONFIG_DIR`

Which projects folder holds the session
data depends on Claude Code's `CLAUDE_CONFIG_DIR`. A shell or a scheduled run may not have the variable, so the
SessionStart hook (which runs in Claude Code's environment) records the folder Claude Code uses in
`XCUE_HOME/claude-projects.json`, and every xcue process keeps the recorded folders denied as well, memory folders
apart. The file holds folder paths only; it is written when a new folder appears. Until a first session has started
with the plugin enabled there is no record, so give a scheduled run the same `CLAUDE_CONFIG_DIR` (see the scheduled run in
[HOOKS.md](HOOKS.md#keeping-the-index-fresh)).
`xcue doctor` shows an `info` line when a recorded folder is not the one this environment names.

## Secrets

Before a chunk is stored, its title, heading and text are scanned for key-shaped secrets: private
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

### When the patterns change

When the patterns change (an upgrade that adds key shapes, such as 0.1.0 to 0.1.1, or an edit of
`secrets.extra`), the next index pass rebuilds the index, because unchanged docs are not read again and would keep
chunks the new patterns drop. The index stores a signature of the patterns it was built with; a changed pass that
finds another one, or none (an index built by 0.1.0), runs as `--full`, and searches use the old index until the new
one is swapped in. If a source is offline, a rebuild would drop its docs, so instead every doc that can be read is read
and scanned again in place, and the offline sources are listed in the index and read again in full by the first pass
that can read them. `doctor` warns until the rebuild is done and while a source is listed; to do it at once, run
`xcue index`. Docs that the new default deny entries cover are removed by the next pass.

## Deleted text

The full-text index only marks a deleted chunk as deleted; its terms stay as bytes in the index
segments until they are merged. A pass that finds chunks deleted since the last one (by itself, the post-edit hook or
a query-time refresh) merges the segments, then refreshes the word counts (`df`), so a removed word leaves them in the
same pass, and the index zeroes freed pages (`secure_delete`) and truncates its WAL after. A value edited out of a
doc, or a deleted doc, leaves no trace in `xcue.db` after the next pass; until then (an edit the post-edit hook
reindexed, a query-time refresh) the merge waits for that pass. An index created by 0.1.3 or later also gives the
freed pages back, so merging does not grow the file; an older one reuses them, and `xcue index --full` rebuilds it
with that setting.
