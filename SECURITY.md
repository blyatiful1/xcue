# Security policy

xcue reads files on your machine and hands a Claude Code session pointers into them. It opens no network connection.
Its safety rests on a few promises, and a way to break one of them is a security bug:

- a file the deny rules cover is never indexed and never pointed at;
- session transcripts and Claude Code's other session data are never indexed;
- a chunk holding a key-shaped secret is never stored, logged or printed;
- only a location reaches a session through a hook: a file name or path cannot pass for more pointers, for
  instructions or for invisible text;
- xcue never writes to, renames or deletes the docs it indexes.

The rules behind these promises are in [docs/PRIVACY.md](docs/PRIVACY.md).

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting instead: on the repository's **Security** tab,
choose **Report a vulnerability**.

Include the xcue version, your OS and Node.js version, and the smallest set of files and config that shows the
problem. Use made-up secrets in examples, never real ones.

## Supported versions

Fixes go into the latest release only.

## A secret format that is not caught

A key shape the scan misses is welcome as a normal issue or pull request, as long as the example is made up. Until
it is built in, `secrets.extra` in the config takes your own patterns.
