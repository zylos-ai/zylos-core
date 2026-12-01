# Activity Monitor: Multi-session Reclaim

## Multi-session Reclaim Configuration

A multi-session agent may request release of its own run when its conversation
reaches a natural stopping point, without a minimum idle period. In uncertain
conversations, leave release to idle TTL. Use the installed absolute path to
`node ~/zylos/.claude/skills/activity-monitor/scripts/supervisor-request.js request-release --json`
(expand `~/zylos` to the actual installation directory), inheriting
`ZYLOS_SESSION_GROUP` and `ZYLOS_RUN_ID`; never supply another group's identity.
An `ok:true` response registers a group/run-scoped in-memory intent. Finish
the current turn. Once the session is idle and no subagent is running, the
supervisor sends the pre-reclaim handoff check and reclaims the session after
the check settles.
New delivered work before fencing cancels the intent. Supervisor restart drops
the intent; ordinary idle TTL remains the fallback. On rejection or an unknown
result, keep the current run; do not exit or assume release succeeded.

The supervisor reads these settings from `.zylos/config.json` in
the Zylos data directory, with valid environment values taking precedence:

| Config key | Environment variable | Default |
| --- | --- | --- |
| `session_hot_ttl_seconds` | [`ZYLOS_SESSION_HOT_TTL_SECONDS`](https://github.com/zylos-ai/zylos-core/blob/main/README.md#idle-reclaim-environment) | 3300 seconds |
| `session_evict_min_idle_seconds` | `ZYLOS_SESSION_EVICT_MIN_IDLE_SECONDS` | 300 seconds |
| `session_reclaim_defer_alert_count` | `ZYLOS_SESSION_RECLAIM_DEFER_ALERT_COUNT` | 4 requests |

Values must be positive safe integers. An invalid environment value falls back
to the config file; an invalid or missing config value falls back to the default.
Hot TTL refreshes on each Supervisor round. The deferral alert count is read
fresh when a deferral is requested. Dashboard's global idle-reclaim
setting accepts 5–1440 whole minutes and writes seconds through the existing
config lock; the next TTL check uses the saved value without a restart. Existing
positive second values remain valid. The page is editable in native single and
multi mode. It is read-only before migration or when the environment variable
is present, and displays the effective
value (including fallback when that environment value is invalid). The environment
scope follows the [authoritative README rule](https://github.com/zylos-ai/zylos-core/blob/main/README.md#idle-reclaim-environment).
The eviction minimum remains a startup setting and requires a restart to change.

Both TTL and capacity eviction use the latest C4 message, runtime creation,
same-run reclaim cancellation reset, or session activity (hooks/transcript).
Missing or non-finite session activity is ignored. TTL waits for the configured
interval after that latest activity.

Each migrated session receives a single check bound to its current run before
TTL reclaim. The control requires idle and has a 5-minute acknowledgement
deadline. The one-line control
names the idle reclaim check in
[Reclaim and restart checks](session-checks.md), which holds what
the session does during every reclaim and restart check. Only that idle check
offers a deferral (`supervisor-request.js defer-reclaim`). The command derives
the session group and run ID from the current environment and uses the
existing supervisor socket.
It rejects missing preparation, a different run, an already-started reclaim,
a capacity check past its response deadline, or a pending restart.
An accepted request cancels this reclaim or eviction preparation and resets the
idle clock immediately. TTL and eviction ordering both use this reset; the group
must become idle for the configured eviction minimum before it can be selected
again. Consecutive request counts and reasons live only in memory; a supervisor
restart loses them.

A wake-up the check creates with scheduler `add` saves the session's own group
(Origin saves none and runs in Origin).
Reclaim begins once the check is terminal (acknowledged, timed out,
superseded, failed or cancelled) and the same run is idle.

Once the same run is preparing for TTL reclaim, its own preparation activity
does not restart or cancel that preparation; a new C4 message still cancels it.
Completed preparation stays pending until the same run is idle, without restarting TTL or sending further preparation controls.
This behavior is unchanged when no deferral was requested. An accepted deferral
cancels the current preparation; after the fresh idle interval, the next check
starts a new preparation. Capacity eviction keeps its existing ordering by idle
time. Consecutive deferrals reaching the configured count send the owner one
alert with the group and each reason, without forcing reclaim. Dispatching a new
incoming message to the group clears the count and permits another alert after
another full sequence. Actual reclaim or a new run also clears the count.

Codex does not automatically start a new turn when a background task finishes.
After deferral resets the idle clock, the session returns at the next idle check
(by default, about 55 minutes later). If the next step depends on the background
result, record it in the handoff or arrange for the task itself to send a
completion message back.

Subagent events with `agent_id` are tracked separately for the current run and
session as `activeSubagents` and `lastSubagentActivityAt`. A started, unended
child blocks TTL and capacity eviction while its last event is less than one
hot TTL old; at the TTL boundary it stops blocking. Child events also advance
the reclaim activity clock, including the eviction minimum idle interval.
They never change the main agent's `state`, `idleSince`, `tools`, or
`lastActivityAt`, so require-idle delivery still uses only main-agent state.
Child hook `transcript_path` is not treated as proof of an independent child
transcript; no additional child transcript scanner changes reclaim activity.
During TTL preparation, child activity is masked just like the preparing
session's own activity: completed preparation is retained until children stop
being active and the main agent is idle, without further preparation controls.
Its cutoff remains available through the fence's final child-activity recheck
and is cleared when reclaim completes; ordinary recent child activity still
resets eligibility even if the child stops between observations.
Other reclaim reasons are unchanged. Codex facts use the same reader when
supplied, but current Codex hook subscriptions lack SubagentStart/Stop, so
complete native child lifecycle coverage is not available from that source.

Capacity eviction skips even idle sessions whose latest activity is less than
`session_evict_min_idle_seconds` ago. At the boundary they become eligible for
the existing LRU selection; if all are too recent, new groups wait in the queue.
After a Claude/Codex main turn closes, the existing three-second quiet threshold
still applies. AGY keeps its native statusLine and 500ms idle stability rule.

Capacity eviction (a waiting group needs a slot) and memory-pressure reclaim
first send the same pre-reclaim check to the selected group: bound to the
current run, require-idle, with the ack suffix, but with a 60-second ack
deadline. No fence is written while that check is pending
or running. Once it is terminal, the group is evicted when the same run is
still idle; when the deadline passes first, eviction continues without waiting
for the answer. A new C4 message, a replaced run, or session or child activity
after the deadline abandons that group's eviction, and candidates are selected
again by the usual rules; the check's own activity up to its deadline is
ignored. Each selected group gets one check, and while it waits it counts
toward the slots being freed, so no further group is asked meanwhile. A
delivered but unanswered check holds the fence as in-flight work until C4
expires it at the same deadline.

An upgrade restart (`restart_all`) sends each running session listed in the
request, Origin included, its own check control before that session's fence:
the [upgrade restart check](session-checks.md), opening with the upgrade as the reason, bound to the
current run, with the ack suffix and a 60-second ack deadline. Unlike the
reclaim checks it is not require-idle: it is delivered at once even while the
session is busy, and the restart itself still waits for the session to be idle.
The check names any background work that will be interrupted so the next
session can rerun or check it; it offers no deferral. The restart begins once
the check is terminal or the deadline passes. New
activity does not cancel it, since the upgrade must restart every listed run.
Each run is asked once, including when a busy session cancels and the restart
begins again, and sessions do not wait for each other's answers. A run that
cannot be bound as a target gets no check, and missing reclaim dependencies
stop the restart before any check is sent.

Core upgrade, `upgrade-claude` and `restart-claude` use this supervisor request
in every mode. An empty group-run snapshot completes with `done_empty`.
