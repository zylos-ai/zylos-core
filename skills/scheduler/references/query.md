# Query Commands

## list

`cli.js list [--json] [--reply-channel "<ch>"] [--name "<pattern>"]`

Shows all active tasks (excluding completed one-time tasks; failed one-time tasks remain visible). Displays the timezone and a command preview for script tasks. Sorts by priority, then next run time.

- `--json` — machine-readable output: a JSON array of full task rows (untruncated `id`, `type`, `status`, `last_error`, `reply_channel`, `reply_endpoint`, `next_run_at`, and all other columns). Outputs `[]` when no tasks match.
- `--reply-channel "<ch>"` — only tasks whose reply channel equals `<ch>` exactly. Works with or without `--json`.
- `--name "<pattern>"` — only tasks whose name equals `<pattern>` exactly (case-sensitive). `*` matches any run of characters, so `"digest-*"` selects every name starting with `digest-`; no other character is special. Works with or without `--json` and combines with `--reply-channel`. An empty pattern is an error (`INVALID_ARGS`, exit 1) rather than a match-all.

## info

`cli.js info <task-id> [--json]` (alias: `get`)

Shows one task in full: untruncated id, schedule, status, last and next run, reply route, last error, and the whole prompt. Script tasks also show their timeout and whole command. Accepts a partial task ID like the lifecycle commands. Unlike `list`, completed one-time tasks are shown too.

- `--json` — machine-readable output: the full task row as a JSON object (same fields as a `list --json` row).
- Exits 1 when the task is not found (`TASK_NOT_FOUND`), the ID prefix matches more than one task (`TASK_AMBIGUOUS`, `matches` lists the task IDs), or no ID is given (`INVALID_ARGS`). The error goes to stderr; with `--json` it is printed instead as `{"ok":false,"error":{"code":"...","message":"..."}}` on stdout.

## next

`cli.js next`

Shows the 5 nearest pending tasks with relative time.

## running

`cli.js running`

Shows scripts in progress and prompt deliveries in progress or awaiting receipt confirmation (`running`). Successful receipts end automatically; `done` does not settle unresolved deliveries. Unconfirmed prompt receipts older than 180 seconds are marked delivery-failed without resending the occurrence. Scripts use their configured timeout. Periodic tasks then resume their cadence.

## history

`cli.js history [task-id] [--limit <1-1000>] [--json]`

Shows the most recent execution history entries, 20 by default. For prompt tasks, success records receipt by C4. For script tasks, success records exit 0. Optionally filter by task ID or prefix. Rows that recorded a result code or warning show it on the line below; history does not show commands, because each row records only that run's outcome (`list` shows a task's current command).

Script failures record `EXIT_<code>`, `SIGNAL_<signal>`, `SCRIPT_START_FAILED`, or `INTERRUPTED`. Timeouts record status `timeout` with `TIMEOUT`. If the C4 wake-up returns an error or a committed receipt warning, history appends its code after the script result with a semicolon and a space, as in `EXIT_3; DB_BUSY`. A routing query warning can also appear in the history. Scheduler keeps the script outcome and makes a single wake-up attempt.

- `--limit` — maximum number of rows. A value outside 1–1000 is rejected.
- `--json` — prints `{"ok":true,"data":{"rows":[...],"ambiguousPrefix":[...]}}`. Rows do not include the task prompt. `ambiguousPrefix` lists the matching task IDs when a partial ID matches more than one task; otherwise it is empty.

```bash
cli.js list
cli.js list --json
cli.js list --json --reply-channel multica
cli.js list --json --name "lark-group-digest-*"
cli.js info task-abc
cli.js info task-abc --json
cli.js next
cli.js running
cli.js history
cli.js history task-abc
cli.js history task-abc --json --limit 100
```
