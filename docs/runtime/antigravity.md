# Antigravity runtime

Zylos supports Antigravity CLI (`agy`) as a tmux runtime with a Gemini API key by default, or with Google subscription login.
Install the CLI from Google's official distribution first, then prepare Zylos
with `zylos init --runtime agy`. Set `GEMINI_API_KEY` in the instance environment
or save a key when switching:

```sh
zylos runtime agy --save-apikey <key>
zylos runtime status
```

API-key validation uses the Gemini models HTTP endpoint; `agy models`
does not establish that a key is valid. The HTTP probe sends its key in a header
and returns only fixed status reasons. The bounded curl probe uses the saved
HTTPS_PROXY setting used for runtime launch. Authentication checks require `curl`
on `PATH`. If it is missing, the check returns `uncertain` and `zylos runtime agy`
reports `AUTH_NOT_CONFIRMED`; make curl available before retrying. Do not paste
keys into issue comments. To use a custom Gemini endpoint, set
`GOOGLE_GEMINI_BASE_URL` in the instance's `.env` file. The session and the auth
probe both read it directly from `.env`, so the setting can live there alone.
The probe appends
`/v1beta/models` to the launch environment's HTTPS base URL. If the configured URL
is invalid or uses another scheme, the runtime switch reports
`AUTH_NOT_CONFIRMED` and the probe sends no key.

An explicit key rejection returns `AUTH_FAILED` from both `zylos auth agy`
and `zylos runtime agy`. A Stop hook reporting HTTP 401/403 or an explicit
invalid API key error records `auth_failed`; other system errors remain
`unavailable`. Proxy connection failures can take about 2.5 minutes to surface
because Antigravity retries before reporting its final error; this delay comes
from the CLI, before Zylos receives Stop.
`proxyconnect` and connection-refused errors retain the sanitized
`network_error` reason under the existing `unavailable` health state.

## Google subscription login

