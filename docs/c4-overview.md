# C4 internals

This page describes how the C4 communication bridge works inside Core: the
message flow, the dispatcher, the control queue, the session-start
conversation context and the database module. It is for Core maintainers and
component authors. Agents use the `comm-bridge` skill, which documents the
commands and the rules they must follow.

## Architecture

```
Dashboard   ──┐
Telegram    ───┼──► C4 Bridge ◄──► Claude
Lark        ───┘
```

Channel components call `c4-receive.js` to queue inbound messages. The
`c4-dispatcher` PM2 daemon (`c4-dispatcher.js`) polls the pending queue and
delivers messages and controls to the session's tmux pane. The agent replies
with `c4-send.js`, which routes the message to the channel's `send.js`.
`c4-session-init.js` runs as a session-start hook and supplies the conversation
context described below.

## Inbound queue and delivery

Inbound content is stored in the conversations table exactly as received.
`c4-receive.js` does not append reply-routing text and does not replace large
messages with attachment previews; the `reply via` suffix is added only when a
stored row is formatted for the agent.

Accepted work is written with `status='pending'`. Queue age alone does not
change that status. Live delivery after `C4_PENDING_MAX_AGE_SECONDS` (default
1800) prepends the elapsed wait and the receipt time in the dispatcher time
zone. The same rule applies to scheduled and inter-session messages. After
submitting a message with this note, the dispatcher holds the same session's
queue for five seconds before delivering another item.

On dispatcher restart, interrupted deliveries return to the queue if they have
retry attempts remaining, regardless of their age. Group activation errors and
readiness timeouts keep messages queued, as do pre-paste errors that would
otherwise consume a retry (see
[Recovery after unverified delivery](delivery-failure-recovery.md#retry-budget-and-terminal-failures)).
The dispatcher backs off only the affected conversation and clears the delay
after delivery or runtime recovery. Origin uses its resident restart schedule
for startup.

`scripts/c4-receive-options.json`, next to the actual `c4-receive.js`, is the
argument list used by the receiver itself. Its format is
`{ "options": { "--channel": { "takesValue": true }, "--no-reply": { "takesValue": false } } }`;
all accepted names, including aliases, are listed. `takesValue` specifies
whether the next word is consumed as a value, even when it begins with `--`. A
missing, unreadable or malformed manifest is an installation error: the
receiver exits with `INTERNAL_ERROR` before queuing a message.

## Control queue

The dispatcher consumes pending controls in `ORDER BY priority, created_at, id`
order, among controls whose `available_at` has passed. The conversation queue
uses priorities 1–3 (urgent/high/normal). Control priority 0 has no
conversation equivalent: it exists for heartbeat probes that must run before
even urgent conversations.

### Keystroke controls

The dispatcher supports `[KEYSTROKE]` control messages for sending raw
keystrokes to the tmux session. When a control message's content starts with
`[KEYSTROKE]`, the dispatcher:

- extracts the key name (for example `Enter`, `Tab` or `Escape`);
- sends it directly with `tmux send-keys` (no buffer paste, no "Meanwhile"
  prefix, no verification);
- acknowledges the control immediately after delivery.

For example, the permission auto-approve hook enqueues `[KEYSTROKE]Enter` at
priority 0 with `--bypass-state` to confirm Claude Code's permission prompts.

## Session-start conversation context

At session start, `c4-session-init.js` supplies:

1. **Scope instructions**: the working-memory snapshot command, the handoff
   pointer and the alert target.
2. **Recent conversations**: the newest delivered messages recorded strictly
   after the current scope's handoff modification time, or up to six recent
   messages if the scope has no handoff. Within the shard budget of 10,000
   characters and 2,200 estimated tokens, newer messages have priority and are
   shown as a contiguous tail in chronological order. If any messages after
   the handoff are omitted, the same budget includes a notice with their count
   and a command to retrieve the ID range for the current scope.

## Database module API

When imported by other C4 scripts, `skills/comm-bridge/scripts/c4-db.js`
exports, among others:

| Function | Purpose |
|----------|---------|
| `getDb()` | Get/initialize SQLite connection (WAL mode) |
| `insertConversation()` | Queue a new message |
| `getNextPending()` | Get highest-priority pending incoming message |
| `claimConversation(id)` | Atomically claim a pending message for delivery |
| `markDelivered(id)` | Mark a message as delivered |
| `getRecentConversations(limit)` | Get recent conversations |
| `getUnsummarizedRange()` | Get range/count of unsummarized conversations |
| `getConversationsByRange(begin, end)` | Fetch conversations by id range |
| `getConversationsSince(since)` | Fetch conversations at or after a UTC timestamp |
| `createCheckpoint(endId, summary)` | Create a sync checkpoint |
| `getLastCheckpoint()` | Get the most recent checkpoint |
| `formatConversations(records)` | Format records into readable text |
| `insertControl()` | Queue a control message |
| `getNextPendingControl()` | Get next pending control item |
| `claimControl(id)` | Claim a control item for processing |
| `ackControl(id)` | Mark a control item as done |
| `close()` | Close database connection |

## Component upgrade requests

For `upgrade-request.js`, the host returns the receipt once it spawns a
detached worker, which can continue when the requesting service stops. In the
sandbox, the gateway queues the job. If sandbox recovery already triggered an
operational alert for a failed upgrade, Core reuses that alert instead of sending
another failure notice.
