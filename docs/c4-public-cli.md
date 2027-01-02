# C4 database and query commands

The database CLI, checkpoint CLI and fetch CLI share strict argument parsing and
use the current C4 schema and store. Use an isolated `ZYLOS_DIR` for development.
These commands do not send messages to channels.

## Session configuration

Use `zylos group runtime|model set|reset` to change a group's configuration.
When a change affects a running session, the command prints the affected group
and the command to run with `--yes`. The first attempt saves nothing and does
not open a prompt. A confirmed write requests an immediate restart of the
run observed before saving. The command can save offline configuration
without confirmation.
When an immediate restart fails or cannot be verified, the command reports the
reason and keeps the saved configuration. In JSON output, see `data.restart`.
The same rules apply to Origin in native single-session mode.

`zylos runtime <name>` changes the instance default. Use `--yes` when the
command lists affected running sessions. Only runs that inherit the default
are eligible for an immediate restart. After saving, the CLI waits by default for
starting sessions to become ready before requesting a restart. Programmatic callers
such as Dashboard can use `--no-wait` to return pending restart checks immediately.
If an agent is asked in chat to switch its own session, it replies before
triggering the restart.

Use `zylos group start --group <group>` in multi-session mode to start a
non-Origin group in an installed channel. The group can start before it has
received a message. Use `--runtime <runtime>` to select the runtime. Supply
`--model <model>` and `--effort <effort>` together to select a model and effort
for the group's effective runtime. Without configuration flags, the command uses
the existing launch configuration. `--timeout <seconds>` controls how long the
command waits for readiness. `--evict-exempt` marks the resulting run exempt
from capacity eviction when the slot is acquired. `--ttl-exempt` marks it exempt
from idle TTL reclaim in the same way. The two marks are independent; pass both
to get both. When the `--ttl-exempt` mark is kept or lost, how to re-apply
it and its cost are described in
[multi-session reclaim](../skills/activity-monitor/references/multi-session-reclaim.md). The accepted request can still start an exempt run after the CLI
wait times out.

Use `zylos group stop --group <group> [--interrupt] [--timeout <seconds>]` to
stop a non-Origin group in multi-session mode. The default waits for the
current turn and reclaim check, including turns started by work delivered
before the release fence. Continuous work or active subagents can keep it
waiting. The supervisor can still cancel the stop after fencing if its
safety checks fail. With `--interrupt`, the active turn can be cut short and
its reply lost. Queued messages can start a new run.

The CLI waits up to 300 seconds by default. Use `--timeout` with a whole number
from 1 to 600. It prints one JSON line with a `result` and returns one of these
exit codes.

| Result | Exit code | Meaning |
| --- | --- | --- |
| `stopped` | 0 | The original run ended and released its slot. The response includes its `runId`. |
| `not_running` | 6 | The group had no run when the supervisor checked. |
| `timeout` | 5 | The CLI could not confirm that the original run exited by the deadline. The request may still be waiting or may have been cancelled. You can retry with `--interrupt`. |
| `error` | 1 | The response includes a `code` and `message` for the argument, admission, or transport failure. |

## External sends and session handoffs

`c4-send.js <channel> [endpoint] --stdin` asks the installed component's
`scripts/session-group.js <endpoint>` for the group before BeforeSend or writing
an outbound row. The query uses Node argv, closed stdin, the component directory
as cwd, and the send environment. It has a five-second timeout and a 4 KiB stdout
limit. One final LF or CRLF is removed; empty output, no script or a NULL endpoint
means the whole component namespace. Nonempty output must be a valid group name
of at most 95 characters. Failed, timed-out, oversized or invalid queries refuse
with `SESSION_GROUP_QUERY_FAILED`; they do not fall back or send anything.
`dashboard origin` has fixed group `origin` for both inbound and outbound and
does not query the component.

Core compares that one result with inherited `ZYLOS_SESSION_GROUP` when the key
exists. Empty or unknown senders fail `UNKNOWN_GROUP`; `origin` is a normal
sender. If the key is absent, Core still queries and records under the answer
but skips the comparison. Cross-session sends fail `CROSS_SESSION_OUTBOUND`:
no message, hook or delivery occurs, even when the target group has no history.
A missing namespace binding may be allocated so the error can name the complete
group; refusal does not create message rows. The error supplies a shell-quoted
internal command with placeholders rather than echoing the endpoint:

```sh
cat <<'EOF_INTERNAL' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js internal 'telegram:recipient-session'
Please deliver to <channel> <address>: <text>. Why: <reason>.
EOF_INTERNAL
```

Use the target and installed script path supplied by the error. Do not override
the sender environment. Internal success means queued, not read or delivered
externally. The responsible session makes the external send. No waiting-sender
registry, automatic reply copies or return-reply instruction is added.

