# Memory Dreaming Internals

This page describes how the daily memory dreaming process
(`skills/zylos-memory/scripts/dream*.js`) works inside. It is for maintainers
and reviewers. Agents use `skills/zylos-memory/references/dreaming.md` for the
schedule, configuration commands, where results are written and how to handle
review tasks.

## Pipeline

Dreaming reads delivered conversations and outgoing replies from C4 in ID
order after each group's checkpoint and within its delivered frontier. It
takes the contiguous prefix before the first eligible message timestamped
at or after midnight on the run date in the workspace time zone.

1. **Extraction.** Up to three parallel calls run without tools. Each receives
   up to 150 KiB of cleaned conversation text. Outbound system notices advance
   coverage without appearing in model input. Groups containing only system
   notices use a no-content checkpoint.
2. **Merging.** Second-stage calls combine the validated results using a
   memory-scoped read-only toolset and the existing fragment editor. They also
   append owner principles and their reinforcing evidence to the owner's
   `thinking-patterns.md`. The results are split into parts whose fully rendered
   input, including the index, rules and candidate pages, stays within 512 KiB,
   except that a single first-stage record larger than that on its own is sent
   alone. A session group that fits is never split across parts unless the
   runtime reports a context overflow (see below). A group that is too
   large on its own is split between its first-stage records, and those parts
   contain only that group. Each part is rendered just before its call, so it
   sees pages written by earlier parts.

Checkpoint rules:

- Each part advances the checkpoints of its records only after its own
  second-stage call exits successfully. Within one commit, rule candidates,
  triggered identity types, corrections and the diary are written before the checkpoints. A crash between
  those writes can repeat that part the next day, but does not lose it.
- A failed first-stage batch defers its group from that batch onward, in both
  the second-stage input and checkpoint coverage.
- A part with invalid result JSON still advances coverage, and its unparsed
  reply is saved for inspection in a file named after the part and the attempt
  that returned it.
- When the runtime reports a context overflow, the part is not retried as is.
  It is halved, by session group first and then by records, and each half runs
  in order. A single record that still overflows is skipped: its corrections
  and checkpoint are committed without a diary or rule candidates, header
  repair runs, and a warning names the group, the C4 range and whether memory
  tools were called. Pages already written by the failed calls are kept. A skip
  does not fail the round.
- Any other second-stage failure stops the round after the retries. Parts
  committed before it keep their coverage, and the remaining records wait for
  the next round. Rule review and identity candidates still cover the
  committed parts.

## Candidate review recovery

The next round to reach the review step picks up pending rule candidates and
triggered identity types from interrupted rounds, including same-day retries.
Identity review uses the latest unreviewed evidence from the corrections ledger.
Each review batch is saved at
`activity-monitor/memory-dreaming/reviews/<date>-<uuid>/rule-review.json`.
That path remains valid if a retry moves the original round directory.

If enqueue fails, dreaming warns with the saved material path and retries at
the next review step. A round records review completion after enqueue succeeds.
If a run ends between those operations, or the queue accepts a control but the
caller sees a failure, a later round can enqueue the review again.

The weekly global rules review and page tidy record completion separately in
`activity-monitor/memory-dreaming/weekly-tidy.json`. If either step has not
completed since the most recent configured tidy weekday, it runs the next
time a round reaches the weekly stage. See the
[dreaming reference](../skills/zylos-memory/references/dreaming.md) for configuration
and completion rules.

## Lease and limits

The process owns a lease, renews it every 30 seconds and can replace a lease
whose process has exited or whose heartbeat is more than two minutes old. The
dream launcher passes its lease token in the memory tool server's environment,
and the server checks the bound token against the current lease on every
write. The model calls the editor with the requested change.

Model calls have independent wall-clock limits:

| Call | Limit |
|------|-------|
| Extraction | 10 minutes |
| Merging | 30 minutes |
| Weekly tidy review | 60 minutes |
| Weekly global rules review | 10 minutes |
| Page condensing (per call) | 20 minutes |
| Header repair | 10 minutes |

Each call can emit up to 64 MiB on stdout, including streamed tool results.
Repeatable call failures are retried twice. Header repair makes at most two
calls, and the weekly global rules review makes at most one call and is not
retried within the round (see
[Weekly tidy: global rules review](#weekly-tidy-global-rules-review)). The
second stage does not retry a recognized context overflow or an invalid result;
see the checkpoint rules. Extraction, the weekly tidy review and page
condensing do not retry a recognized context overflow either, so that call
fails at once. Header repair treats a context overflow like any other failure.
Writes already published by the models are retained. When the
runtime exits with an error, the reason recorded in run.json is taken from the
runtime's own error output, redacted and truncated. The alert for failures on
two consecutive days includes the latest Stage 2 reason.

## Behavior corrections

Agent corrections are appended to `memory/reference/corrections.jsonl` before
the checkpoints of the same part advance. A crash between those writes can
record the same correction again on a later date, but does not lose it.
Records older than 60 days are dropped.

A correction type qualifies for a new identity proposal when new evidence
arrives on a new date and its pending records span at least two dates. The
reviewer uses the evidence to select an identity section. Who I Am and
Principles always require explicit approval from the verified owner. The
records included in the proposal stay pending in the ledger. After a verified
write or explicit rejection, use `dream-corrections.js --outcome applied|rejected`
with the original review material and the selected candidate types to mark only
the records listed for those types. If review is skipped or receives no
response, the records stay pending.

## Weekly tidy: condensing large pages

After the weekly archive step, each page over 24 KiB, measured after that
cleanup and largest first, gets its own condensing call:

1. The script saves the original in the archive and inlines the page; the model
   returns a rewritten body that fits the limit.
2. A body over 150 KiB, which some runtimes would cut in the middle, is split
   at entry starts into parts of at most 120 KiB (an entry longer than a part
   is cut at line ends). Each part is first condensed to notes in its own call.
3. Notes have a target size, not a limit. When the notes together are still
   over 150 KiB they are split and condensed again; a round that does not
   shorten them stops condensing that page.
4. The final call rewrites the body from the notes.

If the blank line after the header is missing, the first line starting with
`## ` after the title marks the start of the body. If the header exceeds
12 KiB, the final call also shortens it to at most 4 KiB and preserves the
title, entry marker, Status, and Updated fields. The script writes the result
only if the page did not change meanwhile.

## Weekly tidy: global rules review

If the global rules review call or its inputs fail, the round reports a warning,
continues the reference-page tidy, and retries the review in the next eligible
round. A workspace with no global rules file has nothing to review. A pending
split instruction migration produces a warning and records the rules step as
complete for the current weekly period. Once the migration finishes, the
system portion is available for review at the next weekly anchor.
