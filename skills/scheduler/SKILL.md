---
name: scheduler
description: Use when user wants to schedule tasks for future, recurring, or interval execution. Manages one-time, cron, and interval tasks that run shell commands or dispatch prompts via C4 comm-bridge.
---

# Task Scheduler (C5)

Runs scheduled shell commands and dispatches scheduled prompts via C4 comm-bridge.

## How It Works

1. Scheduler checks for pending tasks that are due.
2. For a prompt task, it submits the prompt to C4 as a Core scheduler message without reading session health or waiting for an online or idle session.
3. C4 handles execution control (target group, health gates, idle waiting and priority).
4. A successful C4 receipt ends this delivery immediately: history becomes success, one-time tasks become completed, and recurring/interval tasks return to pending for the next occurrence. Success means delivered to C4, not that the agent has finished the work. Committed C receipts also count as delivered even when session notification fails; their warning is retained. Unknown U results count as success only after readback confirms receipt.

### Script tasks

With `--command`, scheduler runs `/bin/sh -c` asynchronously in the Zylos directory as its own user, using its inherited environment. Exit 0 records success silently. On failure or timeout, scheduler sends one C4 message using the task's priority, idle setting, reply route, and execution group. The message includes the command, result, last 4 KiB of combined output, and any supplied prompt as instructions. Script output stays out of the scheduler database.

Scripts time out after 10 minutes by default. Set `--timeout` to override it. At timeout or shutdown, scheduler sends SIGTERM to the script process group and follows with SIGKILL after one second. A running script prevents another occurrence of the same task from starting. Cron resumes at the next matching time and intervals resume from completion. Scheduler skips occurrences that passed during execution. On shutdown or when startup finds an interrupted script run, scheduler records `failed` with `INTERRUPTED`, advances a periodic schedule, and neither repeats the occurrence nor wakes the Agent.

Scheduler sets `ZYLOS_DIR` to its Zylos directory, which is also the command's working directory, and `ZYLOS_SCHEDULER_TASK_ID` to the running task's ID. In the command and script, use `"$ZYLOS_DIR/..."` for paths inside Zylos or resolve paths relative to the script with `$(dirname "$0")`. Avoid hard-coded Zylos paths and keep scheduled scripts out of `workspace` and `/tmp`, where cleanup can remove them.

If the script already has a suitable home in a skill, component, or repository, reference it directly. Otherwise, keep `run.sh` and any other files dedicated to the task in `$ZYLOS_DIR/scheduler/scripts/<task-id>/`.

1. Create the task with `add --paused --json --command 'sh "$ZYLOS_DIR/scheduler/scripts/$ZYLOS_SCHEDULER_TASK_ID/run.sh"'` and the desired timing options.
2. Use the returned `data.task.id` to create the directory and write `run.sh`.
3. Enable the task with `resume <task-id>`.

When using `remove` on a task created this way, also delete its dedicated directory. Leave scripts referenced from other locations in place.

Scheduler keeps no script output after a successful run. If the task needs a record for later review, the script writes its own log, choosing what to keep (for example what it checked, the result, and why it did or did not wake the Agent), and keeps the log bounded, for example by rotating it at a size limit. Keep the log with the task's other files in its dedicated directory.

