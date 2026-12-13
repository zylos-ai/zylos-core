# Activity Monitor: No-response Recovery

## No-response Recovery

Applies in multi mode and to Origin in native single mode.

If a pasted message is followed by no actual AI work (assistant text, thinking
or a tool call) for 15 minutes, the supervisor sends Escape and then exactly
`continue`. If there is still no AI work 180 seconds after that `continue`, it
stops the session. Any AI work after the paste ends this observation; a new
unanswered paste can start a new one.

Before the first AI response, this includes legitimate foreground calls that
stay silent for 15 minutes: hooks and transcripts cannot tell every healthy
long call from a hang. Respond first or run long, silent work in the
background.

Once AI work has ended the observation, a later stall is outside this rule.
Only enabled Claude WebFetch/WebSearch calls have a tool watchdog: while
runtime health is `ok`, a call still running at its configured timeout
(default 3600 seconds) is nudged, then stopped if the same call is still
running after its configured grace (default 15 seconds). Other tools and Codex
have no matching watchdog.

Detection rules, admission gates and event reasons are maintainer material in
the repository's
[docs/no-response-recovery.md](https://github.com/zylos-ai/zylos-core/blob/main/docs/no-response-recovery.md).