Uses your own Google AI subscription. [Google's terms](https://antigravity.google/terms)
permit running the unmodified Antigravity CLI through tools such as Zylos; do
not share one subscription between people.

Run `zylos auth agy` in an interactive terminal. When authentication is needed,
interactive `zylos init --runtime agy` also offers Google subscription login.
Complete sign-in and type `/exit` to return to Zylos. If `GEMINI_API_KEY` is set
in the instance's `~/zylos/.env` or exported in the shell, the native login can
still run and Zylos checks the API key. To use the subscription for Zylos
sessions, remove the saved key and unset any exported copy.

Antigravity stores the login in
`~/.gemini/antigravity-cli/antigravity-oauth-token` and
`~/.config/antigravity/credential-user-scope`. Zylos checks login with
`agy models` and copies both files with owner-only permissions into the
temporary home used for memory dreaming. To switch back to key authentication,
run `zylos runtime agy --save-apikey <key>`. The saved key takes precedence.

## Runtime configuration

The per-HOME setup merges provider settings, a Zylos statusLine command,
Zylos hook entries and the memory MCP server. Hooks are written only to
`~/.gemini/config/hooks.json`, never workspace `.agents/hooks.json`, because
Antigravity runs both copies when an event is registered in both locations.
Other named hook and MCP entries are retained. Lifecycle hooks have a 60-second
native timeout, tool activity hooks 10 seconds, and the dialog guard 5 seconds.
The processes also enforce their own deadlines because the native timeout may
kill only the outer shell: SessionStart has a 55-second process limit and other
lifecycle/tool activity hooks have a five-second limit, installed before dynamic
imports. They exit after writing their response, including when an optional
emitter retained handles after its budget elapsed. These limits stop the hook
Node process; they do not claim containment of arbitrary component-spawned
grandchildren. The dialog guard denies with JSON even for empty,
malformed or failed input and exits after one second if stdin never closes.

Onboarding completion is prewritten, which skips the first-run screens including
the data collection checkbox. Zylos writes `userDataCollectionForceDisabled:true`:
the inspected native CLI binary contains the JSON field
`UserDataCollectionForceDisabled` with tag `userDataCollectionForceDisabled,omitempty`.
This is evidence for the setting name, not a verified privacy guarantee. Neither
the checkbox default nor effective collection behavior has been established by
this integration. Launch sets workspace trust explicitly without changing global trust settings.
Zylos sets `modelProvider` to `gemini` in API-key mode and removes it in
subscription mode, preserving other settings.
Each launch prepares the agy configuration before tmux starts, including the first
launch through a group runtime override.
The `PreToolUse` hook denies `ask_question` with a plain-text questioning
alternative, preventing an unattended session from opening a keyboard dialog.
PreToolUse/PostToolUse events for `run_command`, `read_file`, `edit_file`,
`write_file` and `search_web` track tool activity, including background command
execution, using the shared tool-call ID; other tools are not tracked. The
names and argument keys come from the native CLI 1.5.25. Each record keeps only
what a Dashboard step shows: the command and its working directory, the target
file (`Path`, `AbsolutePath` or `TargetFile`, recorded as `file_path`), or the
search text (`query`). File content, edits and model-written summaries are
dropped. The tracking
PreToolUse entrypoint explicitly returns `{"decision":"allow"}` with exit code
0 for main and child conversations, including lifecycle exceptions and its
process deadline. Tracking failures must not block shell execution; the
separate `ask_question` guard retains its denial policy.

A launch kick triggers SessionStart before the first model turn. SessionStart
injects the complete system and user instructions as `injectSteps` JSON. The
shared AGENTS.md is the same complete file used by Codex; agy never replaces
it with a runtime-specific entry. Its common body ends with separate Codex and
Antigravity sections; each runtime follows only its own section. Injected
instructions explicitly take precedence
when runtime-specific directions differ from that auxiliary file.
`/clear` receives another kick; `/exit` quits. Every message uses bracketed paste.
The router locates the framed input around the cursor, including when background
task panels appear below it. It requires an empty input before pasting and rejects
slash menus and trust choices. Claude and Codex retain their existing transport behavior.

Only the bound main conversation changes session state or receives startup
injection. The first startup kick or a current-run statusLine establishes the
main conversation ID. A different ID is accepted only during a recorded clear
and with a new kick or statusLine proof. Child SessionStart returns `{}` before
startup side effects; child events cannot consume the clear marker or update
current-session state.
PreInvocation starts a busy turn and fully-idle Stop ends it. StatusLine state
handles interrupted turns and background resumption, with a 500ms stability
interval covering short gaps between queued requests. ERROR termination marks
the runtime unhealthy. Context rotation uses the native percentage and the 1M
window policy; transcript locations come from hooks, not statusLine.
StatusLine is change-driven, not a heartbeat, so agy usage and busy-state samples
have no age expiry. Run/session and live target checks remain in force. Busy
means `agent_state` is not `idle`, `task_count > 0`, or any `subagents` entry has
`status:"running"`; omitted zero-count fields and retained completed entries do
not keep the session busy. An open turn with no activity for 20 minutes and no
unfinished tool receives one Escape through the existing control queue. A valid
run/session-bound sample captured after turn close with `task_count > 0` or a
running subagent exempts the turn from this deadline, even after later main-agent
hooks. Turn close fences that sample; a replacement re-evaluates task state.
This has no separate timer or configuration. Only non-idle samples advance the last-activity time;
all current samples advance native freshness. Claude/Codex sample expiry is unchanged.

`TERMINAL_CUSTOM_HOOK` is a normal completion, including native `/compact`.
After that completion, the next main PreInvocation reinjects the full system and
user rules once. It does not rerun startup orchestration or memory initialization.
This preserves instructions dropped from the native compacted summary without
adding a separate compact command or reinjecting rules on every turn.

This initial integration excludes model/effort overrides, dedicated screen-text
health patterns, a Zylos compact command, Dashboard history/cost views and transcript billing.
Real-model acceptance must run in an isolated instance with a private tmux socket.

## Shared instructions and native rule limits

Both runtimes build the same full AGENTS.md from the same split layers and
assembler. Before split activation, both leave the existing file unchanged.
In isolated tests with AGY 1.5.31, the native rule loader read AGENTS.md on cold
startup and after `/clear`, truncating each file at a line boundary within
24,000 bytes. Google's [rules documentation](https://antigravity.google/docs/rules)
also describes a 20,000-token total for always-on rules. The largest files become
on-demand pointers when that total is exceeded.

The same tests measured a 48 KiB (49,152-byte) limit per injected system message,
including AGY's wrapper. Two messages from a single SessionStart were retained
in full when each fit the limit and their combined size exceeded it. Zylos emits
the full instructions first, followed by startup context blocks in order.
It caps each message's text at 47 KiB (48,128 bytes) to leave room for the wrapper.
Long sections split at newlines when possible and at UTF-8 character boundaries
when a line exceeds the limit. Rules reinjected after `/compact` use the same
limit, and the `/clear` reminder ends the final startup message.

The release checks include a roughly 27KB injected tail marker and simultaneous
Codex/agy groups in one root, each restarted for three rounds, followed by agy
`/clear` and another tail-marker check.
