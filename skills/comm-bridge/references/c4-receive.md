# c4-receive.js — Receive Interface

Receives messages from external channels and queues them for delivery to Claude.

Accepted work is written with `status='pending'`.
Rejected work is recorded with `status='failed'`; a status reply does not
deliver that work to the runtime.

## Usage

```bash
~/zylos/.claude/skills/comm-bridge/scripts/c4-receive.js \
    --channel <channel> [options] --content "<message>"

# Content piped on stdin (any size)
printf '%s' "$message" | ~/zylos/.claude/skills/comm-bridge/scripts/c4-receive.js \
    --channel <channel> [options] --content-stdin
```

## Options

| Option | Description |
|--------|-------------|
| `--channel <name>` | Channel name (required unless `--no-reply`) |
| `--endpoint <id>` | Endpoint identifier. Can contain multiple space-separated parts (e.g., `"chat_id topic_id"` for Lark topics) |
| `--content <text>` | Message content (this or `--content-stdin` is required) |
| `--content-stdin` | Read the message content from stdin instead of `--content` |
| `--priority <1-3>` | Priority level (default: 3) |
| `--no-reply` | Mark the message as having no reply target; defaults channel to `system` |
| `--block-queue-until-idle` | Wait for sustained idle, then block later dispatch until execution settles |
| `--require-idle` | Legacy alias for `--block-queue-until-idle` |
| `--json` | Output structured JSON instead of plain text |
| `--session-group <name>` | Component-local group name; validated before routing or database writes |
| `--core-source scheduler` | Mark a scheduler-originated call; other values are rejected |

Unknown options are ignored with an `Ignored unknown option: --name` notice on stderr; the next word is also skipped when it does not start with `--`, and option values are never included in the notice.

## Content from stdin

`--content` passes the whole message as one command-line argument, and the operating system limits its size (on Linux, 128 KiB for a single argument). A longer message cannot reach `c4-receive.js` this way: starting the process fails before any message is queued. Channels that forward large payloads (group context, history, reply context) should pipe the body on stdin with `--content-stdin` instead.

- The whole of stdin, up to end of input, is the message content. It is stored exactly as received, so a heredoc's final newline is kept; use `printf '%s'` or write the body without a trailing newline when that matters.
- `--content-stdin` cannot be combined with `--content`, needs piped input (a terminal on stdin is rejected), and empty input is rejected. These errors exit with `INVALID_ARGS` before anything is queued.
- The caller must close stdin after writing the body; `c4-receive.js` waits for end of input.
- Some argument errors are reported before stdin is read, so writing the body can then fail with `EPIPE`. Take the result from the output and exit status, not from the write.
- A component that must also work with an older comm-bridge can check for `--content-stdin` in `scripts/c4-receive-options.json` and fall back to `--content` when it is not listed.

From Node.js:

```js
import { execFile } from 'node:child_process';

const child = execFile('node', [C4_RECEIVE, '--channel', 'telegram', '--endpoint', chatId, '--json', '--content-stdin'],
  (err, stdout) => { /* parse stdout as JSON */ });
child.stdin.on('error', () => { /* EPIPE after an argument error; stdout has the result */ });
child.stdin.end(content);
```

In a component sandbox, `c4-receive.js` is a thin client that sends the piped message to the host gateway with the request. A gateway request, message included, is limited to 1 MiB.

## Priority Levels

| Priority | Type | Description |
|----------|------|-------------|
| 1 | Urgent | System alerts, immediate execution |
| 2 | High | Important user messages |
| 3 | Normal | Default priority |

## Examples

```bash
# Standard user message from Telegram
~/zylos/.claude/skills/comm-bridge/scripts/c4-receive.js \
    --channel telegram --endpoint 8101553026 \
    --content '[TG DM] user said: hello'

# System message (no reply routing)
~/zylos/.claude/skills/comm-bridge/scripts/c4-receive.js \
    --channel system --priority 1 --no-reply \
    --content '[System] Check context usage'

# Idle-only delivery
~/zylos/.claude/skills/comm-bridge/scripts/c4-receive.js \
    --channel scheduler --block-queue-until-idle \
    --content 'Run daily report'

# Lark topic (endpoint with multiple parts)
~/zylos/.claude/skills/comm-bridge/scripts/c4-receive.js \
    --channel lark --endpoint "chat_xxx topic_yyy" \
    --content '[Lark] user said: hello'

# Large payload piped on stdin
printf '%s' "$formatted_payload" | ~/zylos/.claude/skills/comm-bridge/scripts/c4-receive.js \
    --channel telegram --endpoint 8101553026 --json --content-stdin
```

## Health Routing

