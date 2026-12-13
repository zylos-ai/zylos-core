# c4-send.js — Send Interface

Sends agent messages to external channels. Commits the outgoing audit row before delegating to the channel's `send.js` script.

## Usage

```bash
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js <channel> <endpoint_id>
Your message here. Quotes, $vars, `backticks` — all safe.
EOF
```

Messages are piped via stdin using a heredoc. This bypasses shell argument parsing entirely, so any content (quotes, variables, markdown) is delivered verbatim.

### Important safety rule

- The heredoc terminator line (for example `EOF`) is shell wrapper syntax, not part of the message body.
- Do not include the terminator token itself as a standalone line inside the message content.
- When generating a send command, treat the wrapper as fixed boilerplate and only substitute `<channel>`, `<endpoint_id>`, and the message body.

### How it works

1. When stdin is piped, c4-send.js reads the full message from stdin.
2. The heredoc content is raw bytes — no shell escaping needed.
3. c4-send.js passes the message to the channel's `send.js` script via `spawn()`.

## Examples

```bash
# Send to Telegram DM
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js telegram 8101553026
Hello! This message has "quotes" and $100 safely.
EOF

# Send to Lark group thread (multi-part endpoint)
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js lark "chat_xxx|type:group|root:msg_yyy"
Report ready. Contains **markdown** and "special chars".
EOF

# Broadcast to all subscribers (no endpoint)
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js telegram --stdin
Hello everyone!
EOF
```

If the message body itself may contain a line like `EOF`, use a different terminator token for the wrapper, for example:

```bash
cat <<'C4MSG' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js telegram 8101553026
This message can mention EOF safely.
C4MSG
```

**Note**: Endpoint structure depends on the channel implementation. Some channels use multi-part endpoints with pipe-separated values. Always quote multi-part endpoints as a single argument.

## Session Groups

Core asks `<skillsDir>/<channel>/scripts/session-group.js <endpoint>` which
group handles the address before BeforeSend, recording or delivery. The script
runs through Node argv without a shell, with closed stdin, component cwd and the
send environment. Queries run for every send, without caching, under a five-second
timeout and 4 KiB stdout limit. Core removes only one final LF/CRLF; empty output,
a missing script or NULL endpoint means the overall namespace. Nonempty output
must match the group-name grammar and 95-character limit. Failure, timeout,
oversized output or invalid output refuses with `SESSION_GROUP_QUERY_FAILED`,
without hooks, messages, sends or a fallback. The fixed `dashboard origin`
address belongs to `origin` for both directions and never queries the script.

Core compares this one result with inherited `ZYLOS_SESSION_GROUP` when the key
exists. Empty or unknown sender values fail `UNKNOWN_GROUP`; `origin` is checked
like any group. Different groups fail `CROSS_SESSION_OUTBOUND`, even for a first
message to a new recipient or a group not yet in history. The error supplies the
responsible group and an internal command with destination/text/reason placeholders;
it does not echo the endpoint. Ask the owning thread to deliver the message and
judge the request; never change your environment to bypass the check. A missing
namespace binding may be created for this command, but no message is recorded.

Without the sender key, the comparison is skipped and the message is still
queried and recorded under the component's answer. A `ZYLOS_RUN_ID` alone does
not activate the check. Message history never chooses ownership. The answer is
used once for checking, hook options and recording; the transaction does not
recheck. Legacy trailing `--session-group NAME` is silently accepted and discarded,
while malformed placement still fails `INVALID_ARGS`. Generated reply-via omits
it. `--group` is not accepted. Use stdin for literal option tokens in content.

In native single mode (`session_mode: "single"` in `config.json`) only Origin runs
and it handles every address. Origin and senders without a session environment
(no `ZYLOS_SESSION_GROUP`) read `session_mode` strictly on every send; a missing
file or key keeps the rules
above, and senders with any other group never read it. In native single no
comparison is made and every outbound row, including system notices, is recorded
under `origin`. The component is still queried: its answer only feeds the
BeforeSend hook, and a failed query still refuses. If `config.json` cannot be
read or holds an invalid mode, the send is not refused: it follows the multi
rules and prints one `[C4] WARNING` line.

After a switch back to multi, the Origin run that crossed the switch (or the
first Origin run after it) may still answer the exact channel and endpoint of a
message delivered to Origin in single mode; that reply is recorded under
`origin`. This holds only while the latest completed switch targeted multi and
no Origin run has ended since that switch completed. Any other address, including
another message id in the same chat, follows the check above.