Same-group replies pass. Message history and target-head existence never choose
ownership. The query is not cached, and the group is neither queried nor checked
again in the write transaction. A trailing legacy `--session-group NAME` is
silently accepted and ignored; malformed placement remains `INVALID_ARGS`.
Generated reply-via commands do not contain it. System notification callers clear
both session variables before spawning C4. The guard also covers absorbed replies:
an external absorbed reply is checked against the current owning group, not the
absorbed row's old group, and an internal absorbed route goes to the internal
handler. When refused, relay the text and exact `--absorbed-reply R N` command
to the responsible group, without reconstructing its private endpoint. Internal handoffs can create a new
target group if its namespace belongs to an installed component.
OpenMax's direct `comm.send` / `comm.ask` platform calls bypass C4 and are outside
this check. Scheduler's query/persistence integration is delivered separately.

### Native single mode

In native single mode (`session_mode: "single"` in `config.json`) only Origin
runs and it handles every address. Origin and senders without a session
environment (no `ZYLOS_SESSION_GROUP`) read `session_mode` strictly on every
send; a missing file or key keeps the multi rules above, and senders with any
other group never read it. In native single mode no comparison is made and
every outbound row, including system notices, is recorded under `origin`. The
component is still queried: its answer only feeds the BeforeSend hook, and a
failed query still refuses. If `config.json` cannot be read or holds an invalid
mode, the send is not refused: it follows the multi rules and prints one
`[C4] WARNING` line. The same applies to an internal message from Origin, which
native single mode otherwise refuses with `INTERNAL_SINGLE_MODE`.

After a switch back to multi, the Origin run that crossed the switch (or the
first Origin run after it) may still answer the exact channel and endpoint of a
message delivered to Origin in single mode; that reply is recorded under
`origin`. This holds only while the latest completed switch targeted multi and
no Origin run has ended since that switch completed. Any other address,
including another message id in the same Dashboard conversation, follows the
ownership check.

### Service environment

System notification callers and Core PM2 service startup paths clear both
session variables from the invoking environment, including `zylos start`,
init, ecosystem restarts, component registration and upgrade recovery. PM2
`--update-env` merges values into each service's saved environment; omitting
keys does not remove them from an already contaminated service record. Such
records require `pm2 delete <name>` followed by a fresh start to clear the
saved session identity. This is a per-service record limitation, not leakage
from the PM2 daemon's own environment. No automatic record deletion is added.

## Database and query examples

```sh
node skills/comm-bridge/scripts/c4-db.js insert out system null 'diagnostic note'
node skills/comm-bridge/scripts/c4-db.js unsummarized --json
node skills/comm-bridge/scripts/c4-fetch.js --unsummarized --limit 100 --json
node skills/comm-bridge/scripts/c4-checkpoint.js create 1 --summary 'Summary'
node skills/comm-bridge/scripts/c4-checkpoint.js latest --json
```

Without `--group`, checkpoint and Sync queries use the global `*` scope.
Checkpoint writes require exactly one of `--summary TEXT` or `--no-content`.
A no-content checkpoint advances coverage without replacing the latest content
summary. Group queries reject `--group '*'`; omit that option for global reads.
Pending input bounds the safe read frontier. Limited reads report `upTo` as the
last included row when more data remains, and `safeEnd` as the safe frontier.

Other independent commands:

- `c4-control.js expire --id ID` expires only a pending/running control.
- `c4-db.js namespace get|ensure COMPONENT`; `namespace register COMPONENT NAMESPACE`
- `c4-db.js session-group COMPONENT [--session-group LOCAL_GROUP]`; a component sandbox offers `namespace get|ensure` and `session-group` for the component itself only (see `skills/comm-bridge/references/c4-db.md`).
- `c4-db.js groups [--match TEXT | --active-since MS | --key-match TEXT] [--limit N] [--raw] [--json]`
- `c4-db.js group-queues [--json]`
- `c4-db.js mode-transition show [--run-id UUID] [--json]`
- `c4-fetch.js --begin ID --end ID [--group GROUP] [--json]` preserves the requested historical range; `--group` keeps only that session group's rows and shows that group's own checkpoint summary instead of the global one.
- `c4-fetch.js --checkpoints [--group GROUP] --after END [--json]`
- `c4-fetch.js --absorbed --run-id UUID [--summary [--scope-after GROUP] | --id ID [--field text|endpoint] [--out FILE] | --after ID] [--limit N] [--json]`

