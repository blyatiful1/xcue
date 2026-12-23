# Configuration

Everything xcue reads is in one file, `<XCUE_HOME>/config.json`, which `xcue init` writes as a template. This page
lists every key, the three kinds of source, and the record formats. What is kept out of the index (deny rules, the
secret scan) is in [PRIVACY.md](PRIVACY.md).

## The file

The config is `<XCUE_HOME>/config.json`. `XCUE_HOME` defaults to `~/.xcue` (`%USERPROFILE%\.xcue` on Windows). `~` is expanded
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

## Keys

| Key | Default | Meaning |
|---|---|---|
| `indexDir` | `~/.xcue/index` | folder of `xcue.db`, the lock, the pending file and the per-session state. `xcue init` writes `<XCUE_HOME>/index` here when `XCUE_HOME` is set elsewhere; a config without the key uses `~/.xcue/index` whatever `XCUE_HOME` is. Not Claude Code's config folder (`~/.claude`, or `$CLAUDE_CONFIG_DIR`) or a folder in it: that is a config error, and `<XCUE_HOME>/index` is used (`~/.xcue/index` when `XCUE_HOME` is inside that folder too; the error names the folder used) |
| `scopes` | `[]` | the hook runs only when the session's cwd is under one of these folders |
| `sources` | `[]` | what is indexed ([Sources](#sources)) |
| `include` | `["*.md"]` | file globs for dir and git sources without their own `include` |
| `chunk.chars` | `1500` | chunk size in characters |
| `chunk.overlap` | `200` | a block up to this size is carried into the next chunk when a section is cut |
| `chunk.minChars` | `300` | a heading starts a new chunk only when the current one has this much |
| `deny.useDefaults` | `true` | apply the [default deny entries](PRIVACY.md#default-deny-entries) |
| `deny.allow` | `[]` | absolute paths that beat `prefixes` (never a name or folder rule) |
| `deny.nameAny` | `[]` | globs tested on every path segment, folders and the file |
| `deny.dirNames` | `[]` | globs tested on every folder name |
| `deny.fileNames` | `[]` | globs tested on the file name |
| `deny.prefixes` | `[]` | absolute paths, `*` per level; the path or any parent matching denies |
| `secrets.extra` | `[]` | your own [secret](PRIVACY.md#secrets) patterns (regex source); they must run in linear time |
| `mask.email` | `true` | e-mail addresses become `[email]` in the indexed terms and in `find` output |
| `mask.phone` | `false` | numbers like `+44 20 7946 0958` become `[phone]` |
| `records` | `[]` | record formats for append-only logs and overwritten status files ([Records](#records)) |
| `dates.fromBody` | `[]` | globs (below the source root) of files whose chunks take the latest ISO date in their text |
| `limits.maxFilesPerSource` | `200000` | a walk stops a source after this many files |
| `limits.maxDepth` | `32` | and does not go deeper than this; a bound hit is logged (`index-bound` in `xcue.log`) and shown by `doctor` |
| `hook.k` | `3` | pointers per prompt, at most one per doc |
| `hook.maxChars` | `500` | characters per injected line |
| `hook.epochCapChars` | `3000` | after this many characters in an epoch, only exact id matches are sent |
| `hook.budget` | `300000` | postings an OR query may touch; the rarest forms are taken first. Words found in most chunks make a query slower; lower this if `xcue eval --prompts` shows a slow hook |
| `hook.rareDf` | `0.01` | a form is rare when it is in at most max(20, this share of all chunks) chunks |
| `hook.rarePair` | `false` | when no prompt word is rare alone, two words that are each in at most four times that many chunks count as rare together if at least one and at most that many chunks hold both; the hook then points only at chunks holding both. Off by default: in an eval of 0.1.2 on a real doc set it answered 15 questions that were silent before, 7 right and 8 wrong |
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

## Sources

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

## Memory notes

Claude Code's auto-memory notes (`MEMORY.md` and the notes it links) live in
`~/.claude/projects/<project>/memory`. To index one project's notes, add a dir source with that folder as its root,
on Windows for example `C:\Users\<you>\.claude\projects\C--Users-<you>-<project>\memory`:

```json
{ "name": "memory", "kind": "dir", "root": "~/.claude/projects/-home-me-app/memory", "recursive": true }
```

To take every project's notes, use the projects folder (or `~/.claude`) as the root with `"recursive": true`; the
walk passes through it and reads only the memory folders, which `xcue doctor` notes. A source at the projects folder
or a project folder without `"recursive": true` reads nothing, and doctor warns. If Claude Code's
`autoMemoryDirectory` setting moves memory elsewhere, configure that folder instead.

## Records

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
