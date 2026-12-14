# Activity Monitor: Guardian Internals

The monitor loop, restart rule and status file are described in
[SKILL.md](../SKILL.md). Busy/idle detection, recovery probes and hook-entry
process classification are maintainer material in the repository's
[docs/activity-monitor-internals.md](https://github.com/zylos-ai/zylos-core/blob/main/docs/activity-monitor-internals.md)
and [docs/status-notices.md](https://github.com/zylos-ai/zylos-core/blob/main/docs/status-notices.md).

## Unhealthy Message Routing

When health is not `ok`, C4 intake still accepts incoming messages and commits them as `pending`. It never rejects them or marks them delivered. The MessageRouter's answer decides only whether the sender gets a generic queue notice. A message with a reply address can also start a user-message recovery check, and failed authentication gets a background authentication check. The dispatcher holds the queued messages without spending retries while the runtime is unhealthy, and delivers them after recovery. The comm-bridge [Health & Status](../../comm-bridge/SKILL.md#health--status) section and [c4-receive](../../comm-bridge/references/c4-receive.md) describe the notice rules and the fallback used when the router IPC is unavailable.

## Daily Upgrade

- **Timezone**: Loaded from `~/zylos/.env` `TZ` field, falls back to `process.env.TZ`, then `UTC`
- **Gated by target runtime**: Only for a resolved Claude target with missing or `ok` health; no Origin session is required
- **Mode transition**: Deferred while a mode switch is in progress
- **Gated by config**: Only enqueued when `daily_upgrade_enabled` is `true` in config
- **Once per day**: Checks local date to avoid duplicate enqueues

The control message instructs Claude to use the `upgrade-claude` skill, which handles idle detection, `/exit`, upgrade, and automatic restart.

## Context Monitoring

- **New-session handoff** at the threshold configured via `model_rotation_thresholds[engine][model]` in `config.json`: Enqueues the new-session trigger. The actual session model and context window select the value, including group overrides. Missing values default to 75% below 1M and 20% for 1M.

For Claude, Zylos measures input tokens as a percentage of the full model window. A sample with missing token or window data leaves usage unknown and cannot trigger rotation. A 1M window reaches the 20% default at 200K input tokens. A 200K window reaches its 75% default at 150K. With its default auto-compaction window, a 200K Claude session uses the same denominator in Claude Code and Zylos.

Claude Code 2.1.336 and later report their auto-compaction window in the native percentage when auto-compaction is enabled. Zylos estimates that window as input tokens × 100 ÷ native percentage and subtracts about 33K tokens to estimate the trigger. A 400K window typically triggers compaction around 367K tokens. A usable sample reflects changes made with `/autocompact`. Claude Code can compact at a different point, and a full-window native percentage can also mean auto-compaction is off. Before 2.1.336 the native percentage used the full model window, so those samples cannot estimate a custom compaction trigger. [Claude Code model configuration](https://code.claude.com/docs/en/model-config#context-window-and-auto-compaction) · [Claude Code status line](https://code.claude.com/docs/en/statusline#context-window-fields)

Dashboard and CLI threshold saves explain when no matching live sample supports an estimate. A threshold above the estimated trigger stays valid. Supervisor records `rotation_threshold_above_compaction` in its diagnostics when a session enters that condition.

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
