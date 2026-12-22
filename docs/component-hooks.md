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

`name`, `order` and `budget` follow the same rules as a `SKILL.md` shard.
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

Claude, Codex and Antigravity share the core startup shards. Identity and
references come first. Custom directives, declared component shards and
component-hooks come next, followed by c4-conversations and onboarding.
The final onboarding shard has an empty body unless
`.zylos/onboarding-pending` exists; its body comes from the packaged
`templates/onboarding.md`, so no deployed instruction copy is needed.

Claude runtime hooks can run in parallel and attach context in completion
order. Codex attaches hook output in configuration order, with generated shard
commands kept in chain order. On both runtimes the last content hook computes
all results sequentially, starting with identity, references, c4-conversations
and onboarding. It publishes the batch to registered consumers and continues
to serve late registrations while waiting for its predecessors. Each hook
waits for every shard in the earlier groups to exit. The groups are identity,
references, the middle shards, c4-conversations and onboarding. Middle
shards can finish in any order. Each hook checks whether all its predecessors have
exited. A hook waits for registered predecessors until they exit or its own
backstop expires. If its backstop expires, the hook exits without writing
its section. The gate deadline releases only predecessors that have yet to
register.

With `N` content shards, and `B` shards and `F` fixed boundaries before a given hook, the clock uses these
deadlines from each hook's own start:

| Deadline | Formula |
|---|---|
| Producer compute cutoff `C` | `(N − 1) × T_LINK + 5.5 s` |
| Consumer result cutoff `E` | `max(C + N × 250 ms, 16 s)` |
| Predecessor gate `G` | `E + B × 500 ms + F × 1 s` |
| Start-prompt tail flag wait `W` | `G_(N−1) + 250 ms` |

Each emitter gets the smaller of 5.5 seconds and the remaining compute time.
A consumer emits `UNAVAILABLE` if its result misses the result cutoff.
`T_LINK` is fixed at 1,000 ms.
A component's `order` determines its configured slot number and relative
injection order in Codex. Claude can inject the middle shards in any order.
Component authors must allow for other components' shards to arrive later.
Gaps between `order` values add no slots.

The tail records its completion flag on exit. The start-prompt hook waits
for it up to `W` and then runs the normal startup-prompt action. Its wait
runs concurrently with the content hooks. Compact triggers skip the
startup-prompt step.

The emitter budget starts when Core hands control to a shard. It includes host authorization, sandbox admission and its
lock wait, process startup, and the hook. The hook process gets the smaller
of its declared timeout and the remaining time minus 500 ms. That margin
reserves time for process cleanup and reporting. Core skips process launch
when that time is exhausted. If the outer deadline fires, Core signals the
hook process group before reporting the shard timeout.

Every shard hook process also has a backstop that ends it, measured from the
process's own start. All backstops are derived from the chain length, so adding
shards moves them together:

| Hook process | Backstop |
|---|---|
| Content shard | `max(17 s, G + 1 s)` |
| `start-prompt` | `max(17 s, W + 3 s + 1 s)` |
| `fg` | 17 s |

When the `start-prompt` backstop fires during a READY write, it waits up to
2 more seconds for that write to finish. Claude and Codex hook timeouts use
`backstop + 2 s + 1 s`, rounded up to whole seconds. Codex applies a
25-second minimum. Antigravity runs the whole chain in one hook process
with a 55-second budget.

The router waits for the session to publish READY. It stops a launch that is
not READY 30 seconds after the launch, unless the runtime has reached
SessionStart by then. In that case it waits until the hooks' READY window, measured
from that SessionStart, has ended, plus two router polls. The window is the
`start-prompt` backstop plus the 2-second write grace, or 57 seconds on
Antigravity. It is computed from the current chain at that moment.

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

## Structured content capability

Set `c4_capabilities.content` to `envelope` to receive the original C4 envelope,
or `markdown` to receive its Markdown projection. Omit the key to receive the
envelope's plain-text fallback. Core checks the declaration for messages that
start with the exact C4 marker and newline after BeforeSend. An unsupported
value fails with `CHANNEL_CAPABILITY_INVALID` before recording or delivery.
See [channel projection](c4-content-protocol.md#channels-without-envelope-support)
for the delivery rules.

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

A version 2 approval stores `version`, `digest`, `declarationDigest`, and
`scope`. Inspection and approval use the full digest. For a script, it
includes a hash of the installed source tree excluding `node_modules`.
Symlinks and special files make that tree ineligible for script approval.
At runtime, Core checks the approved scope and declaration digest. Edits
to source files alone do not invalidate a version 2 approval.

The first in-scope run with a version 1 record verifies the full digest
before replacing the file atomically with a version 2 record in the same
scope. If a source edit changes the digest, Core leaves the v1 record intact
and blocks execution until the owner approves the hook again. If replacement
fails after a successful check, Core logs the failure and uses the verified
approval for that invocation.

After a successful sandbox upgrade, Core renews approvals that matched the
previous source and have identical declarations. Both record versions are
eligible for renewal, and renewals write version 2. The upgrade itself
requires owner approval when the new package declares script hooks. The
upgrade result lists renewed hooks and hooks whose full digest could not
be renewed. An in-scope script with missing or stale runtime approval is
refused. Startup logs the refusal and omits the shard text. BeforeSend
refuses the send before storage. Uninstall clears hook approvals and
legacy shard declarations.

With a disabled or missing sandbox profile, inspection returns
`approvalRequired: false`. Existing approved scope remains effective without
checking the stored digest. With no approved scope, named shards cover all
session groups and the individual `session_start` and `before_send` hooks
use `own_channel`. An owner can record a scope through the approval command.
If the sandbox is enabled later, Core applies the approval checks above.

## Script execution

With an enabled sandbox profile, Core runs the hook under bubblewrap with
read-only code at `/zylos/component` and writable data at `/zylos/data`.
An unavailable sandbox refuses execution. With a disabled or missing
profile, Core starts the script as a host subprocess in the
component source directory with only `PATH`, `HOME` and `ZYLOS_DIR` in
its environment. The subprocess runs with the host user's permissions.
Core refuses execution if an existing profile is invalid or unreadable.

Both modes verify that the entry is a regular source file inside the component
before importing the script. Core passes one JSON object on
stdin without injecting session variables or projecting component `.env`
values into the hook environment. Stdout is limited to 1 MiB, stderr is
discarded, and Core kills the hook process group when the timeout or output
limit is reached.

SessionStart hooks share the [shard emitter deadline](#session-start-timing).
The hook process has at most five seconds to run, with 500 ms reserved for
cleanup and reporting within the default 5,500 ms emitter budget.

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
