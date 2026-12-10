# c4-db.js — Database Module

Core database module for C4. Provides both a programmatic API (imported by other C4 scripts) and a standalone CLI for querying conversations and checkpoints.

Read model/memory conversation text through `c4-fetch.js` or the projected
`c4-db.js` CLI output first. CLI conversation text in `recent` and `insert` receipts is projected through
Core's public text projector; source records and programmatic reconciliation
APIs remain original. Models and memory readers should use these CLI outputs or
`c4-fetch.js`. A custom SQL reader must project complete `content` with
`projectC4Content(content, { c4Id: row.id })` from `cli/lib/content-projection.js`
before formatting, truncation or output. Direct original-body reads require
separate explicit authorization.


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
`c4-db.js insert out dashboard ...` directly writes the database and bypasses
BeforeSend. This existing low-level residual path must not be used for formal
Dashboard sends, and its success does not prove hook validation. No global
write gate is added.

```bash
c4-db.js insert <direction> <channel> <endpoint_id> <content>
```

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
- Lookups share the component's host request budget (8 running, 16 queued; more fail
  with `SANDBOX_RPC_LIMIT`). The result does not change, so look it up once and keep it.

## Programmatic API

When imported by other C4 scripts, `c4-db.js` exports:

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