See [script examples](references/add.md#script-tasks) and [history results](references/query.md#history).

## CLI

`~/zylos/.claude/skills/scheduler/scripts/cli.js <command>`

| Command | Description | Reference |
|---------|-------------|-----------|
| `add [prompt] [options]` | Add a new task | `references/add.md` |
| `update <task-id> [options]` | Update an existing task | `references/update.md` |
| `list` / `info` / `next` / `running` / `history` | Query tasks | `references/query.md` |
| `done` / `remove` / `pause` / `resume` | Task lifecycle | `references/lifecycle.md` |

Write commands (`add`, `update`, `done`, `remove`, `pause`, `resume`) and `history` accept `--json`. Use it whenever you need to know the outcome: without it, some validation errors still exit 0.

To re-enable a failed or completed one-time task or clear a task's execution group, use `update`; see `references/update.md`.

For recurring and interval tasks, `update --at` or `--in` changes only the next run: the type, cron/interval and saved schedule timezone stay unchanged. After that occurrence is delivered, cron resumes at its next matching time; an interval resumes from delivery time. The requested time is parsed in the current configured TZ. Use `--cron` or `--every` to replace the cadence or periodic type. A running task of any type rejects timing updates (`--at`, `--in`, `--cron`, `--every`) with `TASK_WRONG_STATUS` until delivery finishes; retry after delivery finishes (the task is `pending` again, or `completed`/`failed` for a one-time task). Text output explicitly says only the next run changed; JSON includes `nextRunOnly: true`.

`done` is a compatibility no-op for old prompts: it exits 0 and returns `alreadyCompleted: true` with `--json`, without changing the task or history. Delivery messages no longer ask the agent to call it.

For prompt tasks, `running` covers receipt in progress or unconfirmed. At startup and every daemon iteration, an unconfirmed or interrupted prompt delivery older than 180 seconds is closed as failed with `DELIVERY_RESULT_UNKNOWN`, without resending that occurrence or sending a reminder. This bound is four times the 45-second receive timeout, allowing readback/accounting to finish. The latest started history time defines delivery age (task update time is used only when no started row exists). A periodic task schedules its next occurrence; a one-time task remains visibly failed and can be re-enabled with `update`. On upgrade, legacy running tasks and their started histories are treated as delivered once, under the legacy compatibility rule. Migration uses no npm dependencies: all such tasks become completed without calculating cron times or changing saved timing fields. One-time tasks stay completed; the installed daemon advances periodic tasks to their next future occurrence using the saved cadence/timezone. It does not resend the migrated occurrence or catch up downtime cron slots; intervals advance from daemon resumption. This legacy assumption differs from new deliveries whose receipt remains unknown, which fail after the bound above.

## Timezone

Resolves TZ: `~/zylos/.env` > `process.env.TZ` > `UTC`. Times are parsed and displayed in configured timezone. DB stores UTC. See `references/config.md` for details.

## Target group and replies

Copy the channel and endpoint from the current Core-generated reply-via into `--reply-channel` and `--reply-endpoint`. Core reply-via no longer supplies a group name. Scheduler asks the reply component for the endpoint's group and saves it when adding or changing the reply target. A missing query script or an empty answer selects the component's overall group. A failed query rejects add/update with `SESSION_GROUP_QUERY_FAILED`, without creating or changing the task. The query is bounded to five seconds and 4 KiB of stdout.

For another chat, use `c4-db.js groups --match <text> --json` to find its owning session and ask that session for the channel and endpoint from its Core-generated reply-via.

Without an explicit reply target, creation uses only the current `ZYLOS_SESSION_GROUP` via a read-only namespace lookup; origin or no group leaves the saved target empty. No recent-message or tmux inference is used.

`--reply-channel` and `--reply-endpoint` must both have values or both be absent. Update merges supplied reply fields with the saved route before checking the pair; an endpoint-only edit queries the new endpoint using the existing channel. `--clear-reply` removes only the reply route, and ordinary field updates preserve the saved group. Keep task prompts self-contained.

The fixed reply address `dashboard` + `origin` always executes in Origin without querying or saving a group. A task with neither reply address nor saved group also executes in Origin without a reply route.

When a prompt task dispatches or a script task needs to wake the Agent, scheduler queries and conditionally saves the group if both saved-group columns are empty and the task has a reply address. Existing saved overall groups are retained. If this query fails, the task still executes in the component's overall group for that run; this fallback is not saved, so the next run queries again. History records `SESSION_GROUP_QUERY_FAILED` as a warning (a successful task can retain that error field); bounded details go to scheduler logs. Ordinary receipt success preserves existing task diagnostic details; the query warning stays on its exact history row. A committed receipt notification warning (C) overrides both diagnostic fields while delivery remains successful. A later delivery error takes precedence. A concurrent update is never overwritten; the claimed run keeps its original route and query result. Failed writeback is logged and does not stop dispatch.
