# Activity Monitor: Guardian Internals

The monitor loop, restart rule and status file are described in
[SKILL.md](../SKILL.md). Busy/idle detection, recovery probes and hook-entry
process classification are maintainer material in the repository's
[docs/activity-monitor-internals.md](https://github.com/zylos-ai/zylos-core/blob/main/docs/activity-monitor-internals.md)
and [docs/status-notices.md](https://github.com/zylos-ai/zylos-core/blob/main/docs/status-notices.md).

## Unhealthy Message Routing

When health is not `ok`, C4 intake still records incoming messages as delivered. The MessageRouter returns an immediate status response for the current message when replies are enabled; `--no-reply` messages are accepted silently. If the router IPC is unavailable, `c4-receive.js` falls back to the status file and follows the same delivered/current-message behavior.

## Daily Upgrade

- **Timezone**: Loaded from `~/zylos/.env` `TZ` field, falls back to `process.env.TZ`, then `UTC`
- **Gated by target runtime**: Only for a resolved Claude target with missing or `ok` health; no Origin session is required
- **Mode transition**: Deferred while a mode switch is in progress
- **Gated by config**: Only enqueued when `daily_upgrade_enabled` is `true` in config
- **Once per day**: Checks local date to avoid duplicate enqueues

The control message instructs Claude to use the `upgrade-claude` skill, which handles idle detection, `/exit`, upgrade, and automatic restart.

## Context Monitoring

- **New-session handoff** at the threshold configured via `model_rotation_thresholds[engine][model]` in `config.json`: Enqueues the new-session trigger. The actual session model and context window select the value, including group overrides. Missing values default to 75% below 1M and 20% for 1M.

## Daily Memory Commit

- **Timezone**: Same as daily upgrade (from `~/zylos/.env` TZ)
- **Script**: Calls `zylos-memory/scripts/daily-commit.js` directly (no C4, no Claude needed)
- **Once per day, also when it fails**: Date-based deduplication. A failed run is recorded for the day (`last_status: "failed"`, `last_error` truncated) and the next attempt is the next day, not the next round
- **Idempotent**: If no memory changes exist, the script skips the commit
- **Large files**: Files over 50 MB are left out of the commit (untracked ones stay untracked, later changes to tracked ones are not committed) and listed in the activity monitor log
- **Temporary files**: The snapshot excludes additions and edits, including staged content, and records deletions of tracked temporary files.

## Hook Entry: Pane Main Process Only

Every Claude and Codex hook and the statusLine command that zylos installs, including component SessionStart shards, runs through `hook-entry.js`, which lets only the run's pane main process reach the target. A child runtime started inside a session (an upgrade evaluation, an agent's `claude -p` or `codex exec`, in either runtime's pane) fires the same hooks, but when the entry can tell it is another process nothing runs: no activity, health or status write, no queue entry, no keystroke, no READY. When the entry cannot tell, the hook runs as before and the entry logs the reason to `~/zylos/activity-monitor/hook-activity-errors.log`.

To see how the entry classifies a session, run this read-only check from the session's shell tool. It reads process information, the pane-process record and the tmux pane pid only; it writes no file and enqueues nothing:

```bash
node ~/zylos/.claude/skills/activity-monitor/scripts/main-process-check.js
```

It prints `determinable`, `mainProcess`, `verdict`, `reason` and the basis (trigger process, record, tmux pane pid, and `tmuxPaneCheck`: what the supervisor's READY check would conclude).

## Permission Auto-Approve

Only the pane main process's PermissionRequest hook is answered. A child runtime's permission prompt (for example from `claude -p` started inside the session) is never answered from the session pane.
