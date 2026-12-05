# Why xcue works this way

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
models it was compared with. The reasoning and the field evidence are in [docs/DESIGN.md](DESIGN.md).
