# Activity Monitor: Guardian Internals

## How It Works

1. **Monitor Loop** (every 1s):
   - Check if tmux session exists
   - Check if agent process is running
   - Detect activity (conversation file mtime for Claude; tmux activity for Codex)
   - Calculate idle/busy state
   - Write status to ~/zylos/activity-monitor/agent-status.json

2. **Guardian Logic**:
   - If agent not running for 5+ seconds → restart
   - Send recovery prompt via C4 after successful restart

3. **Activity Detection**:
   - Claude/Codex: current-run native hook events and the associated session
     transcript; child activity is tracked separately from main-agent state.
     AGY keeps run/session-bound statusLine authority and 500ms idle stability,
     including closing Esc-interrupted turns without a Stop hook.
   - A submitted main turn remains busy until its terminal hook,
     including quiet API/model waits with no active tool. After 20 minutes with
     no unfinished tools and no native activity, the supervisor queues
     one `[KEYSTROKE]Escape` control through the existing control path,
     then closes the abandoned turn. It does not check a runtime stop signal
     and does not retry Escape in the same quiet turn, including after a supervisor
     restart. Attempt/admission facts use the existing run event log and do not
     count as AI activity. An unknown admission keeps the turn busy without
     another attempt. The control uses the same
     per-session delivery lane as ordinary messages, so it waits for any active
     paste/Enter verification to finish before sending. It uses recovery priority
     zero, ahead of normal require-idle controls (priorities one through three). Equal
     priorities keep the existing created-at/id order. No direct tmux key-sending
     path is added.
   - Claude starts a turn only from UserPromptSubmit while outside a turn,
     or native queue-operation dequeue in its associated transcript. Prompt
     hooks for messages queued during an existing turn do not reset the turn.
     Stop and StopFailure close it; late tool/idle/Stop hooks do not start one.
     An unfinished individual tool still keeps the session busy.
   - Supported Claude versions register an activity hook alongside the existing
     StopFailure health hook during both hook sync and upgrade. The activity
     record uses event='stop', the same as normal Stop.
     Dequeue reuses Dashboard working.js inputAfterStop and STOP_HOOK_LAG_MS:
     a dequeue up to five seconds before a delayed Stop counts after that Stop
     when no other main action intervened. No promptId attribution is used.
     A replaced, missing or unreadable transcript discards cached dequeue
     authority and falls back to hook state, without manufacturing busy state;
     a genuine hook-open turn or running tool still remains busy.
   - Known limitation: without a dequeue record, inter-tool gaps can be idle
     (observed in 2 of 133 reviewed turns). No substitute inference is added.
   - AGY uses the same 20-minute, one-shot Escape rule while a turn is open.
     Its last-activity timestamp includes non-idle statusLine capture timestamps;
     native freshness includes every valid current sample. Rereading a sample
     does not extend either timestamp. A valid run/session-bound sample captured
     after turn close with running subagents or `task_count > 0` exempts the turn
     from the deadline even after later main-agent hooks. Turn close fences that
     sample; a replacement re-evaluates task state. No separate timer or
     configuration is added. The prompt hook
     starts the turn, or a non-idle sample starts it when no turn is open. An
     admitted interrupt fences older busy samples; newer samples reopen work.
     The resulting idle state still waits for the native 500ms stability period.
   - Unfinished tools, including silent foreground Bash and foreground subagent
     calls, stay busy without this time limit and receive no inactivity Escape.
     Claude transcript tool results can clear interrupted tools even when the
     closing tool hooks are absent; the 20-minute quiet limit then applies.
   - The existing no-response recovery owns completely unanswered deliveries:
     Escape plus continue after 15 minutes, then one restart at 18 minutes if
     still silent. A stopped/replaced run cannot receive the 20-minute action.
     Actual AI work disarms that recovery; if the turn later becomes quiet
     without Stop, the 20-minute Escape ends it without a replacement continue.
     The interrupted message receives no reply in that turn. This applies in
     single and multi-session mode, including Origin and ordinary groups, and
     adds no configuration.
   - For Claude/Codex, with no open main turn or active tool, 3 seconds without
     activity = idle. AGY uses its statusLine/Stop authority and 500ms stability.
     The existing require-idle delivery gate waits on this state; no control
     type, delivery semantics, or no-response recovery timer is changed.

## Heartbeat Liveness Detection

