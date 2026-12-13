# No-response recovery and the web tool watchdog

How the supervisor detects a delivery that never got a response, and how the
web tool watchdog interacts with it. This page is for Core maintainers. Agents
use `skills/activity-monitor/references/no-response-recovery.md`, which keeps
the timings and behavior they need to know.

## Observation

A pasted conversation arms no-response observation from its paste time. Any
actual AI work after that paste disarms this observation permanently; it does
not reset a silence timer. This applies even when the work belongs to an older
turn and the new message remains queued. Claude and Codex use the same rule.
There is no dequeue, processed-input, start/Stop or completion correlation.

Actual AI work is the validated current-run/session `lastResponseAt` fact:
main/child pre-tool hooks, real Claude assistant text, thinking or tool_use,
and Codex assistant output or function/custom-tool calls after matching rollout
session identity. Prompt hooks, user rows, queue-operation/queued_command
records, transcript mtime, Stop/idle, natural tool completion and child
start/stop alone do not disarm or postpone observation. Synthetic/error and
metadata output do not prove a response.

## Recovery

If no actual AI work occurs for 15 minutes after the first unanswered paste,
the supervisor uses the same Escape → successful enqueue → 500 ms → exact
`continue` helper as Dashboard. Active tools receive no exemption. Each enqueue
rechecks identity, fences, transitions, shutdown, manual actions and paste
ownership; the interval holds no admission lock. Escape's Stop/idle,
interruption write, tool completion and the continue prompt do not suppress
continuation or count as recovery.

After a successful `continue` enqueue, only actual AI work ends the 180-second
recovery wait and disarms observation. With none, the same scene is stopped.
A newer paste retains the unanswered silence anchor, retry cooldown and active
recovery deadline; it can invalidate an in-flight pair's remaining enqueue
without restarting the 15-minute wait. Failed nudges retry after 60 seconds;
blocked admission emits no attempted-nudge event. Superseded and uncertain
attempts are logged. A session mode change clears active recovery; the new
mode cannot stop the scene on that stale deadline. A changed run or session
cannot inherit a stale recovery action.

Health notification remains immediate, before lifecycle delivery, with the
original payload. The already-accepted run metadata supplies the optional
current-session timestamp: an older paste remains tracked for the five-second
screen check but does not arm no-response recovery. Session changes do not
silently discard delivery or its screen check. Background tasks alone never
arm detection; a new unanswered paste during background waiting does.

In native single mode, Origin uses the same observation, recovery and
authentication-reclaim rules as a group session in multi mode. Recovery checks
the current run and session identity, the mode-switch gate, and applicable
drain fences and manual restart intent before sending keys or stopping the
session. Before the first mode switch, Core starts no managed sessions and the
supervisor does not run this observation loop for the old baseline session.

## After observation ends

Once actual AI work disarms observation, a later stall is outside this rule.
The tool watchdog covers only enabled Claude WebFetch/WebSearch, subject to
recovery admission gates. Other tools and Codex have no matching tool watchdog
by default. The screen path samples once per delivered message after five
seconds; persistent API-error text requires at least two delivery-triggered
checks spanning 30 seconds to stop, while rate-limit/auth matches use their
existing health validation. Recovery probes act on unhealthy/recovering runtime
state, not as a periodic healthy-session stall detector. Without matching tool,
screen or health evidence, a later API/tool hang has no universal automatic
fallback. A new paste can arm a new no-response observation.

## Transcript parsing limits

Transcript parsing reads at most 256 KiB per sample in 64 KiB chunks, carries
at most 1 MiB of a line and retains at most 256 recent tool-result IDs,
including idle gaps before delayed native hooks. Assistant response metadata is
parsed even without an active tool. Unread bytes defer decisions until sampled;
a truncated EOF line does not prevent recovery forever. Oversized/malformed
records do not establish work. Main busy/idle fields and child reclaim
semantics remain separate.

## Known limits

Existing hooks and transcripts cannot distinguish every healthy long
foreground call from a hang. Codex busy Enter accepts steering before pending
input is processed. Native exec yield/poll windows do not impose a 600-second
process lifetime, and stdout streaming does not universally persist transcript
activity.

## Web timeout and precedence

Web timeout also uses the shared nudge helper, preserving configured grace
(default 15 seconds), cooldown and stop fallback while the same tool remains.
New pastes can invalidate an in-flight pair but do not reset that tool's grace
or cooldown. If the tracked tool disappears, its watchdog episode ends; a
different tool starts a new episode with its own grace and cooldown. Web Escape
does not establish an AI response. Active no-response recovery owns the scene
while its pair or grace is pending, suppressing secondary screen recovery and
the tool watchdog. No-response recovery takes precedence when both detectors
are due.

Four event reasons (`no_response_nudge`, `no_response_restart`,
`tool_timeout_nudge`, `tool_timeout_restart`) include session group, run ID and
observed silence. Enqueue success does not prove runtime delivery; failure does
not prove that no partial write occurred. Existing health-probe and non-timeout
stop policies retain their prior scope.
