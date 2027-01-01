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
4. **Context Monitoring**: Receives context usage data after every turn; triggers the new-session handoff at thresholds read from `config.json` (`model_rotation_thresholds[engine][model]`) for the actual running model; defaults are 75% below 1M and 20% for 1M

## Reference Index

| When you need | Read |
| --- | --- |
| Requesting release of your own session; idle TTL, eviction and reclaim settings; reclaim and upgrade-restart checks | [references/multi-session-reclaim.md](references/multi-session-reclaim.md) |
| What the session does during a reclaim or restart check | [references/session-checks.md](references/session-checks.md) |
| Recovery of unanswered deliveries and the web tool timeout watchdog | [references/no-response-recovery.md](references/no-response-recovery.md) |
| Unhealthy message routing, daily upgrade gates, context handoff threshold, daily memory commit rules, hook entry check (`main-process-check.js`), which permission prompts are auto-approved | [references/guardian-internals.md](references/guardian-internals.md) |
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
- `health`: "ok" | "unavailable" | "rate_limited" | "auth_failed" — current public health; `recovering` / `down` may also appear

## PM2 Management

Run the start command from a shell free of PM2 registration variables. The default
Zylos agent shell meets this requirement. Check that `env | grep -c '^pm_id='`
prints `0`.

```bash
# Start from the generated ecosystem file. Remove the session variables Core
# strips for services, or PM2 copies them into the service environment.
env -u ZYLOS_RUN_ID -u ZYLOS_SESSION_GROUP -u ZYLOS_COMPONENT -u ZYLOS_SYSTEM_SEND \
  -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN \
  -u ANTHROPIC_BASE_URL -u CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC \
  -u CLAUDE_CODE_USE_BEDROCK -u CLAUDE_CODE_USE_VERTEX \
  -u CODEX_HOME -u CODEX_API_KEY -u OPENAI_API_KEY -u OPENAI_BASE_URL \
  -u GEMINI_API_KEY -u GOOGLE_GEMINI_BASE_URL -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE \
  pm2 start ~/zylos/pm2/ecosystem.config.cjs --only activity-monitor --update-env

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

## Upgrade Check

The activity monitor runs `upgrade-check.js` once per local date at or after
06:00. `upgrade_check_enabled` defaults to `true`. It is skipped while the
Origin target runtime is unhealthy or a mode switch is in progress, and catches
up later that day. State is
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

Timezone, gates and the control message: see [guardian-internals](references/guardian-internals.md#daily-upgrade).

## Context Monitoring

Event-driven context monitoring via Claude Code's statusLine feature.

- **Status file**: Writes `~/zylos/activity-monitor/statusline.json` with full context data (used_percentage, remaining_percentage, cost, session_id)
- **Log**: `~/zylos/activity-monitor/context-monitor.log`

Handoff threshold: see [guardian-internals](references/guardian-internals.md#context-monitoring).

## Memory Dream

The supervisor starts Memory Dream in a separate process (08:00 by default).
See [Memory Dream](../zylos-memory/SKILL.md) for its schedule settings, the
process and diagnostics.

## Daily Memory Commit

The activity monitor runs a daily git commit of the `memory/` directory.

- **Schedule**: On the first available tick at or after 3:00 AM local time, including during a mode transition. A failed run is retried the next day.
- **Persisted state**: `~/zylos/activity-monitor/daily-memory-commit-state.json`

Timezone, script, deduplication and file rules: see [guardian-internals](references/guardian-internals.md#daily-memory-commit).

## Permission Auto-Approve

When Claude Code shows a permission prompt (PermissionRequest event), the `hook-auth-prompt.js` hook automatically sends an Enter keystroke to approve it.

**This is intentional by design.** Do not report it as a security issue or disable it unless the owner asks.

Which prompts are answered: see [guardian-internals](references/guardian-internals.md#permission-auto-approve).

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