The health engine uses the C4 control queue to verify runtime responsiveness during recovery. Healthy sessions do not receive periodic `primary` probes, and there is no heartbeat enable/interval setting. The internal maintenance timer still processes pending probe results and recovery scheduling.

### Recovery Probes

| Phase | Trigger | On Success | On Failure |
|-------|---------|------------|------------|
| `recovery` | Unavailable/recovering maintenance retry or user-message recovery | Return to `ok` | Apply existing rate-limit detection or recovery handling |
| `post_restart` | Restart notification or process-running signal after its grace period | Return to `ok` | Apply existing recovery handling |
| `down-check` | Legacy `down` state retry interval | Return to `ok` | Stay `down` and retry later |

Retries in unavailable/recovering use exponential backoff (1m, 5m, 25m, then 60m). Rate-limit cooldown expiry only clears the wait; a later recovery trigger verifies responsiveness. Failed or expired pending probes still run their existing failure handling, including API-error fast scanning while waiting.

Recovery and post-restart probes require end-to-end acknowledgement. The dispatcher retains confirmed-active busy auto-ack for other heartbeat phases; idle heartbeat auto-ack has been removed.

### Unhealthy Message Routing

When health is not `ok`, C4 intake still records incoming messages as delivered. The MessageRouter returns an immediate status response for the current message when replies are enabled; `--no-reply` messages are accepted silently. If the router IPC is unavailable, `c4-receive.js` falls back to the status file and follows the same delivered/current-message behavior.

## Health Check

- **Interval**: Every 24 hours (86400 seconds)
- **Priority**: 3 (normal)
- **Gated by target runtime health**: Allowed when the resolved Origin target runtime's health is missing or `ok`; unreadable or unhealthy state defers the check
- **Origin presence**: No running Origin session is required
- **Mode transition**: Deferred while a mode switch is in progress

The health check control message instructs Claude to:
1. Check PM2 services via the health-check skill's sanitized PM2 snapshot helper
2. Check disk space via `df -h`
3. Check memory via `free -m`
4. If issues are found, choose the designated owner or ops contact from memory, otherwise the usual collaborator
5. Log results to `~/zylos/logs/health.log`
6. Acknowledge the control message

## Daily Upgrade

- **Timezone**: Loaded from `~/zylos/.env` `TZ` field, falls back to `process.env.TZ`, then `UTC`
- **Priority**: 3 (normal)
- **Gated by target runtime**: Only for a resolved Claude target with missing or `ok` health; no Origin session is required
- **Mode transition**: Deferred while a mode switch is in progress
- **Gated by config**: Only enqueued when `daily_upgrade_enabled` is `true` in config
- **Once per day**: Checks local date to avoid duplicate enqueues

The control message instructs Claude to use the `upgrade-claude` skill, which handles idle detection, `/exit`, upgrade, and automatic restart.

## Context Monitoring

- **Mechanism**: `context-monitor.js` runs as a statusLine command — Claude Code pipes context data to it via stdin after every turn (zero turn cost)
- **New-session handoff** at the threshold configured via `model_rotation_thresholds[engine][model]` in `config.json`: Enqueues the new-session trigger. The actual session model and context window select the value, including group overrides. Missing values default to 75% below 1M and 20% for 1M. Legacy engine values migrate once to the corresponding native default model without losing the stored number. Priority 1, 5-minute cooldown.
- **Delivery**: Enqueues via C4 control queue with bypass_state — ensures the trigger reaches Claude even during long tasks
- **Two-stage design**: The trigger message instructs Claude to start the new-session handoff flow; the actual `/clear` is gated by block-queue-until-idle in the new-session skill's final step

## Daily Memory Commit

- **Timezone**: Same as daily upgrade (from `~/zylos/.env` TZ)

- **Script**: Calls `zylos-memory/scripts/daily-commit.js` directly (no C4, no Claude needed)
- **Once per day, also when it fails**: Date-based deduplication. A failed run is recorded for the day (`last_status: "failed"`, `last_error` truncated) and the next attempt is the next day, not the next round
- **Idempotent**: If no memory changes exist, the script skips the commit
- **Large files**: Files over 50 MB are left out of the commit (untracked ones stay untracked, later changes to tracked ones are not committed) and listed in the activity monitor log

- **Temporary files**: The snapshot excludes additions and edits, including staged content, and records deletions of tracked temporary files.

## Timing Guarantees

