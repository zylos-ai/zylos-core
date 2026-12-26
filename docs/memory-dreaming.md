# Memory Dreaming Internals

This page describes how the nightly memory dreaming process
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
2. **Merging.** A second-stage call combines the validated results using a
   memory-scoped read-only toolset and the existing fragment editor. It also
   appends owner principles and their reinforcing evidence to the owner's
   `thinking-patterns.md`.

Checkpoint rules:

- First-stage batches advance their checkpoints only after a second-stage call
  exits successfully.
- A failed batch defers its group from that batch onward, in both the
  second-stage input and checkpoint coverage.
- A completed second stage with invalid result JSON still advances coverage,
  and its unparsed reply is recorded for inspection.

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
| Page condensing (per call) | 20 minutes |
| Header repair | 10 minutes |

Each call can emit up to 64 MiB on stdout, including streamed tool results.
Repeatable call failures are retried twice, except that header repair makes at
most two calls. Writes already published by the models are retained.

## Behavior corrections

Agent corrections are appended to `memory/reference/corrections.jsonl` after
coverage advances. A crash between those writes can lose the current round's
correction records. Records older than 60 days are dropped.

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

The script keeps the header and writes the body only if the page did not change
meanwhile.

## Weekly tidy: global rules review

If the global rules review call or its inputs fail, the round reports a warning,
continues the reference-page tidy, and retries the review in the next eligible
round. A workspace with no global rules file has nothing to review. A pending
split instruction migration produces a warning and records the rules step as
complete for the current weekly period. Once the migration finishes, the
system portion is available for review at the next weekly anchor.
