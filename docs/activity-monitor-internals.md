# Activity monitor internals

How the activity monitor decides whether the main agent is busy, how its
machine tasks are queued, and how its hook entry decides which process may run
a hook. This page is for Core maintainers. Agents use
`skills/activity-monitor/SKILL.md` and its references, which keep the commands,
settings and behavior they act on.

## Activity detection

Claude and Codex state comes from current-run native hook events and the
associated session transcript. Child (subagent) activity is tracked separately
from main-agent state. Antigravity keeps run/session-bound statusLine authority
and a 500ms idle stability period, including closing Esc-interrupted turns
without a Stop hook; see [Antigravity runtime](runtime/antigravity.md).

### Turns

A submitted main turn remains busy until its terminal hook, including quiet
API/model waits with no active tool.

Claude starts a turn only from UserPromptSubmit while outside a turn, or from a
native queue-operation dequeue in its associated transcript. Prompt hooks for
messages queued during an existing turn do not reset the turn. Stop and
StopFailure close it; late tool, idle or Stop hooks do not start one. An
unfinished individual tool still keeps the session busy.

Supported Claude versions register an activity hook alongside the existing
StopFailure health hook during both hook sync and upgrade. The activity record
uses `event='stop'`, the same as a normal Stop. Dequeue handling reuses
Dashboard `working.js` `inputAfterStop` and `STOP_HOOK_LAG_MS`: a dequeue up to
five seconds before a delayed Stop counts after that Stop when no other main
action intervened. No promptId attribution is used. A replaced, missing or
unreadable transcript discards cached dequeue authority and falls back to hook
state without manufacturing busy state; a genuine hook-open turn or running
tool still remains busy.

Known limitation: without a dequeue record, gaps between tools can read as
idle (observed in 2 of 133 reviewed turns). No substitute inference is added.

For Claude and Codex, with no open main turn or active tool, 3 seconds without
activity means idle. The require-idle delivery gate waits on this state.

### Quiet-turn Escape

After 20 minutes with an open turn, no unfinished tools and no native activity,
the supervisor queues one `[KEYSTROKE]Escape` control through the existing
control path, then closes the abandoned turn. It does not check a runtime stop
signal and does not retry Escape in the same quiet turn, including after a
supervisor restart. Attempt and admission facts use the existing run event log
and do not count as AI activity. An unknown admission keeps the turn busy
without another attempt.

The control uses the same per-session delivery lane as ordinary messages, so it
waits for any active paste/Enter verification to finish before sending. It uses
recovery priority zero, ahead of normal require-idle controls (priorities one
through three). Equal priorities keep the existing created-at/id order. The
Escape is never sent through a direct tmux key path.

Unfinished tools, including silent foreground Bash and foreground subagent
calls, stay busy without this time limit and receive no inactivity Escape.
Claude transcript tool results can clear interrupted tools even when the
closing tool hooks are absent; the 20-minute quiet limit then applies.

Antigravity uses the same 20-minute, one-shot Escape rule while a turn is open;
its exemptions are described in [Antigravity runtime](runtime/antigravity.md).
In addition, rereading a statusLine sample does not extend its last-activity or
freshness timestamps. The prompt hook starts the turn, or a non-idle sample
starts it when no turn is open. An admitted interrupt fences older busy
samples; newer samples reopen work. The resulting idle state still waits for
the 500ms stability period.

[No-response recovery](no-response-recovery.md) owns completely unanswered
deliveries: Escape plus `continue` after 15 minutes, then one restart at 18 minutes if
still silent. A stopped or replaced run cannot receive the 20-minute action. Actual
AI work disarms that recovery; if the turn later becomes quiet without Stop,
the 20-minute Escape ends it without a replacement `continue`. The interrupted
message receives no reply in that turn. This applies in single and
multi-session mode, including Origin and ordinary groups, and has no
configuration.

## Machine tasks

The daily Claude Code upgrade control is queued at priority 3 (normal).

Context monitoring runs `context-monitor.js` as the Claude Code statusLine
command; Claude Code pipes context data to it on stdin after every turn, at no
turn cost. When the handoff threshold is reached, the new-session trigger is
queued at priority 1 with a 5-minute cooldown, through the C4 control queue
with `bypass_state`, so it reaches the session even during long tasks. The
trigger only asks the session to start the new-session handoff; the actual
`/clear` is gated by `--block-queue-until-idle` in the new-session skill's final
step. Legacy per-engine threshold values migrate once to the corresponding
native default model without losing the stored number.