Range (`--begin`/`--end`) and `--since` text output may end with counted reminders and complete internal-message templates for foreign session groups. No reminder is appended for a missing/empty `ZYLOS_SESSION_GROUP`, an `origin` caller, same-group-only or empty results, JSON, `--unsummarized`, or other query modes. `c4-db.js recent` remains JSON even without `--json` and never appends reminders.

`groups` filters are mutually exclusive. `--match` also searches message previews.
`--key-match` matches group keys only (any part, any letter case) and is meant for occasional
searches. A group whose key equals the search text exactly (same letter case) comes first,
then the others newest first.
`--active-since` takes Unix milliseconds, stops at the first older group, and returns
`{groups, hasOlder}`; the other forms return an array.
Each group's `preview` (the newest inbound message, or `null`) is
`{timestamp, channel, endpoint, text, message, messageSource?, messageRaw?}` (`messageRaw` only with `--raw`): `text` is the model-facing
projection of the whole message, and `message` is a one-line reader preview, at most 80
characters, without the appended reply route, or `null` when the message carries only
channel wrapping or is an overflow pointer to a stored file. `message` is, in this order:

- for a C4 envelope, its `fallbackText`. A component that wants a summary of its own in
  previews sends an envelope; `fallbackText` is required, 1 to 16000 characters, and
  previews show its first 80 characters with whitespace collapsed;
- for a channel message, the `<current-message>` body without its sender prefix, with
  `&lt;`, `&gt;` and `&amp;` decoded. A [quotes block](../skills/comm-bridge/references/c4-receive.md#quotes-in-a-channel-message)
  at the end is left out; when the remaining words are empty or only @mentions, the preview
  shows the number of quotes (`@Agent · 2 条引用`);
- for a task dispatched by core's scheduler, the first line of the task prompt, with
  `messageSource: {kind: "scheduled_task", taskId}` so a reader can look up the task name;
- for any other message that starts with bracketed tags (a source core does not know), its
  first line without those tags, with `messageSource: {kind: "header"}`; a reader labels it
  with the channel. This does not apply on channels `dashboard` and `web-console`, core's own
  channels that store what a person typed as is: there a leading `[…]` (including a Markdown
  link `[text](url)`) is the person's words and stays;
- otherwise the message itself.

Previews from the scheduler or another source's header also drop long identifiers (UUIDs,
`task-…` ids containing a digit, runs of 16 or more hex digits), together with an id's own
label (`id: …`, `Task ID: …`, `id=…`) and a `(by …)`-style group the id leaves empty.
`messageSource` is absent for a person's own words and envelopes.

`--raw` (off by default, so list and polling output stay small) adds `messageRaw` to each
preview that has a `messageSource`: the stored message's start for a technical view, the
model-facing projection with line breaks kept, at most 2000 characters. A longer message is
cut before a run of printable ASCII characters rather than inside it (where a credential or
a link would be), other text is kept up to the limit, and it ends in `…`. To read one
group's, use `--key-match KEY --limit 1 --raw` and check that the row's `sessionGroup` equals
`KEY` (when no group has that exact key, the row is another group containing it). C4 does not redact
`messageRaw` (nor `text` or `message`); a reader that shows it redacts credentials first.

`group-queues` is a read-only snapshot of the groups that have pending or running
inbound messages or a drain fence. It returns `{groups, globalFence}`, and each group has
`{sessionGroup, pending: {count, oldestAt, head}, running: {count}, fence}`. A group
missing from a successful result has nothing pending, nothing running and no fence. If
the command fails, treat every group's queue as unknown, not as empty. `globalFence` is
the `*` fence or `null`.

Absorbed queries paginate by count: pages default to 20 records (maximum 100),
and summaries default to 50 scopes (maximum 200). Pages preview the first 300
Unicode code points of each message; `--id` returns the complete selected field.
`--out` writes that field to a new file and refuses to overwrite an existing file.
The retired `--offset` and `--max-bytes` options are rejected.
Ordinary text fetches encode reply arguments while the original row is still
available. JSON success is `{ok:true,data:...}`; JSON failure is
`{ok:false,error:...}` with a nonzero exit code. Existing text commands retain
human-readable output. `--` ends option parsing for positional content.

Control and configuration commands use the instance's strict configuration
reader and the Core package's runtime implementation. A copied skill locates its
Core package through `ZYLOS_PACKAGE_ROOT`, the source-tree location, the `zylos`
executable on `PATH`, or the global npm package location, in that order.
A broken explicit package root is an error.

- `c4-control.js enqueue --content TEXT [--group GROUP] --target-run RUN_ID [--expected-runtime RUNTIME] [--expected-session SESSION_ID] [--json]`
- `c4-runtime-config.js get|set|reset --group GROUP [--runtime RUNTIME] [--json]`
- `c4-model-config.js get|set|reset --group GROUP --runtime RUNTIME [--model MODEL --effort EFFORT] [--json]`

