---
name: dashboard
description: Zylos Dashboard conversation channel and observability service. Use when replying to a Dashboard conversation (the reply-via route names the dashboard channel), when sending charts, choice cards, forms, other structured content or attachments there, or when checking the dashboard service itself (agent state, costs, tools, communication, scheduler, PM2 and system health).
type: communication

c4:
  delivery: stdin

c4_capabilities:
  attachments: true
  content: envelope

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

The dashboard service shows agent state, costs, tools, communication, scheduler and
PM2 health. Full features need the Claude runtime; PM2, system health, communication
and scheduler monitoring work on all runtimes.

HTTP consumers: see the [Dashboard API reference](docs/api.md) for health, instance, session-group, usage, components and skills, and push endpoints.

## Conversation channel

Before replying, consult [Available structured components](#available-structured-components)
for this Core's component list, selection guidance and complete examples.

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
Dashboard sends: it bypasses BeforeSend.

The send check (BeforeSend) accepts plain text up to 65,536 UTF-8 bytes. Content
that starts with `[C4-JSON]` plus a newline must be a valid C4 envelope; malformed
envelopes and oversized messages are rejected before storage, so fix and send
again. A successful send confirms the stored row and channel handoff, not that a
person read it. If a send reports that the message is already stored, do not
resend it. Delivery, question registration and recovery details:
[docs/conversation-channel.md](docs/conversation-channel.md#delivery-and-question-registration).

Use `[C4-JSON]` for Dashboard replies. Core converts envelopes sent to channels
without envelope support to Markdown or plain text. Send an ordinary message
directly to those channels. Markdown is fine where the channel renders it.

### Which session group a conversation belongs to

Each Dashboard conversation is its own session group. Its local ID (the endpoint
in the reply-via route) is also its local group name; Core combines it with
Dashboard's namespace into `<namespace>:<local id>`.

### The Origin conversation

The first row of "My conversations" is always the Origin conversation, in both
session modes and even before it has any message. It is the fixed address
`dashboard origin` in session group `origin`. Reply to it like any Dashboard
conversation:

```bash
cat <<'EOF_MESSAGE' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js dashboard origin
Your plain-text reply.
EOF_MESSAGE
```

- It is writable in single mode too: single's only session is Origin. Other
  conversations stay read-only in single, and "new conversation" stays hidden.
- System alerts use Origin when their configured destination is unavailable
  or delivery definitely fails. Operational alerts are off by default. When
  enabled, they use the same routing as user alerts. See [system alert destinations](../../docs/status-notices.md).
- It shows the owner's messages, Origin's replies, alerts, and internal messages
  between Origin and other sessions (in both directions). Scheduled tasks
  without a reply address and system messages are not shown there. What the
  page header shows is described in
  [docs/conversation-channel.md](docs/conversation-channel.md#origin-conversation-display).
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
the `group-name.js set` command to recover the name.

### Automatic conversation naming

Dashboard names an unnamed conversation in the background after its first
reply. The service invokes the conversation's runtime and writes the title
while the name is empty. Settings can also name up to 20 recently active
unnamed groups and report the batch's results.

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

Write each envelope and block `fallbackText` as the actual message in plain
words. Dashboard shows it when it cannot render a block. Previews and history
also use it. A stored C4 message is
never updated in place: a block sent with `status: "pending"` stays pending, so
send the complete block in a later message. Omit `action.expiresAt`; the host
neither displays nor enforces it, and a late answer to an open question is
still accepted.

#### Diagrams

For an ordered flow of two to eight steps, use `diagram@1`; run
`components.js describe diagram@1` for its fields and supported icons and
`components.js example diagram@1` for a complete message.

#### Metrics and diffs

For one headline number, use `metric@1`: the current value, optionally the
earlier value in `previous` (same unit) and the change in `delta`. The arrow
direction must match the sign of `delta.value` (`up` positive, `down` negative,
`flat` zero), or the send is rejected. Arrows and numbers stay neutral; color
appears only when you set `assessment`, so say explicitly whether a change is
good or bad.

To show a code or text change, use `diff@1` with one file per block (send three
blocks for three files). Each block holds at most 50 hunks and 500 rows in
total, and each row at most 2,000 characters with no line breaks. Rows are
`context`, `add`, `delete` or `replace` (old and new on one row); align them
yourself. Cut anything beyond the limit and put the count in `omittedRows`. The
block is read only and has no actions: to ask the user to approve a change,
send a separate `confirmation` that names the version and summarizes the
change. Run `components.js describe metric@1` or `components.js describe diff@1`
for the fields, and `components.js example metric@1` or
`components.js example diff@1` for a complete message.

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
unchanged; the full rules are in the C4 content protocol's
["Host View and conditional forms"](https://github.com/zylos-ai/zylos-core/blob/main/docs/c4-content-protocol.md#host-view-and-conditional-forms)
section.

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
its absorbed-reply form. There is no attachment send subcommand. Plain
`[MEDIA:...]` text does not register or copy a file. Registration alone does not send a message; follow the
original send-result contract before deciding whether to retry. A failed send
does not consume the ID, and an already linked same-conversation ID can be
reused after its preparation deadline. BeforeSend accepts only agent registrations
until their first real message association; unlinked user uploads cannot be
referenced by an agent block. A wrong kind, expired or unreadable copy is rejected
with a target-instance registration hint. If association fails after C4
storage, do not resend the already stored message to repair it. Keep the
filename and ID in the envelope fallback as well as the block fallback.

Draft, send, question and answer routes, receipts and their reconciliation rules
are in [docs/conversation-channel.md](docs/conversation-channel.md).

## Dashboard service

Dashboard runs as the PM2 service `zylos-dashboard`.
Default URL: `http://127.0.0.1:3470/`

A new installation generates an independent random Dashboard password. At the end
of non-quiet `zylos init`, the terminal shows the Dashboard address and new
password once. Existing passwords are retained and cannot be displayed again.
Quiet mode (including Docker startup) never prints the Dashboard password; it
tells you to run `zylos dashboard reset-password` on the host or inside the
container. Dashboard uses its own authentication.
An older installation that becomes locked because it has no configured password
can recover with the same `zylos dashboard reset-password` command.

With Caddy, init shows the public `/dashboard/` route. With `--no-caddy`, it shows
`http://127.0.0.1:<port>/`; this is local-only port access without a public route.

To generate a replacement password, run:

```bash
zylos dashboard reset-password
```

The command shows the new password once and stores only its hash. It clears all
existing browser and API sessions, including remembered logins; users must sign
in again. API keys remain configured. It restarts a
running Dashboard so the replacement applies immediately; if Dashboard is not
running, the change applies at its next start. If service status or restart cannot
be confirmed, restart Dashboard first, then run `zylos dashboard reset-password`
again to clear sessions the old process may have issued. Keep the displayed
password out of files, shell history and logs.

For optional terminal viewing, supported platforms and cleanup recovery, see
[Observer](docs/observer.md). Install and enable it from Settings; the linked
guide lists host requirements and cleanup behavior.

### Settings

Edit `~/zylos/components/dashboard/config.json` to change these settings.
Changes to `port` and `host` require `pm2 restart zylos-dashboard`.

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `3470` | Listening port. `zylos init` writes the `/dashboard/*` Caddy route from this value, so the `http_routes` entry above only shows the default; after changing the port, run `zylos init` to rewrite the route. |
| `host` | `127.0.0.1` | Bind address. |
| `usageRetentionDays` | `90` | Days to keep usage history. Set an integer from 7 to 365. Missing or invalid values use 90. The next hourly cleanup applies the change without a restart. See [database maintenance](docs/modules/db-maintenance.md) for how the database file shrinks gradually. |

Do not edit the password in `config.json` by hand: `config.json` keeps only its
hash. Use `zylos dashboard reset-password` (see above).

### Components and skills page

The "Components & Skills" tab lists installed components and skills. Confirming
an upgrade or uninstall does not run it in Dashboard: one fixed English
instruction is queued to Origin, and the agent follows the component-management
skill and reports the result in the Origin conversation. Page contents, access
and routes: [Components and Skills](docs/api.md#components-and-skills).

### Remote access to conversations and terminal

Settings has the switch "Allow remote access to conversations and terminal"
(config key `chat.allowRemote`, default off). It governs what other Dashboards
in the fleet may do here with this instance's admin API key: read and send in
conversations (including the Origin conversation) and use the terminal
observer. While it is off, those requests are refused with `403 remote_chat_disabled`, and turning it off closes remote
observer connections and their leases at once. Local browser sessions are never
affected. How remote views read the switch:
[Settings and Credentials](docs/api.md#settings-and-credentials).

## HTTP API

Health, readiness and source-health fields are in the
[Dashboard API reference](docs/api.md#get-apihealth). When reading source
health, an event-driven signal shown as `idle` (`no_recent_activity`) can mean
only that nothing happened recently; it does not show that collection is broken.
When an observation failed or a health record is missing, the conclusion is
unknown: do not treat it as proof of a fault or that a login never happened.

## System health alerts

Dashboard sends an operational alert when it detects memory pressure, disk usage above 90%,
or a PM2 service entering `errored`. Memory pressure thresholds are in
[Data Sources](docs/modules/data-sources.md#system-health-alerts).

Direct delivery follows the operational alert switch, which defaults to off.
When it is off, `zylos alert --audience ops` sends nothing.
Dashboard queues one investigation for each issue. Use `zylos alert --audience ops`
only for new findings. If a feature the owner uses is affected, report the
impact in plain language with `zylos alert --audience user`. Dashboard starts a
new episode after 30 minutes of continuous normal samples.
Disable alerting with `zylos config set health_check_enabled false`.
