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

Before anything is recorded or sent, Core asks the channel component which
group handles the address. If that query fails, the send is refused with
`SESSION_GROUP_QUERY_FAILED`: nothing is sent and there is no fallback. The
fixed `dashboard origin` address always belongs to `origin`.

Core compares this one result with inherited `ZYLOS_SESSION_GROUP` when the key
exists. Empty or unknown sender values fail `UNKNOWN_GROUP`; `origin` is checked
like any group. Different groups fail `CROSS_SESSION_OUTBOUND`, even for a first
message to a new recipient or a group not yet in history. The error supplies the
responsible group and an internal command with destination/text/reason placeholders;
it does not echo the endpoint. Ask the owning thread to deliver the message and
judge the request; never change your environment to bypass the check. No message
is recorded. Message history never chooses ownership. `--group` is not accepted.
Use stdin for literal option tokens in content.

In native single mode (`session_mode: "single"` in `config.json`) only Origin
runs and it handles every address, so no sender comparison is made; a failed
component query still refuses the send.

After a switch from single back to multi mode, one narrow exception applies.
Only the Origin run that crossed the switch, or the first Origin run after it,
may still reply to a message that was delivered to Origin in single mode, and
only to that exact message's channel and endpoint. This ends when that Origin
run ends or another mode switch completes; it is not a standing permission. Every other address, including
another message in the same chat, follows the check above.

## Absorbed Replies

```bash
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js --absorbed-reply <runId> <id>
Reply content.
EOF
```

This reads the absorbed message's original route from the database. Supply the
transition UUID and positive decimal message id; do not copy the endpoint from
message text. The message must still belong to that transition's absorbed set.
External absorbed replies get the same ownership check as ordinary sends. If
refused, relay the reply text and exact absorbed command to the responsible
group; do not reconstruct its endpoint.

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
internal replies, fail `INTERNAL_SINGLE_MODE` and nothing is written.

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
refused file means nothing is recorded or sent. In history, a send appears
either as one message (the text followed by one
`[ATTACHED: <path as given to --attach>]` line per file) or, for channels that
take files separately, as the text followed by one `[MEDIA:<type>]<path>`
message per file. In the second case, if a part fails, the rest are not sent
and the command fails `SEND_FAILED`, naming what was sent, what failed and what
was not sent. Do not resend the parts already sent.

Before recording or starting the component, `c4-send.js` checks each file:

- The path is absolute and, after resolving links, names a regular file inside
  `~/zylos/workspace`, `/tmp` or a component's `~/zylos/components/<component>/media`.
  Files elsewhere, such as `~/zylos/vault` or `~/zylos/memory`, are refused:
  copy them into `~/zylos/workspace` or `/tmp` first.
- Credential files are refused even inside those directories
  (`MEDIA_SOURCE_FORBIDDEN`).

A message whose first non-blank text opens `[MEDIA:` but is not exactly one
line of the form `[MEDIA:<type>]<absolute path>` (blank lines or spaces before
it, a tag that never closes, a type that is empty or holds spaces, a space or
tab before the path, trailing spaces, or any later line) fails
`MEDIA_FORMAT_INVALID`; send it with `--attach` instead. `c4-send.js` removes only the one line
ending, LF or CRLF, that a heredoc adds; any other trailing whitespace is refused.
Text messages still have all trailing whitespace removed. A refused message
records and sends nothing; the other codes are `MEDIA_SOURCE_FORBIDDEN` (outside the directories, or a credential),
`MEDIA_SOURCE_UNREADABLE` (missing, not a regular file, or unreadable) and
`MEDIA_STAGE_FAILED` (Core could not copy the file for a sandboxed channel
component).

Core sets no size limit; each channel applies its own. Dashboard's limit, and
what happens when a file exceeds it, are in `skills/dashboard/SKILL.md`. These
checks apply to files sent with this command.

## Failures

Empty content and missing component scripts are rejected before writing an audit.
Endpoints containing NUL or more than 131071 UTF-8 bytes return
`ENDPOINT_NOT_PASSABLE` before audit or dispatch. Component spawn failures retain
the audit and return `COMPONENT_SPAWN_FAILED`; a nonzero component exit returns
`SEND_FAILED`, with external delivery unconfirmed. The command does not retry.

## Host Components

A host component's own process (with `ZYLOS_COMPONENT` set) may send only
through its own channel; its identity checks are described in
`docs/component-hooks.md` ("Sending from a host component") in the Core
repository. Calls without `ZYLOS_COMPONENT` (the Agent, Core services, the
owner) are unaffected.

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

Channel components implement the send side described in
`docs/component-hooks.md` ("Channel send contract") in the Core repository.