System notification callers and Core PM2 service startup
paths clear both session variables from the invoking environment, including
`zylos start`, init, ecosystem restarts, component registration and upgrade
recovery. PM2 `--update-env` merges values into each service's saved environment;
omitting keys does not remove them from an already contaminated service record.
Such records require `pm2 delete <name>` followed by a fresh start to clear the
saved session identity. This is a per-service record limitation, not leakage
from the PM2 daemon's own environment. No automatic record deletion is added.
OpenMax's direct `comm.send`/`comm.ask` bypass C4 and are outside this guard.

## Absorbed Replies

```bash
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js --absorbed-reply <runId> <id>
Reply content.
EOF
```

This reads the absorbed message's original route from the database. Supply the
transition UUID and positive decimal message id; do not copy the endpoint from
message text. The message must still belong to that transition's absorbed set.
Internal routes delegate to the internal handler. External absorbed replies use
the same component query and sender check as ordinary sends, rather than the
absorbed row's old group. If refused, relay the reply text and exact absorbed
command to the responsible group; do not reconstruct its endpoint.

## Internal Messages

```bash
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js internal telegram:team
Please check the current status.
EOF
```

The sender comes from `ZYLOS_SESSION_GROUP`; the target is a full group. A target
may be new if its namespace belongs to an installed component; sending creates
its message/head so its thread can start. Unknown or uninstalled namespaces fail.
Content is stdin-only. Extra arguments, `--session-group`, and `--group` are
rejected. A successful command reports that the message was queued. In native
single mode Origin is the only thread, so internal messages, including absorbed
internal replies, fail `INTERNAL_SINGLE_MODE` and nothing is written; if
`config.json` cannot be read, Origin's message is sent under the multi rules with
one warning line.

## Attachments

Send files to an external channel or Dashboard with `--attach <absolute path>`, repeated
for each file (at most 10). Any text goes on stdin as usual and arrives before
or with the files; with no text, pipe an empty stdin. `--attach` also works
with `--absorbed-reply <runId> <id>`.

```bash
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js telegram 8101553026 --attach ~/zylos/workspace/report.pdf --attach /tmp/chart.png
Here are the report and the chart.
EOF
```

Core decides `image` (PNG, JPEG, GIF, WebP by the file's first bytes) or
`file` for each one. `internal` and `void` refuse `--attach` with
`INVALID_ARGS`, as does text given as an argument instead of on stdin or a
structured message (text starting with `[C4-JSON]`): the `[ATTACHED:]` lines
below would break it. Text that starts with `[MEDIA:` cannot be combined
with `--attach` (`MEDIA_FORMAT_INVALID`); text that only mentions `[MEDIA:]`
later is fine.

Every file is checked (rules below) before anything is recorded or sent; one
refused file means nothing is recorded or sent. Delivery then depends on the
channel component:

- A component that declares `c4_capabilities.attachments` receives one message:
  the text plus the file list. C4 records it once, as the text followed by one
  `[ATTACHED: <path as given to --attach>]` line per file.
- Any other component receives the text first and then one `[MEDIA:<type>]<path>`
  message per file, each recorded on its own. Every part passes the channel's
  checks before the first is sent; the channel's BeforeSend hook may rewrite
  the text but may only pass or abort a file's message (a rewrite fails
  `HOOK_INVALID_OUTPUT`). If a part fails, the rest are not sent and
  the command fails `SEND_FAILED`, naming what was sent, what failed and what
  was not sent. Do not resend the parts already sent.

If a channel's own documentation still shows `[MEDIA:]`, use `--attach` as
described here; Core adapts to old and new components. Component
documentation should say "send files as comm-bridge describes" and never
show `--attach` itself, since an older Core would send that flag as text.

The older form still works for one file: a message that is exactly one line,
`[MEDIA:<type>]<absolute path>`, with nothing else in it. After it is sent,
`c4-send.js` prints a hint on stderr to use `--attach` instead.

Before recording or starting the component, `c4-send.js` checks each file:

- The path is absolute and, after resolving links, names a regular file inside
  `~/zylos/workspace`, `/tmp` or a component's `~/zylos/components/<component>/media`.
  Files elsewhere, such as `~/zylos/vault` or `~/zylos/memory`, are refused:
  copy them into `~/zylos/workspace` or `/tmp` first.
