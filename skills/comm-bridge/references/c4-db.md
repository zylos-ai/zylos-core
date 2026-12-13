# c4-db.js — Database Module

Core database module for C4, with a standalone CLI for querying conversations and checkpoints.

Conversation text in `recent` output and `insert` receipts is projected for
model-facing use. Read model/memory conversation text through these outputs or
`c4-fetch.js` first, and follow
[Conversation Text and Original Records](../SKILL.md#conversation-text-and-original-records).

## Custom SQL readers

For a custom SQL reader, locate the installed Core package with the same
resolver used by `loadCoreModule` (the package can be separate from the skills).
Run this with `node --input-type=module`, then project each SQL row's full
`content` with its `id` before emitting it:

```js
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const skillsDir = path.join(os.homedir(), 'zylos', '.claude', 'skills');
const { resolveCoreConfigModule } = await import(pathToFileURL(
  path.join(skillsDir, 'comm-bridge', 'scripts', 'core-config-loader.js')).href);
const coreRoot = path.resolve(path.dirname(resolveCoreConfigModule()), '../..');
const { projectC4Content } = await import(pathToFileURL(
  path.join(coreRoot, 'cli', 'lib', 'content-projection.js')).href);
const projectRow = row => projectC4Content(row.content, { c4Id: row.id });
// For every SQL row, write only projectRow(row).
```

The resolver checks `ZYLOS_PACKAGE_ROOT`, the source checkout, the `zylos`
executable on PATH, then `npm root -g` / `zylos`. For a custom skills location,
set `skillsDir` to that actual directory; do not assume the package is inside it.

## CLI Usage

```bash
~/zylos/.claude/skills/comm-bridge/scripts/c4-db.js <command> [args]
```

## Commands

### init

Initialize the database (creates tables if not present).

```bash
c4-db.js init
```

### recent

Get the latest conversations (default: 20), printed in chronological order.

```bash
c4-db.js recent [limit]
```

**Output:** JSON array of the latest conversation records, oldest to newest within the returned slice.

```json
[
  {
    "id": 3126,
    "timestamp": "2026-02-23 04:04:26",
    "direction": "in",
    "channel": "telegram",
    "endpoint_id": "1234567890",
    "content": "[TG DM] alice said: hello",
    "status": "delivered",
    "priority": 3,
    "require_idle": 0,
    "retry_count": 0
  }
]
```

### unsummarized

Show the range and count of conversations not yet covered by a checkpoint.

```bash
c4-db.js unsummarized
```

**Output:**

```json
{
  "begin_id": 3032,
  "end_id": 3125,
  "count": 94
}
```

### checkpoint

Create a checkpoint up to a given conversation id.

```bash
c4-db.js checkpoint <end_conversation_id> [summary]
```

### checkpoints

List all checkpoints in reverse chronological order.

```bash
c4-db.js checkpoints
```

### insert

Insert a conversation record (used by other scripts; rarely needed directly).
The success receipt projects its content, but the stored record is unchanged.
`insert` only writes a database row; it is not a send. Never use it to send to
Dashboard or any other channel, and do not treat its success as a sign that a
send hook accepted the message.

```bash
c4-db.js insert <direction> <channel> <endpoint_id> <content>
```

### groups

List session groups, newest activity first, to find a group's exact full name
(for example the target of an internal message).

```bash
c4-db.js groups [--match TEXT | --active-since MS | --key-match TEXT] [--limit N] [--raw] [--json]
```

- `--match TEXT` matches the group name or its newest inbound message preview,
  ignoring letter case.
- `--key-match TEXT` matches group names only (any part, any letter case); a
  group whose name equals the text exactly comes first.
- `--active-since MS` returns groups active since that Unix time in
  milliseconds, as `{groups, hasOlder}`.
- The three filters are mutually exclusive. Without `--active-since` the result
  is an array.

Each group has `sessionGroup` (the full name to use), `componentName`,
`sessionGroupName`, `lastActivityAt` and `preview` (the newest inbound message,
or `null`). The query only helps find a target; it does not grant permission to
share that group's content. `--raw` adds a technical `messageRaw` field to some
previews; it is not redacted.

### group-queues

Read-only snapshot of the groups that have pending or running inbound messages
or a drain fence.

```bash
c4-db.js group-queues [--json]
```

Returns `{groups, globalFence}`; each group has
`{sessionGroup, pending: {count, oldestAt, head}, running: {count}, fence}`. A
group missing from a successful result has nothing pending, nothing running and
no fence. If the command fails, treat every group's queue as unknown, not as
empty.

### rejection

Look up why an inbound message was rejected.

```bash
c4-db.js rejection --id <id> [--json]
```

It reads historical `auth_rejected` rows and their retained entry-event logs,
and returns the historical reason when present, or `expired_or_missing` when the
log is absent.

### namespace

Look up or assign a component's namespace, the prefix of its session group names.

```bash
c4-db.js namespace get|ensure <component> [--json]
c4-db.js namespace register <component> <namespace> [--json]
```

`get` prints the binding (`{"componentName": ..., "namespace": ...}`) or `null`.
`ensure` assigns one if missing, the same way Core does on the component's first
inbound message. Core may change the name when assigning it (lower case, invalid
characters replaced, a `c-` prefix when it does not start with a letter, at most
32 characters, `-2`, `-3`, ... on a clash), so never assume the namespace equals
the component name. A binding never changes once assigned.

A component that needs its own namespace or group names calls `namespace ensure`
first, never `get`. A newly installed component has no namespace until it first
receives or sends a message, so `get` prints `null` and `session-group` fails
until then; `ensure` assigns it when missing and otherwise returns the existing
binding. `get` is for read-only checks that must not assign one.

### session-group

Print a component's full session group name, for example for
`c4-control.js --group`.

```bash
c4-db.js session-group <component> [--session-group <local group>] [--json]
```

Without `--session-group` it prints the component's overall group (the
namespace). A component without a namespace yet fails with
`SESSION_GROUP_NOT_FOUND`, so a component runs `namespace ensure <component>` once
before its first `session-group` lookup.

## In a Component Sandbox

A sandboxed component sees a thin `c4-db.js` at the same path. It forwards only
these lookups, for the component itself, to the host gateway, which runs the host
CLI; output and exit codes are the host's:

```bash
c4-db.js namespace get|ensure <own component> [--json]
c4-db.js session-group <own component> [--session-group <local group>] [--json]
```

- No profile permission is needed.
- Naming another component fails with `CROSS_CHANNEL_FORBIDDEN`. `namespace register`
  and every other command fail with `INVALID_ARGS` before any host request. The
  database file is not mounted.
- Gateway refusals print `Error [<code>]: sandbox host request failed (<status> <code>)`,
  or the JSON error form with `--json`.
- Lookups share the component's sandbox host request budget; calls over it fail
  with `SANDBOX_RPC_LIMIT`. The result does not change, so look it up once and keep it.
