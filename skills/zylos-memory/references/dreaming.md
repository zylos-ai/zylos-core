# Memory dreaming

The supervisor starts an independent process once per calendar day. Set
`memory_dream_hour` with `zylos config set memory_dream_hour <0–23>` (default 08:00).
The process catches up later the same day after downtime. A mode transition
defers the launch. The schedule, dates and weekly day use the workspace's
`.env` timezone. The daily memory snapshot runs on the first available scheduler
tick at or after 03:00. A failure is retried the next day. Dream writes appear
in the next snapshot taken after they are written.

Automatic dreaming is enabled by default. Run
`zylos config set memory_dream_enabled false` to pause automatic daily rounds
and their weekly steps. Any active round finishes, and daily snapshots continue.
Set it to `true` to resume the schedule. The next round processes the eligible
backlog together in one diary using the same midnight cutoff. A longer pause
can increase that round's model usage. Manual runs remain available while paused.

Run `zylos dream` to start today's round manually using the workspace's calendar date.
Use it after an interrupted or failed round, or to verify a fix. If a round is
already running or today's round succeeded, the command prints the reason and
exits. A failed or interrupted round's records are kept in a sibling
`<date>.retry-<id>/` directory before a fresh attempt. If there is no prior run
record, the command starts the round directly. A round can take several minutes
to an hour. Agents should run the command in the background and collect its result.

Dream calls use the instance's configured runtime. Each runtime has its own
dream model and effort: `zylos config set memory_dream_model <model>` and
`zylos config set memory_dream_effort <effort>` save them for the currently
configured runtime, `get` shows the value in effect and `unset` restores the
runtime's default. The effort must be one the selected model accepts; a model
without efforts takes none. Antigravity also accepts a model ID that carries its
effort (`gemini-helium-high`) and stores it as the model and effort it names.
Values saved for another runtime are
kept but not used until the instance runs on that runtime again. Dashboard
settings edit the same values.

Dreaming reads delivered conversations and outgoing replies from C4 for each
group since its last checkpoint, stopping before the first eligible message
at or after local midnight of the run date. Messages deferred by downtime or a
delivery gap can still bring older conversations into the same diary. Writes
already published by a round are kept
even if a later step fails. A header that could not be repaired is reported
once per night and checked again on a later run.

The date supplied to the models and used for the diary is the calendar day
before the run. Daily records live in `activity-monitor/memory-dreaming/<date>/`. The script
writes accepted diary text to `memory/sessions/<date>.md`, appending it to any
existing session log. Diary size has a 24 KiB soft limit.

Work extractions can go to both reference pages and rule review.
Agent corrections go to `memory/reference/corrections.jsonl` before coverage advances.
Owner principles are appended to
`memory/users/<owner-id>/thinking-patterns.md`, with reinforcing
evidence appended to the matching entries. When dreaming detects a change, it
sends a summary as an operational alert if `ops_alerts_to_target` is enabled.
The summary uses the same destination and fallback as user alerts.
The summary reports malformed reinforcement headers, missing pattern numbers, and
dangling pattern references in entries added or reinforced in that round.

When a round finds rule candidates, identity candidates, or global rule
cleanup suggestions, it saves the material in
`activity-monitor/memory-dreaming/reviews/<date>-<uuid>/rule-review.json`
and queues one review control for Origin. Each batch keeps its own path across
same-day retries. By default, the reviewer [requests approval](dream-rule-review.md). Set
`zylos config set memory_dream_skip_owner_approval true` for
[automatic review and notification](dream-review-automatic.md). Set it to
`false` or unset it to restore approval. Changing Who I Am or Principles,
or deleting a global rule, always requires explicit owner approval.
Dreaming reviews identity changes against the [four section definitions](identity-format.md#sections).
An approved write replaces the selected section body or inserts the missing
section in order. Correction evidence remains pending until the write is
verified or the owner explicitly rejects it.
Thinking patterns are written independently. Before advancing coverage, a
round saves its rule candidates and the types that triggered identity review.
The next round to reach review collects these from earlier pending rounds,
including same-day retry directories. It uses the current unreviewed
corrections for recovered identity types. If a round ends before it updates
the ledger, a saved type can still be reviewed when the ledger already has
unreviewed evidence for it on two dates. If enqueue fails, the operational alert
includes the material path and dreaming retries at the next review step.
A successful enqueue is recorded after the queue accepts the control, so a
crash or an uncertain queue response can cause a repeat submission.

Set the weekly tidy weekday with `zylos config set memory_tidy_weekday <0–6>`
(default 0, Sunday). If rule review or page tidy has not completed since the
most recent configured weekday, it runs the next time dreaming reaches the
weekly stage. A round with no new messages or partial Stage 1 failures can
reach that stage. If every Stage 1 batch fails or the Stage 2 model call
fails, the weekly steps wait until a later round.

With no saved completion dates, both steps are due. If the state file is
invalid or unreadable, or the configured weekday is invalid, the round reports
the path and reason in a warning and skips both weekly steps. Diary and
checkpoint processing continue, and the state file stays intact.

Page tidy checks for duplicate pages and reviews active pages unchanged for over 30 days. After
that review, the script archives completed and abandoned project pages and
archived decision pages over 30 days old. Then each page over 24 KiB is condensed to fit that limit; the original is
saved in the archive. Headers are kept as written unless they exceed 12 KiB.
Longer headers are shortened to at most 4 KiB and retain the title, entry
marker, Status, and Updated fields. A project page is rewritten as a short
`## Current`, an overview of older results, and the recent results. A decision
page keeps its dated sections. Pages that could not be condensed are
reported and tried again the next week. A page moved or shortened by a live
session before its turn is left alone.

Each weekly tidy also reviews the entire global `memory/ZYLOS.md`, even if it has not
changed and even when there are no new conversations. The model receives the
current runtime's system instruction source, `memory/identity.md` and
`memory/references.md` as comparison material. Group rules are outside this
review. The call has no memory tools. It proposes removals for duplicates or
rules with evidence of supersession, expiry or completion, and shorter wording
that preserves the rule and its source citations. The script puts any suggestions
into the same review material and queue message as the other candidates. The
reviewer backs up the global rules file before applying authorized edits and reads
it back afterward.
