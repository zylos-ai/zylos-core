# update

`cli.js update <task-id> [options]`

Updates an existing task. Supports partial ID matching.

## Options

All `add` timing options (`--in`, `--at`, `--cron`, `--every`) plus:

| Option | Description |
|--------|-------------|
| `--name "<name>"` | Update task name |
| `--prompt "<prompt>"` | Update task content or script failure instructions |
| `--command "<shell>"` | Set or replace the task's script command |
| `--timeout "<duration>"` | Change the script timeout using the same formats as `--every` |
| `--priority <1-3>` | Update priority |
| `--block-queue-until-idle` | Enable block-queue-until-idle behavior |
| `--no-block-queue-until-idle` | Disable block-queue-until-idle behavior |
| `--reply-channel "<source>"` | Update reply channel |
| `--reply-endpoint "<endpoint>"` | Update reply endpoint |
| `--reply-session-group "<L>"` | Target group-local name; requires explicit `--reply-channel` |
| `--clear-reply` | Clear reply configuration |
| `--clear-session-group` | Clear the saved execution group and keep the reply configuration; see [Clear the execution group](#clear-the-execution-group); cannot be combined with `--reply-channel`, `--reply-endpoint` or `--reply-session-group` |
| `--miss-threshold <seconds>` | Update miss threshold |
| `--json` | Print a single-line result; see [JSON results](#json-results) |

For recurring and interval tasks, `--at` / `--in` changes only `next_run_at`, keeping the type, cron expression, interval and saved schedule timezone. The requested time is parsed in the current configured TZ. After that occurrence is delivered, cron returns to the next matching time in its saved zone; intervals advance from delivery time. `--cron` / `--every` still replaces the periodic schedule/type and syncs the timezone to the current configured TZ. One-time tasks keep their existing timing and timezone behavior.

Timing updates (`--at`, `--in`, `--cron`, `--every`) to a running task of any type are rejected with `TASK_WRONG_STATUS` (including the current `status`) and nothing is written, because delivery accounting would replace the new time. Wait for delivery to finish (the task returns to `pending`, or for a one-time task `completed`/`failed`) before retrying. A timing update is rejected the same way, with the new `status`, if the task's status changes while the update is being prepared (a delivery is claimed or finishes); retry it. Other edits, such as `--name` or `--prompt`, are still accepted while running.

`--command` can convert a prompt task to a script task after any running delivery finishes. On a running script task, edits to the command or timeout take effect on the next execution. `--timeout` requires a saved command or a command supplied in the same update. It returns `INVALID_ARGS` otherwise.

## Re-enable a failed or completed one-time task

Give a failed or completed one-time task a new time (`--in`, `--at`, `--cron` or `--every`) that is in the future. The task returns to `pending`, its failure details are cleared, and the daemon dispatches it at the new time. A time that is not in the future is rejected with `RESCHEDULE_NOT_FUTURE` and nothing is written. An update without a new time leaves its status unchanged. Timing updates to a running task are rejected as described above.

## Clear the execution group

`--clear-session-group` empties the saved execution group. Where the next run goes depends on the reply configuration:

- With a reply target, the next execution queries that endpoint and saves its group again. A missing script or empty answer selects the component overall group. A failed query uses the overall group for that run without saving it. The fixed `dashboard` + `origin` address executes in Origin without querying.
- Without a reply target, it goes to Origin.

To send a task to Origin, add `--clear-reply` as well. The task then has no reply target. Running a task in Origin while keeping an external reply target is not supported.

## JSON results

With `--json`, success prints `{"ok":true,"data":{"task":{...},"updatedFields":[...],"reenabled":false}}`. `nextRunOnly: true` is included only when a recurring/interval task receives a next-run-only `--at` / `--in` override; it explicitly means the cadence and saved zone were preserved. `task.next_run_at` is the requested next time. An update never settles an in-flight delivery or changes its history. Every failure prints `{"ok":false,"error":{"code":"...","message":"..."}}` and exits 1.

Use `--json` whenever you need to know the outcome. Without it, some validation errors still exit 0, so the exit code alone does not prove the update was applied.

Error codes: `INVALID_ARGS`, `TASK_NOT_FOUND`, `TASK_AMBIGUOUS` (`matches` lists the task IDs), `TASK_WRONG_STATUS`, `NO_UPDATES`, `RESCHEDULE_NOT_FUTURE`, `SESSION_GROUP_INVALID`, `SESSION_GROUP_TOO_LONG`, `SESSION_GROUP_QUERY_FAILED`, `DB_WRITE_FAILED`, `INTERNAL_ERROR`, and the timezone errors.

## Examples

```bash
# Update priority
cli.js update task-abc --priority 1

# Change schedule
cli.js update task-abc --cron "0 10 * * *"

# Enable idle requirement
cli.js update task-abc --block-queue-until-idle

# Update reply
cli.js update task-abc --reply-channel "telegram" --reply-endpoint "new_id"

# Clear reply
cli.js update task-abc --clear-reply

# Switch from cron to interval
cli.js update task-abc --every "2 hours"

# Re-enable a failed or completed one-time task
cli.js update task-abc --in "30 minutes" --json

# Clear the execution group; the next run queries the reply target again
cli.js update task-abc --clear-session-group

# Send the task to Origin; it no longer has a reply target
cli.js update task-abc --clear-session-group --clear-reply
```

## Saved execution group

A changed reply target recomputes the saved component/group; omitted L queries the resulting reply endpoint. A missing query script or empty answer selects the component's overall group; query failure rejects the update with `SESSION_GROUP_QUERY_FAILED` and leaves every task field unchanged. Supplying L requires `--reply-channel` in this same command. Explicit channels are checked read-only against installed component directories, without requiring `send.js`; rejection leaves the task unchanged. Endpoint-only edits reuse the existing channel and query the new endpoint. The fixed `dashboard` + `origin` address saves no group, skips querying, and rejects explicit L with `INVALID_ARGS`. After merging the supplied reply fields with the existing route, channel and endpoint must both have values or both be NULL. An endpoint-only edit without an existing channel returns `INVALID_ARGS` and leaves every task field unchanged. `--clear-reply` clears both reply columns and preserves the saved group, including an empty saved group; schedule/prompt/priority-only edits preserve it too. The editor's session never retargets an existing task.

For target discovery and copying Core reply-via, see [Target group and replies](../SKILL.md#target-group-and-replies).