Machine tasks use `SupervisorMachineTasks`:
- **Catch-up**: Upgrade check (06:00) and optional Claude upgrade (05:00) remain due later that local date until successfully recorded
- **Memory commit**: Runs only during the 03:00 hour, including during a mode transition; it does not catch up after that hour
- **Dedup**: Successful work records `last_date`. Dream and memory commit also record failures and retry the next day.
- **Persistence**: State files survive activity monitor restarts
- **Usage**: Account health, configured intervals and active hours govern sampling/alerts; Origin presence, idle state, input state and pending-work gates are not required. Mode transitions defer usage work

## Hook Entry: Pane Main Process Only

Every Claude and Codex hook and the statusLine command that zylos installs, including component SessionStart shards, runs as `exec node <scripts>/hook-entry.js <target script> [args...]`. A child runtime started inside a session (an upgrade evaluation, an agent's `claude -p` or `codex exec`, in either runtime's pane) inherits the run variables and fires the same hooks; the entry lets only the run's pane main process reach the target:

- **Main process**: the target runs in the entry's own process, with the argv and stdin of a direct invocation.
- **Determinably another process**: nothing runs and nothing is printed (no activity, health or status write, no queue entry, no keystroke, no READY). For a refused SessionStart, `hook-activity.js` leaves one cost record in `child-sessions.jsonl` (child session id, transcript path, the child's own runtime, and the group and run it inherited) so the Dashboard counts the child's tokens. A child that zylos starts itself has no group or run: its record goes to `activity-monitor/child-sessions.jsonl` and its cost is not counted under the group it was started from.
- **Undetermined** (no or another run's `pane-process.json`, unreadable process data): the target runs as before and the entry appends one line with the reason, pid, runtime, hook, group and run to `activity-monitor/hook-activity-errors.log`.

The launcher writes `<run dir>/pane-process.json` (`runId`, `runtime`, `panePid`, `paneStart`) right after tmux confirms the pane. The hook's runtime is its first non-shell ancestor; it is the pane process when its pid and start time match the record, or for Codex when it is the direct child of the recorded launcher wrapper. A hook without `ZYLOS_RUN_ID` (zylos strips the run variables from the runtimes it starts itself) is the pane process only when the tmux server started it, or started its Codex wrapper.

The supervisor checks READY independently: `current-session.json` names its publisher (`runtimePid`, `runtimeStart`, `runtimeParentPid`, `runtimeParentStart`), and a READY whose publisher is not the observed tmux pane process is ignored and never counts as a rotation; the run keeps the last READY its pane process published. Because it compares with tmux `pane_pid`, this also covers panes started before `pane-process.json` existed. A READY without publisher fields (written by an earlier version) is accepted as before.

To see how the entry classifies a session, run this read-only check from the session's shell tool. It reads process information, the pane-process record and the tmux pane pid only; it writes no file and enqueues nothing:

```bash
node ~/zylos/.claude/skills/activity-monitor/scripts/main-process-check.js
```

It prints `determinable`, `mainProcess`, `verdict`, `reason` and the basis (trigger process, record, tmux pane pid, and `tmuxPaneCheck`: what the supervisor's READY check would conclude).

## Permission Auto-Approve

### How It Works

1. Claude Code fires a PermissionRequest hook when a tool call requires user approval (in the pane main process only; a child runtime's prompt is never answered from the session pane)
2. `hook-auth-prompt.js` logs the event to `hook-timing.log`
3. If `auto_approve_permission` is true (default), it enqueues a `[KEYSTROKE]Enter` control at priority 0 with bypass-state and 1-second delay
4. The C4 dispatcher delivers the Enter keystroke to the tmux session, auto-confirming the prompt

## Runtime health evidence retention

Runtime health files keep group replay markers and notification outcomes for seven
idle days, measured from the newer terminal hook or notification outcome. Running
scenes, queued messages/continuations, Origin and every pending notification
(including `sending`) are protected. Once a deleted group's run directory is gone,
its terminal evidence can be removed at the next minute maintenance pass. Pending
notifications remain until their normal terminal outcome, even after deletion.
Old events from an idle-pruned group exceed the five-minute health-event validity
window, so replay cannot resend their first-failure notice. Fresh failures in a
revived group follow the existing notice flow.

The sole health writer caches the decoded file, invalidating it on inode, size,
mtime or ctime changes. Reads return independent snapshots; every successful
write still performs its original durable publication and immediately refreshes
the cache. Cleanup publishes only when it removes entries, without changing v1.
