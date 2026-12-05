# xcue

**Pointers into your own docs, for Claude Code.** xcue is a plugin that tells a session *where* in your local
Markdown notes the answer is written down, without pasting any of it into the context.

[![tests](https://github.com/blyatiful1/xcue/actions/workflows/test.yml/badge.svg)](https://github.com/blyatiful1/xcue/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![node >= 22.16](https://img.shields.io/badge/node-%3E%3D22.16-brightgreen.svg)
![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

On each prompt, xcue searches a local full-text index with the prompt's words and adds at most three pointers
(`path:first-last`) to the context:

```
xcue pointers (unverified until read): notes/SPEC-SEARCH-ENGINE-2026-12-02.md:120-138 · /home/me/repos/app@v0.9:docs/RELEASE.md:12-30
```

That one line is all it ever adds. Claude judges from the doc name whether a pointer matters and, if so, reads those
lines itself. Most prompts get nothing, which is the point.

- **Local only.** No embeddings, no model, no summaries, no server, no network. One SQLite file on your disk.
- **Cheap.** One short line when a rare word in the prompt hits the index, silence otherwise, and a hard cap per
  compaction cycle.
- **Read-only.** It never writes to your docs and never deletes or expires anything.
- **Careful about what it indexes.** Deny rules, a scan for 38 kinds of key-shaped secret, and e-mail masking run
  before anything is stored.
- **Zero dependencies.** Node.js and its built-in `node:sqlite`. Nothing is downloaded at install.

## Contents

- [Why](#why)
- [How it works](#how-it-works)
- [Install](#install)
- [Quick start](#quick-start)
- [Configure](#configure)
- [What the session sees](#what-the-session-sees)
- [Commands](#commands)
- [Privacy](#privacy)
- [Naming docs](#naming-docs)
- [Documentation](#documentation)
- [Contributing](#contributing)

## Why

The worst losses in a long session are not facts that were never written down. They are facts already on disk that
were not in front of the session when it needed them: a tool, a newer rule, a merged change. Compaction makes this
worse, because what the session had read is cut to a summary.

The obvious fix, injecting the relevant text, is expensive. Every injected token is written to the prompt cache once
and read again on every later API call until the next compaction, about 100 times on average. So xcue:

- keeps lines short (a location, about 15 tokens of prefix, at most 500 characters);
- stays silent when unsure, which is the normal case;
- never repeats a pointer within a compaction cycle (an "epoch");
- caps what it injects per epoch (3000 characters, then only exact id matches);
- injects no fixed text at session start or after a compaction.

Search is SQLite FTS5 ranked by BM25, the setup that found 37 of 40 answers in a blind test, ahead of the embedding
models it was compared with. The reasoning and the field evidence are in [docs/DESIGN.md](docs/DESIGN.md).

## How it works

1. **Index.** `xcue index` reads the sources you list (folders, single files, git refs) and builds a full-text
   index in `~/.xcue`. Deny rules and the secret scan decide what never gets in.
2. **Point.** On each prompt in a folder you put in scope, a hook searches the index. When the prompt holds a rare
   word that the index knows, the session gets one line of pointers. Otherwise it gets nothing.
3. **Read.** Claude opens the lines a pointer names when the doc name looks relevant. The doc text reaches the
   session only that way.
4. **Recover.** After a compaction, one line names the docs this session had read that changed since.
5. **Stay fresh.** A file Claude edits is reindexed at once; a background pass at session start and after a
   compaction picks up everything else.

## Install

**Requirements:** Node.js 22.16 or later (the first release whose built-in SQLite has FTS5; `xcue doctor` checks
it), Claude Code with plugin support, and git only if you index git sources. No API key.

Inside Claude Code (2.1.275 or later), in one step:

```
/plugin install xcue --marketplace blyatiful1/xcue
```

Or add the marketplace first, which works on older versions and from the shell:

```
/plugin marketplace add blyatiful1/xcue
/plugin install xcue@xcue
```

```
claude plugin marketplace add blyatiful1/xcue
claude plugin install xcue@xcue
```

Or from a local checkout, for one session:

```
git clone https://github.com/blyatiful1/xcue.git
claude --plugin-dir /path/to/xcue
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

`find` prints ranked hits with heading and snippet:

```
1. notes/RULINGS-0.9.0.md:1-4
   Rulings for 0.9.0
   - The zephyr cache is flushed before every migration, never after. - Feature flags default to off in a release build.

Hits are pointers, not facts: open the file at the lines shown before anything rests on them.
```

With no scopes the hook is active nowhere. With no index it is silent.

## Configure

`~/.xcue/config.json` has two lists that matter: `scopes` says where the hook runs, `sources` says what is indexed.
They are independent.

```json
{
  "scopes": ["~/work/project-a"],
  "sources": [
    { "name": "notes", "kind": "dir", "root": "~/notes", "recursive": true },
    { "name": "claude-md", "kind": "file", "path": "~/.claude/CLAUDE.md" },
    { "name": "tools", "kind": "dir", "root": "~/work/tools", "headers": ["*.ps1", "*.py", "*.sh", "*.js"] },
    { "name": "app", "kind": "git", "repo": "~/repos/app", "ref": "main" }
  ]
}
```

| Source | Reads |
|---|---|
| `dir` | Markdown files in a folder; with `headers`, also the leading comment block of scripts (never the body) |
| `file` | one file |
| `git` | files at a ref, straight from the object store; the checkout is never changed |

Claude Code's auto-memory notes can be a source too. Every key, the record formats for logs and status files, and
the memory setup are in [docs/CONFIG.md](docs/CONFIG.md).

## What the session sees

| When | What |
|---|---|
| A prompt with a rare word the index knows | one line: `xcue pointers (unverified until read): <pointer> · <pointer>` |
| Any other prompt, a slash command, a subagent's prompt | nothing |
| After a compaction, if docs you read have changed | one line: `xcue changed since you read them: <path> · <path>` |
| Session start | nothing |

A pointer is a path and a 1-based line range, nothing else: at most 3 per prompt, one per doc, never repeated within
an epoch. The hooks never block a prompt: on any error they exit 0, print nothing and write a line to the log. The
exact rules are in [docs/HOOKS.md](docs/HOOKS.md).

## Commands

| Command | Does |
|---|---|
| `xcue init` | writes the config template |
| `xcue index` | updates the index; `--full` rebuilds it, `--list` shows what a pass would read |
| `xcue find <words>` | ranked hits with heading and snippet |
| `xcue doctor` | checks runtime, config, sources, index and hook latency; `--names` lists weak doc names |
| `xcue verify` | re-checks every indexed range against the deny rules and the secret scan |
| `xcue stats` | how often the hook spoke, and how often a pointer was opened |
| `xcue miss`, `xcue eval` | record a miss, and measure retrieval on a question set or on real prompts |

All options, exit codes and troubleshooting are in [docs/COMMANDS.md](docs/COMMANDS.md); measuring whether xcue
helps is in [docs/MEASUREMENT.md](docs/MEASUREMENT.md).

## Privacy

- The index, the logs and the config stay on your machine. xcue opens no network connection.
- The hook gives pointers to whatever session runs in a scoped folder, so choose scopes and sources accordingly.
- Never indexed, whatever the config says: session transcripts and Claude Code's other session data, `XCUE_HOME`
  itself, and files that are hard links or have invisible characters in their names.
- Denied by default: names such as `.env*`, `*.pem`, `*.key`, `*secret*`, `*token*`, `*credential*`, and folders
  such as `secrets`, `keys`, `.git` and `node_modules`.
- A chunk holding a key-shaped secret (private keys, API tokens, passwords in URLs) is dropped before it is stored.
  The log records the doc, line and pattern name, never the value.
- E-mail addresses are masked in the index and in `find` output.
- The pointer log never holds prompt words, and the per-session state keeps a salted hash of each prompt, never
  its text.

The full rules, and what is left in the index after a deletion, are in [docs/PRIVACY.md](docs/PRIVACY.md). To report
a way around them, see [SECURITY.md](SECURITY.md).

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

## Turning it off

`XCUE=off` in the environment turns every hook off. With no `scopes`, no session gets pointers. Uninstalling the
plugin leaves `XCUE_HOME` in place; delete it to remove the index, logs and config.

## Documentation

| Doc | What is in it |
|---|---|
| [docs/CONFIG.md](docs/CONFIG.md) | every config key, sources, memory notes, record formats |
| [docs/HOOKS.md](docs/HOOKS.md) | what each hook adds to a session, and how the index stays fresh |
| [docs/COMMANDS.md](docs/COMMANDS.md) | the command line, exit codes, reading `doctor`, troubleshooting |
| [docs/PRIVACY.md](docs/PRIVACY.md) | scopes, deny rules, the secret scan, deleted text |
| [docs/MEASUREMENT.md](docs/MEASUREMENT.md) | the pointer log, stats, evals, misses, A/B |
| [docs/DESIGN.md](docs/DESIGN.md) | the design and the evidence behind it |
| [docs/INTERNALS.md](docs/INTERNALS.md) | module contracts, for working on the code |
| [CHANGELOG.md](CHANGELOG.md) | what changed in each version |

## Contributing

Issues and pull requests are welcome. xcue has no dependencies, so a checkout and Node.js are all you need:

```
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the conventions.

## License

MIT, see [LICENSE](LICENSE).
