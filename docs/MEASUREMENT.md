# Measurement

How to find out whether xcue helps: the pointer log, `xcue stats`, retrieval evals, a list of misses, dry runs over
real prompts, and an A/B switch.

Decide first what number would change a decision.

## Pointer log

`<XCUE_HOME>/logs/pointers.jsonl` gets one JSON line per in-scope hook call, silent or not: the time
(UTC), session id, epoch, prompt kind, silence reason, the number of query forms and rare forms (and `pair: 2` when a
word pair was the rare evidence), each pointer (path, lines, rank), characters injected, latency and the A/B arm. A record of the A/B off arm has 0 characters injected and
the length of the line it would have given as `wouldChars`. A prompt record may carry the silence reason `repeat`;
a compact record carries `scanSkipped` when the first transcript scan skipped bytes. It never holds prompt words.
Errors go to `<XCUE_HOME>/logs/xcue.log`; FTS errors are logged as `fts-error`, a failed `--full` swap as
`index-swap`. Both files rotate to `.1` past 10 MB; when two processes find a file past the limit at once, only one
rotates it.

## Stats

`xcue stats [--days N]` reads the pointer log and the session transcripts under `$CLAUDE_CONFIG_DIR/projects`
when that is set, else `~/.claude/projects`. A pointer counts as opened when the transcript shows a Read or Grep on
that doc, or a Bash command naming it, after the call that gave it and before the next compaction.

## Eval

`xcue eval <file>` runs a question set:

```json
{"questions": [{"q": "how is a release tagged?", "answers": ["notes/HOWTO-RELEASE.md", "notes/RULINGS-0.9.0.md:12-30"]}],
 "exact": ["<question ids or texts to run in exact mode>"]}
```

A hit counts when its path ends with the answer path and, when lines are given, the ranges overlap. It reports
recall and MRR at k=8 and k=3, and the hook policy as right, silent or wrong; questions where no word was rare alone
and a word pair was are counted apart (`rare only as a word pair`) and marked `(pair)`. The file is denied from then on and
dropped from the index, because a question set holds its questions word for word next to their answers. Add a
second set written from real prompts, not from the files.

## Misses

When a question was answered by other means after two rewordings failed, record it:

```
xcue miss "how is a release tagged?" notes/HOWTO-RELEASE.md:12-30 "grep for tag"
```

`xcue eval --misses` reruns them. Set the number of misses that triggers a rethink before the first run.

## Real prompts

`xcue eval --prompts <file or folder>` dry-runs the hook over prompts extracted from transcripts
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

## A/B

With `hook.ab: true`, half of the sessions, chosen by a hash of the session id, get no pointers; the arm is
logged with every record, and `xcue stats` reports the arms side by side. The off arm never counts as spoken (silence
reason `ab-off`) or in the totals; its line says how often it would have spoken and how many characters it would
have injected.
