# c4-receive.js — Receive Interface

Receives messages from external channels and queues them for delivery to Claude.

Accepted work is written with `status='pending'`.
Queue age alone does not change that status. Live delivery after
`C4_PENDING_MAX_AGE_SECONDS` (default 1800) prepends the elapsed wait and the
receipt time in the dispatcher time zone. The same rule applies to scheduled
and inter-session messages. After a message with this note is submitted, the
same session waits five seconds before receiving another item. On dispatcher
restart, interrupted deliveries return to the queue if they have retry
attempts remaining, regardless of their age.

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

`scripts/c4-receive-options.json`, next to the actual `c4-receive.js`, is the argument list used by the receiver itself. Its format is `{ "options": { "--channel": { "takesValue": true }, "--no-reply": { "takesValue": false } } }`; all accepted names, including aliases, are listed. `takesValue` specifies whether the next word is consumed as a value, even when it begins with `--`. A missing, unreadable or malformed manifest is an installation error: the receiver exits with `INTERNAL_ERROR` before queuing a message.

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

## Message Storage

Inbound content is stored in the conversations DB exactly as received. `c4-receive.js` does not append reply-routing text and does not replace large messages with attachment previews.

## Health Routing

Before committing a message, `c4-receive.js` sends a v2 route request. An explicit pending decision takes precedence over health labels, including rate limiting and recovery waits. Authentication rejection writes a failed row with the permanent category `auth_rejected`. Other unrecovered routes also write failed rows. Replies, when enabled, use a cooldown scoped by channel, normalized endpoint, committed group, runtime, health and reason. A CLI action of `delivered` describes the status reply, not delivery of the inbound work to the runtime.

If IPC is unavailable or returns an invalid response, the entry resolves the target runtime and reads only its runtime-health record. An active mode transition, unknown runtime, missing/unreadable health record, or healthy/rate-limited runtime leaves the work pending. Authentication failure rejects external input; scheduler-originated input remains pending. The whole-agent status projection is not a routing source.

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

Errors include `INVALID_ARGS`, group validation codes, `DB_BUSY`, `INTERNAL_ERROR`, `UNHEALTHY_NOTIFY_FAILED` and `UNHEALTHY_NOTIFY_UNCERTAIN`. A postcommit notice error retains the inbound row and reports `persisted:["D1"]` with its id. An unknown commit state uses `persisted:null`. Do not automatically retry an uncertain or already committed inbound call.

## Fail-Open Behavior

Missing or unreadable target health evidence leaves work pending without inventing a healthy observation.

## Authentication Rejection Lookup

`node c4-db.js rejection --id <id> [--json]` reads the permanent row category and retained entry-event logs. It returns the historical reason when present, or `expired_or_missing` when the log is absent. Log write failure reports `reasonLogged:false` on the inbound result and does not undo the failed row. A missing historical reason is not permission to resend.

## Reply Protocol

When a queued message is delivered to the agent, c4-dispatcher adds a `reply via` suffix for inbound messages that have an endpoint. Session startup context uses the same agent-facing formatting. The suffix is generated from the stored row and kept outside the message body.

```
[TG DM] user said: hello ---- reply via: node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "telegram" "8101553026"
```

For Dashboard conversations other than Origin, live delivery, startup history,
and text fetch output include the inbound row ID in the reply address, for
example `dashboard "conversation_a|msg:42"`. The inbound row keeps the bare
conversation ID as its stored endpoint.
