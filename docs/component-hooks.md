# Component hooks

Declare hooks in the component's `SKILL.md` frontmatter.

```yaml
c4:
  session_start:
    hook_id: example.context
    text: |
      Consult the example component for the current synchronization status.
  before_send:
    hook_id: example.check
    entry: scripts/check-message.mjs
    timeout_ms: 1500
  session_start_shards:
    - name: example-rules
      order: 10
      entry: scripts/emit-start-context.mjs
      budget: { maxChars: 10000, maxTokens: 2200 }
  message_deliver: null
```

`session_start` accepts either `text` or the script fields `entry` and
`timeout_ms`. `before_send` accepts the script fields. Entries are relative
files in the component source. `message_deliver: null` reserves the event
without registering a handler. `delivery: stdin` is the existing channel
delivery setting and remains independent of hooks. Since Core 1.1.0, Core
ignores unknown `c4:` keys and validates the known declarations.

`session_start_shards` accepts a list of up to four separately ordered
script hooks with individual output budgets. Invalid entries are skipped and
reported in session-start diagnostics. Each script uses the SessionStart wire
format below. See the [shard reference](../skills/activity-monitor/references/session-start-shards.md)
for validation and conflict resolution, and
[Session-start timing](#session-start-timing) below for effective timing.

## Legacy `shards.d` declarations

Components written for older Core versions may still declare a shard in
`~/zylos/.zylos/shards.d/<name>.json` (or the equivalent beneath `ZYLOS_DIR`).
Core still reads these files; new components declare shards in `SKILL.md`
instead. A `SKILL.md` declaration wins over a legacy declaration with the same
name. After a successful upgrade, Core removes only that component's legacy
shard declarations superseded by a same-name shard in the new `SKILL.md`.
Unreplaced declarations remain, and failed or rolled-back upgrades skip this
cleanup.

```json
{
  "name": "example-rules",
  "order": 10,
  "emitter": "skills/example/emit-start-context.mjs",
  "budget": { "maxChars": 10000, "maxTokens": 2200 }
}
```

`name`, `order`, `budget` and the optional `independent` flag follow the same
rules as a `SKILL.md` shard.
`emitter` is a module path beneath the installation's `.claude` directory.
Relative paths start there; absolute paths must also resolve there. `~` is not
expanded in JSON paths.

The legacy emitter module exports `emit(payload)` or a default function. It
receives the normalized SessionStart context and returns text (or a promise of
text). Null or undefined means an empty body. It returns context rather than
printing it: Core adds the numbered header, applies the output budget, and
writes stdout. Diagnostics go to stderr. Approval and execution rules are
described under [Script execution](#script-execution).

## Session-start timing

Claude, Codex and Antigravity share the same five core shards (identity,
custom, references, c4-conversations and onboarding). The onboarding shard
always occupies position 5, with an empty body unless
`.zylos/onboarding-pending` exists; its body comes from the packaged
`templates/onboarding.md`, so no deployed instruction copy is needed.

Claude runtime hooks can run in parallel and attach context in completion
order. Codex attaches hook output in configuration order, with generated shard
commands kept in chain order. Core also uses per-session completion flags on
both runtimes to coordinate the shard chain. A flag is written when that
shard's hook process exits, after its stdout has been written.

For content shard **k** (1-based position), the predecessor wait lasts at most
`(k - 1) × T_LINK`, then the emitter is given its separate 5,500 ms wait budget.
`T_LINK` defaults to 1,000 ms; `ZYLOS_SHARD_T_LINK_MS` changes the link wait
only, not the emitter budget. Numeric `order` values and gaps do not add wait
slots. The current chain has five Core content shards, so the first component
is position 6 and can wait 5 seconds if its predecessor is absent.

A component shard declared `independent: true` starts its emitter, including
both source-tree approval checks, when its hook process starts, concurrently
with the predecessor wait. It holds the result and writes it, then its
completion flag, only after the wait ends, so chain order and the visible
failure notices are unchanged. The 5,500 ms emitter budget counts from the
emitter's start in both modes, so an independent shard's slot is bounded by
the larger of its predecessor wait and its emitter budget instead of their sum.
The flag defaults to `false`; shards without it wait first and then emit.

The `start-prompt` step waits for the chain tail's completion flag, for at most
`content shard count × T_LINK`, then runs the normal startup-prompt action even
if the flag never appeared. Its wait is concurrent with the content hooks, not
an extra wait that starts after every emitter has finished. With one component,
that tail wait is up to 5 seconds. Compact triggers skip this startup-prompt
step.

For example, after a missing-predecessor wait of about 4 seconds, an emitter
that starts an 8-second timer can produce the timeout section around 9.5
seconds but exit and write its flag only around 12 seconds. Its eventual return
value is discarded. These are illustrative timings, not exact scheduling
guarantees. The CLI's 17-second backstop is cleared when the awaited shard
function returns; it is **not** a promise that leftover work may run safely
until 17 seconds or that the process will exit then. Runtime hook deadlines are
another outer limit, not a component-controlled extension of the emitter
budget.

## Attachment capability

A channel that can deliver text and files together declares it at the top
level of the frontmatter, outside `c4:` so that older Core ignores it:

```yaml
c4:
  delivery: stdin
c4_capabilities:
  attachments: true
```

Files sent with `c4-send.js --attach` then arrive in the stdin packet's
`attachments` list described in the
[delivery contract](c4-content-protocol.md#post-storage-stdin-delivery).
Without the declaration Core sends the text and then one `[MEDIA:<type>]<path>`
message per file. `c4_capabilities` must be a mapping, `attachments` must be a
boolean, and `attachments: true` requires `delivery: stdin`; otherwise a send
with `--attach` fails `CHANNEL_CAPABILITY_INVALID` before anything is recorded.
Unknown keys under `c4_capabilities` are ignored. BeforeSend sees only the text
of such a message, never the attachment list, and its rewrite of that text must
not open `[MEDIA:` (`MEDIA_FORMAT_INVALID`). For a channel without the
declaration, BeforeSend runs on the text and on each file's `[MEDIA:]` message
before anything is sent. It may rewrite the text, subject to the same rule, but
may only pass or abort a file's message: any rewrite fails `HOOK_INVALID_OUTPUT`
and nothing is sent or recorded. Component documentation should
tell agents to send files as comm-bridge describes and not show `--attach`
itself, because an older Core would send the flag as text.

## Owner approval

With sandboxing enabled, review the declaration and source, then pass the
digest returned by inspection to the approval command. Run these commands
from the instance owner's shell.

```sh
zylos sandbox hooks inspect example session_start
zylos sandbox hooks approve example session_start <digest>
zylos sandbox hooks approve example session_start <digest> all
zylos sandbox hooks inspect example before_send
zylos sandbox hooks approve example before_send <digest> example:group-42
zylos sandbox hooks inspect example session_start:example-rules
zylos sandbox hooks approve example session_start:example-rules <digest>
```

By default, approval uses `own_channel` and covers the component's channel
namespace. Exact groups can include `origin`. For `session_start`, the owner
can pass `all` as the sole scope argument to cover Origin and every current
and future session group. The same scope is available for named
`session_start:<shard-name>` approvals. BeforeSend accepts only the default
or exact groups. Startup uses the managed
session group or Origin. BeforeSend uses the sender's session, including a
hosting session. A sessionless send uses Origin in native single mode and
the resolved destination group otherwise. A hook outside its approved
scope has no effect.

Static approval binds the declaration text and ID and survives unrelated
package updates. Script approval also binds `sourceTreeSha256`, calculated
over regular files and directories in the installed component source,
excluding `node_modules`. Symlinks and special files in that tree make it
ineligible for script approval. After a successful sandbox upgrade, Core
renews approvals that matched the previous source and still have identical
declarations. The upgrade itself requires owner approval when the new package
declares script hooks. The upgrade result lists renewed hooks and hooks that
need review. Out-of-band source edits invalidate existing sandbox approvals.
An in-scope script with missing or stale approval is
refused. Startup logs the refusal and omits the shard text. BeforeSend
refuses the send before storage. Uninstall clears hook approvals and
legacy shard declarations.

With a disabled or missing sandbox profile, inspection returns
`approvalRequired: false`. Existing approved scope remains effective without
checking the stored digest. With no approved scope, named shards cover all
session groups and the individual `session_start` and `before_send` hooks
use `own_channel`. An owner can record a scope through the approval command.
If the sandbox is enabled later, the stored digest must match again.

## Script execution

With an enabled sandbox profile, Core runs the hook under bubblewrap with
read-only code at `/zylos/component` and writable data at `/zylos/data`.
An unavailable sandbox refuses execution. With a disabled or missing
profile, Core starts the script as a host subprocess in the
component source directory with only `PATH`, `HOME` and `ZYLOS_DIR` in
its environment. The subprocess runs with the host user's permissions.
Core refuses execution if an existing profile is invalid or unreadable.

Both modes recheck the launch-time source digest in the child before
importing the script. Core passes one JSON object on
stdin without injecting session variables or projecting component `.env`
values into the hook environment. Stdout is limited to 1 MiB, stderr is
discarded, and Core kills the hook process group when the timeout or output
limit is reached. Session-start hooks also share the component shard's
five-second budget.

SessionStart input has `version: 1`, `hook_event_name: "SessionStart"`,
`hook_id`, Core-generated `request_id` and `invocation_id`, and `context`
with `component`, `session_group`, and available `session_id` and `source`.
Stdout must contain one object with exactly `{"version":1,"text":"..."}`.
An empty string emits no context.

BeforeSend uses the [C4 wire contract](c4-content-protocol.md#beforesend-wire).
The existing `continue` and `abort` results retain their meaning.
`{"version":1,"decision":"rewrite","content":"..."}` replaces the
message body used for audit and delivery. It cannot change the approved
route, session, or environment. The bundled Dashboard validator remains
a Core check and validates the final body.

Existing `shards.d` declarations keep their names, order, and budgets.
Their emitter must belong to the declaring component's skill directory.
Inspect and approve one with `session_start:<shard-name>` in place of the
event name. Core invokes its existing `emit(payload)` export (or default
export) with the normalized SessionStart context under the same execution rules.

## Channel send contract

Channels are skills installed in `~/zylos/.claude/skills/`. Each channel must
provide:

- **Send script**: `~/zylos/.claude/skills/<channel>/scripts/send.js <endpoint_id> <message>`.
  It returns exit code 0 on success and nonzero on failure.
- **Optional group query**: `scripts/session-group.js <endpoint_id>` returns the
  same group name that the component uses for inbound messages. It must be a
  regular file and follow the bounded query protocol in
  [External sends and session handoffs](c4-public-cli.md#external-sends-and-session-handoffs);
  no query means the whole component namespace. Dashboard's query refuses
  `origin`, which Core handles through the shared fixed-address rule.
- **Config**: `~/zylos/<channel>/config.json` (for data like `primary_dm`).

## Sending from a host component

A host component's process carries its name in `ZYLOS_COMPONENT`. Before any
other step, including `internal`, `void` and absorbed replies, `c4-send.js`
resolves that name. A name that is not an installed host component fails
`COMPONENT_IDENTITY_INVALID` before audit or dispatch. This entry check does not
refuse an identity whose sandbox profile is broken; the check passes and the
later steps are unchanged, so the component runner can still refuse delivery
when the destination component's profile is broken. As in the sandbox gateway,
a component may send only through its own channel. Calls without
`ZYLOS_COMPONENT` (the Agent, Core services, the owner) are unaffected.

## Legacy `[MEDIA:]` messages

The older single-file form still works: a message that is exactly one line,
`[MEDIA:<type>]<absolute path>`, with nothing else in it. After it is sent,
`c4-send.js` prints a hint on stderr to use `--attach` instead. Any other
message whose first non-blank text opens `[MEDIA:` fails `MEDIA_FORMAT_INVALID`,
because channels read such messages differently (some take every later line as
part of the path), so Core refuses them instead of guessing.