Before committing a message, `c4-receive.js` sends a v2 route request. It
stores the inbound row as pending. External input for a runtime with failed
authentication triggers a rate-limited authentication check in the background.
When the route reports failed authentication or unavailability, the receiver
sends a generic queue notice after committing the row. The notice requires a
reply address, respects `--no-reply`, and skips scheduler-originated messages.
Both reasons share a ten-minute
cooldown per channel and normalized reply endpoint. The CLI reports
`action: "queued"` when a notice is sent or suppressed by the cooldown.

If IPC is unavailable or returns an invalid response, the receiver resolves
the target runtime and reads its runtime-health record. Work remains pending
during a mode transition or when runtime health cannot be determined. A queue
notice requires a known target runtime with failed authentication or
unavailability.

## JSON Output

When `--json` is passed, all output uses structured JSON on stdout.

**Success:**

```json
{"ok": true, "action": "queued", "id": 42, "sessionGroup": "telegram", "runtime": "claude"}
```

**Error:**

```json
{"ok": false, "error": {"code": "INVALID_ARGS", "message": "--content is required", "persisted": []}}
```

Errors include `INVALID_ARGS`, group validation codes, `DB_BUSY`, `INTERNAL_ERROR`, `UNHEALTHY_NOTIFY_FAILED` and `UNHEALTHY_NOTIFY_UNCERTAIN`. A postcommit notice error retains the inbound row and reports `persisted:["D1"]` with its id. An unknown commit state uses `persisted:null`. An in-process Dashboard first send using `options.launchConfig` can be refused with `launch_config_invalid` or `launch_target_unavailable` and a separate `reason`. On that path a postcommit error puts the numeric message ID in `persisted` and repeats it in `id`. This includes `ROUTE_QUERY_FAILED` when the health query fails after the transaction commits. Do not automatically retry an uncertain or already committed inbound call.

## Fail-Open Behavior

Missing or unreadable target health evidence leaves work pending without inventing a healthy observation.

## Authentication Rejection Lookup

To look up why an inbound message was rejected, use
[`c4-db.js rejection`](c4-db.md#rejection).

## Quotes in a Channel Message

A channel that wraps a message in `<current-message>` can attach the messages the
sender quoted. Put a `<quotes>` block at the end of the block, after the sender's words:

```
<current-message>
Mia said: @Agent
<quotes count="3">
One optional line of guidance for the agent.
<quote n="1" message-id="1790000000001">
<excerpt>Plan the login flow</excerpt>
<note>Add SMS?</note>
</quote>
<quote n="2" recalled="true">
<note>What was it?</note>
</quote>
<quote omitted="1"/>
</quotes>
</current-message>
```

- The block starts with `<quotes count="N">` on its own line, where N is a positive integer
  for the number of quotes the sender attached. It ends with `</quotes>`, which closes the
  `<current-message>` body. A `<quotes>` tag anywhere else is part of the sender's words.
- The first line inside the block may be one line of guidance for the agent. Dashboard does
  not show it.
- Each entry opens with `<quote …>` and closes with `</quote>`, each on its own line. With
  `n="N"` the entry is shown as quote N; without `n` it is shown without a number.
  `recalled="true"` marks a recalled message: Dashboard shows its own "recalled" label and
  ignores any text in the entry's `<recalled>` element. Other attributes are for the agent;
  Dashboard ignores them.
- Inside an entry, `<excerpt>` holds the quoted text and `<note>` holds the sender's comment
  on it. Both are optional and appear at most once. Dashboard removes two spaces of
  indentation after each line break inside them.
- `<quote omitted="K"/>` as the last line inside the block says that K more quotes were not
  included.
- Escape `<` and `>` as `&lt;` and `&gt;` in all text that comes from people: the sender's
  words, excerpts and notes. Otherwise text a person types in this format is shown as quotes.
  Dashboard also decodes `&amp;`; escape `&` as `&amp;` too if a typed `&lt;` must be shown
  as written.

Dashboard shows each entry as a quote, numbered when it has `n`, with the excerpt as a block
quote and the note after it, in the reader's language. A conversation preview whose words are empty or
only @mentions shows the number of quotes instead (`@Agent · 3 quotes`). The agent receives
the message unchanged.

## Reply Protocol

When a queued message is delivered to the agent, c4-dispatcher adds a `reply via` suffix for inbound messages that have an endpoint. Session startup context uses the same agent-facing formatting. The suffix is generated from the stored row and kept outside the message body.

```
[TG DM] user said: hello ---- reply via: node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "telegram" "8101553026"
```

For Dashboard conversations other than Origin, live delivery, startup history,
and text fetch output include the inbound row ID in the reply address, for
example `dashboard "conversation_a|msg:42"`. The inbound row keeps the bare
conversation ID as its stored endpoint.
