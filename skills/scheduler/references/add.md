# add

`cli.js add [prompt] [options]`

Creates a new scheduled task. Exactly one timing option is required. Supply a prompt for an Agent task. With `--command`, the prompt is optional and provides instructions if the script fails.

## Timing Options

| Option | Type | Example |
|--------|------|---------|
| `--in "<duration>"` | One-time | `--in "30 minutes"` |
| `--at "<time>"` | One-time | `--at "tomorrow 9am"` |
| `--cron "<expression>"` | Recurring | `--cron "0 9 * * *"` |
| `--every "<interval>"` | Interval | `--every "2 hours"` |

### Duration Formats (`--in`, `--every`, `--timeout`)

- Natural language: "30 minutes", "2 hours", "2.5 hours", "1 hour 30 minutes", "an hour"
- Short forms: "30m", "2h", "1d"
- Pure numbers: "7200" (seconds)

## Other Options

| Option | Description | Default |
|--------|-------------|---------|
| `--paused` | Create a paused task of any type. Use `resume <task-id>` to enable it | off |
| `--command "<shell>"` | Run a command with `/bin/sh -c` | Agent task |
| `--timeout "<duration>"` | Script timeout, up to 2,147,483,647 milliseconds (about 24.8 days). Returns `INVALID_ARGS` on a task without a command or above the limit | 10 minutes |
| `--priority <1-3>` | 1=urgent, 2=high, 3=normal | 3 |
| `--name "<name>"` | Task display name | Truncated prompt or command |
| `--block-queue-until-idle` | Wait for sustained idle, then block later dispatch until execution settles | off |
| `--miss-threshold <seconds>` | Skip if overdue by more than this | 300 |
| `--json` | Print a single-line result: `{"ok":true,"data":{"task":{...}}}`, or `{"ok":false,"error":{"code":"...","message":"..."}}` with exit 1. Use it whenever you need to know the outcome: without it, some validation errors still exit 0 | off |
| `--reply-channel "<source>"` | Reply channel (e.g., "telegram", "lark") | none |
| `--reply-endpoint "<endpoint>"` | Reply endpoint (e.g., user ID) | none |

## Examples

```bash
# One-time (delay)
cli.js add "Check emails" --in "30 minutes" --priority 2

# One-time (absolute time)
cli.js add "Send report" --at "tomorrow 9am"

# Recurring (cron)
cli.js add "Health check" --cron "0 9 * * *"

# Interval
cli.js add "Check updates" --every "2 hours"
cli.js add "Check updates" --every "90 minutes"

# Maintenance (wait for idle)
cli.js add "Compact session" --cron "0 2 * * *" --block-queue-until-idle

# With reply
cli.js add "Daily report" --at "9am" --reply-channel "telegram" --reply-endpoint "8101553026"
cli.js add "Weekly report" --cron "0 9 * * 1" --reply-channel "lark" --reply-endpoint "chat_id topic_id"

# Long miss threshold (backup: must execute even if delayed)
cli.js add "Backup data" --cron "0 2 * * *" --miss-threshold 86400
```

## Script tasks

Environment variables, where to keep script files, and cleanup on `remove` are described in [Script tasks](../SKILL.md#script-tasks). This disk check illustrates the three steps. It reports available space on `/` and `/data` when either falls below 50 GiB.

1. Create the task paused. The single quotes defer variable expansion until scheduler runs the command.

   ```bash
   cli.js add "Check which directories use the most space and report findings." \
     --name "Disk space check" --paused --json --cron "0 9 * * *" \
     --command 'sh "$ZYLOS_DIR/scheduler/scripts/$ZYLOS_SCHEDULER_TASK_ID/run.sh"' \
     --reply-channel dashboard --reply-endpoint origin
   ```

2. Read `data.task.id` from the JSON output, create `$ZYLOS_DIR/scheduler/scripts/<task-id>/`, and save this script there as `run.sh`.

   ```sh
   #!/bin/sh
   set -eu
   usage=$(df -Pk / /data)
   printf '%s\n' "$usage" | awk '
     NR == 2 { root = $4 }
     NR == 3 { data = $4 }
     END {
       if (NR != 3) exit 2
       if (root < 50 * 1024 * 1024 || data < 50 * 1024 * 1024) {
         printf "/ has %.1f GiB available. /data has %.1f GiB available.\n", root / 1048576, data / 1048576
         exit 1
       }
     }'
   ```

3. Enable the task with `cli.js resume <task-id>`, using the same ID.

A script can also hand dynamic content to the Agent directly. The following example runs from the Zylos directory and sends to Origin without a reply target. A successful submission lets the script exit 0. To select a different group, pass `--channel` and `--session-group` to the receiver.

```sh
#!/bin/sh
set -eu
summary=$(df -Ph /)
node "$ZYLOS_DIR/.claude/skills/comm-bridge/scripts/c4-receive.js" --no-reply \
  --content "Summarize the current disk usage: $summary"
```

## Best Practices

### --block-queue-until-idle

Use for: session compaction, data cleanup, health checks needing full attention.
Don't use for: user notifications, time-sensitive tasks, high-priority alerts.

### --miss-threshold

- **Default 300s**: health checks, heartbeats, real-time notifications
- **Long (explicit)**: backups (`86400`), reports (`14400`), batch processing
- Default (5 min) is suitable for most tasks.

### Reply Configuration

`--reply-channel` and `--reply-endpoint` specify where results are sent. Supply both with values or omit both; supplying only one returns `INVALID_ARGS` without creating a task.

```bash
--reply-channel "telegram" --reply-endpoint "8101553026"     # Telegram user
--reply-channel "lark" --reply-endpoint "chat_xxx topic_yyy" # Lark topic
```

Endpoint structure depends on channel implementation. Can contain multiple space-separated values.

### Saving the execution group

An explicit `--reply-channel` must name an installed component directory (no `send.js` requirement), and this target takes precedence over the creating session. Without one, a `ZYLOS_SESSION_GROUP` with an unknown namespace or a malformed value fails without creating a task. A target need not already have messages.

For the endpoint query and its failure handling, the Origin cases, target discovery and copying Core reply-via, see [Target group and replies](../SKILL.md#target-group-and-replies).

```bash
cli.js add "Report to this group" --in "1 hour" --reply-channel telegram --reply-endpoint "-1001"
```
