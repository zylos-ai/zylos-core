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

## Owner approval

Review the declaration and source, then pass the digest returned by inspection
to the approval command. Run these commands from the instance owner's shell.

```sh
zylos sandbox hooks inspect example session_start
zylos sandbox hooks approve example session_start <digest>
zylos sandbox hooks inspect example before_send
zylos sandbox hooks approve example before_send <digest> example:group-42
```

Without explicit session groups, approval covers the component's channel
namespace. Exact groups can include `origin`. Startup uses the managed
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

Enable the component sandbox before running approved scripts. Core uses
the component's existing sandbox and read-only code mount, rechecks the
source digest inside the mount, and passes one JSON object on stdin.
Hook processes receive a sandbox environment without session or projected
component environment variables. Stdout is limited to 1 MiB, stderr is
discarded, and Core stops the process tree when the timeout or output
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
export) inside the sandbox with the normalized SessionStart context.
