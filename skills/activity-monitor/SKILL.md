---
name: activity-monitor
description: Guardian service that monitors the active runtime agent's state and automatically restarts it if stopped. Use when checking agent liveness state or understanding the auto-restart mechanism.
user-invocable: false
---

# Activity Monitor Skill

PM2 guardian service that monitors the active runtime agent's (Claude or Codex) activity state and ensures it's always running.

## When to Use

This is a **PM2 service** (not directly invoked by Claude). It runs continuously in the background.

## What It Does

1. **Activity Monitoring**: Tracks the agent's busy/idle state every second
2. **Status File**: Writes `~/zylos/activity-monitor/agent-status.json` with current state (busy/idle, idle_seconds, health)
3. **Guardian Mode**: Automatically restarts the agent if it stops or crashes
4. **Recovery Liveness Detection**: Sends C4 heartbeat probes during recovery and after restarts; healthy sessions have no periodic primary heartbeat
5. **Health Check**: Periodically enqueues system health checks (PM2, disk, memory) via the C4 control queue
6. **Daily Upgrade**: Enqueues a Claude Code upgrade via the C4 control queue at 5:00 AM local time daily (disabled by default; enable with `zylos config set daily_upgrade_enabled true`)
7. **Context Monitoring**: Receives context usage data after every turn; triggers the new-session handoff at thresholds read from `config.json` (`model_rotation_thresholds[engine][model]`) for the actual running model; defaults are 75% below 1M and 20% for 1M

## Reference Index

| When you need | Read |
| --- | --- |
| Requesting release of your own session; idle TTL, eviction and reclaim settings; reclaim and upgrade-restart checks | [references/multi-session-reclaim.md](references/multi-session-reclaim.md) |
| What the session does during a reclaim or restart check | [references/session-checks.md](references/session-checks.md) |
| Recovery of unanswered deliveries and the web tool timeout watchdog | [references/no-response-recovery.md](references/no-response-recovery.md) |
| Monitor loop and busy/idle detection, recovery probes, unhealthy message routing, machine task schedules and gates, hook entry (`main-process-check.js`), auto-approve mechanism, runtime health evidence retention | [references/guardian-internals.md](references/guardian-internals.md) |
| Adding session-start context from a component | [references/session-start-shards.md](references/session-start-shards.md) |
| Upgrade check details | [references/upgrade-check.md](references/upgrade-check.md) |

## Component startup context

For component authors adding session-start context, see
[Session-start context for components](references/session-start-shards.md).
Emitters have a fixed 5.5-second wait budget and affect startup ordering; refresh
context in the background and emit from a local cache.

## Status File Format

```json
{
  "state": "idle",
  "last_activity": 1738675200,
  "last_check": 1738675210,
  "last_check_human": "2026-02-04 20:30:10",
  "idle_seconds": 5,
  "inactive_seconds": 10,
  "source": "conv_file",
  "health": "ok"
}
```

- `state`: "busy" | "idle" | "stopped" | "offline"
- `idle_seconds`: Time since entering idle state (0 when busy)
- `source`: "conv_file" (reliable) | "tmux_activity" (fallback)
- `health`: "ok" | "unavailable" | "rate_limited" | "auth_failed" — current public health; legacy `recovering` / `down` states remain readable

## PM2 Management

```bash
# Start
pm2 start ~/zylos/.claude/skills/activity-monitor/scripts/activity-monitor.js --name activity-monitor

# Restart
pm2 restart activity-monitor

# View logs
pm2 logs activity-monitor

# Check status
pm2 list
```

## Guardian Behavior

- **Detection**: Checks if the agent is running every second
- **Restart Delay**: Waits 5 seconds of continuous "not running" before restarting
- **Recovery Prompt**: Sends catch-up message via C4 after restart

## Health Check

The activity monitor periodically enqueues system health checks via the C4 control queue.

- **Enabled**: On by default. Disable with `zylos config set health_check_enabled false`
- **Persisted state**: `~/zylos/activity-monitor/health-check-state.json` (survives restarts)

Raw `pm2 jlist` output must never enter an agent/tool transcript because it
contains each process's inherited environment.

Interval, priority, gates and the control message: see [guardian-internals](references/guardian-internals.md#health-check).

## Upgrade Check

The activity monitor runs `upgrade-check.js` once per local date at or after
06:00. `upgrade_check_enabled` defaults to `true`. It uses the resolved Origin
target runtime's missing-or-`ok` health and requires no Origin session. A mode
transition defers it; after recovery it catches up later that day. State is
persisted in `~/zylos/activity-monitor/upgrade-check-state.json`.
Each run also writes the versions it found to
`~/zylos/activity-monitor/upgrade-check-result.json`, which Dashboard reads;
`--no-notify` checks without notifying. See
[references/upgrade-check.md](references/upgrade-check.md).

## Daily Upgrade

The activity monitor enqueues a daily Claude Code upgrade via the C4 control queue.

- **Enabled**: Off by default. Enable with `zylos config set daily_upgrade_enabled true`
- **Schedule**: At or after 5:00 AM local time; catches up later the same day
- **Persisted state**: `~/zylos/activity-monitor/daily-upgrade-state.json` (tracks last upgrade date)

Timezone, priority, gates and the control message: see [guardian-internals](references/guardian-internals.md#daily-upgrade).

## Context Monitoring

Event-driven context monitoring via Claude Code's statusLine feature, replacing the old hourly polling.

- **Status file**: Writes `~/zylos/activity-monitor/statusline.json` with full context data (used_percentage, remaining_percentage, cost, session_id)
- **Log**: `~/zylos/activity-monitor/context-monitor.log`

statusLine mechanism, handoff threshold and delivery: see [guardian-internals](references/guardian-internals.md#context-monitoring).

## Memory Dream

The supervisor starts Memory Dream in a separate process at 02:00 by default.
Set `memory_dream_hour` to another whole hour in the deployment's `.env` time
zone. If the supervisor starts after that hour, it catches up once that day.
Set `memory_tidy_weekday` to choose the weekly cleanup day (default Sunday).
See [Memory Dream](../zylos-memory/SKILL.md) for the process and diagnostics.

## Daily Memory Commit

The activity monitor runs a daily git commit of the `memory/` directory.

- **Schedule**: 3:00 AM local time
- **Persisted state**: `~/zylos/activity-monitor/daily-memory-commit-state.json`

Timezone, script, deduplication and file rules: see [guardian-internals](references/guardian-internals.md#daily-memory-commit).

## Permission Auto-Approve

When Claude Code shows a permission prompt (PermissionRequest event), the `hook-auth-prompt.js` hook automatically sends an Enter keystroke to approve it.

**This is intentional by design.** Zylos operates in a full-delegation model where the machine's permissions are entirely granted to the AI agent. Auto-approving permission prompts is the expected behavior, not a security gap.

Hook flow: see [guardian-internals](references/guardian-internals.md#permission-auto-approve).

### Configuration

```bash
# Disable auto-approve (require manual confirmation)
zylos config set auto_approve_permission false

# Re-enable (default)
zylos config set auto_approve_permission true
```

Config key: `auto_approve_permission` in `~/.zylos/config.json` (default: `true`).

## Log File

Activity log: `~/zylos/activity-monitor/activity.log`
- Auto-truncates to 500 lines daily
- Logs state changes and guardian actions
