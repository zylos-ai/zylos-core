# Session reclaim internals

How the supervisor decides when a multi-session run may be reclaimed or
evicted, and how its pre-reclaim and upgrade-restart checks are sequenced. This
page is for Core maintainers. Agents use
`skills/activity-monitor/references/multi-session-reclaim.md` and
`skills/activity-monitor/references/session-checks.md`, which keep the
settings, commands and check behavior they act on.

## Activity clock

Both TTL reclaim and capacity eviction use the latest C4 message, runtime
creation, same-run reclaim cancellation reset, or session activity
(hooks/transcript). Missing or non-finite session activity is ignored. TTL
waits for the configured interval after that latest activity.

Capacity eviction skips even idle sessions whose latest activity is less than
`session_evict_min_idle_seconds` ago. At the boundary they become eligible for
the existing LRU selection; if all are too recent, new groups wait in the
queue.

A group waiting for a slot is one with queued inbound messages or a pending
continuation that holds no slot. This includes an upgrade or unexpected-exit
continuation whose 120-second held slot has expired, so a full pool evicts an
idle group for it instead of leaving it waiting.

## TTL reclaim preparation

Each migrated session receives a single check bound to its current run before
TTL reclaim. The control requires idle and has a 5-minute acknowledgement
deadline. Reclaim begins once the check is terminal (acknowledged, timed out,
superseded, failed or cancelled) and the same run is idle.

Once the same run is preparing for TTL reclaim, its own preparation activity
does not restart or cancel that preparation; a new C4 message still cancels it.
Completed preparation stays pending until the same run is idle, without
restarting TTL or sending further preparation controls. This behavior is the
same whether or not a deferral was requested. An accepted deferral cancels the
current preparation; after the fresh idle interval, the next check starts a new
preparation. Capacity eviction keeps its existing ordering by idle time.

Consecutive deferral counts and reasons live only in memory; a supervisor
restart loses them. Dispatching a new incoming message to the group clears the
count and permits another alert after another full sequence. Actual reclaim or
a new run also clears the count.

## Subagents

Subagent events with `agent_id` are tracked separately for the current run and
session as `activeSubagents` and `lastSubagentActivityAt`. A started, unended
child blocks TTL and capacity eviction while its last event is less than one
hot TTL old; at the TTL boundary it stops blocking. Child events also advance
the reclaim activity clock, including the eviction minimum idle interval. They
never change the main agent's `state`, `idleSince`, `tools`, or
`lastActivityAt`, so require-idle delivery still uses only main-agent state.

Child hook `transcript_path` is not treated as proof of an independent child
transcript; no child transcript scanner changes reclaim activity. During TTL
preparation, child activity is masked just like the preparing session's own
activity: completed preparation is retained until children stop being active
and the main agent is idle, without further preparation controls. Its cutoff
remains available through the fence's final child-activity recheck and is
cleared when reclaim completes; ordinary recent child activity still resets
eligibility even if the child stops between observations. Other reclaim
reasons are unchanged.

Codex facts use the same reader when supplied, but current Codex hook
subscriptions lack SubagentStart/Stop, so complete native child lifecycle
coverage is not available from that source.

## Group start and eviction exemption

`zylos group start` is decided inside the supervisor's serial lifecycle
section. The eviction-exempt mark is stored on the group's slot occupancy row,
so it ends whenever that row is deleted.

## External group stop

In multi-session mode, `zylos group stop` asks the supervisor to identify the
current non-Origin run and submit a release. Admission uses the same
transition, drain fence and pending-restart checks as self-requested release.
New work delivered before fencing cancels only a self-requested release.
A default external stop, including a stop submitted from Dashboard, waits
for the run to finish its turn, become idle, and settle the regular release
check. Continuous incoming work or active subagents can keep it waiting.
The release check can defer the stop. Once fenced, the supervisor can still
cancel it if the run becomes busy, a subagent becomes active, a delivery is
in flight, the run changes, or a conflicting fence takes precedence.

With `--interrupt`, the supervisor writes the release fence directly and marks
the current run for interruption. It waits for in-flight delivery to drain and
uses the same stop path as interrupted deletion. The interrupted turn can lose
its reply. Pending messages can start a new run after the original run ends.

The CLI reports success after the original run appears in `run_endings` and
its running slot is gone. Dashboard submits the request asynchronously.

## Capacity and memory-pressure checks

The pre-reclaim check sent before capacity eviction or memory-pressure reclaim
is bound to the current run, require-idle, with the ack suffix and a 60-second
ack deadline. No fence is written while that check is pending or running. Once
it is terminal, the group is evicted when the same run is still idle; when the
deadline passes first, eviction continues without waiting for the answer. A new
C4 message, a replaced run, or session or child activity after the deadline
abandons that group's eviction, and candidates are selected again by the usual
rules; the check's own activity up to its deadline is ignored. Each selected
group gets one check, and while it waits it counts toward the slots being
freed, so no further group is asked meanwhile. A delivered but unanswered check
holds the fence as in-flight work until C4 expires it at the same deadline.

## Upgrade restart checks

Each run is asked once, including when a busy session cancels and the restart
begins again, and sessions do not wait for each other's answers. A run that
cannot be bound as a target gets no check, and missing reclaim dependencies
stop the restart before any check is sent.
