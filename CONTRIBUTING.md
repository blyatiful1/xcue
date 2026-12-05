# Contributing to xcue

Thanks for looking. Bug reports, questions and pull requests are all welcome.

## Reporting a bug

Open an issue with:

- what you ran and what you expected;
- the output of `xcue doctor` (it prints versions, config errors, index state and hook latency);
- your OS, Node.js version and Claude Code version.

`doctor` output and `xcue.log` hold paths from your machine. Read them before you paste and cut what you would
rather not share. For a way around the deny rules or the secret scan, do not open a public issue: see
[SECURITY.md](SECURITY.md).

## Development setup

xcue has no dependencies and no build step. You need Node.js 22.13 or later, and git for the tests of git sources.

```
git clone https://github.com/blyatiful1/xcue.git
cd xcue
npm test
```

The suite takes under a minute. It never touches your real home folder: every test sets `XCUE_HOME` (and `HOME`
where a hook or the CLI is spawned) to a fresh temp folder.

To try a change in a real session:

```
claude --plugin-dir /path/to/xcue
```

## Conventions

The full list is at the top of [docs/INTERNALS.md](docs/INTERNALS.md). The ones that matter most:

- CommonJS, `'use strict'`, **zero npm dependencies**.
- Synchronous code, except reading hook stdin and writing hook stdout.
- `node:sqlite` is loaded lazily, so a hook with nothing to do exits before loading SQLite. Hook latency is a
  feature; `xcue doctor` measures it.
- Never format a number for a locale. Line numbers are 1-based.
- Hooks never block a prompt: on any error they exit 0, print nothing and log one line.
- The suite must pass on Linux, macOS and Windows. `tests/portable.js` holds the helpers that keep it runnable on
  Windows (junctions, retries on removal, path separators); use them instead of raw `fs.symlinkSync` or `fs.rmSync`.

## Pull requests

- Add a test for every fix. A regression test names what it guards against.
- Keep the docs in step: `docs/DESIGN.md` says what xcue does, `docs/INTERNALS.md` says which module does it, and
  the user-facing pages in `docs/` say how to use it. When they disagree with the code, fix one of them.
- Add a line to `CHANGELOG.md`.
- A change to what is indexed, denied or printed to a session is a privacy change. Say so in the pull request.

## Releasing

The version lives in `package.json` and `.claude-plugin/plugin.json`; a test checks that they match.
