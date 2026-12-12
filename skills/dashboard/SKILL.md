---
name: dashboard
description: Zylos observability dashboard and Dashboard conversation channel. Use when replying to a Dashboard conversation (the reply-via route names the dashboard channel), when sending charts, choice cards, forms or other structured content to a Dashboard conversation, or when sending an image or file attachment there. Also covers the dashboard service itself - agent state, costs, tools, communication, scheduler and PM2 health (full features on Claude runtime; PM2, system health, communication and scheduler monitoring on all runtimes).
type: communication

c4:
  delivery: stdin

c4_capabilities:
  attachments: true

lifecycle:
  npm: true
  service:
    type: pm2
    name: zylos-dashboard
    entry: src/index.js
  data_dir: ~/zylos/components/dashboard
  preserve:
    - config.json
    - dashboard.db
    - spool/
    - backups/
  next-steps: "Dashboard is bundled with Core. Upgrade with zylos upgrade --self; Core owns activity hooks."

# The CLI generates the actual route from config.json `port` (cli/lib/dashboard-install.js,
# applyDashboardRoute); this entry shows the default. The CLI is authoritative.
http_routes:
  - path: /dashboard/*
    type: reverse_proxy
    target: 127.0.0.1:3470
    strip_prefix: /dashboard

---

# Zylos Dashboard

Observability dashboard for a local Zylos agent, with a Dashboard conversation channel.

HTTP consumers: see the [Dashboard API reference](docs/api.md) for health, instance, session-group, usage, components and skills, and push endpoints. API changes must update that reference in the same PR.

## Conversation channel

Before replying, consult [Available structured components](#available-structured-components)
for this Core's component list, selection guidance and complete examples.

Dashboard ships inside Core, so the Core it runs on always provides the
synchronous BeforeSend hook and post-storage stdin delivery this channel needs.
The channel declaration adds no separate service or registration step.

Send through the C4 send entry. Each Dashboard conversation message's reply
route ends with `|msg:<id>` (except Origin). Use the route of the message you are
answering, normally the latest one. To answer messages separately or return to
an earlier question, use that message's route. For proactive sends, use the
bare conversation ID.

```bash
cat <<'EOF_MESSAGE' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js dashboard 'conversation_a|msg:42'
Your plain-text reply.
EOF_MESSAGE
```

Use the reply route from the originating conversation; display names do
not select a destination. Do not call the low-level `c4-db.js insert` command for
Dashboard sends: it bypasses BeforeSend. Core stores the original text, then
passes the six-field delivery packet to `scripts/send.js` on stdin; the script's
argv does not carry the message body. Callers do not construct this packet.

The send check (BeforeSend) accepts plain text up to 65,536 UTF-8 bytes. Content
that starts with `[C4-JSON]` plus a newline must be a valid C4 envelope; malformed
envelopes and oversized messages are rejected before storage, so fix and send
again. A successful send confirms the stored row and channel handoff, not that a
person read it. If a send reports that the message is already stored, do not
resend it. Delivery, question registration and recovery details:
[docs/conversation-channel.md](docs/conversation-channel.md#delivery-and-question-registration).

### Which session group a conversation belongs to

Each Dashboard conversation is its own session group. Its local ID (the endpoint
in the reply-via route) is also its local group name; Core combines it with
Dashboard's namespace into `<namespace>:<local id>`. Core asks the channel for the
group name with `scripts/session-group.js`:

```bash
node ~/zylos/.claude/skills/dashboard/scripts/session-group.js conversation_a
# prints: conversation_a
```

It prints the endpoint unchanged after checking that it is a valid group name
(exit 0), and exits 1 with a message for an invalid name or `origin`. It does not
query any database, so it also returns a group name for a conversation that was
never created. This is a deliberate trade-off: the mapping stays a pure function
of the endpoint, and Core creates the group when it stores the first message for
it.

### The Origin conversation

The first row of "My conversations" is always the Origin conversation, in both
session modes and even before it has any message. It is the fixed address
`dashboard origin`: Core records it in session group `origin` without asking
Dashboard, which is why `session-group.js` refuses `origin`. Reply to it like
any Dashboard conversation:

```bash
cat <<'EOF_MESSAGE' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js dashboard origin
Your plain-text reply.
EOF_MESSAGE
```

- It is writable in single mode too: single's only session is Origin. Other
  conversations stay read-only in single, and "new conversation" stays hidden.
- System alerts land here when `alert_target` is not set, is `default`, cannot
  be parsed, or its channel fails to send.
- It shows the owner's messages, Origin's replies, alerts, and internal messages
  between Origin and other sessions (in both directions). Scheduled tasks
  without a reply address and system messages are not shown; the header still
  shows Origin working, and says "Running a scheduled task" when the latest
  message handed to it came from a scheduled task (handed over is not proof it
  is the one in hand: the scheduler does not wait for Origin to be idle). In
  multi mode an Origin that is not running is
  shown "Asleep"; hovering it explains that the next message wakes it and the
  first reply takes a little longer.
- Another session cannot send to `dashboard origin` directly; it asks Origin to
  relay with `c4-send internal origin`, and that internal message also appears
  here.
- For reminders to the owner, use an IM address or no reply address. Do not set
  a scheduled task's reply address to `dashboard origin`: its trigger is shown
  as a message from the owner.
- It cannot be renamed, deleted or automatically named.

### Agent starts a conversation

From an Agent session in multi-session mode, choose a name of 1 to 40
characters and provide the brief on stdin. Ask the receiving thread to send
the opening Dashboard message to the owner.

```bash
cat <<'EOF_BRIEF' | node ~/zylos/.claude/skills/dashboard/scripts/conversation-start.js 'Website redesign'
Please send the owner an opening message in this Dashboard conversation asking
which pages they want to redesign first.
EOF_BRIEF
```

The command queues the brief as an internal message from the current session
group, sets the display name as an Agent, and prints the new Dashboard
conversation ID. The owner can rename it. If naming fails after the brief
is queued, the command still prints the ID, exits with an error, and shows
the `group-name.js set` command to recover the name. Use `group-name.js`
for Agent-started conversations and `conversation-name.js` for Dashboard's
automatic naming requests.

### Automatic conversation naming

The new-conversation button creates an unnamed draft immediately. On the first
Agent reply, an unnamed Dashboard conversation receives one control instruction
in its own group, with a five-minute acknowledgement deadline. This instruction
stays outside conversation history. Follow it by choosing a contextual name of
at most 20 characters in the conversation's language, then run:

```bash
node ~/zylos/.claude/skills/dashboard/scripts/conversation-name.js '<session-group>' '<name>' --json
```

The command uses the existing 1–40 character rename validation and writes only
while the name is empty. `NAME_WRITTEN` exits 0; `NAME_ALREADY_SET` exits 2 and
preserves the existing name; invalid input or an unavailable conversation exits
1. If naming is impossible, write `unknown` with the same command. Finish without
replying in the conversation. Dashboard also writes `unknown` for failed or
expired naming controls while the name remains empty. Later replies never repeat
the first-reply naming decision. Name changes update open lists and details.
Naming-path exceptions are logged without failing the already stored reply; the
name stays empty and can be set manually. Failed/expired controls are checked
about every 30 seconds, with a read-only name check before any write transaction.

### Available structured components

Prefer a supported component whenever one fits the content; use plain Markdown
only when none does. Keep ordinary replies concise. Selection guidance lives in the
component catalog and is returned by `list` and `describe`; consult it before composing.

Read the component list from the same installed Core before composing a C4 message:

```sh
node ~/zylos/.claude/skills/dashboard/scripts/components.js list --json
node ~/zylos/.claude/skills/dashboard/scripts/components.js describe choice@1 --json
node ~/zylos/.claude/skills/dashboard/scripts/components.js example choice@1
node ~/zylos/.claude/skills/dashboard/scripts/components.js validate message.txt
```

`list` reports only catalog entries implemented by this Core. `describe` returns
its parameters (including transitive definitions in `parameters.$defs`) and generated model instructions; `example` prints a complete
`[C4-JSON]` message suitable for stdin to the original reply-via command. Keep
that command's routing and absorbed-reply form unchanged. `example --json`
returns `{ok:true,data:<message>}` for inspection; send the raw example, not this
wrapper. No command sends a message or contacts another instance. This static
list describes the installed Core, not the version of a remote fleet browser.
Unimplemented or unknown component keys fail instead of offering examples.

Before sending, you can check a message with `components.js validate <file>`
(or pipe it on stdin): it runs the same send-time validator as the Dashboard
send check, exits 0 for valid content, and otherwise exits 1 with the first
error as `<path> [<code>] <message>`, where path is a JSON Pointer such as
`/blocks/0/data/action/type`. With `--json` it prints `{ok:true,data:{valid:true}}`
or `{ok:false,error:{code,path,message}}`. Fix that location and validate again.
Attachment IDs and reply routing are checked only when sending.

Write each envelope and block `fallbackText` as the real message in plain
words; channels without a renderer show only that text. A stored C4 message is
never updated in place: a block sent with `status: "pending"` stays pending, so
send the complete block in a later message. Omit `action.expiresAt`; the host
neither displays nor enforces it, and a late answer to an open question is
still accepted.

#### Diagrams

Use `diagram@1` for two to eight ordered steps, each with one to three
parallel nodes. Direction defaults to vertical; horizontal flows above five
steps and flows in narrow containers render vertically. Links default to an
unlabelled forward arrow; the final step's link is ignored. Unknown valid icon
names are accepted and omitted from the drawing. Use `components.js describe
diagram@1` for the supported icons and complete field constraints.

```text
[C4-JSON]
{"version":1,"kind":"message","messageId":"request_flow","fallbackText":"A user sends a request to the server, which stores it in the database.","blocks":[{"id":"flow","type":"diagram","schemaVersion":1,"fallbackText":"User → server → database.","data":{"direction":"horizontal","steps":[{"nodes":[{"label":"User","icon":"user"}]},{"nodes":[{"label":"Server","icon":"server"}]},{"nodes":[{"label":"Database","icon":"database"}]}]}}]}
```

#### Arranging blocks with `metadata.view`

A message may add `metadata.view` to arrange its own blocks, for example two
charts side by side under a short summary. View only places blocks that the
message already contains; it adds no text, styling, links or actions. Node
types are `stack` (`children`, optional `gap`), `columns` (`children`;
`layout: "balanced"` takes 2–4 children, `"sidebar"` exactly 2), `section`
(`header`/`body`/`actions` ID arrays) and `block` (`blockId` of one complete
block in the same message). Every node must be reachable from `root`, each
block may be placed at most once, and blocks you leave out are shown after the
layout in their original order. Use View only on `kind: "message"`. Dashboard
rejects an invalid View before sending, so fix the layout rather than resending
unchanged; the full rules are in the C4 content protocol's "Host View" section.

```text
[C4-JSON]
{"version":1,"kind":"message","messageId":"pr_status_overview","fallbackText":"本周 PR 概况：共 5 个，已合并 3 个、待评审 2 个；仓库 core 3 个、docs 2 个。","blocks":[{"id":"summary","type":"markdown","schemaVersion":1,"data":{"text":"本周共 **5 个 PR**，已合并 3 个，待评审 2 个。"}},{"id":"by_status","type":"breakdown","schemaVersion":1,"data":{"title":"按状态","parts":[{"key":"merged","label":"已合并","value":3},{"key":"in_review","label":"待评审","value":2}]},"fallbackText":"按状态：已合并 3，待评审 2"},{"id":"by_repo","type":"category_series","schemaVersion":1,"data":{"title":"按仓库","points":[{"key":"core","label":"core","value":3},{"key":"docs","label":"docs","value":2}]},"fallbackText":"按仓库：core 3，docs 2"}],"metadata":{"view":{"schemaVersion":1,"root":"page","nodes":[{"id":"page","type":"stack","children":["intro","charts"]},{"id":"intro","type":"block","blockId":"summary"},{"id":"charts","type":"columns","layout":"balanced","children":["status_chart","repo_chart"]},{"id":"status_chart","type":"block","blockId":"by_status"},{"id":"repo_chart","type":"block","blockId":"by_repo"}]}}}
```

### Sending and reading attachments

To send files with a reply, add `--attach <absolute path>` to the original
reply-via command, once per file (up to 10), with any text on stdin as usual;
see comm-bridge's c4-send reference for the path rules. This is the normal way
to send an image or file. The text must be plain: a `[C4-JSON]` message cannot
take `--attach` (`INVALID_ARGS`).

Dashboard copies each file into its private storage after Core records the
message, and the browser shows them as cards after the text. Each file is
limited to `DASHBOARD_MAX_UPLOAD_MB` (below). If a copy fails, for example a
file over that limit, the send exits nonzero with `ATTACHMENT_COPY_FAILED`
naming the file and the cause: the text is already stored and shown without
its files. Do not resend the text; fix the cause and send the files again with
`--attach`.

Register a file and reference it in a block only to place an image inside a
structured message, for example in a `metadata.view` layout. On the target
instance, prepare a private copy first:

```bash
node <skills-dir>/dashboard/scripts/attachments.js register --conversation <local-id> --kind file --path /absolute/path/to/report.pdf
node <skills-dir>/dashboard/scripts/attachments.js resolve --conversation <local-id> --id <attachment-id>
```

Use the conversation ID before `|msg:` in the Dashboard reply route. `register`
accepts only ordinary readable files under the resolved instance's
`components/dashboard/media`, `workspace`, or `/tmp`. `--kind image` requires
PNG, JPEG, GIF or WebP magic bytes. The private copy survives moving or deleting
the source. Both services and this command read `DASHBOARD_MAX_UPLOAD_MB` from
the actual instance's `.env`; invalid or missing values use 20 MiB. Each file is
limited independently, with at most 20 attachments per message.

Upgrade cleanup automatically renames `WEB_CONSOLE_MAX_UPLOAD_MB` to
`DASHBOARD_MAX_UPLOAD_MB` in `.env`, preserving an existing new-name setting.
Dashboard no longer reads the old variable name.

Registration succeeds with
`{ok:true,attachmentId,name,kind,expiresAt}`. The expiry is the strict 25-minute
deadline for sending an unlinked attachment, not its deletion time. `resolve`
returns `{ok:true,path}` for a readable copy in the same conversation, including
a prepared but not yet linked copy. Failures exit nonzero and return
`{ok:false,error:{code,message}}` without a usable ID or another group's details.
The browser cannot download a prepared attachment until a real message links it.
Linked copies remain readable after login expiry, runtime expiry or 30 minutes.

Use the returned ID and filename in the original message envelope:

```json
{"id":"report","type":"x-zylos.file","schemaVersion":1,"data":{"attachmentId":"<returned-id>","nameSnapshot":"report.pdf"},"fallbackText":"File: report.pdf (attachment <returned-id>)"}
```

For images use `x-zylos.image` and a registered `image` ID. Attachment blocks must
always include `data` and cannot have `pending` or `error` status. If registration
fails, explain the failure in plain text instead of sending an attachment block.
The block contains no source path, URL, bytes, size or MIME claims. Send the
complete envelope through
the **original reply-via command unchanged**, with content on stdin; preserve
its absorbed-reply form. Core queries the component to determine the group.
There is no attachment send subcommand. Plain `[MEDIA:...]` text does not
register or copy a file. Registration alone does not send a message; follow the
original send-result contract before deciding whether to retry. A failed send
does not consume the ID, and an already linked same-conversation ID can be
reused after its preparation deadline. BeforeSend accepts only agent registrations
until their first real message association; unlinked user uploads cannot be
referenced by an agent block. A wrong kind, expired or unreadable copy is rejected
with a target-instance registration hint. The hook never copies files or changes
the message. A failed association after C4 storage is repaired by history/GC;
do not resend an already stored message to repair it. Keep the filename and ID
in the envelope fallback as well as the block fallback. The component CLI only
advertises shipped renderers, so Schema support alone does not add an image/file
renderer to that list.

## Dashboard service

```bash
npm start
```

Default URL: `http://127.0.0.1:3470/`

A new installation generates an independent random Dashboard password. At the end
of non-quiet `zylos init`, the terminal shows the Dashboard address and new password once;
only its scrypt hash is saved. An existing config without a password is repaired
without changing its other settings. Existing passwords are retained and cannot
be displayed again. Quiet mode (including Docker startup) never prints the
Dashboard password; it tells you to run `zylos dashboard reset-password` on the
host or inside the container. Dashboard uses its own authentication.
An older installation that becomes locked because it has no configured password
can recover with the same `zylos dashboard reset-password` command.

With Caddy, init shows the public `/dashboard/` route. With `--no-caddy`, it shows
`http://127.0.0.1:<port>/`; this is local-only port access without a public route.

To generate a replacement password, run:

```bash
zylos dashboard reset-password
```

The command shows the new password once and stores only its hash. Dashboard
always requires sign-in, so this recovery command always ends with a protected
login. It clears all existing browser and
API sessions, including remembered logins; users must sign in again. API keys
remain configured. It restarts a
running Dashboard so the replacement applies immediately; if Dashboard is not
running, the change applies at its next start. If service status or restart cannot
be confirmed, restart Dashboard first, then run `zylos dashboard reset-password`
again to clear sessions the old process may have issued. Keep the displayed
password out of files, shell history and logs.

For optional terminal viewing, supported platforms and cleanup recovery, see
[Observer](docs/observer.md). Observer automatically selects the target Dashboard
host's platform: macOS Apple Silicon, Linux x64 or Linux ARM64. Install and enable
it from Settings; the linked guide lists host requirements and cleanup behavior.

### Settings

Edit `~/zylos/components/dashboard/config.json` to change these settings.
Changes to `port` and `host` require `pm2 restart zylos-dashboard`.

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `3470` | Listening port. The CLI (`zylos init`, and the first upgrade that takes over Dashboard) writes the `/dashboard/*` Caddy route from this value, so the `http_routes` entry above only shows the default; after changing the port, run `zylos init` to rewrite the route. |
| `host` | `127.0.0.1` | Bind address. |
| `usageRetentionDays` | `90` | Days to keep usage history. Set an integer from 7 to 365. Missing or invalid values use 90. The next hourly cleanup applies the change without a restart. See [database maintenance](docs/modules/db-maintenance.md) for how the database file shrinks gradually. |

Do not edit the password in `config.json` by hand: `config.json` keeps only its
hash. Use `zylos dashboard reset-password` (see above).

### Components and skills page

The "Components & Skills" tab (after Usage; under "More" on a phone) lists the
installed components — version and newer version from the last upgrade check,
source, service state, locally changed files, plus PM2 services and component
directories that belong to no component — and every skill under
`~/zylos/.claude/skills`, grouped as core, from a component, custom or
third-party, and invalid (no SKILL.md). It only reads; it never shows component
configuration. "Check for updates" runs the activity monitor's upgrade check
without notifying. Confirming an upgrade or uninstall does not run it in
Dashboard: one fixed English instruction is queued to Origin, and the agent
follows the component-management skill and reports the result in the Origin
conversation. The local password login and admin API keys can use the page, so
a machine opened from the fleet with its admin key shows it and works the same
way; read and custom keys are refused, and a machine registered with a read key
has no such tab. Routes: [Components and Skills](docs/api.md#components-and-skills).

### Remote access to conversations and terminal

Settings has the switch "Allow remote access to conversations and terminal"
(config key `chat.allowRemote`, default off; the key name predates the observer
part). It governs what other Dashboards in the fleet may do here with this
instance's admin API key: read and send in conversations (including the Origin
conversation) and use the terminal observer. While it is off, those requests are
refused with `403 remote_chat_disabled`, and turning it off closes remote
observer connections and their leases at once. Local browser sessions are never
affected. `/api/instance` reports the switch as `chat_allow_remote` so remote views
hide the Conversations and Observer tabs; a fleet Dashboard too old to read it
still shows the tabs, and their requests are refused.

## HTTP API

### Kubernetes readiness

`GET /api/health/ready` is unauthenticated. A responding supervisor returns
HTTP 200 in every mode, including before migration. An unavailable supervisor
returns HTTP 503. Session presence and runtime health do not affect readiness.

Use this endpoint only as a readiness probe, never as a liveness probe.
An upgrade or restart can briefly stop the supervisor and
return 503; using that as liveness would cause Kubernetes to kill the pod.
Start with Kubernetes `timeoutSeconds: 20` and `periodSeconds: 30`, then tune
against observed latency under load. The 1000 ms deadline below bounds only
supervisor IPC, not the whole HTTP request. Single-session observation also
runs the existing bounded tmux commands (and may inspect the process tree),
so its slow path can exceed 10 seconds; the default 1-second Kubernetes timeout
is too short for that path. This recommendation does not add a server timeout.
`/api/health` returns HTTP 200 and the liveness response described below, without a `ready` field. The retired `probe` query returns HTTP 404. The platform can use the presence of the top-level boolean `ready`
to distinguish this readiness contract from older Dashboards.

The readiness response contains only these public facts:

| Field | Values |
| --- | --- |
| `ready` | Boolean, agrees with HTTP 200/503. |
| `reason` | `null` or `supervisor_unavailable`. |
| `session_mode` | `single`, `multi`, or `unreadable`. An unset mode means `single`. |
| `session_running` | Reserved field, always `null`. |
| `runtime_health` | `claude` and `codex`, each with `source` (`record`, `missing`, `unreadable`) and `health` (`ok`, `auth_failed`, `rate_limited`, `unavailable`, `down`, `recovering`, or `null` without a readable record). |

### Process health and diagnostic sources

`GET /api/health` is public on this exact path. Without a valid Dashboard
cookie or API session it returns only `ok`, `service` (`zylos-dashboard`) and
`bootId` (a random UUID generated once per process start). Missing, invalid or
expired credentials receive the public response.
Authenticated cookies and read/admin API sessions also receive `startedAt`,
`uptimeSeconds`, `event_loop` and `source`. Health authentication does not touch
session activity or delete expired sessions. Responses are not cached and vary
on Cookie and Authorization. Process IDs are not returned over HTTP: no
remaining HTTP consumer needs them.

Installation/upgrade verification reads the private mode-0600
`components/dashboard/health-process.json`, published atomically before the
managed server listens. It binds `{pid, bootId}` to PM2's current Dashboard PID,
then requires the local HTTP bootId and public routed bootId to match. A missing
or mismatched identity fails verification. This preserves the new-process route
check without exposing a PID publicly or creating authentication sessions.

Source health is calculated at read time; retained rows for removed producers
are ignored. No database schema or stored rows are changed. A healthy periodic
source becomes `stale` at its threshold. An event-driven source becomes neutral
`idle` (`reason: no_recent_activity`, `fresh: false`) during inactivity, which
does not imply collector failure. Explicit errors/degradation remain visible;
missing signals are `unknown`, invalid/future success timestamps are `stale`.

| Returned signal | Successful observation and freshness rule |
| --- | --- |
| `runtime_progress.jsonl_usage` (Claude) | Usage activity `last_success`, 60 seconds; then idle. |
| `runtime_progress.jsonl_usage` (Codex) | Rollout `last_success`, 30 seconds; then stale. An unchanged-file check uses `last_checked`, stays idle for 30 seconds, then stale if polling stops. Explicit partial-line/errors remain visible. |
| `runtime_progress.statusline` (Claude) | Changed metrics `last_success`, 60 seconds; then idle. Unsupported on Codex. |
| `collector_liveness.pm2_reader` | `last_success`, 180 seconds (60-second collector). |
| `collector_liveness.system_sampler` | `last_success`, 90 seconds (30-second collector). |
| `collector_liveness.conversation_reader` | New conversation activity `last_success`, 60 seconds; then idle. |
| `collector_liveness.am_heartbeat` | `last_success` is the status file's actual mtime, 60 seconds (15-second reader). Multi reads `activity-monitor/session-groups/origin/agent-status.json`; single or unset mode (missing config file/key) reads `activity-monitor/agent-status.json`. Reading the same file again does not refresh it. |
| `platform.statusline` | Revalidation `last_success`, 30 seconds (2-second reader). |

Missing health records do not prove whether login ever occurred. Session or
configuration observation errors are unknown facts, not confirmed session absence.
Runtime health is diagnostic only, including historical `down`/`recovering` values.
No paths, session/run IDs, process IDs or tool details are returned.

Overlapping readiness requests share one in-process check. Success or failure
immediately clears the shared promise; the next request checks again. No result
is retained, and ordinary health requests do not join this check. This public,
unauthenticated endpoint still incurs a supervisor connection for each fresh
check and existing tmux subprocesses in single-session mode.

Each fresh check uses the existing supervisor socket client with a 1000 ms deadline.
An unsupported-version envelope receives the existing correlated `invalid_request`
reply before admission or any writes, proving that the supervisor responds.
The probe reads mode, single-session identity and runtime-health files through
existing Core readers; it never launches `zylos status`, polls in the background,
or maintains a cache.

Draft, send, question and answer routes, receipts and their reconciliation rules
are in [docs/conversation-channel.md](docs/conversation-channel.md).

## System health alerts

Dashboard alerts Origin when it samples memory pressure, disk usage above 90%,
or a PM2 service entering `errored`. Low available memory below 10% requires
five minutes of continuous paging on Linux or macOS. Linux PSI `some avg300`
at or above 10% and a macOS memory pressure level at or above 2 for five
continuous minutes can each trigger independently. Swap usage is shown in the
host panel.

Each issue is reported once until 30 minutes of continuous normal samples.
Dashboard stores the active alert keys in its data directory across restarts.
Disable alerting with `zylos config set health_check_enabled false`.

### Component API key access

On Linux with system `ss`, `scripts/api-key.js` refuses component calls to
`generate`, `rotate` and `set-scope`. Components use owner-granted Dashboard
socket permissions. macOS and Linux without system `ss` keep attributed CLI
access. Full socket access is unavailable on those hosts and the component
drawer shows why. Successful compatibility calls and calls without a component
identity notify the owner with the command and key name. Existing component
attribution remains visible in Settings and survives owner scope changes and rotations.
