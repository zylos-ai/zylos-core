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
New delivered work before fencing cancels a voluntary release intent. Supervisor restart drops
the intent; ordinary idle TTL remains the fallback. On rejection or an unknown
result, keep the current run; do not exit or assume release succeeded.

An operator can use `zylos group stop --group <group>` to request the same
release for a non-Origin group. The supervisor selects the current run and
waits for it to finish its turn, become idle, and settle the reclaim check
even if new work arrives before fencing. Continuous work or active subagents
can keep the stop waiting, and the supervisor can still cancel it if a safety
check fails after fencing. The command waits for that run to end and free its
slot, with a 300-second default and a `--timeout` range of 1–600 seconds. On
timeout, the stop may still be waiting or may have been cancelled. Use
`--interrupt` to skip waiting for the current turn and the reclaim check.
The interrupted turn's reply may be lost.

The supervisor reads these settings from `.zylos/config.json` in
the Zylos data directory, with valid environment values taking precedence:

| Config key | Environment variable | Default |
| --- | --- | --- |
| `session_hot_ttl_seconds` | [`ZYLOS_SESSION_HOT_TTL_SECONDS`](#hot-ttl-environment-scope) | 3300 seconds |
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
scope follows the [rule below](#hot-ttl-environment-scope).
The eviction minimum remains a startup setting and requires a restart to change.

### Hot TTL environment scope

`ZYLOS_SESSION_HOT_TTL_SECONDS` must be set uniformly in the environment used
to start the Zylos services, so Dashboard and activity-monitor both inherit it.
Setting this variable only for an individual PM2 service is unsupported:
Dashboard cannot detect another service's environment, so its displayed value
and read-only state may otherwise differ from the effective reclaim setting.
After changing the variable, use a shell with the new value and without PM2
registration variables. The default Zylos agent shell is free of those
variables. Check that `env | grep -c '^pm_id='` prints `0`. From that shell, run
the following command. It removes session variables and credentials so PM2
won't copy them into the service environments.

```bash
env -u ZYLOS_RUN_ID -u ZYLOS_SESSION_GROUP -u ZYLOS_COMPONENT -u ZYLOS_SYSTEM_SEND \
  -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN \
  -u ANTHROPIC_BASE_URL -u CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC \
  -u CLAUDE_CODE_USE_BEDROCK -u CLAUDE_CODE_USE_VERTEX \
  -u CODEX_HOME -u CODEX_API_KEY -u OPENAI_API_KEY -u OPENAI_BASE_URL \
  -u GEMINI_API_KEY -u GOOGLE_GEMINI_BASE_URL -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE \
  pm2 restart zylos-dashboard activity-monitor --update-env
```

`zylos restart` alone is not enough: it restarts activity-monitor with the
caller's environment but does not restart Dashboard.

Before TTL reclaim, the session receives a one-line control that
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
again. Consecutive deferrals reaching the configured count send the owner one
alert with the group and each reason, without forcing reclaim.

A wake-up the check creates with scheduler `add` saves the session's own group
(Origin saves none and runs in Origin).

Codex does not automatically start a new turn when a background task finishes.
After deferral resets the idle clock, the session returns at the next idle check
(by default, about 55 minutes later). If the next step depends on the background
result, record it in the handoff or arrange for the task itself to send a
completion message back.

A running subagent blocks TTL reclaim and capacity eviction until its last
event is one hot TTL old. Codex hooks do not report subagent start and stop, so
a running Codex subagent may not block reclaim.

`zylos group start --group <group>` starts a group without a message. A group
already running answers `already_running`; a free slot, a slot the group itself still holds, or
a full pool with an evictable group sets the group's pending continuation and
answers `accepted`; a full pool with no evictable group answers `no_capacity`
and sets nothing. The Router then starts the group like any other continuation,
including its five-second first-start backoff. The command waits up to
`--timeout` seconds (default 60) for the run to start. If the command times
out, the accepted request stays pending. With `--evict-exempt`, the Router
applies the exemption when it acquires the slot, even after the CLI times out.
For an already-running group, the supervisor applies the requested exemption
to the current slot. A true `evictExempt` in the CLI output confirms the
requested exemption was applied.

A group started with `zylos group start --evict-exempt` is never selected to
free a slot for another group. The mark survives rotation and other restarts
that hand the held slot to the next run. Use `zylos group evict-exempt clear --group <full-group-name>`
to clear the mark while the session keeps running. The group then becomes
eligible for ordinary capacity eviction. The command returns `cleared`
(exit 0) for a running group, including if the mark was already clear, or
`not_running` (exit 6) when there is no running slot. Errors exit 1.

The mark also ends when the group's slot is released (TTL reclaim, eviction, release,
group deletion, or an expired held slot). TTL reclaim and memory-pressure
reclaim still apply to exempt groups. When every running group is exempt,
waiting groups stay queued with the usual capacity notice.

During a whole upgrade restart, groups that have been idle for at least the
capacity-eviction minimum idle time (`session_evict_min_idle_seconds`, 5 minutes
by default) can wait for their next message after the upgrade check succeeds.
Origin, groups with queued messages or active subagents, and groups with either
exemption are queued to resume. The upgrade ending carries the exemption across
the restart even if the slot's hold expires first.

A group started with `zylos group start --ttl-exempt` is skipped by idle TTL
reclaim, so it stays warm however long it is idle. Use it for a session that
must answer without a cold start, and mark only that session. Only automatic
idle TTL is skipped. The mark does not exempt the group from capacity eviction;
pass `--evict-exempt` as well for that. For an already-running group, the
supervisor applies the mark to the current slot, and a true `ttlExempt` in the
CLI output confirms it.

The mark lives on the group's occupancy row, with the same lifetime as the
eviction exemption:

- **Kept** across an upgrade restart and across other restarts that relaunch
  the group into its held slot. The ended run's slot is held for 120 seconds.
- **Lost** when the slot is released or cleared: memory-pressure reclaim,
  capacity eviction (unless also `--evict-exempt`), voluntary release,
  `zylos group delete`, `zylos group ttl-exempt clear`, or a held slot that
  expires before the group is relaunched. The next run of the group is then an
  ordinary run.

A caller that needs the group to stay resident should run
`zylos group start --group <full-group-name> --ttl-exempt` again after a loss.
On a group that is already running, the command only re-applies the mark; it
does not restart the session.

The trade-off: an exempt group keeps its slot while idle, so fewer slots remain
for other groups. After a long idle period its prompt cache has expired, and
its next message rewrites the cache for the whole context. In exchange, it
answers without a cold start.

Use `zylos group ttl-exempt clear --group <full-group-name>` to clear the mark
while the session keeps running; the result and exit codes match
`zylos group evict-exempt clear`.

Capacity eviction (a waiting group needs a slot) and memory-pressure reclaim
first send the same pre-reclaim check to the selected group, but with a
60-second acknowledgement deadline. When the deadline passes first, eviction
continues without waiting for the answer.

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

Core upgrade, `upgrade-claude` and `restart-claude` use this supervisor request
in every mode. An empty group-run snapshot completes with `done_empty`.