Runtime/model selectors also accept `--channel COMPONENT [--session-group NAME]`
instead of `--group`. Targeted controls with acknowledgement require
`--ack-deadline SECONDS`; `--no-ack-suffix` omits acknowledgement. Single mode
uses no group selector for controls. Expected runtime/session flags require
`--target-run`. Enqueue success proves the database commit, not delivery. With `--json`, enqueue
returns one line containing `{ok:true,data:{id,supersededCount}}`; targeted
success also includes the committed `targetBinding` object. Refusals return
`{ok:false,error:{code,message,persisted,...}}` on stdout with a nonzero exit,
including the observed `runId` for a target mismatch. Without `--json`, the
existing text output is retained.

Target binding and running-state observation return Promises. Callers await
observation and revalidation of the original tmux object over one connection,
outside database transactions. The connection's own timeout applies. No
snapshot is assembled from separate connections. Running configuration status
also checks actual process identity; launch metadata alone is insufficient.
Model overrides query the real runtime executable's help and validate the pair
before writing. This verifies the local adapter's argument contract, not that a
remote model is available to the account.

## Engine credentials

Add a credential with `zylos credential add <runtime> --name <name> --kind <kind>`.
Enter the key or token at the hidden prompt, or provide it on stdin. Add
`--base-url <url>` when the credential kind accepts a custom address.
Use `zylos credential list [<runtime>]` to find the credential ID.

Use `zylos credential add <runtime> --name <name> --login` to save a subscription
login, or `zylos credential add <runtime> --replace <id> --login` to sign in
again with the same ID. To confirm affected session restarts, repeat the
replacement with `--yes`. For Codex, first enable device code login in
ChatGPT security settings. The device code expires after 15 minutes.
Antigravity displays a Google sign-in link and reads one authorization code
from stdin. The link expires after five minutes. Start again if the link
expires or the CLI or Dashboard restarts during sign-in. With `--json`, the
link and device code appear on stderr and stdout contains the final result.

A session that survives credential replacement can write its old login back
or cause the new credential to be marked as signed out. A launch may use that
old login before the next account check detects the mismatch. Manually restart
any sessions still running with the old login. If a session already restored
the old files, sign in again.

Antigravity uses an undocumented file storage setting. A future CLI may stop
honoring it. Zylos checks the account before launching and starts only when
the account matches. If a saved login reports `CREDENTIAL_UNAVAILABLE` after
sign-out or an account change, sign in again with `--replace <id> --login`.
Antigravity also needs network access to check an existing login. During an
outage sessions wait for their next retry and background tasks fail. Queued
messages remain pending and resume on a successful retry after the network
recovers.

Set the default with `zylos credential default <runtime> <id|builtin>`.
Set a group override with
`zylos group credential set --group <group> --runtime <runtime> --credential <id|builtin>`.
The corresponding `get` and `reset` commands take the group and runtime.
To select a credential when starting a group, pass `--credential <id|builtin>`
to `zylos group start`.

Replace a key or token with `zylos credential add <runtime> --replace <id>`
and provide the new value on stdin. Replacement uses the saved address.
If a change requires session restarts, repeat it with `--yes` to confirm.
Use `zylos credential remove <runtime> <id>` after removing all references to it.
Removal also fails if a running or starting session uses the credential. With
`--json`, the error's `references` field lists the affected session groups.
Sessions whose launch records cannot be read are skipped. If the list of
running sessions cannot be read, removal fails. Try again.

If engine settings override a credential, adding it, replacing it, setting it
as the default, or selecting it for a session group fails. Remove the settings
named in the error first. For Claude, these are entries in the `env` block of
`~/.claude/settings.json`.

To change an address, add a credential with the new address, switch any group
overrides and the default to it, then remove the old credential. The
`builtin` credential uses the engine's own sign-in or setup command.

In a session that uses a saved credential, `zylos` commands ignore that engine's credential environment variables, including one set for a single command. Pass the key with the command's flags or stdin. `zylos component exec` keeps the environment unchanged.

A session that is starting while a default changes or a key is replaced may
start with the previous credential or key. Restart that session to apply the
change. After replacing a key, quota displays and alerts can still reflect the
previous account while its sessions run or their latest eligible samples remain.
A Codex launch or health check that reaches the credential directory
during replacement may have to retry once the directory becomes available.
A Codex session that is starting while its key is replaced may start with
either key. Both keys use the same saved address.

Codex links the credential directory's configuration and sessions to the shared
Codex home. A regular file or directory occupying either link path blocks launch
until the path is repaired. The complete credential address appears in Codex's
process arguments and can be seen locally with `ps`.