Machine task state files survive activity monitor restarts. Usage sampling and
alerts follow account health, configured intervals and active hours; Origin
presence, idle state, input state and pending-work gates are not required.
Mode transitions defer usage work.

## Hook entry

Every Claude and Codex hook and the statusLine command that zylos installs,
including component SessionStart shards, runs as
`exec node <scripts>/hook-entry.js <target script> [args...]`. A child runtime
started inside a session (an upgrade evaluation, an agent's `claude -p` or
`codex exec`, in either runtime's pane) inherits the run variables and fires
the same hooks; the entry lets only the run's pane main process reach the
target:

- **Main process**: the target runs in the entry's own process, with the argv
  and stdin of a direct invocation.
- **Determinably another process**: nothing runs and nothing is printed (no
  activity, health or status write, no queue entry, no keystroke, no READY).
  For a refused SessionStart, `hook-activity.js` leaves one cost record in
  `child-sessions.jsonl` (child session id, transcript path, the child's own
  runtime, and the group and run it inherited) so the Dashboard counts the
  child's tokens. A child that zylos starts itself has no group or run: its
  record goes to `activity-monitor/child-sessions.jsonl` and its cost is not
  counted under the group it was started from.
- **Undetermined** (no `pane-process.json` or another run's, unreadable process
  data): the target runs as before and the entry appends one line with the
  reason, pid, runtime, hook, group and run to
  `activity-monitor/hook-activity-errors.log`.

The launcher writes `<run dir>/pane-process.json` (`runId`, `runtime`,
`panePid`, `paneStart`) right after tmux confirms the pane. The hook's runtime
is its first non-shell ancestor; it is the pane process when its pid and start
time match the record, or for Codex when it is the direct child of the recorded
launcher wrapper. A hook without `ZYLOS_RUN_ID` (zylos strips the run variables
from the runtimes it starts itself) is the pane process only when the tmux
server started it, or started its Codex wrapper.

The supervisor checks READY independently: `current-session.json` names its
publisher (`runtimePid`, `runtimeStart`, `runtimeParentPid`,
`runtimeParentStart`), and a READY whose publisher is not the observed tmux
pane process is ignored and never counts as a rotation; the run keeps the last
READY its pane process published. Because it compares with tmux `pane_pid`,
this also covers panes started before `pane-process.json` existed. A READY
without publisher fields (written by an earlier version) is accepted.


## SessionStart shard production

Claude and Codex generate one hook command per content shard. The generated
commands fix the order, output budgets, and predecessor of each slot until the
next hook sync. The final content hook loads the current emitter registry once
and calls the configured emitters in order. A removed declaration produces an
`UNAVAILABLE` section in its existing slot. A new declaration enters the chain
at hook sync. Antigravity runs its whole-chain hook.

Each earlier content hook registers a fresh request in the per-session flag
directory and reads only the result published for that request. The producer
publishes each result by atomic rename as soon as the consumer registers and
the result is ready. A new request also protects compact and other re-triggers
that reuse the same session ID. If the producer stops, consumers can still use
results already published for their requests. Each consumer formats its own
numbered section using the configured character and token limits, including any
predecessor wait note. An over-budget body is written in full to the spill
file.

For a zero-based slot `k`, the result cutoff is `k × T_LINK + 5.5 s` from
the start of content handling, after reading the hook payload. The producer
gives each emitter up to 5.5 seconds
within that cutoff. A slow earlier emitter can use part of a later slot's
window. At its cutoff a consumer emits a numbered `UNAVAILABLE` section if
its result is missing. A consumer that has a result can wait for its
predecessor to finish through the predecessor's slot cutoff plus a short
polling allowance, within its own cutoff. If that wait expires, the header
records it. The producer bounds registration retries at the original tail predecessor
deadline. If the direct predecessor missed registration, the tail also uses
that deadline for the completion flag wait.
The hook writes its completion flag on exit, after flushing stdout.

A content hook runs its own configured emitter when its payload lacks a
session ID or the result directory cannot be opened. Opening a session's
flag directory refreshes its age so an active session stays eligible for
context injection during compact.

The foreground hook runs separately. The startup-prompt hook waits up to
`N × T_LINK` for the configured tail, then runs its startup step. Its backstop
is `max(17 s, N × T_LINK + 3 s + 1 s)`. An in-flight READY write can finish
during the existing 2-second grace. Compact skips startup-prompt.
