# c4-control.js — Control Queue Interface

System control plane for heartbeat probes, maintenance commands, and other out-of-band instructions that bypass the normal conversation queue.

Control messages are stored in the `control_queue` table in `~/zylos/comm-bridge/c4.db`.

## Usage

```bash
~/zylos/.claude/skills/comm-bridge/scripts/c4-control.js <enqueue|get|ack|expire> [options]
```

## Subcommands

### enqueue

Insert a new control message into the queue.

```bash
c4-control.js enqueue --content "<text>" [--priority 3] [--block-queue-until-idle] [--bypass-state] [--ack-deadline <seconds>] [--available-in <seconds>] [--no-ack-suffix] [--group G] [--target-run ID [--expected-runtime RT] [--expected-session ID]] [--json]
```

| Option | Description |
|--------|-------------|
| `--content <text>` | Instruction content (required) |
| `--priority <n>` | Priority level (see Priority Levels below, default: 3 = normal) |
| `--block-queue-until-idle` | Wait for sustained idle, then block later dispatch until execution settles |
| `--bypass-state` | Deliver regardless of current state |
| `--ack-deadline <seconds>` | Seconds from now until the control times out if unacknowledged |
| `--available-in <seconds>` | Delay before the control becomes eligible for delivery |
| `--group <G>` | Target session group. Required once `session_mode` is set in config.json or during a mode switch; see [Target Session Group](#target-session-group) |
| `--target-run <ID>` | Bind to the observed running run ID; rejected if the target changed or is not ready |
| `--expected-runtime <RT>` | With `--target-run`, require the observed runtime to match (for example `claude` or `codex`) |
| `--expected-session <ID>` | With `--target-run`, also require the observed runtime session ID to match |
| `--json` | Emit a structured enqueue result, including the binding when present |
| `--no-ack-suffix` | Do not append `ack via` suffix; dispatcher marks done right after successful submit |

**Output:**

```
OK: enqueued control 42
```

#### Target Session Group

`--group` names the session that receives the control.

- **When it is required:** whenever `~/zylos/.zylos/config.json` contains `session_mode` (multi mode, or single mode after migration), and while a mode switch is in progress. Omitting it then is rejected with `CONTROL_TARGET_REQUIRED` and nothing is queued. Only an install whose config has no `session_mode` accepts a control without `--group`.
- **Which group:** the session the control relates to, for example the session a user is interrupting or the session of the conversation the notice is about. Use `origin` only for a notice that belongs to no specific session. Pass the full group name, including the component namespace (`openmax:dm-<id>`, `telegram:group-100123:topic-45`, or just `openmax` for the component's overall group); unlike `c4-receive --session-group`, nothing is prefixed for you. In single mode after migration the only target is `origin`.
- **Acknowledgement deadline:** a targeted control that keeps the ack suffix must also pass `--ack-deadline`; otherwise it is rejected with `ACK_DEADLINE_REQUIRED`.
- **Delivery is not guaranteed:** controls are delivered only to a running session. A control for a session group that is not running stays pending until that group next starts, and that start marks it `timeout` (`last_error=SESSION_ENDED`) without delivering it. Origin's own restarts keep its pending controls. Senders must not assume delivery: read the result with `get`, or treat the control as best effort.

Content starting with `[KEYSTROKE]` sends a raw key to the session instead of
text. It is reserved for Core's own hooks and services; do not enqueue it in
normal work.

A notice that should become part of the agent's conversation history (and so feed nightly memory dreaming) is not a control: send it as an ordinary message with [c4-receive](c4-receive.md). Memory dreaming reads conversations, so controls are excluded.

### get

Retrieve the current status of a control record.

```bash
c4-control.js get --id <control_id>
```

**Output:**

```
status=pending
```

Possible status values: `pending`, `running`, `done`, `failed`, `timeout`, `superseded`.

### ack

Acknowledge a control message, marking it as done. Idempotent for records already in a final state.

```bash
c4-control.js ack --id <control_id>
```

**Output:**

```
OK: control 42 marked as done
```

If already in a final state:

```
OK: control 42 already in final state (done)
```

### expire

Expire a control that is still `pending` or `running`, so it is not delivered
or awaited any longer.

```bash
c4-control.js expire --id <control_id>
```

On success the control becomes `timeout` with `last_error` set to
`MANUAL_EXPIRED`, and the updated record is printed as one line of JSON. A
control that does not exist or is already in a final state fails with
`CONTROL_NOT_ACTIVE`.

## In a Component Sandbox

A sandboxed component sees a thin `c4-control.js` at the same path. It forwards enqueue requests to the host gateway, which queues notices at priority 3. As on the host, the caller decides whether the agent acknowledges the notice.

```bash
c4-control.js enqueue --content "<text>" --group <target> [--no-ack-suffix] [--ack-deadline <seconds>] [--priority <n>] [--json]
```

- `--group` is required. In native single-session mode, use `origin` or a group in the component's own namespace, even if the group has not been created. Both targets route to Origin. In multi-session mode, use an existing group in the component's namespace. An unhosted group requires `control.allowActions` to include `enqueue`. A hosted group requires its exact name in `control.hostedTargets` and the notice goes to its current host. This permission applies independently of the global enqueue switch.
- To get a full group name, run `c4-db.js namespace ensure <component>` once, then `c4-db.js session-group <component> --session-group <local group>`. The registered namespace can differ from the component name. See [c4-db](c4-db.md#in-a-component-sandbox).
- Acknowledgment follows the host rules: `--no-ack-suffix` queues a plain notice; otherwise the ack suffix is appended and `--ack-deadline` is required (`ACK_DEADLINE_REQUIRED` without it). Both may be given together.
- `--ack-deadline` is limited to 1–3600 seconds in a sandbox.
- `--priority` is validated and ignored, so a component can pass the same argv on the host and in the sandbox.
- `get`, `ack`, `expire` and every other enqueue option fail with `INVALID_ARGS` before any host request.
- Output and exit codes follow the host CLI. The gateway does not report superseded controls, so the `superseded` line and `supersededCount` are absent.
- Gateway refusals keep their codes, including `CROSS_CHANNEL_FORBIDDEN` for a disallowed target and `CONTROL_ACTION_FORBIDDEN` for `[KEYSTROKE]` content.

## Priority Levels

Control queue priorities mirror the conversation queue, with an additional level 0 for liveness-critical messages.

| Priority | Level | Description | Example |
|----------|-------|-------------|---------|
| 0 | Critical | Liveness probes that must run before anything else | Heartbeat |
| 1 | Urgent | Time-sensitive system operations | — |
| 2 | High | Important but not time-critical | — |
| 3 | Normal | Routine periodic checks (default for most control messages) | System health alert |

Lower number = higher priority; controls with the same priority are delivered oldest first.

## Auto-Appended Ack Suffix

By default, when a control message is enqueued, the C4 layer automatically appends an ack instruction to the stored queue content.

The stored content will include a suffix like:

```
---- ack via: node /path/to/c4-control.js ack --id 42
```

Callers do **not** need to include ack instructions in `--content`. The recipient uses the appended suffix to acknowledge the control after processing.

For slash-style controls that must stay as a clean command (for example `/clear` in Codex), use `--no-ack-suffix`. In that mode, dispatcher marks the control as `done` immediately after successful submit.

## Status Lifecycle

```
pending ──► running ──► done
                   └──► failed
pending ──► timeout  (ack deadline exceeded)
pending ──► superseded  (replaced by a newer equivalent pending control)
pending/running ──► timeout  (expired with `expire`)
```

- `pending`: Queued, waiting for delivery
- `running`: Delivered, awaiting ack
- `done`: Acknowledged successfully
- `failed`: Delivery or processing failed
- `timeout`: Ack deadline exceeded without acknowledgement, or expired with `expire`
- `superseded`: Older equivalent pending control replaced by a newer one; retained for audit only

## Examples

```bash
# Heartbeat probe to Origin with 2-minute ack deadline (ack suffix auto-appended)
~/zylos/.claude/skills/comm-bridge/scripts/c4-control.js \
    enqueue --content "Heartbeat check." \
    --group origin --ack-deadline 120

# Check status of control 5
~/zylos/.claude/skills/comm-bridge/scripts/c4-control.js get --id 5

# Stop waiting for control 5
~/zylos/.claude/skills/comm-bridge/scripts/c4-control.js expire --id 5

# Acknowledge control 5
~/zylos/.claude/skills/comm-bridge/scripts/c4-control.js ack --id 5

# Delayed maintenance command (available in 60s, idle-only, 10-minute ack deadline)
~/zylos/.claude/skills/comm-bridge/scripts/c4-control.js \
    enqueue --content "Run log rotation" \
    --group origin --block-queue-until-idle --available-in 60 --ack-deadline 600

# Enqueue clean slash command (no ack suffix)
node ~/zylos/.claude/skills/comm-bridge/scripts/c4-control.js enqueue --content "/clear" --priority 1 --block-queue-until-idle --no-ack-suffix ${ZYLOS_SESSION_GROUP:+--group} ${ZYLOS_SESSION_GROUP:+"$ZYLOS_SESSION_GROUP"} ${ZYLOS_RUN_ID:+--target-run} ${ZYLOS_RUN_ID:+"$ZYLOS_RUN_ID"}
```
