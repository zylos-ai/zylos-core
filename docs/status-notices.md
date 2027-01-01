# Runtime status notices

Complete scenario and bilingual-message reference:
[Current notice behavior](current-notice-behavior.md).

## System alert destinations

User alerts go to the configured `alert_target`. They include repeated session
failures, messages queued while a runtime is unavailable, user-facing
[terminal delivery alerts](../skills/comm-bridge/references/delivery-failure-receipts.md#unconfirmed-delivery-alerts),
run-ending reconciliation failures with a retained or deleted session,
failures to read configuration at startup, and sandbox component service
restarts abandoned after 10 minutes of failures following an upgrade.
Component owner notices and
requests for component upgrade approval or instance settings also use this route.
If the destination is unset or sending definitely fails,
Core uses Dashboard Origin. If delivery is unconfirmed, Core stops sending.

Operational alerts are off by default. Run
`zylos config set ops_alerts true` to use the same destination and
fallback as user alerts. Use `zylos config get ops_alerts` to read the
stored value and `zylos config unset ops_alerts` to restore the default.
An absent or invalid value uses the default. Core treats an unspecified or
unrecognized alert audience as operational. Some
[unconfirmed delivery alerts](../skills/comm-bridge/references/delivery-failure-receipts.md#unconfirmed-delivery-alerts)
are operational.

## Long waits and chat channel outages

The owner gets one summary when incoming messages have been waiting for
delivery for 25 minutes by default. It gives the count and arrival time of
the oldest message. The summary includes paused conversations. It covers
messages with a reply address that are still pending. Scheduled tasks are
excluded. The notice can appear again once the overdue queue clears or the
supervisor restarts. The wait threshold follows the configured maximum queue
age, minus five minutes for ages over ten minutes or half the maximum for
shorter ages.

If the sandbox that runs an installed chat channel component's service fails to start,
the owner gets a notice that sending and receiving through that channel is
temporarily unavailable. The notice is limited to once every 24 hours per
component, subject to concurrent startup attempts. A successful start
resets the cooldown.

## Failure replies

For an eligible StopFailure hook or recorded Codex turn failure from the current
runtime, AM stores health and a pending first-failure reply in one atomic
file for the active credential. The built-in login uses `activity-monitor/runtime-health/<runtime>.json`,
and each saved credential uses `activity-monitor/runtime-health/<runtime>.<credential ID>.json`. At failure receipt it freezes the latest inbound conversation
in `running` or `delivered` with a reply endpoint.
This is the reviewer-selected latest-row policy, not proof that one prompt belongs
to one message or that a `running` input has already been submitted.
Input that arrives during an outage stays `pending` until it is delivered; it is
not a first-failure candidate while it waits.
The dispatcher remains the writer of `delivered` through `markDelivered()`.
Control messages and inputs without reply endpoints are excluded. Sending never
retargets the frozen original channel and endpoint. No delivery table is created.

Old or malformed failures and hook failures from before a confirmed recovery do not create
new first-failure intents. Billing errors require a verified full quota window
or an explicit quota diagnostic before claiming exhausted quota; otherwise they
get factual billing-error copy. Authentication, model, service and unknown
failures receive their corresponding factual first reply. These replies do not
by themselves establish persistent unavailability.

AM starts a bounded child worker for external sends, so channel I/O does not
block the AM event loop. The first-failure cooldown is keyed by channel,
normalized endpoint, session group, runtime, health and reason. The inbound queue
notice has a separate cooldown (see below). AM owns the pending reply state;
channel I/O stays outside its event loop. A pending first reply may be lost in a
crash. While the runtime remains unavailable or its authentication remains
failed, the next inbound message still gets the queue notice unless that
conversation's queue-notice cooldown is active.

## Inbound replies

C4 does not reject input while the activity monitor reports the target runtime
as unavailable or its authentication as failed. It commits the message as
`pending`, and the dispatcher delivers it after recovery. After the commit, C4
sends a generic queue notice to the incoming channel and endpoint. The notice
says the message was received, is queued and does not need to be resent. No
notice is sent for `--no-reply` or scheduler input, input without a reply
endpoint, during a mode transition, when the target runtime or its health record
is unknown, or while the runtime is only rate-limited. The cooldown key is the
channel and the normalized endpoint. That endpoint keeps the conversation root
and thread but omits individual message, parent and request identifiers. The key
does not include health or reason, so a change of failure inside the cooldown
does not produce a second queue notice.

A durable 600-second reservation precedes each send. Confirmed success retains
600 seconds measured from completion. A failure known to occur before starting
a sender releases the reservation so a later input can try again. There is no retry loop.

A timeout, sender failure after launch, or process death during sending leaves
the result uncertain. C4 retains the existing cooldown reservation instead of
clearing it. A new inbound request may produce a notice after that reservation
expires; there is no permanent per-episode suppression. A first-reply send is
not automatically retried. Diagnostic attempts are appended to
`activity-monitor/status-notices.log`, rotated at 100 KB. This log does not
participate in resend decisions. No attempt table is created.

Legacy cooldown rows retain their original expiration. Their remaining window
is honored even when endpoint metadata was stored in a different order. These
historical reservations are not reclassified as verified delivery evidence.

An outbound audit row is not delivery confirmation. The generic sender timeout
cannot prove a channel child stopped; that uncertainty does not authorize a
second send. A request that failed during a turn is not replayed automatically.

## Health evidence

Supported Claude hooks append sanitized health events to the existing
`tool-events.jsonl` stream. AM validates the managed tmux pane's Claude PID
and session ID. There is no process-start, generation-file or launch
environment token. The synchronous terminal-event timestamp contract determines
ordering: events at or before verified recovery are rejected; a strictly newer
failure in the same process/session can establish a new outage. A previous prompt
ID or recovery record must not permanently suppress subsequent turns.

A valid Stop while health is already OK establishes Hook authority. A conflicting
screen-only rate-limit observation is recorded but does not change health. Stop
does not itself clear an existing outage. SessionStart, UserPromptSubmit and
tool completion do not prove recovery.
Old Hook authority does not carry into another session or process.

Only rate_limit and authentication_failed directly establish corresponding
persistent states. Other error categories remain diagnostic unless the existing
recovery policy establishes unavailability. The status-line producer separately
captures sanitized quota snapshots with verified session and process
proof and receipt time. Hook collection freezes a matching snapshot no older
than 60 seconds into its event; AM never classifies an old failure using a newer
snapshot. Missing, stale or mismatched snapshots retain neutral wording.

Classification checks structured error type and proven exhausted five-hour/seven-day
windows before text refinement, including warning/temporary/excluded diagnostic
matches. Both full windows use the later valid
reset; if either full window has no reset, no time is claimed. Expired reset
values are not displayed. Windows below 100% do not prove a model quota.

The 33 source cases are matched only against bounded Hook diagnostic fields in
memory. Exact rule ID/kind, rather than raw diagnostic or assistant text, is
saved. Error details take precedence; unknown/oversized details do not cause
the matcher to mine unrelated assistant prose. Positive model/credits/cap text
refines only structured rate_limit or billing_error failures. Unmatched rate
limits remain neutral; an unproven billing error receives billing-error wording
without claiming quota exhaustion. Other structured errors select their factual
template independently of the historical quota text rules.
See [matching rules](health-notice-matching.md) for all diagnostic cases.

Health and pending reply state live in
`activity-monitor/runtime-health/<runtime>.json` for the built-in login, and in
`<runtime>.<credential ID>.json` in the same directory for a saved credential.
Each file is atomically published using temp-file, fsync and rename.
Processing a Stop or StopFailure hook or a recorded Codex turn failure saves a
single `received_at` high-water mark in the same write.
Only strictly newer terminal events can be processed; event IDs are diagnostic
only. SessionStart and UserPromptSubmit do not advance this marker. No event-ID
set is retained.
The five-minute freshness and process checks still apply. Equal timestamps,
replays and sufficiently backward clock steps can suppress an event; this is
an accepted simplicity tradeoff, with screen detection remaining the fallback.
Health is committed before the event-stream cursor advances so a restart,
cursor reset or rotation replay is handled by the durable time marker.

### Health file contract

The persisted format is `v: 1` with a `runtime` that holds only the engine name,
without the credential ID in a saved credential's file name. Its top-level
engine fields use camelCase: `health`, `reason`, `cooldownUntil`,
`rateLimitResetTime`, `unavailableSince`, `recoveringStartedAt`,
`restartFailureCount`, `lastRecoveryAt`, `lastDownCheckAt`,
`lastUserMessageRecoveryAt`, and `updatedAt`. Engine timestamps are Unix seconds;
`updatedAt` is milliseconds. `rateLimitResetTime` is display text only.
The internal states `recovering` and `down` remain valid here; readers derive
public health from `health` rather than storing another authority.

Hook evidence and other bookkeeping live under `hook`, also in camelCase.
`hook.lastProcessedAt` is the terminal event's `received_at` in milliseconds;
`hook.lastProcessedEventId` is diagnostic only. `lastFailure`, process/session
identity, revision, episode and quota annotations do not become top-level fields.

`pendingNotice` is absent when there is no pending reply. Its fields are
`eventId`, `conversationId`, `channel`, `endpoint`, `health`, `reason`, `notice`
and millisecond `createdAt`. Recording a sent, failed or uncertain outcome removes
that pending object atomically with the state update. `agent-status.json` remains
the existing public projection, not this persistence format.

A missing file starts at `ok`. Unparseable JSON, unknown `v` or a mismatched
`runtime` is renamed by appending `.corrupt-<ms>` to the affected health file name, with a warning, before
starting at `ok`. The invalid source is retained for diagnosis.

### Evidence retention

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

## Recovery probes

The health engine uses the C4 control queue to verify runtime responsiveness
during recovery. Healthy sessions do not receive periodic `primary` probes, and
there is no heartbeat enable/interval setting. The internal maintenance timer
still processes pending probe results and recovery scheduling.

| Phase | Trigger | On success | On failure |
|-------|---------|------------|------------|
| `recovery` | Unavailable/recovering maintenance retry or user-message recovery | Return to `ok` | Apply existing rate-limit detection or recovery handling |
| `post_restart` | Restart notification or process-running signal after its grace period | Return to `ok` | Apply existing recovery handling |
| `down-check` | Legacy `down` state retry interval | Return to `ok` | Stay `down` and retry later |

Retries in unavailable/recovering use exponential backoff (1m, 5m, 25m, then
60m). Rate-limit cooldown expiry only clears the wait; a later recovery trigger
verifies responsiveness. Failed or expired pending probes still run their
existing failure handling, including API-error fast scanning while waiting.

During conversation delivery backoff, switching the session group to another runtime,
changing the configured credential,
replacing a saved credential, or signing in again with a saved credential
allows one immediate retry when the target's
health permits it. Signing in again with the built-in login follows the
scheduled backoff. Starting the group from Dashboard or with `zylos group start`
without a credential change leaves the retry on its backoff schedule. The CLI
command may time out while waiting.

Recovery and post-restart probes require end-to-end acknowledgement. The
dispatcher retains confirmed-active busy auto-ack for other heartbeat phases;
idle heartbeat auto-ack has been removed.

## Compatibility and reporting

This change does not alter C4 schema version 1 or create health, delivery or
notice tables. Instances that installed an earlier experimental revision of
this PR may already have schema 2. They must not be silently downgraded or have
their tables deleted. Treat adoption on such an instance as a separate protected
recovery/migration operation; preserve backups and existing data. The normal
schema-version guard remains in force.

Hook registration is enabled for stable Claude versions at or above 2.1.78,
the [official introduction of StopFailure](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#2178).
Older, prerelease and unknown versions retain screen fallback; 3.x is supported.
Managed hooks are registered during settings synchronization, not every launch.
After independently changing the Claude CLI version, run the hooks sync step
before starting the next session. Custom hooks are preserved. Strong
Linux and macOS use the same PID/session evidence contract. Process ancestry
uses the platform's parent-process lookup (`/proc` or `ps`); missing managed-pane
identity still rejects health evidence. Process start times are not required.
If a PID is reused while the same session ID is resumed, this identity contract
cannot distinguish both process lifetimes; the owner accepted that boundary.
Event freshness and the durable terminal-time marker remain enforced.

AM's atomic status file includes `health_episode`, `health_revision` and a
sanitized `last_hook` snapshot: event ID, event kind, allowlisted error, receipt
time. It never exports prompt/session text, diagnostics,
reply addresses or screen content. The snapshot is an observation, not a new
health authority or a guaranteed complete event stream.

ops-agent already reads the status file for generic health reporting. Forwarding
the new Hook fields and displaying them requires companion ops-agent/server/UI
changes; this Core change does not implement those integrations. Sending Hook
data over the network from the collector is deliberately avoided.

## Message configuration

Set the instance's system notification language with `zylos config set language zh`
or `zylos config set language en`. Read it with `zylos config get language`, or run
`zylos config unset language` to restore the original wording. At the next
session startup, the agent treats the setting as unset and sets it again once
it can infer the owner's usual language. Dashboard **This machine → System
notification language** offers the supported languages.
When the setting is absent, the control shows that notices keep their original
wording. Dashboard display language has its own setting.

The next newly rendered program notice uses the saved setting without a service
restart. This includes delivery receipts, owner alerts, and memory dreaming
warnings. An unset or invalid value, or an unreadable config file, uses each
notice's default output: Chinese followed by English for bilingual notices and
English for notices that default to English. A supported language without a translation
for a notice uses English. Previously rendered, queued messages keep their text.

To add a language, add its code and native display name to
`NOTICE_LANGUAGES` in `skills/comm-bridge/scripts/notice-language.js` and add text
under that code in the notice templates. The CLI, Dashboard options, and session
startup instructions use this same list.

First-failure replies use the templates below, prefixed with the configured brand
(default `Zylos`), and say the selected request could not complete. The inbound
queue notice is different: C4 sends it after the new message is committed as
`pending`, and it uses fixed `queued` text (the message was received and queued,
and does not need to be resent) in the configured language with the brand prefix.
Template overrides do not change it. A reset time is an estimate from validated quota data, formatted
in the configured time zone; it never clears health or promises automatic task replay.

Operators can configure `.zylos/config.json` and restart the affected processes
through the normal deployment workflow:

```json
{
  "statusNotices": {
    "brand": "Zylos",
    "timeZone": "Asia/Shanghai",
    "templates": {
      "failure": {
        "quota_exhausted": {
          "zh": "当前服务暂时受限，本次请求未能完成，请稍后重新发送。",
          "en": "The service is rate-limited. This request could not complete. Please resend it later."
        }
      },
      "capacity": {
        "memory_low": {
          "zh": "这台机器内存紧张，请留意运行情况。",
          "en": "This machine is low on memory; please watch its operation."
        }
      }
    }
  }
}
```

The template contexts are `inbound`, `failure`, `capacity`, and `repeated_failure`.
`inbound` overrides are accepted, but the current intake flow sends no `inbound`
wording, so they do not change the queue notice. Each override is keyed by language code. Stable quota IDs for `inbound` and `failure` are
`quota_exhausted`, `quota_exhausted_reset`,
`model_quota_exhausted`, `usage_credits_required`, `usage_credits_exhausted`,
and `quota_allocation_unavailable`. Factual nonquota IDs are `model_unavailable`,
`billing_error`, and `service_error`; baseline IDs are `auth_failed`,
`rate_limited`, and `unavailable`. These are Core template IDs; the source's
numbered 1-33 entries identify diagnostic rules, not templates. The reset template
supports `{resetAt}`, a validated epoch-millisecond time formatted with an explicit
IANA time-zone label. `timeZone` defaults to the host zone; invalid zones use UTC.
Missing/expired/invalid reset values select `quota_exhausted` instead.

The `capacity` context has one ID: `memory_low` (valid memory readings reach or
exceed the danger line for two consecutive calculations, in automatic or fixed
mode). This is a complete notice without inbound or first-failure suffixes or
template variables. The Supervisor sends it as an operational alert at most once
every 30 minutes when `ops_alerts` is enabled, using the same
destination and fallback as user alerts. If
configuration cannot be read, that round does not read memory, judge pressure,
or send a capacity notice. Group names, memory readings, and error text remain
diagnostics and are not inserted into the message.
Capacity publication failures and cgroup v2 OOM increments produce diagnostics
only. Unreadable memory still falls back to capacity one in automatic mode;
entering fallback writes `capacity_inputs_unreadable` once, with no notice or
repeat diagnostic while fallback persists. Fixed mode does not enter fallback
or write this diagnostic.

Overrides use only the selected ID. A generic `rate_limited` override cannot
replace an identified `quota_exhausted_reset` message. The earlier `language`
switch is ignored: notices always include both
languages, with no sender identity or language detection. Overrides are complete message bodies;
the brand prefix is added separately. Missing or invalid values use defaults.
Brand text is limited to 80 characters and each localized body to 2000.
Runtime diagnostic text is never interpolated into messages. Product-specific
wording is operator configuration, not content accepted from an incoming user.

### Repeated restart failures

`statusNotices.templates.repeated_failure.<ID>.<zh|en>` overrides these bodies:

| ID | Variables | Purpose |
| --- | --- | --- |
| `could_not_restart` | `{group}`, `{count}`, `{reason}` | Consecutive continuation or Origin starts that never became ready |
| `credential_unavailable` | `{count}` | Repeated launch failures with `CREDENTIAL_UNAVAILABLE`. The usual `could_not_restart_others` suffix still applies. |
| `could_not_restart_others` | `{others}` | Appended within each language when at least one other group has five failures |
| `could_not_restart_launch_error` | `{code}` | Localized reason; only launch error code, or `unknown`, never error message text |
| `could_not_restart_timeout` | `{seconds}` | Localized reason; elapsed wait in whole seconds |
| `ended_unexpectedly` | `{group}`, `{count}` | Consecutive ready runs ending within ten minutes |
| `pending_backlog` | `{count}`, `{minutes}`, `{oldestAt}` | Summary of overdue incoming user messages |

The default `credential_unavailable` messages are

- zh — 有一个对话连续 {count} 次没能重新开始，因为它使用的凭证现在用不了。请在 Dashboard 的 AI 设置里检查这个凭证。如果只是网络中断，恢复后会自动继续。
- en — A conversation could not restart after {count} attempts because its credential cannot be used right now. Check the credential in Dashboard AI settings. If this is only a network outage, it will continue automatically once the network is back.

These notices use the common brand prefix once per language, Chinese then English,
without inbound/failure suffixes. Invalid overrides use defaults under the same
nonempty/2000-character/control-character validation as other notices.
The Router alerts after five failed continuation or Origin starts, at most once
per machine every thirty minutes. Any activation becoming ready resets that group's failures,
including inbound activation. Alert destination and templates are read at sending;
unreadable configuration uses defaults and the Origin conversation in Dashboard,
as does an `alert_target` that is not set, is `default`, cannot be parsed, or
fails to send. Delivery failures retain
the window. Sending does not block scheduling or Router shutdown. Ready runs that
end unexpectedly use the Supervisor's existing per-group counter and cooldown;
only the text changes. Neither counter nor cooldown is persisted.

## Sending an alert from the CLI

Use `zylos alert` to send a user alert to the owner. Provide the message on
stdin. The command exits with status 0 after delivery, 1 after a definite
delivery failure, 2 if delivery is unconfirmed, or 64 for invalid input.