- Credentials are refused even inside those directories: any path segment
  starting with `.env`; a `.ssh`, `.gnupg`, `.aws`, `.config` or `.git`
  segment; file names `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `*.pem`, `*.key`,
  `*.p12`, `*.pfx`, `credentials*` or `config.json` (any case); and hard-linked
  files.

A message whose first non-blank text opens `[MEDIA:` but is not exactly that one
line (blank lines or spaces before it, a tag that never closes, a type that is
empty or holds spaces, a space or tab before the path, trailing spaces, or any
later line) fails `MEDIA_FORMAT_INVALID`; send it with `--attach` instead. `c4-send.js` removes only the one line
ending, LF or CRLF, that a heredoc adds; any other trailing whitespace is refused.
Text messages still have all trailing whitespace removed. Channels read such messages
differently, some taking every later line as part of the path, so Core refuses
them instead of guessing. A refused message records and sends nothing; the other
codes are `MEDIA_SOURCE_FORBIDDEN` (outside the directories, or a credential),
`MEDIA_SOURCE_UNREADABLE` (missing, not a regular file, or unreadable) and
`MEDIA_STAGE_FAILED` (the copy below failed).

A sandboxed component cannot see host paths. Core copies the file to
`~/zylos/components/<component>/.c4-outbound/<id>/<file name>` and the
component receives `/zylos/data/.c4-outbound/<id>/<file name>`; the C4 record
keeps the path as given. Copies are removed after one hour. Copies of a send
that is refused or never starts, and of any part whose sender fails or that is
not sent, are removed at once. A component without a sandbox receives the
checked file's path with links resolved. Core sets no size limit; each channel
applies its own. Dashboard's limit, and what happens when a file
exceeds it, are in `skills/dashboard/SKILL.md`.

Only this host command checks and copies attachments. A sandboxed component's
own sends through its gateway pass unchanged.

## Failures

Empty content and missing component scripts are rejected before writing an audit.
Endpoints containing NUL or more than 131071 UTF-8 bytes return
`ENDPOINT_NOT_PASSABLE` before audit or dispatch. Component spawn failures retain
the audit and return `COMPONENT_SPAWN_FAILED`; a nonzero component exit returns
`SEND_FAILED`, with external delivery unconfirmed. The command does not retry.

## Host Components

A host component's process carries its name in `ZYLOS_COMPONENT`. Before any
other step, including `internal`, `void` and absorbed replies, c4-send resolves
that name. A name that is not an installed host component fails
`COMPONENT_IDENTITY_INVALID` before audit or dispatch. This entry check does not
refuse an identity whose sandbox profile is broken; that only means the check
passes, and the later steps are unchanged: the existing component runner can
still refuse delivery when the destination component's profile is broken. As in
the sandbox gateway, a component may send only through its own channel. For now
a send anywhere else is not refused here: c4-send prints
`CROSS_CHANNEL_FORBIDDEN (not enforced)` on stderr, appends the component, kind
and channel (no endpoint or content) to
`~/zylos/activity-monitor/cross-channel-sends.log`, and then continues through
the normal send steps, which can still fail as usual; the warning does not mean
the message was delivered. Calls without `ZYLOS_COMPONENT` (the Agent, Core
services, the owner) are unchanged.

## The `void` Channel (internal-only messages)

`void` is a virtual channel for internal memos. Messages sent to it are recorded in c4.db like any other conversation row — so session-start context injection and memory dreaming pick them up — but they are **never dispatched** to any channel send script, and display surfaces (Dashboard, etc.) never show them. The endpoint carries the purpose/topic and is **mandatory**:

```bash
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "void" "<topic>"
Internal memo...
EOF
```

Session handoffs do not use `void`: the scoped `handoff.md` is the handoff record.

The recording session must provide `ZYLOS_SESSION_GROUP`, or `ZYLOS_RUN_ID` for
Origin. The group must exist. `void` does not accept `--session-group`.

## Channel Interface Contract

Channels are skills installed in `~/zylos/.claude/skills/`. Each channel must provide:

- **Send script**: `~/zylos/.claude/skills/<channel>/scripts/send.js <endpoint_id> <message>`
- **Optional group query**: `scripts/session-group.js <endpoint_id>` returns the
  same group name that the component uses for inbound messages. It must be a
  regular file and follow the bounded query protocol above; no query means the
  whole component namespace. Dashboard's query refuses `origin`, which Core
  handles through the shared fixed-address rule.
- **Config**: `~/zylos/<channel>/config.json` (for data like `primary_dm`)

The send script must return exit code 0 on success, non-zero on failure.
