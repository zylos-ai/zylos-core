# Component hooks

Declare hooks in the component's `SKILL.md` frontmatter. Each event accepts one declaration.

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
  message_deliver: null
```

`session_start` accepts either `text` or the script fields `entry` and
`timeout_ms`. `before_send` accepts the script fields. Entries are relative
files in the component source. `message_deliver: null` reserves the event
without registering a handler. `delivery: stdin` is the existing channel
delivery setting and remains independent of hooks.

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

Review the declaration and source, then pass the digest returned by inspection
to the approval command. Run these commands from the instance owner's shell.

```sh
zylos sandbox hooks inspect example session_start
zylos sandbox hooks approve example session_start <digest>
zylos sandbox hooks approve example session_start <digest> all
zylos sandbox hooks inspect example before_send
zylos sandbox hooks approve example before_send <digest> example:group-42
```

By default, approval uses `own_channel` and covers the component's channel
namespace. Exact groups can include `origin`. For `session_start`, the owner
can pass `all` as the sole scope argument to cover Origin and every current
and future session group. The same scope is available for legacy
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
ineligible for script approval. Review a changed digest before approving it
again. An in-scope script with missing or stale approval is
refused. Startup logs the refusal and omits the shard text. BeforeSend
refuses the send before storage. Uninstall clears hook approvals and
legacy shard declarations.

## Script execution

With an enabled sandbox profile, Core runs the hook under bubblewrap with
read-only code at `/zylos/component` and writable data at `/zylos/data`.
An unavailable sandbox refuses execution. With a disabled or missing
profile, Core starts the approved script as a host subprocess in the
component source directory with only `PATH`, `HOME` and `ZYLOS_DIR` in
its environment. The subprocess runs with the host user's permissions.
Core refuses execution if an existing profile is invalid or unreadable.

Both modes require current owner approval and recheck the source digest
in the child before importing the script. Core passes one JSON object on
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
