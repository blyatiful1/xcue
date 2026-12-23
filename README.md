<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/xcue-wordmark-dark.svg">
    <img src="docs/brand/xcue-wordmark-light.svg" alt="xcue" width="162">
  </picture>
</h1>

**Pointers into your own docs, for Claude Code.**

A plugin that tells a session *where* in your local Markdown notes the answer is written down, without pasting any
of it into the context. On a prompt with a rare word the index knows, the session gets one line:

```
xcue pointers (unverified until read): notes/SPEC-SEARCH-ENGINE-2026-12-02.md:120-138 · /home/me/repos/app@v0.9:docs/RELEASE.md:12-30
```

Claude judges from the doc name whether a pointer matters and, if so, reads those lines itself. Most prompts get
nothing, which is the point.

No embeddings, no model, no server, no network, no dependencies. Node.js 22.16+ and one SQLite file on your disk.

## Install

Inside Claude Code (2.1.275 or later):

```
/plugin install xcue --marketplace blyatiful1/xcue
```

Or add the marketplace first, which works on older versions:

```
/plugin marketplace add blyatiful1/xcue
/plugin install xcue@xcue
```

From a shell, the same with `claude plugin marketplace add blyatiful1/xcue` and `claude plugin install xcue@xcue`.
Running from a checkout or without Claude Code: [`docs/COMMANDS.md`](docs/COMMANDS.md#running-it). Git is needed only
for git sources; no API key.

## Why it works

The worst losses in a long session are facts already on disk that were not in front of the session when it needed
them. Injecting the text is expensive: every injected token is written to the prompt cache and read again on every
later call until the next compaction, about 100 times on average. So xcue adds a location, never the text, stays
silent when unsure, and never repeats itself within a compaction cycle.

Search is SQLite FTS5 ranked by BM25, the setup that found 37 of 40 answers in a blind test, ahead of the embedding
models it was compared with. More: [`docs/WHY.md`](docs/WHY.md) and [`docs/DESIGN.md`](docs/DESIGN.md).

## Your first session

```
xcue init           # writes ~/.xcue/config.json (XCUE_HOME overrides ~/.xcue)
xcue index --list   # what would be read, and what the deny rules keep out; reads nothing
xcue index          # build the index
xcue doctor         # check runtime, config, index and hook latency
xcue find release 0.9.0
```

Edit the config between `init` and `index`. Two lists matter: `scopes` says where the hook runs, `sources` says what
is indexed.

```json
{
  "scopes": ["~/work/project-a"],
  "sources": [
    { "name": "notes", "kind": "dir", "root": "~/notes", "recursive": true },
    { "name": "app", "kind": "git", "repo": "~/repos/app", "ref": "main" }
  ]
}
```

With no scopes the hook is active nowhere; with no index it is silent. Every key and source kind:
[`docs/CONFIG.md`](docs/CONFIG.md).

## What it does

- **Index:** `xcue index` reads your folders, single files and git refs into a full-text index in `~/.xcue`. Deny
  rules and a secret scan decide what never gets in.
- **Point:** on each prompt in a scoped folder, at most three pointers (`path:first-last`), one per doc, never
  repeated within a compaction cycle, capped per cycle.
- **Read:** the doc text reaches the session only when Claude opens a pointer itself.
- **Recover:** after a compaction, one line names the docs this session had read that changed since.
- **Stay fresh:** a file Claude edits is reindexed at once; a background pass picks up everything else.

`XCUE=off` turns every hook off. Uninstalling the plugin leaves `XCUE_HOME` in place; delete it, and the config's
`indexDir` if that is elsewhere, to remove the index, logs and config. Exactly what each hook adds: [`docs/HOOKS.md`](docs/HOOKS.md).

**What xcue never does:** write to your docs, delete or expire anything, open a network connection, add text at
session start, or block a prompt (on any error a hook exits quietly and logs a line).

## Privacy

1. The index, the logs and the config stay on your machine.
2. Session transcripts and Claude Code's other session data, `XCUE_HOME` itself, hard links and files with invisible
   characters in their names are never indexed, whatever the config says.
3. `.env*`, `*.pem`, `*.key`, `*secret*`, `*token*`, `*credential*`, `secrets`, `keys`, `.git` and `node_modules`
   are denied by default.
4. A chunk holding a key-shaped secret (46 patterns) is dropped before it is stored; the log names the doc, line and
   pattern, never the value.
5. E-mail addresses are masked. The pointer log never holds prompt words, and the per-session state keeps a salted
   hash of each prompt, never its text.

The hook gives pointers to whatever session runs in a scoped folder, so choose scopes and sources accordingly. The
full rules: [`docs/PRIVACY.md`](docs/PRIVACY.md) and [`SECURITY.md`](SECURITY.md).

## More

- [`docs/CONFIG.md`](docs/CONFIG.md): every config key, sources, memory notes, record formats
- [`docs/HOOKS.md`](docs/HOOKS.md): what each hook adds to a session, and how the index stays fresh
- [`docs/COMMANDS.md`](docs/COMMANDS.md): the command line, exit codes, reading `doctor`, troubleshooting
- [`docs/PRIVACY.md`](docs/PRIVACY.md): scopes, deny rules, the secret scan, deleted text
- [`docs/NAMING.md`](docs/NAMING.md): naming docs so a pointer alone tells Claude what is in them
- [`docs/MEASUREMENT.md`](docs/MEASUREMENT.md): the pointer log, stats, evals, misses, A/B
- [`docs/DESIGN.md`](docs/DESIGN.md): the design and the evidence behind it
- [`docs/INTERNALS.md`](docs/INTERNALS.md): module contracts, for working on the code
- [`CHANGELOG.md`](CHANGELOG.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md) (`npm test` is all you need)

xcue is part of **burin**, a family of Claude Code plugins. Its sibling
[xend](https://github.com/blyatiful1/xend) makes your Claude Code usage go further.

## License

MIT, see [LICENSE](LICENSE).
