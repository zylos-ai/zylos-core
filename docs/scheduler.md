# Scheduler Internals

This page describes how the Core scheduler (`skills/scheduler`) dispatches tasks
and records their outcomes. It is for maintainers and reviewers. Agents use the
scheduler skill (`skills/scheduler/SKILL.md` and its `references/`) for commands
and the behavior they need to act on.

## Source files

| File | Purpose |
|------|---------|
| `daemon.js` | Process entry |
| `daemon-dispatch.js` | Main loop: claim a due task, submit it once, and account for that history row |
| `daemon-tasks.js` | Settlement helpers: next-run calculation, stale deliveries, interrupted scripts |
| `script-runner.js` | Runs `--command` scripts with timeout and process-group signals |
| `runtime.js` | C4 transport: builds the `c4-receive.js` call and classifies its result |
| `dispatch-session-group.js`, `saved-session-group.js` | Saved execution group lookup and update |
| `cli.js` | Task management CLI |
| `database.js`, `schema.js`, `migrations*.js` | SQLite persistence and schema migrations |
| `cron-utils.js`, `time-utils.js`, `tz.js` | Cron, time parsing and timezone handling |

The `retry_count` and `max_retries` columns of the `tasks` table are reserved
but unused. Retry timing comes from each task's miss threshold.

## Prompt dispatch

1. The daemon checks for pending tasks that are due every five seconds.
2. For a prompt task, it submits the prompt to C4 as a Core scheduler message.
   It does not read session health or wait for an online or idle session.
3. C4 handles execution control: the target group, health gates, idle waiting
   and priority.
4. The C4 receipt settles this delivery. A successful receipt records success
   at once.

Receipts are classified as follows:

- **Success**: C4 stored the message.
- **Committed (C)**: C4 stored the message but session notification failed.
  Delivery counts as successful and the warning code is kept on the history row
  and the task.
- **Retryable (T)**: C4 reported a retryable error and stored nothing. The task
  returns to `pending` and is tried again while it is inside its miss threshold.
- **Rejected (R)**: invalid arguments or group. One-time tasks fail; periodic
  tasks move to the next occurrence.
- **Unknown (U)**: the result cannot be read. The scheduler reads C4 back for
  the execution marker. If it finds the message, the delivery counts as
  success; if it confirms the message is absent, the result is treated as
  retryable; if the readback itself fails, the delivery stays `running` until
  the bound below closes it.

## Unconfirmed delivery bound

A prompt delivery that stays `running` for more than 180 seconds is closed as
failed with `DELIVERY_RESULT_UNKNOWN`, at daemon startup and on every loop
iteration. The bound is four times the 45-second receive timeout, leaving time
for readback and accounting. Delivery age is measured from the latest
`started` history row; the task's update time is used only when no started row
exists.

## Saved execution group bookkeeping

When a dispatch or script wake-up queries the reply component for the group
(see the skill's "Target group and replies" section), the history and task
diagnostic fields are written as follows:

- Ordinary receipt success preserves existing task diagnostic details; a
  `SESSION_GROUP_QUERY_FAILED` warning stays on its exact history row.
- A committed receipt notification warning (C) overrides both diagnostic fields
  while delivery remains successful.
- A later delivery error takes precedence.
- A concurrent task update is never overwritten; the claimed run keeps its
  original route and query result.
- A failed writeback is logged and does not stop dispatch.

The group query that reply components answer is bounded to five seconds and
4 KiB of stdout; see [C4 public CLI](c4-public-cli.md).

## Upgrade migration

Older releases asked the agent to call `done` after a delivered prompt. When
upgrading to the rule that a C4 receipt completes delivery, legacy `running`
tasks and their started history rows are treated as delivered once:

- The migration marks every such task `completed` and closes its started
  history as success. It uses no npm dependencies and does not calculate cron
  times or change saved timing fields.
- One-time tasks stay completed. The installed daemon advances periodic tasks
  to their next future occurrence using the saved cadence and timezone. It does
  not resend the migrated occurrence or catch up cron slots missed during
  downtime; intervals advance from daemon resumption.
- Timeout rows written by older releases remain as history and are not
  reinterpreted as new delivery failures.

This one-time assumption differs from new deliveries whose receipt remains
unknown: those fail after the 180-second bound.

`done` remains a compatibility no-op: delivery messages no longer ask the agent
to call it, and old prompts that still do succeed without changing the task or
history.
