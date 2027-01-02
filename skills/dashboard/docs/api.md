# Dashboard API Reference

## Module Responsibilities

This reference describes Dashboard HTTP routes, including health, instance, session groups, usage, components and skills, memory, schedules, settings, chat, terminal history, Fleet and push. Any PR that changes an API documented here must update this file in the same PR. Check methods, paths, parameters, permissions, fields and errors against the implementation, rather than copying a design proposal.

Collection endpoints follow the [list API standard](list-api-standard.md) for paths, filters, paging, cursors, errors, ordering and cost. This file documents each concrete route.

Paths are relative to the Dashboard base URL. For example, with the default HTTP mount, `/api/instance` is available at `/dashboard/api/instance`. Group IDs are URL-encoded session-group keys such as `telegram%3Aexample`, or `origin` for the single session and the multi-session Origin. Display names are not IDs.

## Runtime Descriptors Asset

`GET /_assets/runtime-descriptors.js` serves the installed Core runtime registry as a JavaScript module. The request takes no parameters and does not require authentication. It returns 200 with `Content-Type: text/javascript; charset=utf-8`, `Cache-Control: no-cache`, and an ETag. A matching `If-None-Match` returns 304. An unresolved Core directory or missing descriptor file returns 404.

Example request in a Dashboard mounted under a reverse-proxy prefix:

```http
GET /dashboard/_assets/runtime-descriptors.js
```

Fleet views load the local module through `/fleet/:name/_assets/runtime-descriptors.js` under the same base prefix.

## Access and Common Results

- **Public**: no login required.
- **Read**: an authenticated browser session or an API session with `read` or `admin` scope. An API key must first be exchanged for an API session through the existing authentication API.
- **Admin**: an authenticated administrator. API writes with the local password cookie also require a [same-origin request](#same-origin-writes). Read-scope API sessions cannot write or read conversation content, attachments or full terminal history.
- **Local owner**: an administrator logged in with the local password cookie.
- **Local only**: answered only by the instance's own Dashboard, never through the Fleet proxy. A request to `/fleet/:name/...` for one of these routes returns 403 `local_endpoint_not_proxyable`. This covers `/api/fleet/agents` and everything under it, `/api/instance/name`, writes to `/api/settings/chat`, and the device pairing review routes. Direct requests follow each route's own access rules.

### Same-origin writes

API writes made with the local password cookie (the Dashboard login session, from a browser or a native client) must be same-origin; otherwise they return 403 `same_origin_required`. API writes are requests to `/api/...` or `/fleet/...` with a method other than `GET`, `HEAD` or `OPTIONS`, plus the other requests this document marks as needing same origin; the login form and `POST /logout` are not checked. A request is same-origin when either:

1. it has a `Sec-Fetch-Site` header whose value, trimmed and compared case-insensitively, is `same-origin`. If the header is present with any other value, including an empty one, the request is refused even when `Origin` matches; or
2. it has no `Sec-Fetch-Site` header, and its `Origin` header is an `http:` or `https:` origin written in serialized form (scheme, host and optional port, with no path or trailing slash) whose host and port equal those of the request's `Host` header (its first value, which must be a plain host with an optional port; a `Host` without a port means the default port of the `Origin` scheme).

Some entry points forward public traffic with a rewritten `Host` such as `localhost`, so rule 2 cannot match the public `Origin`. Browsers send `Sec-Fetch-Site` themselves. Native clients writing with the password cookie should send `Sec-Fetch-Site: same-origin`, which passes whatever `Host` the entry point forwards; they should not rely on `Origin`. Web pages cannot set `Sec-` headers from script, so this does not weaken protection against cross-site requests. Requests with an API session (`Authorization: Bearer ...`) need neither header. Elsewhere in this document, "same origin", "browser same origin" and "same-origin browser request" refer to this rule for password-cookie requests from any client. The Terminal Observer stream upgrade also accepts a one-time lease ticket in place of rule 2; see [observer.md](observer.md).

### API key scopes

An API key's scope is `read`, `admin`, or a custom list of permissions. Read and admin keep the boundaries described above. A custom key may use only the routes its permissions name in the table below; any other route, including routes added later, returns 403 `insufficient_scope` with `required` set to the missing permission, or to `admin` for a route no custom key can use. HEAD and OPTIONS count as GET. Route descriptions in this document that say Admin or Read also admit a custom key holding the route's permission.

| Permission | Routes |
|---|---|
| `instance.read` | `GET /api/instance`, `/api/instance/resources`, `/api/instance/runtime-options`, `/api/instance/core-update`, `/api/instance/avatar`, `/api/instance/credentials`; `GET /api/stream` without `chat`; the signed-in details of `GET /api/health`; `GET /api/settings/timezone`, `/api/settings/pricing`, `/api/settings/chat` |
| `instance.settings` | `PUT /api/instance/defaults`, `PUT /api/instance/name`, `PUT /api/settings/pricing`, `PUT /api/settings/timezone`, `POST /api/instance/actions/recheck-runtime-cli`, `POST /api/instance/actions/check-runtime-auth`; `POST /api/instance/credentials`, `PUT /api/instance/credentials/default`, `PUT` and `DELETE /api/instance/credentials/:id`; `POST /api/instance/credential-logins`, `GET` and `DELETE /api/instance/credential-logins/:id`, `POST /api/instance/credential-logins/:id/code` (subscription sign-in; a read key is refused anywhere under `/api/instance/credential-logins`, even for `GET`) |
| `instance.ops` | `POST /api/instance/actions/switch-mode`, `switch-runtime`, `upgrade-runtime`; `POST /api/settings/timezone/actions/restart-services` |
| `groups.counts` | `GET /api/groups/counts`, `GET /api/stream` without `chat` |
| `groups.read` | Includes `groups.counts` for keys. Also covers `GET /api/groups`, `/api/groups/activity`, `/api/groups/:id`, `/api/groups/:id/runs`, `events`, `messages`, `backlog`, `usage`, `/api/groups/:id/restarts/:requestId` |
| `groups.control` | `POST /api/groups/:id/actions/restart`, `interrupt`, `chop-chop`, `start` |
| `groups.settings` | `PUT /api/groups/:id/config`, `PUT` and `DELETE /api/groups/:id/name`, `POST` and `GET /api/groups/naming-prompt` |
| `usage.read` | `GET /api/usage/summary`, `/api/usage/series`, `/api/usage/pricing` |
| `memory.list` | `GET /api/memory/entries`, `/api/memory/backlog` |
| `memory.read` | `GET /api/memory/file`, `/api/memory/git` |
| `memory.write` | `PUT /api/memory/file` |
| `schedules.read` | `GET /api/schedules`, `/api/schedules/preview`, `/api/schedules/:id`, `/api/schedules/:id/history` |
| `schedules.write` | `POST /api/schedules`, `PUT` and `DELETE /api/schedules/:id`, `POST /api/schedules/:id/actions/pause`, `resume` |
| `conversations.read` | `GET` under `/api/conversations` (list, conversation, messages, status, activity, questions, attachments, upload configuration); `GET /api/stream?chat=1` |
| `conversations.send` | `POST /api/conversations/:id/send` with text and no attachments. A request with `launchConfig` also requires `groups.settings`. |
| `conversations.mark_read` | `PUT /api/conversations/:id/read` |
| `terminal.read` | `GET /api/observer/status`, `GET /api/observer/history/...` |
| `terminal.control` | `/observer/frame`, `/observer/stream`, `/api/observer/leases` and everything under it, `POST /api/observer/agent-size`, `POST /api/observer/install`, `enable`, `disable`, `DELETE /api/observer/install` |
| `fleet.read` | `GET /api/fleet` |
| `stt.use` | `GET /api/capabilities/v1`, `POST /api/capabilities/v1/stt/transcribe`, `POST /api/capabilities/v1/stt/stream-ticket`, `WS /api/capabilities/v1/stt/stream` |
| `tts.use` | `GET /api/capabilities/v1`, `POST /api/capabilities/v1/tts/synthesize` |
| `infer.use` | `GET /api/capabilities/v1`, `POST /api/capabilities/v1/infer` |

Conversation and terminal permissions still need the remote access switch (`chat_allow_remote`): a custom key holding the permission gets 403 `remote_chat_disabled` while the switch is off, as an admin key does; a key without the permission gets `insufficient_scope` first, as a read key does. No custom key can use `/api/keys`, `PUT /api/settings/chat`, `/api/fleet/agents`, `/api/session-hosts`, `/api/sandbox`, deletion or deletion previews, or the `/fleet/:name/...` proxy (the proxy reaches the other machine with the key saved at registration, which may be admin). Fleet shows a remote machine registered with a custom key as read access.

New and edited scopes must be `read`, `admin`, or known permission names. Custom scopes are deduplicated, sorted and joined with commas (for example `groups.control,groups.read`). When reading a stored custom scope, Dashboard ignores unknown permission names, including the retired `conversations.write`. A key with no recognized permission is listed as having no permissions and receives 401 `invalid_api_key` at token exchange. Custom keys can send text or mark a conversation read with the corresponding permission. Other conversation writes return 403 `insufficient_scope` with `required: "admin"`. Components cannot receive either conversation write permission. Every request uses the key's current scope, including checks on open pushes, terminal leases and streams.

Admin API sessions can list keys and create, rotate, change, revoke and permanently delete non-admin keys. Through Fleet, both the caller and the registered upstream session must have admin access. Creating an admin key, changing a key to or from `admin`, rotating, revoking or deleting an admin key, and changing the remote access switch (`PUT /api/settings/chat`) require a local password session (403 `local_cookie_required` for an admin API session). When an admin API session purges revoked keys, the purge skips revoked admin keys. The local password session can purge all revoked keys. The CLI writes the local database directly and retains full access.

Every route that is not Public requires sign-in. There is no setting that turns sign-in off: an `auth.enabled` value left in the Dashboard `config.json` is ignored. Without a configured password nobody can sign in: protected API requests (`/api/...`, including `POST /api/auth/token`, Fleet API paths `/fleet/:name/api/...` and the Observer frame and stream) return 401 `unauthorized`; protected pages redirect (302) to `/login`; and `/login` shows a prompt to run `zylos dashboard reset-password` instead of a password field, with 200 for `GET`/`HEAD` and 503 for `POST`.

The existing auth gate may return HTTP 401 (unauthenticated) or 403 (`insufficient_scope`). Password-cookie API writes that are not [same-origin](#same-origin-writes) return 403 `same_origin_required`. Invalid JSON returns 400 `invalid_json`, and oversized JSON bodies return 413 `payload_too_large`; body limits are route-specific (4 KiB for object actions/timezone/names/keys, 16 KiB for pricing/Fleet config, 64 KiB for schedule forms; chat and memory have their own limits). Removed routes and unsupported API method/path pairs return 404 `not_found` (including a known path called with the wrong method). Login/logout retain HTTP 405 for unsupported methods. JSON failures use the common envelope.

Read APIs return their data object directly. Successful JSON writes return `{ok:true,...result}`. All JSON failures, including Core rejections, use `{ok:false,error:{code:string,message:string}}` and an appropriate non-2xx status. Authentication exchange bootstraps API access with the supplied key; login/logout retain their HTML/redirect protocol. Binary downloads, HTML and upgraded streams retain their own content type. A successful submission is not proof that a session restarted or that an instruction was delivered. Do not automatically repeat a write whose result is unknown.

HTTP handlers select their status explicitly. The common serializer normalizes bodies when the HTTP status is already an error or a write explicitly returns `ok:false`, and adds `ok:true` to successful writes; it does not interpret diagnostic read fields as command outcomes. Numeric internal HTTP `status` fields are removed from write bodies. Command-envelope interpretation is opt-in at these adapter boundaries: instance/default actions, group configuration/actions, group/draft deletion, timezone service restart and scheduler writes. Those adapters recognize Core `{ok:false}` and scheduler `{result:"rejected"|"unknown"}` failures, map their declared codes to HTTP status, and convert scheduler `result:"done"` to write success. Supervisor restart `result:"stale_target"` becomes HTTP 409 `stale_target`, retaining `currentRunId`. Interrupt/chop-chop Core rejections return HTTP 409: `TARGET_MISMATCH` when `runId` is stale, or `STALE_TARGET` when `runId` is current but `sessionId` is stale. The latter sets both `error.code` and `rejectionCode` to `STALE_TARGET`, with message `The target session has changed` and `currentRunId:null`. Unknown command failures map to 502; `control_target_required` maps to 503. Read payload `status`, `result`, `reason`, `code` and `ok` fields otherwise remain data.

Every public absolute timestamp is an ISO 8601 string with a timezone designator (UTC `Z`), or `null` when unknown. This includes `readAt`, `sampledAt`, activity starts, scheduler task/execution times and the equivalent push fields. Durations, counts and opaque continuation values retain their numeric types. Unknown measurements are `null`, rather than zero.

The same ISO projection applies to HTTP and SSE. Server serialization and browser calculation adapters share the explicit catalogue in `public/js/wb/wire-time.js`; zero and empty source clocks become `null`. The declared absolute-time fields include:

| Family | ISO fields (nullable when the source is unknown) |
|---|---|
| Instance / health | `startedAt`, resource `sampledAt`, account `recordedAt` and reset time, runtime-health `cooldownUntil`/`updatedAt`, credential `health.until`, quota `recordedAt` and `resetsAt`, transition creation/update, blocked `since`, diagnostic `ts`, source-health `updated_at` |
| Groups / activity | `readAt`, `lastActivityAt`, state `since`/`sampledAt`, lifecycle `createdAt`, fences, working/main/subagent times, pending queue `oldestAt`, wait `since`/`lastAt`/`cooldownUntil`, preview `timestamp`, name update, run start/end, event/message timestamps (including event `metadata.pasted_at`), heatmap `start` and inbound times |
| Schedules | `readAt`, task `nextRunAt`/`lastRunAt`/`updatedAt`, execution `executedAt`/`completedAt`, preview `iso` and next-run arrays, returned CLI task time columns |
| Chat / terminal | Conversation creation/update, list `stamp`, message and quote timestamps, activity `now`/`from`/step/subtask/awaiting times, upload/lease `expiresAt`, transcript-session start/update and entry `ts` |
| Fleet / keys / memory | Fleet observation/link/problem times and nested instance fields, key creation/use/revocation, file `mtime`, Git `commit.author_date` and backlog `firstAt` |

The examples below show request methods, URLs and JSON bodies. Supply the appropriate cookie or API-session authorization header; example writes are illustrative and should only be issued with authorization for their effects.

## Operations Interfaces

These are the interfaces and fields intended for operations clients, including Fleet and OpenMax. During 1.0 beta there is no guarantee that APIs will remain unchanged. Starting with the next beta, the aim for this list is to add fields without removing, renaming or changing the types of existing fields, and to avoid major changes where possible. A necessary removal or incompatible change should first be marked **deprecated** here and recorded in CHANGELOG. Interfaces and fields outside this list may continue to change. This is a compatibility policy, not an immutability guarantee.

Use the spelling below as returned: `session_mode` and `sessionMode` intentionally coexist. Both Dashboard mode fields report the effective mode, so an instance without a `session_mode` key reports `"single"`; this intentionally differs from `zylos status --json`, which reports `null` for a missing key. Read responses are data objects, not `{data:...}` wrappers. Nullable observations must not be interpreted as healthy or absent.

| Method / path | Access | Operations fields |
|---|---|---|
| `GET /api/health/ready` | Public | `ready:boolean`, `reason:"supervisor_unavailable"\|null`, `session_mode:"single"\|"multi"\|"unreadable"`, `session_running:boolean\|null`; `runtime_health.claude`, `.codex` and `.agy` each contain `source:"record"\|"missing"\|"unreadable"`, `health:"ok"\|"auth_failed"\|"rate_limited"\|"unavailable"\|"down"\|"recovering"\|null` |
| `GET /api/health` | Public | `ok:boolean`, `service:string`, `bootId:string` identifies this Dashboard process and changes when it restarts |
| `POST /api/auth/token` | Public credential exchange | Bearer `zylos_ak_...` key returns `ok:true`, `token:string` (`zylos_st_...`), `expires_at:string` (ISO), `ttl_seconds:number` (86400), `scope:string` (`read`, `admin` or a custom permission list, see [API key scopes](#api-key-scopes)) |
| `GET /api/instance` | Read | `agent.name:string`, `agent.avatar_version:string|null`, `default_runtime:string`, `session_mode:object` with `sessionMode:"single"\|"multi"\|"unreadable"`; see [instance fields](#get-apiinstance) for additional observations |
| `GET /api/groups/origin` | Read | `presence:"running"\|"starting"\|"not_running"\|"unknown"`, `state.kind:"working"\|"idle"\|"starting"\|"stopping"\|"offline"\|"unknown"`, `flags:object`, `run:{runId:string\|null,sessionId:string\|null,createdAt:string\|null}\|null` |
| `POST /api/groups/origin/actions/interrupt` | Admin | Targeted interrupt or [queue cancellation](#post-apigroupsidactionsinterrupt) |
| `POST /api/groups/origin/actions/chop-chop` | Admin | JSON `{runId,sessionId?}` |
| `POST /api/groups/origin/actions/restart` | Admin | JSON `{runId?:string,sessionId?:string\|null}`; result fields described below |
| `GET /api/groups/counts` | Read | `readAt:string` (ISO), `listKnown:boolean`, `running:{total:number,states:object,flags:object}`, `offline:{total:number,waitingSlot:number,startFailed:number}`, `pool:{used:number\|null,capacity:number\|null}\|null` |
| `GET /api/usage/summary` | Read | `tz:string`, `tzFallback:boolean`, `scope:"all_groups"`, `today:object`, `sevenDay:object`; period and runtime fields described below |

Readiness returns **HTTP 503 when not ready**, with `ready:false`, `reason` and all the other listed readiness fields still present in the JSON body. Read this body as observation data even on 503. `session_running` is reserved and always null. A supervisor response establishes readiness in every mode, including before migration. Runtime health is diagnostic and does not itself determine readiness; missing/unreadable health is null. `/api/health` only establishes HTTP liveness. Use `/api/health/ready`, never the retired `?probe=ready` query.

Exchange the API key once and **cache/reuse the 24-hour session token** as `Authorization: Bearer zylos_st_...`. Every exchange creates a new session and compares the presented key against active keys; exchanging on every request adds unnecessary sessions and key verification work. An API key itself does not authorize data requests. Use a read key for observations and an admin key for Origin actions.

Origin detail exposes `presence:"running"|"starting"|"not_running"|"unknown"`, `state.kind:"working"|"idle"|"starting"|"stopping"|"offline"|"unknown"`, `flags:object`, and `run:{runId:string|null,sessionId:string|null,createdAt:string|null}|null`. Origin flags are optional independent entries, not booleans; an absent entry means that flag was not observed. The supported entries are `queued:{count:number,oldestAt:string|null,waitSeconds:number|null}`, `blocked:{reason:"auth_failed"|"rate_limited",runtime:string|null,credential:string,credentialName:string|null,recoveryAt:string|null}`, `waitingSlot:{position:number}`, `startFailed:{count:number,lastAt:string|null,reason:string|null}`, `unreadable:{reasons:string[]}` and `noResponse:{since:string|null}`. Counts use numeric entries for every running state (`working`, `idle`, `starting`, `stopping`, `unknown`) and every flag (`queued`, `blocked`, `waitingSlot`, `startFailed`, `unreadable`, `noResponse`).

Controls target `origin` in both configured modes; instances without a `session_mode` key retain the empty legacy target. The page's optional `sessionGroup` value follows the public view: `origin` in multi, `null` in single, including native single. A mismatching value returns `TARGET_SCOPE_MISMATCH`. Chop-chop requires the current `runId` and accepts an optional `sessionId` to pin the session. Interrupt resolves the current Origin session when requested. Restart allows an omitted `runId` (including a stopped Origin); pass the observed identity when targeting a particular run. Refresh after a target rejection. For example: `POST /api/groups/origin/actions/interrupt` with `{"runId":"observed-run","sessionId":"observed-session"}`.

Action results expose `ok:boolean` and, **when applicable to that outcome**, `submission:string`, `requestId:string`, `controlId:number|null`, `currentRunId:string|null`, `rejectionCode:string|null`, and `error.code:string`. Interrupt/chop-chop use `submission:"submitted"|"rejected"|"unknown"`; restart uses `"accepted"|"rejected"|"not_submitted"|"unknown"`. Missing-target validation can return only the common error envelope. A stale run may return HTTP 409 `TARGET_MISMATCH` (controls) or `stale_target` (restart), retaining the current identity when available. `messageKey`, `messageParams` and `message` are UI text and **are not part of this compatibility list**, including `error.message`. Submission is not delivery or restart completion; do not blindly retry an unknown result.

Each usage period contains `since:string`, `until:string` (ISO), `tokens:number`, `inputTokens:number`, `outputTokens:number`, `cacheReadTokens:number`, `cacheHitRate:number|null`, `cost:number`, and `byRuntime:object` with `claude` and `codex` entries containing the same numeric usage fields (without period boundaries). Windows follow the instance time zone. Unknown ratios are null, including an empty window.

For a local fallback, see [`zylos status --json`](../../../docs/status-json.md), including its `{ok,data}` envelope and ISO `readAt`. It does not replace HTTP authentication or action submission.

## Health

### GET /api/health

**Access:** Public. **Parameters:** none.

Returns `ok:boolean` (true), `service:string` (`zylos-dashboard`) and `bootId:string` (unique to this Dashboard process). Authenticated callers additionally receive `startedAt:string`, `uptimeSeconds:number`, `event_loop:object` (event-loop diagnostics) and `source:object` (Core source health). The source object contains `runtime_progress` (JSONL usage; Antigravity reports `fresh:false`, `age_s:null`, `status:"unsupported"`, `capability:"unsupported"`, `reason:"unsupported"`, `detail:"Not supported for this runtime"` because usage collection is not integrated), `collector_liveness` (PM2, system, conversation and supervisor heartbeat), and an empty `platform` object. Legacy statusline health entries are omitted even when their database rows remain. Response varies by `Cookie` and `Authorization`. HTTP 200 means this HTTP service is alive; it does not establish runtime readiness.

Authenticated health details also include `snapshot_events`, the counters from the latest successful snapshot event read, or `null` before the first successful read. The object contains `requests` (number of requested groups), `fullReads` (counts by reason), `incrementalHits`, `rows` (rows returned by the working, incremental, pending, nudge, duration and restart queries), and `elapsedMs` (time spent reading and assembling the event results in the read worker).

**Errors:** 404 `not_found` for the retired `probe` query. Readiness is available only at `/api/health/ready`.

Callers with access to health details also receive `threadpool`. Its `ok` flag is false after the asynchronous I/O watchdog detects a stall. `probe_pending_ms` is the current probe age in milliseconds, or zero if idle. `last_ok_at` is the Unix timestamp in milliseconds of the latest probe response, or `null` before the first response. After a stall, `wedged_at` records detection time in the same format, `kind` may include the observed marker outcome (`completion_lost` or `not_dispatched`), and `restart_suppressed` is present when automatic restart was suppressed. The endpoint still returns HTTP 200 for stall diagnostics.

Callers with access to health details also receive `checkpoint` for Dashboard WAL maintenance. It reports `enabled:boolean` and the main connection's `auto_checkpoint:number` threshold in frames (0 or 1000). When enabled, it also reports `worker_failure:boolean`, `backlog:boolean`, `wal_not_reused:boolean` (the logical WAL remains above the high watermark after triggering the reuse fallback), and `last_checkpoint`. The latest result is null before the first response or an object with SQLite's `busy`, `log` and `checkpointed` values, `duration_ms:number`, and `at:number` (Unix milliseconds). For example, an enabled worker awaiting its first result returns `{"enabled":true,"auto_checkpoint":0,"worker_failure":false,"backlog":false,"wal_not_reused":false,"last_checkpoint":null}`.

Missing, invalid or expired credentials receive the public response. Health
authentication does not touch session activity or delete expired sessions.
Responses are not cached. Process IDs are not returned over HTTP: no remaining
HTTP consumer needs them.

Example: `GET /api/health` → `{"ok":true,"service":"zylos-dashboard","bootId":"example-boot"}`.

#### Source health freshness

Source health is calculated at read time; retained rows for removed producers
are ignored, and no database schema or stored rows are changed. A healthy
periodic source becomes `stale` at its threshold. An event-driven source becomes
neutral `idle` (`reason: no_recent_activity`, `fresh: false`) during inactivity,
which does not imply collector failure. Explicit errors and degradation remain
visible; missing signals are `unknown`, and invalid or future success timestamps
are `stale`.

| Returned signal | Successful observation and freshness rule |
| --- | --- |
| `runtime_progress.jsonl_usage` (Claude) | Usage activity `last_success`, 60 seconds; then idle. |
| `runtime_progress.jsonl_usage` (Codex) | Rollout `last_success`, 30 seconds; then stale. An unchanged-file check uses `last_checked`, stays idle for 30 seconds, then stale if polling stops. Explicit partial-line/errors remain visible. |
| `collector_liveness.pm2_reader` | `last_success`, 180 seconds (60-second collector). |
| `collector_liveness.system_sampler` | `last_success`, 90 seconds (30-second collector). |
| `collector_liveness.conversation_reader` | New conversation activity `last_success`, 60 seconds; then idle. |
| `collector_liveness.am_heartbeat` | `last_success` is the status file's actual mtime, 60 seconds (15-second reader). Multi reads `activity-monitor/session-groups/origin/agent-status.json`; single or unset mode (missing config file/key) reads `activity-monitor/agent-status.json`. Reading the same file again does not refresh it. |

Missing health records do not prove whether login ever occurred. Session or
configuration observation errors are unknown facts, not confirmed session
absence. Runtime health is diagnostic only, including historical
`down`/`recovering` values. No paths, session/run IDs, process IDs or tool
details are returned.

### GET /api/health/ready

**Access:** Public on the TCP listener. The sandbox gateway requires `instance.read`. **Parameters:** none.

Returns `ready:boolean`, `reason:string|null`, `session_mode:"single"|"multi"|"unreadable"`, `session_running:boolean|null`, and `runtime_health:object` keyed by `claude`, `codex` and `agy`. Each runtime entry has `source:"record"|"missing"|"unreadable"` and `health:string|null`. A responsive supervisor establishes readiness in every mode, including instances without a `session_mode` key. `session_running` is reserved and always `null`. Runtime health is diagnostic.

**Errors:** HTTP 503 with `{ok:false,error:{code,message},...readiness}` when `ready:false`; `reason` is `supervisor_unavailable`. Unavailable observations remain null. Without the grant, the sandbox gateway returns 403 with `SANDBOX_PERMISSION_DENIED` and records `API_NOT_ALLOWED` in the denial list. Methods other than GET return 403 with `API_NOT_REGISTERED`.

Example: `GET /api/health/ready` → `{"ok":false,"error":{"code":"supervisor_unavailable","message":"supervisor_unavailable"},"ready":false,"reason":"supervisor_unavailable","session_mode":"multi","session_running":null,"runtime_health":{"claude":{"source":"missing","health":null},"codex":{"source":"missing","health":null},"agy":{"source":"missing","health":null}}}`.

## Instance

### GET /api/instance

Session observations may be reused for up to five seconds. Current operation and configuration fields are assembled on each request.

**Access:** Read. **Parameters:** none.

| Field | Type | Meaning |
|---|---|---|
| `agent` | object | Configured instance identity, including `name:string`, generated color fields, and `avatar_version:string|null`. The version is a SHA-256 hex digest when configured |
| `tz` | string | Instance time zone used for display and usage calendar windows |
| `public_address` | object | `{public_url:string\|null,listen:{domain:string\|null,protocol:string\|null,port:number\|null}}`. The recorded public address and listener settings |
| `session_mode` | object | Core mode and transition state, described below |
| `default_runtime` | string | Configured default runtime |
| `dream_enabled` | boolean | Whether automatic dreaming is on for the workspace, as the supervisor reads `memory_dream_enabled` (unset means on) |
| `sandbox_new_components_default` | boolean | Whether new eligible service components default to Sandbox mode during `zylos add` (`false` when unset, meaning Host by default) |
| `operation_in_progress` | object / null | The default-runtime switch or runtime CLI upgrade this Dashboard is running: `{action:"switch-runtime"\|"upgrade-runtime",runtime:string,started_at:string}` (`started_at` is ISO 8601 UTC), or null when none runs. See [one runtime operation at a time](#one-runtime-operation-at-a-time) |
| `defaults` | object | Runtime-keyed default objects described below |
| `versions` | object | Runtime-keyed `zylos`, `claude`, `codex`, `agy` objects: `{installed:string\|null,latest:string\|null,update:string\|null}`. `update` identifies an available newer version. Runtimes without a supported version source on the current platform include `update_check:"unsupported"`. |
| `runtimeHealth` | object / null | Runtime-keyed health observations, including health and cooldown evidence |
| `accounts` | object / null | Runtime-keyed weekly account quota objects or null, each for that runtime's default credential (the built-in login when no default is set); observations include used percentage, reset time, `recordedAt` and `live`. An account can include `pools`, an array of `{id, label, five_hour?, seven_day?}`. Each available window is `{used_percentage: number, resets_at: number}` with a Unix-seconds reset. Missing windows are unknown. Example pool: `{"id":"gemini","label":"Gemini","five_hour":{"used_percentage":85,"resets_at":1796665200}}`. |
| `supervisorPaused` | boolean / null | Whether new supervisor actions are paused |
| `autoRestarts` | object / null | `{count:number}` automatic restarts recorded during the past hour |
| `resources` | object | One current resource sample: `scope:"host"\|"container"\|"mixed"`, `sampledAt:string\|null` (ISO), `cpu_pct:number\|null`, `cpu_count:number\|null`, `cpu_source:"container"\|"host"`, `mem_pct:number\|null`, `mem_used_bytes:number\|null`, `mem_total_bytes:number\|null`, `mem_source:"container"\|"host"`, `disk_pct:number\|null`, `disk_free_bytes:number\|null`, `disk_total_bytes:number\|null` |
| `services` | object / null | PM2 counts `online:number`, `total:number`, plus `channels:Array<{channel:string,service:string,status:string\|null,restarts10m:number,lastSendFailed:boolean\|null,consecutiveFailures:number\|null}>`. Channels come from installed skill frontmatter `type: communication` and `lifecycle.service.name`, and must exist in the PM2 sample. `restarts10m` sums observed counter increases in the last ten minutes, beginning at zero on Dashboard startup. Send fields describe the latest C4 outbound status and failures after the latest successful outbound; null means the C4 read failed. A latest failed outbound more than 24 hours old reports `lastSendFailed:false` and `consecutiveFailures:0`; a newer failure brings the alert back, counting every failure since the latest successful outbound. |

The `defaults` keys are `claude`, `codex` and `agy`. Antigravity uses the saved default model and effort when configured, and session rotation uses the reported context window and model policy. Dashboard gets the installed Antigravity version from `agy --version` and the latest version from the official platform manifest. A failed manifest check retains the last known latest version, if available. A missing or failed installed-version probe retains the last installed version. For `versions.zylos`, `latest` and `update` follow [core-update](#get-apiinstancecore-update), the newest stable release within the installed major version.

For runtimes with a custom model editor, `defaults[runtime].session_model` has the same shape as in [runtime-options](#get-apiinstanceruntime-options). Each `defaults[runtime]` contains `model:string|null`, `effort:string|null`, `threshold:number`, `model_thresholds:Record<string,number>`, `session_hot_ttl:object` (effective mode, keepalive seconds and configuration/environment provenance) and `dream:object` (the runtime's daily dreaming model and effort, described under [runtime-options](#get-apiinstanceruntime-options)). CPU and memory limits are resolved independently: a limited resource uses its container quota, while an explicitly unlimited resource uses host values and labels that resource’s source `host`. `scope` is `mixed` when the two sources differ, otherwise it is their common source; each resource’s source remains authoritative. An unreadable container limit keeps that resource’s source `container` with unknown measurements rather than implying unlimited host fallback. CPU percentages use the selected CPU capacity (which can be fractional); memory percentages use the selected total bytes. Disk describes the filesystem visible at the instance data directory and is independent of the CPU/memory scope. Unreadable observations remain null. There is no duplicate `system` sample or `runtime_info` object. Origin’s current model, effort, running CLI version and restart-to-apply status belong to group detail; instance versions and defaults describe installed software and configuration. Session context, cost and pool counts belong to the group and usage APIs.

`session_mode` carries Core’s existing status envelope:

| Field | Type / meaning |
|---|---|
| `sessionMode` | `"single"\|"multi"\|"unreadable"`: the effective mode. Without a `session_mode` key the instance runs as `"single"`; `"unreadable"` means the configured mode could not be established. Dashboard versions before this change reported `null` for unreadable, so readers treat `null` and `"unreadable"` alike as unknown |
| `transition` | null or `{runId,sourceMode,targetMode,phase,cutoff,reason,createdAt,updatedAt}`, preserving Core's transition record |
| `globalGate` | null or `{present:boolean,reason:string\|null,runId:string\|null}`; null is unknown, not an absent gate |
| `blocked` | null or `{reason:string,since:string\|null}`; `since` is the matching diagnostic event's ISO timestamp, when known |
| `supervisor` | `"reachable"\|"unreachable"\|"unknown"`; socket reachability is separate from the authoritative transition and gate records |
| `lastCompleted` | null or `{runId,sourceMode,targetMode,updatedAt}` from the most recent completed transition |
| `lastEvents` | array of the last ten matching Core diagnostic events; unavailable diagnostics produce an empty array without hiding authoritative records |
| `supervisorPm2` | optional `{status:string,error:{code:string,message:string}\|null}` alongside an unreachable supervisor |
| `error` | optional `{code:string,message:string}` when mode-status collection failed |

Transition `createdAt`/`updatedAt`, last-completion `updatedAt`, blocked `since`, and diagnostic-event `ts` are ISO timestamps at this boundary; Core storage units are not exposed. If authoritative status collection fails, Dashboard preserves the independently established `sessionMode`, sets `transition`, `globalGate`, `blocked` and `lastCompleted` to null, `lastEvents` to an empty array and `supervisor` to `unknown`, and includes `error`. These null fields do not prove that no transition, gate or block exists. These observations share the same object in GET and instance push; no separate transition endpoint exists.

The overview composes reminders from `supervisorPaused`, runtime health/account limits, `services.channels`, group counts/pool, offline `flag=startFailed`, row `flags.unreadable`, `counts.listKnown` and request failures. It does not receive a second instance-level attention list.

**Errors:** common authentication errors; 503 `unavailable` if the session-group snapshot event read fails. Individual missing observations can be represented by null fields.

Example: `GET /api/instance`.

### GET /api/instance/resources

**Access:** Read. **Parameters:** `range=6h|24h|7d` (default `6h`).

Returns `range:string`, `since:string`, `until:string`, `bucketSeconds:number`, `current:{cpu_pct:number|null,mem_used_pct:number|null,disk_used_pct:number|null,swap_used_bytes:number|null,swap_total_bytes:number|null,at:string|null}`, `pm2:{online:number,total:number,at:string|null}|null`, `series:Array<{at:string,cpu:Sample|null,mem:Sample|null,disk:Sample|null}>`, and `cpuPeak:{value:number,at:string}|null`. A `Sample` contains numeric `avg` and `max`. Swap byte counts describe the host and are null when unavailable. Empty sample buckets are null.

**Errors:** 400 `invalid_range`; common read errors.

Example: `GET /api/instance/resources?range=24h`.

### GET /api/instance/runtime-options

**Access:** Read. **Parameters:** `runtime=claude|codex|agy` (defaults to the saved instance runtime), optional `model` to include its threshold metadata. Optional `check_model` and `check_effort` must be supplied together.

Returns `runtime:string`, `current_model:string|null`, `current_effort:string|null`, `models:ModelOption[]`, `efforts_by_model:Record<string,string[]>`, `catalog_strict:boolean|null`, `catalog_error:{code:string,message:string}|null`, `combined_model_effort:boolean`, `model_thresholds:Record<string,number>`, `model_threshold_max:Record<string,number>`, `new_session_threshold:number`, `session_hot_ttl:object`, `dream:object`, `zylos_version:string`, `runtime_cli:string`, and `cc_version:string|null`. The CLI version is null when unavailable. Threshold values and maxima are percentages. A true `catalog_strict` indicates that the selector uses its catalog and shows the current configured model. This field is null for runtimes without model overrides. The response reports configured defaults and available choices and omits the Origin observation fields `running_model` and `running_effort`.

A `ModelOption` is `{id:string,display_name?:string,deprecated:boolean,requires_runtime_version:string|null}`. The version is set when the installed CLI is older than the catalog minimum. It is null when no upgrade requirement can be established. A new selection of a deprecated model or one requiring an upgrade returns `invalid_model`. An existing selection remains available for effort changes.

When `combined_model_effort` is true, send a new model and its selected effort together. An empty array for a listed model means it has no independent effort, and a missing entry means its capabilities are unavailable. Antigravity returns the model catalog bundled with the installed Zylos version. Saving a model or effort still validates the selection against the instance's current CLI authentication mode. `GET /api/instance` and the corresponding stream projection expose `defaults[runtime].combined_model_effort:boolean` along with saved values without discovering the catalog.

When the runtime supports a custom session model, the response includes `session_model:{id:string,label:string,effort:string,current:object|null}`. The `current` description is null for ordinary defaults. A saved custom default reports `{id:string,label:string,selections:string[],labels:Array<string|null>}`, with variant IDs and display labels in role order. Empty IDs and null labels indicate role defaults. `current_model` holds the encoded string for a custom default, and `current_effort` is null. The standard response omits `session_model` when the runtime has no custom editor. The label is a Dashboard translation key. Use `session_model_choices=1` when opening the custom model editor. That request returns only `{session_model}` and checks the runtime account. Its `roles` field lists ordered `{label,models}` entries, where each model has `id`, `label`, and `variants:Array<{id,label,effort}>`. A null `roles` means the account lacks customization. A failed probe returns `session_model.error:"catalog_unavailable"`. A runtime without a custom editor returns `session_model:null` for this request.

`dream` contains `model:string|null`, `effort:string|null`, `default_model:string`, `default_effort:string|null`, and `efforts:string[]`. Null model or effort indicates that the default applies. The effort list and its default apply to the effective model. The response reports the saved effort so the Dashboard can identify an unavailable selection. A model without separate efforts has `default_effort:null` and empty `efforts`. Where a runtime accepts legacy model IDs that carry an effort, `model` and `effort` report the model and effort such an ID names, and saving either value stores them as that pair.

`notice_language` is `{language:string|null, options:Array<{code:string,label:string}>}`. It reports the same instance-wide setting for every runtime. A null value uses legacy notice wording. The options pair each supported code with its native name.

`session_model.threshold_model` is an optional model ID in the standard runtime-options response and the instance defaults projection. When present, use it to look up the custom model's rotation threshold and maximum, and as the `model` in `set-threshold` requests. Antigravity uses `gemini-pro-orchestrator-neon` for both custom Orchestrator and the Neon preset.

`session_model.threshold_model_display_name` is the optional display name for that preset from the runtime adapter's model catalog. The Dashboard uses it in the shared-threshold note and save confirmation. Requests still use the model ID.

When both check parameters are supplied, the response is solely `{model_check:{available:boolean|null,catalog_error?:{code:string,message:string}}}`. The read-only check uses the account's live catalog independently of the standard options metadata. `available:true` indicates that the model and effort are offered, `false` indicates a missing model or invalid effort, and `null` indicates that live checking is unsupported or the catalog could not be read. Read failures include `catalog_error`. For a model with an empty effort list, supply `not_applicable`. A custom model checks each nonempty variant against the corresponding role's live choices and requires the editor's effort value. A runtime account that does not support custom models returns `available:false`.

**Errors:** 400 `INVALID_RUNTIME` or `invalid_model_check` (only one check parameter supplied), and common read errors.

Example: `GET /api/instance/runtime-options?runtime=codex`. Live check example: `GET /api/instance/runtime-options?runtime=agy&check_model=gemini-4-neon&check_effort=high`.

### PUT /api/instance/defaults

**Access:** Admin. **Parameters:** one JSON change at a time:

| `kind` | Other fields | Effect |
|---|---|---|
| `model` | `model:string\|{id:string,selections:string[]}`, optional `runtime:"claude"\|"codex"\|"agy"`, optional `effort:string\|null`, optional `confirmed:true` | Save the selected runtime's default model and check sessions that inherit it for restart |
| `effort` | `effort:string`, optional `runtime` | Change default effort within the model's supported options. With an explicit runtime, it applies at the next start |
| `threshold` | `runtime:"claude"\|"codex"\|"agy"`, `model:string`, `value:number\|string` | Set this model's rotation threshold as an integer from 10 through 95 |
| `session-hot-ttl` | `minutes:number\|string` | Set idle reclaim time for group sessions and Origin (Origin only in native single mode), within the limits reported by runtime options; pre-migration instances remain read-only |
| `dream-model` | `runtime:"claude"\|"codex"\|"agy"`, `model:string\|null` | Save this runtime's daily dreaming model; null restores the runtime default. Applies at the next dream |
| `dream-effort` | `runtime`, `effort:string\|null` | Save this runtime's dreaming effort, one of the runtime's `dream.efforts`; null restores the default. Applies at the next dream |
| `dream-enabled` | `enabled:boolean` | Turn automatic dreaming (daily dreaming and the weekly tidy-up) on or off for the whole workspace, saved as `memory_dream_enabled`. Any other value returns 400 `invalid_dream_enabled`. Manual `zylos dream` is not affected |
| `sandbox-new-components-default` | `enabled:boolean` | Set whether new eligible service components default to Sandbox mode during `zylos add`, saved as `sandbox_new_components_default`. Any other value returns 400 `invalid_sandbox_new_components_default` |
| `notice-language` | `language:string` | Save a supported system notification language. Applies on the next notice render |

Returns `ok:boolean`, optional `runtime:string`, `model:string`, `value:number`, `previous:string|null`, `requires_restart:boolean`, `minutes:number`, `seconds:number`, `dream:object` (the runtime's updated `dream` settings, for `dream-model` and `dream-effort`), `dream_enabled:boolean` (the saved switch, for `dream-enabled`), `sandbox_new_components_default:boolean` (the saved switch, for `sandbox-new-components-default`), `language:string` (for `notice-language`), plus optional localized result metadata `message:string`, `messageKey:string`, `messageParams:object`. An explicit runtime model save reports per-group outcomes in `data.groups` and the number of background checks in `data.waiting`, using the same result fields as the default runtime action below. A save that schedules background checks returns immediately with `data.waiting` greater than zero and `requires_restart:false`. Model and effort requests without an explicit runtime retain the Origin action contract via `requires_restart`.

For a runtime reporting `combined_model_effort:true`, supply a catalog effort with `kind:"model"` or `null` if the model has no independent effort. The server validates against a fresh catalog and saves the whole selection before restarting inherited runs. Catalog discovery failures return 503 with the catalog error code. For example, `{"kind":"model","runtime":"agy","model":"gemini-4-neon","effort":"high","confirmed":true}`.

For a runtime reporting `session_model`, send its editor ID and one variant ID per role in the order returned by `session_model_choices=1`. Empty strings select each role's default. The API also accepts the encoded ID reported by `current_model`. Core validates the preset and variant availability for the current runtime account, using the editor's internal effort value. Unavailable presets or variants return 400 `invalid_model`, and account catalog errors return 503. A successful custom save returns the encoded `model` and its `session_model` description (the same shape as `session_model.current` on reads).

Example: `{"kind":"model","runtime":"agy","model":{"id":"orchestrator-custom","selections":["gemini-4-carbon-medium",""]},"confirmed":true}`.

**Errors:** 400 `INVALID_DEFAULT`, `INVALID_RUNTIME`, `invalid_model`, `invalid_effort`, `invalid_value`, `invalid_dream_enabled`, `invalid_sandbox_new_components_default`, `invalid_notice_language`; 409 `already_set`, `duplicate_request`, `environment_override`, `multi_session_required`, `CONFIRMATION_REQUIRED` (model save leaves the default unchanged if a restart may be needed and confirmation is missing); 503 `unknown_model_capabilities`; 500 `set_failed`; common write errors. Action failures select their HTTP response status; numeric internal `status` fields are omitted from the JSON write body.

Example: `PUT /api/instance/defaults` with `{"kind":"threshold","runtime":"claude","model":"opus","value":80}`.

Threshold values are integer percentages of the model window. A successful Claude threshold save includes `assessment.status`: `above_trigger` if the setting exceeds the estimated auto-compaction trigger in a matching live session, `within_trigger` if it is at or below the trigger in every evaluated session, or `unknown` if no usable sample came from a session where the saved key takes effect. An `above_trigger` result includes integer `assessment.thresholdTokens` and `assessment.compactionTriggerTokens`. All three statuses allow the save.

### PUT /api/instance/name

**Access:** Admin; local only (see Access). **Parameters:** JSON `{name:string}` (1–32 ASCII letters, digits, underscores, dots or hyphens).

Returns `{ok:true,self:{name:string}}`. The new name is persisted in instance configuration and subsequent instance/fleet publications.

**Errors:** 400 `invalid_name`, `reserved_name` or `duplicate_name`; 500 `failed_to_save_config`; common write errors.

Example: `PUT /api/instance/name` with `{"name":"my-agent"}`.

### GET /api/instance/avatar

**Access:** Read (custom keys need `instance.read`), including the Fleet GET proxy. **Parameters:** none. HEAD returns the same headers without the image body.

Returns the local machine's stored image bytes with the original `Content-Type` and `Cache-Control: no-store`.

**Errors:** 404 `avatar_not_found` when the avatar is unset or the image file is missing. Common read errors also apply.

Example: `GET /fleet/worker/api/instance/avatar`.

### PUT /api/instance/avatar

**Access:** Admin, including the Fleet write proxy (`PUT /fleet/<agent>/api/instance/avatar`). The machine name stays local-only (see `PUT /api/instance/name`).

**Body:** Raw PNG, JPEG or WebP bytes with matching `Content-Type` (`image/png`, `image/jpeg` or `image/webp`), up to 512 KiB. The client crops and scales the image to 256×256 before upload. After checking the format signature, Dashboard stores a WebP bounded to 256×256 without upscaling and preserves transparency. If conversion is unavailable or fails, Dashboard stores the submitted bytes in their original format.

Returns `{ok:true,avatar_version:string}` with the SHA-256 hex digest of the stored file bytes. The version is also published by `GET /api/instance` under `agent.avatar_version` and by `GET /api/fleet` on the machine's status row.

**Errors:** 400 `invalid_image` for a mismatched or missing signature, 413 `payload_too_large`, 415 `unsupported_image_type` for a missing or unsupported content type. Common write errors also apply.

Example: `PUT /api/instance/avatar` with `Content-Type: image/png` and the PNG file as the request body.

### POST /api/instance/actions/switch-mode

**Access:** Admin. **Parameters:** JSON `{mode:"single"|"multi"}`. Core owns transition validation and admission.

Returns `{ok:true,...CoreResult}` on success, with optional `data:object`, `message:string` and transition/result metadata. Core failures are mapped to the common error envelope and HTTP status. Completion and acceptance are distinct; refresh the instance after an accepted transition.

**Errors:** invalid mode, unavailable supervisor, transition conflicts and Core rejection codes in the returned envelope; common write errors.

Example: `POST /api/instance/actions/switch-mode` with `{"mode":"multi"}`.

### One runtime operation at a time

`POST /api/instance/actions/switch-runtime` (including its unconfirmed check without `confirmed:true`) and `POST /api/instance/actions/upgrade-runtime` share one slot in the Dashboard process: at most one of them runs at a time. The slot is taken just before the action runs and released when it ends, whatever the outcome (success, failure, timeout or an unexpected error). A request naming no supported runtime is rejected as before and never takes the slot. While the slot is taken, both routes run no command and return HTTP 409 `operation_in_progress` in the common envelope (`error.code:"operation_in_progress"`), with `messageKey:"result.operation_in_progress"` and `operation` set to the running record. `GET /api/instance` and the `instance` stream event report the same record in `operation_in_progress`; taking and releasing the slot each publish an `instance` event. The record lives only in the Dashboard process: a Dashboard restart clears it, and `zylos runtime` or CLI upgrades run outside Dashboard are neither seen nor refused. The 2-second identical-request dedup is unchanged.

Core runtime and model/effort writes, configured group starts, and runtime CLI upgrades reject an active Core upgrade with HTTP 409 `UPGRADE_IN_PROGRESS`, or HTTP 503 `UPGRADE_STATE_UNREADABLE` if upgrade state cannot be read. A rejection before saving leaves configuration unchanged (`error.persisted: []`). An active upgrade reports `error.phase: "install"|"restart"` and, for the restart phase, `error.waiting` is the count of distinct pending runs. If an upgrade is admitted concurrently after saving, the command can return HTTP 409 with a message explaining that configuration was saved and sessions must be restarted after the upgrade. Ordinary group starts using existing configuration are unaffected.

### POST /api/instance/actions/switch-runtime

A missing runtime with the on-demand install policy is installed by the Core switch command before authentication and the default change. Dashboard allows 675 seconds for this subprocess, including install verification and the normal 65-second switch budget. When Dashboard has no published version for an on-demand runtime, the slot stays held through installed-version refresh, including after authentication failure. A disconnected client or Fleet relay does not cancel a request that has begun on the target. Read `GET /api/instance` and follow the `instance` event after a lost response to observe the current operation, installed version and default. This state does not carry the original authentication or restart result.

**Access:** Admin. **Parameters:** JSON `{runtime:"claude"|"codex"|"agy", confirmed?:true}`. Pass `confirmed: true` after the user accepts interruption. Omit it when there are no affected running sessions. Core refuses an unconfirmed operation if its observations show an affected session or cannot establish that there are none.

Returns `{ok:true,...CoreResult}` on success. `data.result` is `saved` or `unchanged`, and `data.baseline` is the saved default. `data.groups` includes a `restart` result for each affected group when Core assesses replacement. Its `status` can be `accepted`, `not_restarted`, `unknown` or `waiting`. An unsuccessful or uncertain submission includes its `reason` and leaves the configuration saved. Core observes sessions again after saving and each request is bound to the observed run. A `waiting` result schedules a background check and includes `runId`, `runtime`, `deadlineAt` (epoch milliseconds), and `reason` (`starting`, `not_ready`, `manual_restart_pending`, `fence_conflict` or `stale_target`). The integer `data.waiting` counts the groups handed to the background, which can continue after the operation slot is released. This also applies to default model saves. On Save, Dashboard rereads the running groups and their overrides before building the confirmation. A session that starts after the confirmation list is read can be restarted even if the dialog did not list it. Acceptance records a restart request before the replacement run is ready. Dashboard and its existing connections continue running, and the instance stream publishes the new default. Failures use the common envelope. `AUTH_FAILED`, `AUTH_NOT_CONFIRMED`, `INSTRUCTIONS_UNAVAILABLE` and `RUNTIME_SETUP_INCOMPLETE` results display the original error details. `AUTH_FAILED` means rejected or missing credentials. `AUTH_NOT_CONFIRMED` means the probe could not confirm authentication.

**Errors:** HTTP 403 `AUTH_FAILED` (explicit credential rejection or logged-out status for any runtime) or `AUTH_NOT_CONFIRMED` (probe could not confirm authentication); HTTP 503 `INSTRUCTIONS_UNAVAILABLE` (the instruction file could not be rebuilt or is missing) or `RUNTIME_SETUP_INCOMPLETE` (runtime setup is missing, out of date, or could not be checked; for Codex, a failed hook trust rebuild includes the validation reason and rebuild error in `error.message`); HTTP 409 `RUNTIME_NOT_INSTALLED` (the CLI is missing and could not be installed) or `operation_in_progress` (another switch or CLI upgrade is running; see [one runtime operation at a time](#one-runtime-operation-at-a-time)); invalid runtime, supervisor/transition rejection codes, and common write errors. For `AUTH_FAILED`, `error.message` recommends replacing the built-in credential or signing in again when the built-in login fails. When a saved default credential is rejected, the message names it and gives its replacement command. For `AUTH_NOT_CONFIRMED`, check the network and proxy, then retry.

Example with one affected Origin run: `POST /api/instance/actions/switch-runtime` with `{"runtime":"codex","confirmed":true}`. HTTP 409 `CONFIRMATION_REQUIRED` leaves the default unchanged when confirmation is missing.

### GET /api/instance/core-update

**Access:** Read. **Parameters:** none.

Returns `{current:string|null,latest:string|null,hasUpdate:boolean,checkedAt:string|null}`. `current` is the installed Zylos Core version. `latest` is the newest stable Core release tag within the installed major version (prereleases and other major versions are excluded), using the instance's configured upstream sources. `hasUpdate` is true only when `latest` is newer than `current`. `checkedAt` is the ISO time of the last successful check.

The value comes from the Dashboard's existing version check, which runs at startup and every 12 hours; this request never contacts GitHub itself. Before the first successful check, `latest` and `checkedAt` are null and `hasUpdate` is false. A failed later check keeps the previous result. The Dashboard does not upgrade Core; run `zylos upgrade --self` on the host.

**Errors:** common read errors.

Example: `GET /api/instance/core-update` → `{"current":"1.4.0","latest":"1.5.2","hasUpdate":true,"checkedAt":"2026-11-20T04:00:00.000Z"}`.

### POST /api/instance/actions/upgrade-runtime

**Access:** Admin. **Parameters:** JSON `{runtime:"claude"|"codex"|"agy", confirmed?:boolean}`. The selected runtime can differ from the instance default. Pass `confirmed:true` after the user accepts interruption. Core checks running sessions first. Without confirmation, it returns HTTP 409 `CONFIRMATION_REQUIRED` with `error.groups` (an array of session group IDs) if it finds affected sessions or cannot verify that the list is empty. The upgrade does not run in that case.

Dashboard runs `zylos runtime upgrade <runtime> --json` with a 365-second subprocess deadline, adding `--yes` only for `confirmed:true`. A confirmed upgrade rechecks sessions after the adapter finishes and requests restarts for runs then using the upgraded runtime. A session that starts after the confirmation was displayed can be included. A failed or timed-out upgrade submits no restarts.

On success, `data.result` is `updated`. `data.groups` carries the observed groups and per-run restart results in the same form as [switch-runtime](#post-apiinstanceactionsswitch-runtime). `data.groupsComplete` indicates whether observation was complete, and `data.observationErrors` contains observation diagnostics. Success includes `messageKey:"result.runtime_updated"` and `messageParams:{runtime:string}` with the display name. If the reply is lost or the result is unknown, the browser calls `recheck-runtime-cli` and reads `GET /api/instance` for the installed version. Dashboards recognize the legacy Fleet codes `upgrade_failed` and `deadline_exceeded` as known failures.

**Errors:** 400 `RUNTIME_UNSUPPORTED` or `INVALID_ARGUMENT`; 409 `CONFIRMATION_REQUIRED`, `operation_in_progress` (another runtime operation is running), or `duplicate_request`; 502 `RUNTIME_UPGRADE_FAILED`; 504 `RUNTIME_UPGRADE_TIMEOUT` (verify the installed version before retrying); common write errors.

Example: `POST /api/instance/actions/upgrade-runtime` with `{"runtime":"codex","confirmed":true}`.

### POST /api/instance/actions/recheck-runtime-cli

**Access:** Admin, including supported Fleet proxy access. **Parameters:** No request body.

Refreshes installed versions for Zylos and all registered runtimes using the same reader as scheduled refreshes. Concurrent refreshes share the pending result. The response is `200 {"ok":true}`. A refresh can preserve the last known value for an unavailable executable or failed probe. Read updated values with `GET /api/instance`.

**Errors:** Common write errors, including 403 `insufficient_scope` and `same_origin_required`, or 500 `internal_error` if the refresh fails.

Example request: `POST /api/instance/actions/recheck-runtime-cli` with an empty body.

### POST /api/instance/actions/check-runtime-auth

**Access:** Admin or an API key with `instance.settings`, including supported admin Fleet proxy access.
**Body:** `{ "runtime": "<supported runtime ID>" }`.

Checks the requested engine’s current default credential without storing the result. It verifies a saved default directly and runs the engine’s sign-in probe for the built-in login. Unreadable configuration returns `uncertain`. The response is `200 {"status":"success"}`, `{"status":"failure"}`, or `{"status":"uncertain"}` (including when the probe throws). Settings calls this action for engines with missing health records only when Check sign-in is pressed. Check sign-in also refreshes the versions through the separate action above.

**Errors:** Missing or unsupported runtime returns 400 `runtime_unsupported`. Common request errors include malformed JSON, a body over 4096 bytes, `insufficient_scope`, and `same_origin_required`.

Example body: `{"runtime":"codex"}`.

### Engine credentials

An engine credential is a key, a token or a subscription sign-in an engine can run on instead of its own login (`builtin`, the login `zylos auth` manages). Core stores them; these routes list and change them. No route returns a stored key or token, its address in full, or the engine's own error text: a credential is shown by its `baseHost` (`scheme://host[:port]`) and `last4` only, every error is one of the codes below with fixed wording, and a response that would still contain the key submitted with the request is replaced by `CREDENTIAL_ERROR`. Request bodies are JSON up to 16 KiB; unknown fields are refused with `INVALID_ARGUMENT`. Writes through the Fleet proxy need an administrator, as other allowed writes do.

Errors use the common envelope with these codes: 400 `INVALID_ARGUMENT`, `INVALID_JSON`; 413 `PAYLOAD_TOO_LARGE`; 404 `CREDENTIAL_NOT_FOUND`; 409 `CREDENTIAL_NAME_TAKEN` (another credential of the engine has the name), `CREDENTIAL_RUNTIME_MISMATCH`, `CONFIRMATION_REQUIRED`, `IN_USE`, `CREDENTIAL_OVERRIDDEN` (the engine's own settings on the machine would override the credential, so nothing was changed); 422 `CREDENTIAL_VERIFY_FAILED` (the engine rejected the key; nothing was saved); 503 `CREDENTIAL_VERIFY_UNCERTAIN` (the check could not be finished, for example a network error or timeout; nothing was saved), `CREDENTIAL_UNAVAILABLE` (credential storage or the running sessions could not be read; Core also reports other failures this way, so the change may or may not have been made: read the list again); 500 `CREDENTIAL_ERROR` for anything else. A verification error may add `error.baseHost`.

A change that restarts running session groups (replacing a key in use, changing the default) first returns 409 `CONFIRMATION_REQUIRED` with `error.affected:[{sessionGroup,runId,displayName,status}]` and changes nothing; `status` is `restart_needed`, `starting` (Core does not restart a group that is still starting when the change is applied; it keeps running on what it started with) or `unknown` (the group's state could not be read, so it may restart). An empty `affected` means the running sessions could not all be read, so some groups may restart. Send the same request again with `confirmed:true` to apply it. A successful change of that kind returns `restart:{accepted,notRestarted,unknown,incomplete}`: three lists of group objects without `status`, and `incomplete:true` when Core could not observe every group, so groups missing from the lists may have restarted too. As with other writes, a submitted restart is not proof that the session restarted.

#### GET /api/instance/credentials

**Access:** Read, or a custom key with `instance.read`. Returns `{items,nextCursor:null,engines}`: every credential in one page, as `GET /api/components` does. It takes no query parameters; a parameter returns 400 `invalid_parameter` with `error.param`.

- `engines` maps each supported engine to `{kinds:[{kind,baseUrl,input}]}`: the credential types it accepts, in display order. The first kind is selected by default. `kind` is `api-key`, `setup-token`, `auth-token` or `login`; `baseUrl` is `none`, `optional` or `required` (whether the type takes an address); `input` is `secret` (typed in) or `login` (signed in through the browser).
- `items` lists every engine's credentials, each engine's `builtin` included, ordered by `runtime` with each engine's `builtin` first, then by `name` and `id` (`runtime` and `id` together are unique): `{id,runtime,name,kind,baseHost,last4,builtin,isDefault,health,quota,users}`. `id` is `builtin` or 12 lowercase letters and digits; `name` is at most 64 characters; the built-in `kind` is the detected type or null when unreadable; `baseHost` and `last4` are null when there is none (a key shorter than 20 characters has no `last4`). `health` is `{state,until}` with `state` `ok`, `rate_limited`, `auth_failed` or `unknown`, and `until` the ISO time a rate limit ends, or null. `quota` is null when unknown, or `{recordedAt,live,fiveHour,sevenDay,pools?}`: the ISO time of the sample, whether it came from a running session, and each window as `{usedPercent,resetsAt}` (0 to 100, and the ISO time the window resets or null) or null; `pools`, only for engines that report separate pools, lists `{id,label,fiveHour,sevenDay}`. `users` is `{count}`, the number of session groups using it, or null when unknown.

Example: `GET /api/instance/credentials`.

#### POST /api/instance/credentials

**Access:** Admin, or a custom key with `instance.settings`. Body `{runtime,name,kind,secret,baseUrl?}`: an engine, a non-empty name, a `secret`-input kind of that engine, the key or token, and an address when the kind takes one. Core checks the key with the engine before saving. Returns `{ok:true,id}`.

Example body: `{"runtime":"claude","name":"Team key","kind":"api-key","secret":"<key>"}`.

#### PUT /api/instance/credentials/:id

**Access:** as adding. Replaces the key or token of a stored credential; its name, type and address stay, and a different address needs a new credential. Body `{secret,confirmed?}`; any other field, `baseUrl` included, or a missing or blank `secret` returns `INVALID_ARGUMENT`. Returns `{ok:true,id,restart}` after the confirmation step above.

Example body: `{"secret":"<new key>","confirmed":true}`.

#### PUT /api/instance/credentials/default

**Access:** as adding. Body `{runtime,id,confirmed?}`: the engine and the credential its session groups use when they name none (`builtin` allowed). Only groups that follow the default restart; a group that names its own credential is not affected. Returns `{ok:true,restart}` after the confirmation step above.

Selecting the current default leaves it in place and returns `restart: null`. Other successful changes return a restart object.

Example body: `{"runtime":"claude","id":"builtin"}`.

#### DELETE /api/instance/credentials/:id

**Access:** as adding. Deletes a stored credential. A credential a session group names or is running or starting on, or that is an engine's default, returns 409 `IN_USE` with `error.references:[{sessionGroup,displayName}]` and `error.isDefault:boolean|null`. Returns `{ok:true}`.

Example: `DELETE /api/instance/credentials/a1b2c3d4e5f6`.

### Engine subscription sign-in

All four routes require `instance.settings`. A read key receives 403, including
on GET and through Fleet. Fleet proxy requests require admin access. Browser
sessions require same-origin requests for POST and DELETE. JSON bodies use the
16 KiB limit and strict field checking described above.

| Method and path | Input and successful response |
|---|---|
| `POST /api/instance/credential-logins` | Start with `{"runtime":"codex","name":"Work"}`, or sign in again with `{"runtime":"codex","replaceId":"a1b2c3d4e5f6","confirmed":true}`. Names are nonblank and at most 64 characters. `confirmed` is an optional boolean for replacement. Returns `{ok:true,loginId,url,userCode?,userCodeHint?,needsCode,expiresAt}`. When the runtime provides a hint with the device code, `userCodeHint` is an object with `en` and `zh` strings of at most 256 characters each. |
| `GET /api/instance/credential-logins/:loginId` | Returns `{ok:true,state,expiresAt,needsCode,...}`. States are `waiting`, `verifying`, `succeeded`, `failed`, `cancelled` and `expired`. The first two include `url` and optional `userCode`. Success includes `credentialId` and, on replacement, the same `restart` result as replacing a key. Failure includes `error:{code}`. |
| `DELETE /api/instance/credential-logins/:loginId` | Requests cancellation and returns `{ok:true}`. Cancelling a terminal session succeeds. Check status or refresh the credential list to see whether a concurrent completion saved the credential. |
| `POST /api/instance/credential-logins/:loginId/code` | Body `{"code":"<authorization code>"}`. The code must be a nonblank string of at most 4096 characters without carriage returns or line feeds. Returns `{ok:true}` when input is accepted. Poll GET for the outcome. |

A login ID is 32 lowercase hexadecimal characters. An invalid ID returns 400
`INVALID_ARGUMENT`. The verification URL starts with `https://`. A device
`userCode`, when present, is at most 16 characters. `expiresAt` is the ISO time
the authorization window ends. Use the GET response to determine whether the
session is still verifying or has reached a terminal state after that time.

Sign-in errors use the fixed credential error envelope. An unsuccessful start
can return 422 `LOGIN_FAILED`. An expired authorization can return 410
`LOGIN_EXPIRED`. An unknown or discarded login returns 404 `LOGIN_NOT_FOUND`.
Restarting Dashboard interrupts in-progress sign-ins and subsequent status
requests for their IDs return `LOGIN_NOT_FOUND`. A replacement can return 409
`CONFIRMATION_REQUIRED` with `error.affected` as described above.

## Session Groups

### List Row Fields

Lists contain presentation observations only. Running rows have exactly these fields:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Stable API identity; `origin` represents the single session |
| `displayName` | string | Effective human-readable name or fallback |
| `channel` | string / null | Channel namespace; Origin has no channel |
| `runtime`, `model` | string / null | Current runtime and model observations. A custom model fallback uses `customModel` and leaves `model` null |
| `customModel` | optional `{label:string,labels:(string\|null)[]}` | Localized label key and ordered role labels from the launched configuration when the native model observation is missing. Null role labels indicate runtime defaults |
| `state` | `{kind:string,since:string\|null,stale?:boolean,sampledAt?:string,lastState?:"busy"\|"idle"}` | Mutually exclusive primary state and its known start. A stale busy/idle sample remains usable for less than 60 seconds. Older samples yield `unknown` with `sampledAt` and `lastState` as historical context |
| `duration` | number / null | State duration in seconds; a tolerated stale idle sample retains its last recorded idle duration |
| `flags` | object | Independent conditions, below |
| `health` | string / null | Health of the engine credential this session runs, starts or would start with (the same credential as `flags.blocked`): `ok`, `auth_failed`, `rate_limited`, `recovering`, `unavailable` or `down`; null when it cannot be read or the session's credential cannot be established. Present on running and offline rows and in group detail, including Origin. A client reading an older Dashboard that has no `health` field may fall back to the engine's `runtimeHealth`; a null value is not a reason to fall back |
| `mainAgent` | `busy` / `idle` / `unknown` | Activity monitor observation for instruction callers; UI does not display it |
| `contextPct` | number / null | Current context percentage. For Claude, this is input tokens divided by the model window, or null when either value is missing |
| `lastActivityAt` | string / null | Time of the latest received C4 message, or the first visible message if the group has never received one. Null when neither exists |
| `runtimeOverridden`, `modelOverridden` | boolean / null | Explicit runtime and model override observations; null when the evidence cannot establish the answer |
| `currentAction` | `{tool:string\|null,message:string\|null,receivedAt:string\|null}` | First current tool name, latest received message excerpt (at most 120 characters), and its ISO timestamp; absent observations remain null |

Offline rows include `id`, `displayName`, `channel`, `lastActivityAt`, `flags`, `health`, `runtimeOverridden` and `modelOverridden`. An offline row with a runtime override also carries its configured `runtime`. The ID remains necessary to open detail or perform a group action. The compact action contains no tool arguments, tool detail or raw message. Lists do not include `sessionGroup`, stored `name` metadata, `side`, `presence`, `live`, `working`, `wait`, `queue`, `target`, `launchConfig`, `c4`, `tools` or any other raw observations.

In single-session mode, Origin receives messages from every channel group. Its pending queue count and oldest timestamp aggregate all C4 delivery queues, and its latest received-message preview is selected across those groups. The Origin row's `queued` flag, the queued-row count in `counts.running.flags.queued`, `currentAction.message`/`receivedAt`, and detail `queue`/`preview` use these same collected observations. Detail `raw` is read from the same source group as the selected preview. The queued-row count counts Origin once when its pending message count is positive. Multi-session mode keeps each group's own queue and received-message scope.

`GET /api/groups` and `GET /api/groups/:id` use the optional `X-Zylos-Locale` header for quote counts in message previews. `en` selects English and all other values, including an omitted header, select Chinese.

| Primary state | Meaning |
|---|---|
| `working` | Running group whose conversation activity header reads `working.on` as true because the main Agent, a child Agent or a command is working |
| `idle` | Running group with no work reported by the conversation activity header's `working.on` reading |
| `starting` | Process launch is in progress |
| `stopping` | Present process has a stop/restart/reclaim fence |
| `offline` | Confirmed no process; represented by offline-list membership |
| `unknown` | Process/activity state cannot be established; belongs to the running side |

A running group needs a readable or tolerated stale activity-monitor sample to qualify as `working` or `idle`. The conversation activity header's event-based reading selects the primary state. The sample's activity-monitor reading remains available as `mainAgent` for instruction callers. A child-only workload can be `working` with `mainAgent:"idle"`.

| Flag key | Value fields and types | Meaning |
|---|---|---|
| `queued` | `count:number`, `oldestAt:string\|null`, `waitSeconds:number\|null` | Messages are waiting |
| `blocked` | `reason:"auth_failed"\|"rate_limited"`, `runtime:string`, `credential:string`, `credentialName:string\|null`, `recoveryAt:string\|null` | Work or queued input is blocked by the health of the engine credential this session runs, starts or would start with (`builtin` is the engine's own login; `credentialName` is null for it or when the name cannot be read); positive Core Unix seconds become ISO recovery time, while zero, negative or unreadable values produce null |
| `waitingSlot` | `position:number` | Offline, queued, and waiting for capacity |
| `startFailed` | `count:number`, `lastAt:string\|null`, `reason:string\|null` | Launch failed within the past 30 minutes |
| `unreadable` | `reasons:string[]` | One or more source observations could not be read |
| `noResponse` | `since:string` | The existing supervisor reminder for the current run has not been followed by a main-agent response; ISO reminder time |

Flags are independent: a working row can carry both `queued` and `blocked`. Missing keys mean that condition was not established. A main-agent response clears `noResponse`; a new run never inherits an earlier run’s reminder. Child-agent activity alone does not clear it. Historical group names and flags remain available through the offline list.

Reads that need a fresh group snapshot return HTTP 503 `unavailable` if its event read fails. Snapshot event reads have a 10-second deadline. Usage, Fleet cost, and schedule list and detail previews have a separate 30-second deadline.

### GET /api/groups/counts

**Access:** Read. **Parameters:** none.

Returns `readAt:string`, `listKnown:boolean`, `running:{total:number,states:Record<PrimaryState,number>,flags:Record<Flag,number>}`, `offline:{total:number,waitingSlot:number,startFailed:number}`, and `pool:{used:number|null,capacity:number|null}|null`. Running state counts include working, idle, starting, stopping and unknown. `running.flags.noResponse` counts the independent no-response flag, including a row also flagged with an error. All count/pool observations are numeric or null; there are no rows, mode or capacity-provenance records. Session mode comes only from `/api/instance`. Pool capacity provenance is not exposed by instance or counts.

**Errors:** 502 `GROUP_CATALOG_UNREADABLE`; 503 `unavailable` if the snapshot event read fails; common read errors. Other source availability is represented by nullable observations. In counts, `listKnown` additionally requires a readable C4 catalog.

Example: `GET /api/groups/counts`.

### GET /api/groups

**Access:** Read. Supports these optional query parameters. Filters combine with AND before paging.

| Parameter | Values and behavior |
|---|---|
| `side` | `running` or `offline` |
| `flag` | `queued`, `blocked`, `waitingSlot`, `startFailed`, `unreadable`, or `noResponse`; matches a key present in the row's flags |
| `runtime` | `claude`, `codex`, or `agy`; matches the current runtime on the running side. Starting rows have no current runtime |
| `runtimeOverridden` | `true` or `false`; matches an explicit runtime selection, even if it equals the default. Override-only groups with no C4 messages can appear on the offline side |
| `modelOverridden` | `true` or `false`; matches a launch model override, a desired model override for the current runtime, or a stored model override for that runtime |
| `q` | Case-insensitive substring of the group ID/address or display name. Trimmed to a term of at most 64 characters; a blank term applies no filter |
| `include` | `total` adds the total match count |
| `limit` | Integer from 1 through 100, default 50 |
| `cursor` | Opaque continuation returned by the previous page |

Returns `{items:Array<RunningRow|OfflineRow>,nextCursor:string|null,total?:number,readAt:string,listKnown:boolean}`. Origin sorts first when it matches. Other groups sort descending by `lastActivityAt` (null sorts as zero), then ascending by ID. Received messages count when their direction is inbound and their channel is neither empty, `void`, nor `control`. Outgoing replies do not update the sort time. Pass the cursor unchanged with the same filters and `q`; after `invalid_cursor`, reload the first page. `listKnown` is false if the live list is incomplete or an override filter depends on unreadable evidence.

**Errors:** 400 `invalid_parameter` with `error.param` for an unknown, repeated, or invalid query parameter; 400 `invalid_cursor`; 503 `unavailable` for an unreadable catalog, sort observations or snapshot events; common read errors.

Example: `GET /api/groups?side=running&runtime=codex&modelOverridden=false&limit=8&include=total`.

### GET /api/groups/activity

**Access:** Read. **Parameters:** `range=60m|6h` (default `6h`); `ids` (required), a comma-separated list of 1–100 group IDs (`origin` for Origin). Only the requested groups are read and returned; unknown IDs are skipped and absent from `groups`. Clients with more than 100 loaded groups send several requests.

Returns `{range:string,cellSeconds:number,start:string,groups:Record<string,{cells:string[],inbound:string[]}>,inboundError?:"inbound_unreadable"}`. Cells are activity classifications (`none`, `idle`, `busy`, `waiting`, `error`); inbound entries are message ISO timestamps. This heatmap retains historical activity classifications, which are separate from the current primary-state vocabulary. If inbound timestamps cannot be read, the response includes `inboundError:"inbound_unreadable"` while retaining the event classifications.

In single-session mode, `groups.origin` combines current `origin` and historical null-group events, including turn transitions before the window needed to seed its first cell. Its inbound markers include all external channel groups feeding the sole session; internal and outbound messages are excluded. Multi-session heatmaps retain each group's own event and inbound scope.

After switching from multi-session to single-session mode, inbound markers within the selected window (up to six hours) also include messages handled by other groups before the switch, because single-session mode reads all external inbound messages.

**Errors:** 400 `invalid_range`; 400 `INVALID_IDS` when `ids` is missing, contains an empty entry or has more than 100 entries; 503 `unavailable` if the snapshot event read fails; other source read failures and common read errors.

Example: `GET /api/groups/activity?range=6h&ids=origin,telegram%3Aexample`.

### GET /api/groups/:id

**Access:** Read. **Parameters:** encoded group ID; optional `include=raw,config`. Omit the parameter to request neither part. Either name can be selected independently, once. The Origin Operations Interface retains its default of both parts and accepts an empty `include=` to omit them.

Returns the complete group observation, including the applicable list fields plus `sessionGroup:string|null`, `name:object|null`, `side:"running"|"offline"`, `presence:string`, `live:object|null`, `fence:object|null`, `working:object|null`, `queue:object|null`, `wait:object|null`, `target:object|null`, `launchConfig:object|null`, `launchDefault:{model:string|null,effort:string|null}|null`, `createdAt:string|null`, `c4:object|null`, `tools:array`, and other source observations. `readAt:string` is the snapshot’s ISO observation timestamp. `runtimeInfo` is the group-specific object `{runtime:string|null,model:string|null,effort:string|null,runningVersion:string|null,installedVersion:string|null,update:string|null,pendingRestart:boolean,modelMismatch:boolean}`. It can also include `modelMatches:boolean|null` when model configuration status is available. `launchDefault` is the model and effort passed at default-mode launch, when a record matches the observed run and runtime. Its runtime/model/effort and running version are observed group values; unavailable strings remain null. `installedVersion` is the installed version for that runtime; `update` is an available newer version string or null, using the same version comparison as `versions[runtime]`. `pendingRestart` is true on the running side if evidence identifies a newer installed CLI, a different desired runtime, a different expected engine credential, or a change to the model configuration. When a running session follows its runtime's default and has a matching launch record, a change from the launch default to the current saved default sets `pendingRestart` and reports `modelMatches:false` even when the observation agrees with the new default or is missing. For an unchanged launch configuration, `modelMismatch:true` means the adapter confirms that the observed model or effort differs from the applied override or saved default. This discrepancy does not count towards `pendingRestart`. Independent restart reasons still apply. An indeterminate observation for an unchanged default with a matching record reports `modelMatches:null`. This group-specific object does not appear in `/api/instance`.

Detail also includes `currentAction:{tool:string|null,message:string|null,receivedAt:string|null}` using the same bounded, sanitized projection as a running list row. Optional `include` extras do not change this field.

For a running Claude group with a usable observation, `rotationWarning` is `{thresholdTokens:number,compactionTriggerTokens:number}` when the configured threshold exceeds the estimated auto-compaction trigger. It is null if the observation does not support a warning and omitted when no Claude usage observation was available.

`effective` contains `{runtime:string|null,model:string|null,effort:string|null,runtimeOverridden:boolean|null,modelOverridden:boolean|null}`. Effective runtime, model and effort describe the actual ready run. They are null while a run is starting and describe the desired configuration when offline. The runtime override flag reports whether the group explicitly selects a runtime, even when that selection equals the instance default. The model override flag uses launch, desired and stored override evidence for the runtime; an active session without a readable launch configuration reports null. The Origin Operations Interface retains the launch override mode for an active run. Top-level override fields and `effective` use the same observations. Unknown evidence yields null. `run` is `{runId:string|null,sessionId:string|null,createdAt:string|null}|null`.

When requested, `raw:string|null` contains sanitized first-message content and `config:object|null` contains Core runtime/model read envelopes. An optional read failure returns its field as null and `rawError` or `configError` as `{code:string,message:string}`; it does not fail the whole detail request. Unrequested extras and their error fields are omitted. The address remains stable across lifecycle changes.

`config.credential` is `{configured,resolved,running,options}|null` for the group's effective engine: `configured` is the credential the group names, or null when it follows the engine's default (`builtin` is a choice of its own, distinct from following the default); `resolved` is `{id,source}` with `source` `group`, `default` or `builtin`, the credential its next start uses, or null when that is unknown (a named credential that was deleted keeps its id here and in `configured`); `running` is the credential id of the current run, null when no run of this engine is active, or `"unknown"`; `options` lists that engine's credentials as `{id,name,kind}`. When it cannot be read, `config.credential` is null and `config.credentialError` is `{code,message}` with one of the session-config credential codes below.

`config.modelOverrides` is a read-only `Array<{runtime:string,model:string,effort:string}>|null` from the same group snapshot. It contains only the requested group's saved model and effort pairs, including pairs for runtimes other than the selected one. A runtime missing from a successful array follows the instance default. An empty array means no pairs are saved, and `null` means the snapshot could not read the overrides. For example, the field may be `[{"runtime":"codex","model":"gpt-5","effort":"high"}]` when the selected runtime is Claude.

`desired` (null in single mode or when overrides cannot be read) also carries the engine credential the group is expected to start with: `credential:string|null` (`builtin` is the engine's own login), `credentialSource:"group"|"default"|"builtin"|null` and `credentialName:string|null`. They are null when the credential settings cannot be read or the selected credential no longer exists (a start with it is refused). The same credential, or for a running or starting session the one in its launch configuration, decides the health behind `wait` and `flags.blocked`: `wait` of kind `auth_wait` or `rate_wait` carries `runtime`, `credential` and `credentialName`, and a session whose credential cannot be established waits with kind `unknown`.

Custom overrides include `custom:{id:string,label:string,selections:string[],labels:(string|null)[]}` in the desired pair and the corresponding `config.modelOverrides` entry. The arrays use the runtime editor's role order. A null label indicates a role using its default. A successful configuration write returns the same description in `data.desired.custom`. Group detail includes the full `customModel` description for the selected custom configuration. The `modelObserved` boolean indicates whether the running model came from a native observation.


Group IDs other than Origin are namespaced. The retired paths `/api/groups/running`, `/api/groups/offline`, `/api/groups/search`, and `/api/groups/runtime-overrides` return 404 `not_found`.

**Errors:** 400 `SESSION_GROUP_INVALID` or `invalid_parameter` with `error.param` for invalid query parameters; 404 `not_found`; 502 `GROUP_CATALOG_UNREADABLE` when an unknown group cannot be checked against the catalog or a historical key cannot be verified; 503 `unavailable` if required snapshot events cannot be read; common read errors. Detail for a current valid key remains readable when unrelated catalog collection fails. Individual Core configuration errors can also appear inside their configuration envelopes.

Group observation reads (detail, usage, runs, messages, events, backlog and restart status) also accept historical imported group IDs outside the current write grammar, such as `telegram:运维群-测试`, only when a healthy instance C4 catalog contains that exact group with C4 evidence. They reuse the same request snapshot catalog as detail; status-only rows, queue-only rows, usage/event history and filesystem presence do not prove membership. IDs are decoded exactly once and must retain a valid namespace, a nonempty local name of at most 95 characters and total length at most 128. Control characters, DEL, slash, backslash and dot-only traversal names (`.` or `..`) are rejected before catalog lookup. A literal percent in an existing name is allowed after decoding; no second decode occurs. Malformed URL encoding returns 400 `SESSION_GROUP_INVALID`.

Unknown historical IDs return 400 `SESSION_GROUP_INVALID`; an unreadable catalog returns 502 `GROUP_CATALOG_UNREADABLE`. Current valid IDs retain each route's existing empty-data/not-found behavior without requiring the catalog solely for validation. This read exception does not change config, name, action or deletion validation. Deletion preview is part of Core's deletion operation and retains the same strict target grammar as deletion. Optional raw/config readers retain their own field-level failures.

Example historical observation: `GET /api/groups/telegram%3A%E8%BF%90%E7%BB%B4%E7%BE%A4-%E6%B5%8B%E8%AF%95/runs?limit=3`.

A sandboxed component reads only Origin's metrics view, and only in single-session mode; see [Sandbox internal channel](#sandbox-internal-channel).

Conversation status is an optional consumer of this detail. A newly created chat group absent from the snapshot returns `not_found`. The Origin Operations Interface retains `GROUP_NOT_FOUND`. Chat remains usable without a status reading and retries on the existing status cadence.

Example: `GET /api/groups/telegram%3Aexample`.

### GET /api/groups/:id/usage

**Access:** Read. **Parameters:** encoded group ID.

Returns the [usage summary](#usage-summary-fields) with `scope:"group"` and `group:string`. Historical records without group attribution count toward `origin`, except Other: samples of runtimes zylos starts itself (no group, no run, marked as a child) count toward no group, including `origin` (see [usage summary](#usage-summary-fields)). An otherwise valid ID with no usage returns zero counts/cost and null cache rate.

**Errors:** 400 `SESSION_GROUP_INVALID`; 502 `GROUP_CATALOG_UNREADABLE` when historical membership cannot be verified; 503 `unavailable` when the usage query cannot complete; common read errors.

Example: `GET /api/groups/origin/usage`.

### GET /api/groups/:id/runs

**Access:** Read. **Parameters:** encoded ID; optional `limit:integer` (1–100, default 50), `cursor:string`, and `level=plain|technical` (default `plain`).

Returns `{items, nextCursor, totalRuns, totalEvents, unattributed}`. Rows are `{runId, startAt, endAt, n, endReason}`, ordered by start time descending, then run ID ascending. `nextCursor` is signed, opaque and null at the end. `level` changes the event counts, not run membership or bounds. Counts exclude the crashes caused by an automatic restart. `endReason` distinguishes the current run (`running`), reclaim/restart/rotation/crash reasons and `unknown`. Single-session Origin reads null-group runs; multi-session Origin reads its own group.

**Errors:** 400 `invalid_parameter` with `error.param`, `invalid_cursor`, or `SESSION_GROUP_INVALID`; 502 `GROUP_CATALOG_UNREADABLE` when historical membership cannot be verified; 503 `unavailable` when runs cannot be read; common read errors.

Example: `GET /api/groups/origin/runs?limit=3`.

### GET /api/groups/:id/messages

**Access:** Read. **Parameters:** encoded ID; optional `limit:integer` (1–100, default 50), `cursor:string`, and `direction=before|after` (default `before`; `after` requires a cursor).

Returns `{items, nextCursor, afterCursor}`. An unanchored request selects the newest page; items are always ordered by ascending C4 message ID. Each item contains only `{id, direction, channel, timestamp}` and internal-channel messages are excluded. Single-session Origin reads null-group messages; other groups, including multi-session Origin, read their own group. `nextCursor` reads older rows and is null after the last older page or on an `after` request. `afterCursor` reads newer rows and is returned even for an empty page.

**Errors:** 400 `invalid_parameter` with `error.param`, `invalid_cursor`, or `SESSION_GROUP_INVALID`; 502 `GROUP_CATALOG_UNREADABLE` when historical membership cannot be verified; 503 `unavailable` when C4 cannot be read; common read errors.

Example: `GET /api/groups/origin/messages?limit=20`.

### GET /api/groups/:id/events

Single-session Origin reads current hook records stored as `session_group:"origin"` together with historical null-group records. Other groups and multi-session Origin retain their own group scope.

**Access:** Read. **Parameters:** encoded ID; optional `runId`, `filter=all|tools|lifecycle|subagents` (default `all`), `level=plain|technical` (default `plain`), `limit:integer` (1–100, default 50), `cursor:string`, and `direction=before|after` (default `before`; `after` requires a cursor). `tools` selects tool events only; automatic restart records remain in `lifecycle`. `subagents` selects start and stop events. `all` includes unlabelled types only at `technical` level.

Returns `{items, nextCursor, afterCursor}` with the same direction semantics as group messages. Items are always ordered by `event_seq` ascending, then `id` ascending. The store allocates `event_seq` across all groups, but the schema does not enforce its uniqueness; `id` is the unique tie-breaker. Event rows are sanitized and include `id`, `event_seq`, `timestamp`, `runtime`, `session_id`, `session_group`, `run_id`, `event_type`, `category`, `summary`, `duration_ms`, `metadata`, `source` and `confidence`, with nullable source fields. A `post_tool_failure` associated with an automatic restart in the same run in the preceding 10 seconds includes `interrupted:true`; other rows omit the field. Associated crash reports are excluded before pagination, whether or not the restart is on the same page. Cursors are signed and scoped to the group and filters; a Dashboard restart invalidates them.

**Errors:** 400 `invalid_parameter` with `error.param`, `invalid_cursor`, or `SESSION_GROUP_INVALID`; 502 `GROUP_CATALOG_UNREADABLE` when historical membership cannot be verified; 503 `unavailable` when events cannot be read; common read errors.

Plain `all` and `tools` select both hook and transcript tool events; each event's runtime adapter determines which source supplies activity. Plain `all` includes the `input_dequeue` and `dashboard_interrupt` turn boundaries; they are not displayed as activity rows. Plain event rows include `activity`: `null`, `{kind:"commentary",text:string}` for text identified directly by an adapter, or `{kind:"tool",label:{key,arg?,count?,more?},status,start:boolean,duration:number|null}`. `start` distinguishes a call from a result and `duration` is in milliseconds. A plain row may also carry `commentaryRole`: `"candidate"` marks text with `activity: null`, `"tool"` marks an eligible step start (not a subtask launch), and `"boundary"` marks a turn boundary. The browser displays candidate text only when a later eligible step in the loaded events is in the same turn. Final replies are shown as C4 message rows. The technical view omits both `activity` and `commentaryRole`. Codex may attach `metadata.command_activity` (`first`: null or `{key,arg?}`, `count`: integer, `allReads`: boolean) to a final tool result, with no command text or output.

Example: `GET /api/groups/origin/events?filter=tools&limit=20`.

### GET /api/groups/:id/backlog

**Access:** Read. **Parameters:** encoded ID.

Returns `count:number|null`, `firstAt:string|null` and optional `reason:"backlog_failed"`. Counts cover messages awaiting a Dream checkpoint. This reader may cache for 30 seconds. Historical names use a read-only database snapshot with the group's covered and delivered ranges.

**Errors:** 400 `SESSION_GROUP_INVALID`; 502 `GROUP_CATALOG_UNREADABLE` when historical membership cannot be verified; unavailable backlog evidence is returned as null fields and `reason`; common read errors.

Example: `GET /api/groups/origin/backlog`.

### PUT /api/groups/:id/config

**Access:** Admin. **Parameters:** encoded ID; one JSON change:

- `{kind:"runtime",value:"claude"|"codex"|"agy"|"inherit"}` sets the group's runtime override, or with `value:"inherit"` returns the group to following the global default by atomically clearing both its runtime override and all stored model/effort overrides in one transaction.
- `{kind:"model",runtime:"claude"|"codex"|"agy",model:string,effort:string}` sets a complete pair. When the group has no runtime override yet (following global default), this write atomically pins the group's runtime override to `runtime` in the same transaction. For Antigravity, use `effort:"not_applicable"` only for a catalog model that has no independent effort.
- `{kind:"model",runtime:"claude"|"codex"|"agy",reset:true}` restores the runtime's default model/effort.

- `{kind:"credential",runtime:"claude"|"codex"|"agy",credentialId:string|null}` sets the credential the group uses on that engine, or with `null` returns it to following the engine's default. Success returns `data:{sessionGroup,desired:{credential},restart?}`. Its errors carry only `CONFIRMATION_REQUIRED`, `CREDENTIAL_NOT_FOUND`, `CREDENTIAL_RUNTIME_MISMATCH`, `CREDENTIAL_OVERRIDDEN`, `CREDENTIAL_UNAVAILABLE`, `SESSION_STARTING`, `SESSION_GROUP_NOT_FOUND`, `INVALID_ARGUMENT`, `INVALID_ARGS`, `SESSION_GROUP_INVALID`, `UPGRADE_IN_PROGRESS`, `CONFIG_UNREADABLE`, `RESULT_UNKNOWN` or `CREDENTIAL_ERROR`, with fixed wording. `SESSION_STARTING` (nothing was changed) adds `reason` (`starting` or `scope_changed`, else null), `sessionGroup` and, when the group's state could not be checked, `stateUnverified:true`. `UPGRADE_IN_PROGRESS` adds `persisted:["credential"]` when the credential was saved before an upgrade kept the group from restarting.
- A runtime with a custom session editor accepts `model:{id:string,selections:string[]}` with the editor's `effort` value. Send one exact variant ID per role in the order returned by `session_model.roles`. An empty string uses that role's runtime default. Core checks current account availability before saving the pair.

For example, send `{"kind":"model","runtime":"agy","model":{"id":"orchestrator-custom","selections":["gemini-4-carbon-medium",""]},"effort":"not_applicable"}` to set the Planner and leave the Executor on its default.

Include optional `confirmed:boolean` on any change. Only `true` passes `--yes` to Core. An effective engine or active model/effort change that could interrupt a running group requires confirmation before it is stored — including a first model write that pins a different runtime or changes the active pair, and `runtime:"inherit"` when either the effective runtime or the active model/effort override changes. Saving a stopped group does not start it.

Returns `{ok:true,data?:object,...metadata}` on success. If Core tried to restart the affected run after saving, `data.restart` has `status:"accepted"|"not_restarted"|"unknown"` and an optional `reason:string`. A refused or uncertain restart leaves the change saved. The restart is bound to the run Core observes before the write. Dashboard checks for a changed run it knows about while the confirmation is open. Core can observe a newer run between confirmation and the write. The caller uses this restart result directly. When leaving follow-global with a model/effort edit, Dashboard sends a single `{kind:"model",...}` write (which atomically pins the runtime). When switching from an existing runtime override to a different runtime together with a model/effort edit, Dashboard sends two writes and puts the effective change last: for an engine switch, it first stores the target engine's model; if the effective engine stays the same, it stores the engine preference before writing the active model. Those two writes commit separately; if Core reports a restart on the first write because the effective engine changed concurrently, Dashboard leaves the remaining edit unsaved. After a write succeeds, Dashboard refreshes canonical group config detail when available.

**Errors:** 400 `SESSION_GROUP_INVALID`, `SESSION_GROUP_TOO_LONG`, `INVALID_ARGUMENT`, `MODEL_PAIR_REQUIRED`, `MODEL_CONFIG_INVALID` and other Core validation rejections; 404 `SESSION_GROUP_NOT_FOUND`; 409 `CONFIRMATION_REQUIRED` if confirmation is missing and the change may interrupt a running group or its running state cannot be verified; 500 `CONFIG_STORE_FAILED`; 502 `RESULT_UNKNOWN`; common write errors. `RESULT_UNKNOWN` means the result could not be established. Read the group detail before deciding whether any retry is needed.

Example: `PUT /api/groups/telegram%3Aexample/config` with `{"kind":"runtime","value":"inherit","confirmed":true}`.

### PUT /api/groups/:id/name

**Access:** Admin. **Parameters:** encoded ID; JSON `{name:string}` (1–40 characters after trimming, without control characters or line/paragraph separators).

Returns `{ok:true,data:{sessionGroup:string,displayName:string|null,source:string|null}}` with saved name/source metadata. A manual name is recorded with source `human`. Origin is not a renameable conversation.

**Errors:** 400 `KEY_INVALID`, `NAME_INVALID`, `NAME_SET_BY_HUMAN`; 500 `internal_error`; common write errors.

Example: `PUT /api/groups/telegram%3Aexample/name` with `{"name":"Project team"}`.

### DELETE /api/groups/:id/name

**Access:** Admin. **Parameters:** encoded ID; no body.

Returns `{ok:true,data:{sessionGroup:string,displayName:string|null,source:string|null}}` after clearing the saved display name, restoring the fallback name.

**Errors:** 400 `KEY_INVALID`, `NAME_INVALID`, `NAME_SET_BY_HUMAN`; 500 `internal_error`; common write errors.

Example: `DELETE /api/groups/telegram%3Aexample/name`.

### POST /api/groups/naming-prompt

Starts a background naming batch and returns HTTP 202 with `{ok:true,batchId:string}`. Requests received during an active batch return its ID. The executing instance handles up to 20 unnamed groups with activity in the last 3 days, newest activity first.

Groups that need a generated title share one model call. Valid titles are written before the unresolved groups share a single retry. An existing name takes precedence at write time. While a batch is running, its results can contain entries that have already finished.

### GET /api/groups/naming-prompt

Pass the returned batch ID as `batchId`. Returns `{batchId,status,results}`. Batch status is `running`, `completed`, or `failed`. Every result contains `sessionGroup` and `status` (`named`, `already_named`, `no_content`, or `failed`). Named results include `displayName`. The executing instance keeps the most recent 16 batches in memory. Restart clears them. A missing or repeated ID returns 400 `invalid_batch_id`. An unknown ID returns 404 `batch_not_found`.

Both methods allow the local admin or an API key with `groups.settings`. Fleet requests require admin access to the proxy and an authorized key on the target. Cookie-authenticated POST requires the same origin. For example, POST to the route, then GET `/api/groups/naming-prompt?batchId=<returned-id>`.

### POST /api/groups/:id/actions/interrupt

**Access:** Admin. **Parameters:** encoded ID and JSON object. Optional `runId` and `sessionId` accept nonblank strings. The Admin route also accepts `sessionId:null`. Core binds Escape to the currently observed session, regardless of busy state or supplied identifiers. Delivery requires the bound session to remain present. When the same run has a pending Escape a new request returns the existing `controlId`. A delivered Escape is also reused for five seconds, until Core has successfully pasted new input into that session. A stop notice leaves the Escape deduplication window in effect.

Returns `ok:boolean`, `controlId:number|null`, `submission:string`, optional `rejectionCode:string|null`, `currentRunId:string|null`, and `steps:object[]`. Core may add `data` or `error`. An absent session returns a rejection with `TARGET_NOT_RUNNING`. Escape is submitted asynchronously.

**Errors:** 400 `SESSION_GROUP_INVALID`, `INVALID_ARGUMENT`, `INVALID_NOTICE`. 409 `not_multi`. Core can also reject unavailable target observations.

Example: `POST /api/groups/telegram%3Aexample/actions/interrupt` with `{}`.

Set `cancelQueued:true` and supply a UUID `requestId` to also cancel queued requests. Without `cancelQueued:true`, the inbound queue stays intact. Multi-session mode scopes cancellation to the path's group. In single-session mode, Origin cancels across its entire inbound queue and the resulting cutoff persists through mode switches.

`notice` is optional and requires `cancelQueued:true`. Supply one rendered line of 1–500 Unicode characters after trimming. Invalid notices return HTTP 400 `INVALID_NOTICE` on both the main and sandbox paths. This includes a notice without `cancelQueued:true`, a non-string value, an invalid length, line breaks, angle brackets or control characters. A missing or invalid UUID returns HTTP 400 `INVALID_ARGUMENT`.

For both ordinary interrupt and stop with queue cancellation, Core records one inbound stop notice for the target session group in the Escape transaction when the target's READY run and runtime session identity are confirmed. This applies to both busy and idle sessions. Core attempts delivery about one second after Escape, ahead of queued input, using the standard input readiness checks. The notice follows the ordinary inbound queue and appears in conversation history after delivery. When stop-all cancels an earlier notice and reuses its Escape, Core writes a replacement after the new cutoff. A caller notice beginning with `[` is delivered as supplied. Otherwise Core prepends `[System note] ` after validating the caller text. If no caller notice is supplied, Core uses the English default with the instance's local time and UTC offset.

A starting session without a confirmed READY identity receives only the Escape submission. A stop requested while the target is absent queues no Escape or notice. If a session ends after a notice has been queued, ordinary inbound delivery may start a replacement session.

```json
{
  "runId": "observed-run",
  "cancelQueued": true,
  "requestId": "22500b87-0009-4bbe-8323-ca225c899105"
}
```

An honored queue cancellation returns HTTP 200 with `ok:true`, `cancel:{cutoffId,count,cancelled,replayed}` and `interrupt:{status,reason,controlId}`, alongside applicable ordinary interrupt fields. `cancelled` lists `{id,channel,endpoint,type}` for inbound rows cancelled in the transaction. The `type` is `external` for inbound channel messages, `internal` for messages from other Agent threads, and `system` for the `system`, `void`, `control` and `scheduler` channels. Callers decide whether and how to notify people using this list. In-flight messages may be cancelled later during requeue, delivery failure or orphan recovery. Those cancellations occur after the response list is recorded. An empty queue may return a zero cutoff and an empty list. For OpenMax rows, parse the `|msg:` segment of the stored endpoint by name. Treat a missing segment as unknown.

| `interrupt.status` | `reason` | `controlId` |
| --- | --- | --- |
| `queued` | `null` | The queued Escape control ID |
| `skipped` | `no_target` | `null` |
| `rejected` | Core rejection code, including `TARGET_NOT_RUNNING` when a run ID was supplied but the session is absent. Includes `currentRunId` when known and `null` otherwise. | `null` |

Only `cancel` indicates that the cancellation took effect. Escape delivery is asynchronous. Core retains results for at least 24 hours. A retry with the same request ID and group returns `replayed:true` and reuses the cutoff and receipt. A different request ID starts a new cancellation.

Core takes the cutoff when it handles the request. Inbound messages that reach C4 after the user's click but before the stop request can be cancelled. Callers can compare returned IDs with their own click time. The same transaction expires pending failure-retry `Continue` controls in the cancellation scope. Input already pasted into the runtime, interrupting the current turn and stopping background work are best effort.

Use `GET /api/instance` to check that the target Core release supports queue cancellation. On `INVALID_NOTICE`, retry the same stop request without `notice` to use the default text. With older Core, fall back to ordinary interrupt only on HTTP 400 (`INVALID_ARGUMENT` on the sandbox route or `TARGET_REQUIRED` when the main route received no run ID). A 2xx response without `cancel` may already have sent Escape.

### POST /api/groups/:id/actions/chop-chop

**Access:** Admin. **Parameters:** JSON `{runId:string,sessionId?:string}` for the observed identity.

Returns a Core nudge result envelope with `ok:boolean`, optional `steps:object[]`, `unknown:boolean`, `submission:string`; failures use `error:{code,message}` and non-2xx HTTP status. Steps describe submitted controls; a partial/unknown result is not safe to repeat blindly.

**Errors:** same target/mode/access errors as interrupt; Core nudge rejection codes.

Example: `POST /api/groups/telegram%3Aexample/actions/chop-chop` with `{"runId":"observed-run"}`.

### POST /api/groups/:id/actions/restart

**Access:** Admin. **Parameters:** JSON `{runId:string,sessionId?:string}` for the observed identity. For a stopped Origin, an empty body requests a wake. A run-bound request for an absent target returns `already_stopped` without waking it.

Returns the supervisor result with `ok:boolean`, `requestId?:string`, `submission:"accepted"|"rejected"|"unknown"|"not_submitted"`, optional `completion:string`, `unknown?:boolean`; failures use `error:{code,message}` and non-2xx HTTP status. Each group can have one pending manual restart. Requests for different groups are admitted independently. Origin uses the same public address and Core's Origin action implementation. Query the restart resource to establish progress.

**Errors:** same target/mode/access errors as interrupt; `INSTANCE_ROOT_MISMATCH`; supervisor rejection/unavailable result codes.

Example: `POST /api/groups/telegram%3Aexample/actions/restart` with `{"runId":"observed-run"}`.

### POST /api/groups/:id/actions/start

**Access:** Admin or an API key with `groups.control` in the Authorization header. Multi mode is required.

Pass an encoded session group ID and an optional JSON object `{runtime?:string,model?:string,effort?:string,credential?:string,evictExempt?:boolean}`. The ID must belong to an installed channel. Origin is excluded. The group can start before its first message. Model and effort must be supplied together and pass validation for the selected runtime. Omit the runtime to use the group's effective runtime. `credential` is a credential id (or `builtin`) of the started engine, saved for the group with the other supplied fields. Omit all configuration fields to use the existing launch configuration.

On HTTP 200, `submission` is `accepted` and `result` is `accepted`, `already_running` or `no_capacity`. The supervisor commits supplied overrides together with the start request before returning `accepted`. The response does not wait for readiness. `evictExempt: true` applies a capacity-eviction exemption when the Router acquires the slot, or directly to the current run. The exemption ends when the slot is removed. `already_running` includes `runId` and reports whether the exemption was applied when requested. Each submitted request includes `requestId`.

Validation can return 400 `SESSION_GROUP_INVALID`, `INVALID_ARGUMENT`, `RUNTIME_UNSUPPORTED`, `MODEL_PAIR_REQUIRED` or `MODEL_CONFIG_INVALID`. A request that names a credential returns only known fields: on success `{ok,submission,requestId,result?,runId?,evictExempt?,ttlExempt?}` (`result` is `accepted`, `already_running` or `no_capacity`), and on failure `{ok:false,submission,unknown,requestId,reason?,error}`. Its `error.code` is a supervisor refusal reason (kept as `reason` too, so the status is the one a start without a credential gets), a supervisor entry refusal (`entry_not_open`, `invalid_request`), a lost-request result (`connect_failed`, `deadline_exceeded`, `timeout`, `no_reply`, `invalid_reply`), `CREDENTIAL_NOT_FOUND`, `CREDENTIAL_RUNTIME_MISMATCH`, `CREDENTIAL_OVERRIDDEN`, `CREDENTIAL_UNAVAILABLE`, `START_ADMISSION_CLOSED`, `INSTANCE_ROOT_MISMATCH`, `UPGRADE_IN_PROGRESS`, `UPGRADE_STATE_UNREADABLE`, `INVALID_ARGS`, `CONFIG_UNREADABLE`, `IDENTITY_UNAVAILABLE`, `RESULT_UNKNOWN`, or `GROUP_START_FAILED` for anything else, with fixed wording and optional `persisted`, `phase` and `waiting`. A conflicting running or queued start returns 409 `start_config_conflict`. Single mode returns 409 `not_multi`. Admission also uses the common group action errors for fences, transitions and supervisor availability. An uncertain submission includes `submission:"unknown"`.

Example request to `POST /api/groups/dashboard%3Aad70f0ad-7ff4-4171-b4cb-b5b4bddf9e2d/actions/start` with body `{"runtime":"codex"}`.

### POST /api/groups/:id/actions/stop

**Access** requires admin or an API key with `groups.control` in the
Authorization header. Pass an encoded non-Origin group ID in multi-session
mode. The optional JSON body accepts the single field `interrupt` (boolean,
default false). For example, send `{"interrupt":true}` to
`POST /api/groups/dashboard%3Aexample/actions/stop`.

The endpoint submits the stop request and returns without waiting for the
process to exit. A submitted request includes `requestId`. Successful
responses use HTTP 200. Failed responses include `error.code` and
`error.message`.

| Response | Meaning |
| --- | --- |
| `submission:"accepted"`, `result:"accepted"` or `"already_accepted"` | A stop is pending for the returned `runId`. |
| `submission:"accepted"`, `result:"not_running"` | The group had no current run. |
| `submission:"rejected"` | The supervisor refused the request. See `error.code` for the reason. |
| `submission:"unknown"`, `unknown:true` | The request may still take effect. |
| `submission:"not_submitted"` | Submission failed. Read the `error` field. |

HTTP 400 returns `SESSION_GROUP_INVALID` for an invalid ID or Origin and
`INVALID_ARGUMENT` for invalid options. HTTP 409 returns `not_multi` in
single-session mode. Missing group control permission returns HTTP 403.

### GET /api/groups/:id/restarts/:requestId

**Access:** Read. **Parameters:** encoded group ID and UUID-shaped restart request ID.

Returns `requestId:string`, `completion:string` (supervisor lookup result, or `unknown`), and `group:{id:string,runId:string|null,sessionId:string|null,ready:boolean,state:object}`. This works for any group, including Origin; group identity and current state are observations, not proof that a particular restart caused them.

**Errors:** 400 `SESSION_GROUP_INVALID`, `INVALID_REQUEST_ID`; 404 `not_found` for groups and `GROUP_NOT_FOUND` for Origin; 502 `GROUP_CATALOG_UNREADABLE` when historical membership cannot be verified; common read errors.

Example: `GET /api/groups/origin/restarts/00000000-0000-4000-8000-000000000001`.

### GET /api/groups/:id/deletion-preview

**Access:** Admin: the local owner, or an admin API key while remote conversation access (`chat_allow_remote`) is on. Read and custom keys are refused with 403; an admin key gets 403 `remote_chat_disabled` while the switch is off. Fleet relays previews and deletes only for administrators of this machine (403 `admin_required` otherwise); the other machine then applies this rule to the key saved at registration (Howard Dashboard 2026-11-27). **Parameters:** encoded ID; no body.

Returns Core's deletion preview: `ok:boolean`, `sessionGroup:string`, `draft:boolean`, `cutoffId:number` (message boundary), `operationId:string`, `pending:boolean`, `messages:number`, `attachments:number`, `files:number`, and target/boundary metadata. HTTP 200 has `pending:false`; when a deletion is already in flight, HTTP 202 has `pending:true` and the existing operation's ID and cutoff. Preserve the operation ID and cutoff for the confirmed delete.

**Errors:** 403 `admin_required`, `remote_chat_disabled`, `origin_deletion_forbidden`; 400 `invalid_deletion_target`; 502 `deletion_result_unknown` / `deletion_unavailable`; Core target/preview errors.

Example: `GET /api/groups/telegram%3Aexample/deletion-preview`.

### DELETE /api/groups/:id

**Access:** As the preview; a browser-cookie request must also be same origin. **Parameters:** encoded ID; JSON `{confirmed:true,operationId:string,cutoffId:integer,interrupt?:boolean}` from a fresh preview. When `interrupt` is true, stop the running session without waiting for its turn to finish and cancel pending inbound messages through the confirmed cutoff. Include `interrupt:true` on every retry of an interrupted deletion. Operation IDs are nonempty and at most 128 characters; cutoff is a nonnegative safe integer. Origin cannot be deleted.

HTTP 202 means deletion remains pending: draining returns `{ok:true,pending:true,operationId:string,reason:"draining"}`; waiting for usage finalization uses `reason:"usage_pending"`. These pending results contain neither `counts` nor `countsEstimated`. Retrying the same confirmed operation after it finishes returns HTTP 200 with `ok:true`, `pending:false`, `operationId:string`, `counts:object`, `countsEstimated:boolean`, `retainedMessages:number` and `groupDataRetained:boolean`. Counts and retained-target metadata appear only in the completed result.

**Errors:** 400 `deletion_confirmation_required`, `invalid_deletion_target`; 403 `admin_required`, `remote_chat_disabled`, `same_origin_required`, `origin_deletion_forbidden`; 409 for transition/ownership/fence conflicts and `DELETION_PREVIEW_STALE`; 502 `deletion_result_unknown` / `deletion_unavailable`; Core deletion errors.

Example: `DELETE /api/groups/telegram%3Aexample` with `{"confirmed":true,"operationId":"from-preview","cutoffId":100}`.

## Usage

### Usage Summary Fields

Instance and group summaries share the following schema. Tokens include input and output; input includes cached input. Cache rate is weighted by input volume, not an average of request percentages. Historical records without a group belong to Origin, except Other: samples of runtimes zylos starts itself (no group, no run, marked as a child) belong to no group: they count in instance-wide totals (the instance summary and `/api/usage/series`, whose `totals.otherCost` names them), never in a group summary. Costs sum stored priced requests; consult pricing results for models whose cost could not be priced. After a switch from multi-session to single-session mode, historical usage belonging to other groups remains in the instance summary and is not reassigned to Origin; Origin usage can therefore be smaller than the instance summary.

| Field | Type | Meaning |
|---|---|---|
| `tz`, `tzFallback` | string, boolean | Resolved instance zone; invalid/missing zones use UTC and flag fallback |
| `scope` | `all_groups` / `group` | Aggregation scope |
| `group` | string, optional | Present only for per-group reads |
| `today`, `sevenDay` | UsagePeriod | Current local day / seven local calendar days including today |

A `UsagePeriod` contains `since:string`, `until:string`, `tokens:number`, `inputTokens:number`, `outputTokens:number`, `cacheReadTokens:number`, `cacheHitRate:number|null` (0–1; null with no input), `cost:number` (USD), and `byRuntime:Record<string,UsageTotals>`. `UsageTotals` has the same numeric/rate/cost fields, without bounds or another runtime breakdown. Each runtime with usage support appears with zero counts if it has no records. The sum of each group's `cost` plus Other's cost equals the instance `cost` for the same time window (Other's cost is `totals.otherCost` of `/api/usage/series`); Other's token counts are not returned separately; cache rates must be recomputed from summed cache/input tokens.

### GET /api/usage/summary

**Access:** Read. **Parameters:** none.

Returns the [usage summary](#usage-summary-fields) with `scope:"all_groups"`. Window boundaries use the instance time zone. The response may be reused for up to five minutes. The first request after local midnight, a time-zone change, or a detected clock rollback recomputes it.

**Errors:** common read errors, including 503 `unavailable` when the usage query cannot complete.

Example: `GET /api/usage/summary`.

### GET /api/usage/series

**Access:** Read. **Parameters:** `range=24h|7d|30d` (default `7d`). Existing `month` and `custom` selections are also supported; custom requires ISO `since` and `until`, increasing and at most 366 days apart.

Returns `range:string`, `since:string`, `until:string`, `tz:string`, `tzFallback:boolean`, `bucket:"hour"|"day"`, `buckets:string[]`, `scope:"all_groups"`, and:

| Field | Type | Meaning |
|---|---|---|
| `totals` | object | `tokens`, `inputTokens`, `cacheReadTokens`, `cacheHitRate`, `cost`, `costByRuntime`, `otherCost`, `otherBreakdown`, `messages:{in,out}`, `rotations`, `tools`; unavailable items nullable. `otherCost` is the part of `cost` spent by runtimes zylos starts itself (Other), counted in no group. `otherBreakdown` splits it by caller for the whole period: `{key, category, name?, cost}[]` in descending cost, without zero-cost items; `category` is `component` (`name` is the component), `dreaming` (all `dream:*` stages), `naming`, `infer` (inference without a component name), `caller` (any other caller, `name` is the recorded caller without surrounding whitespace) or `unlabeled` (no caller, or a blank or non-string one). `key` is unique per item. `otherCost` is the sum of the items' costs in their returned order. Older instances answer in one of two shapes: without `otherBreakdown` but with `otherCost`, or without either |
| `costByRuntime`, `tokensByRuntime` | `{runtime:string,at:string,value:number}[]` | Bucketed runtime cost/token series |
| `cache` | `{at:string,inputTokens:number,cacheReadTokens:number,value:number\|null}[]` | Bucket-aligned weighted cache rates |
| `messages` | `{at:string,in:number\|null,out:number\|null}[]` | Inbound/outbound message buckets |
| `messagesReason`, `messagesSampledAt` | string / null | Message query unavailability and observation time |
| `rotations` | `{at:string,value:number}[]` / null | Session-rotation event buckets |
| `tools` | `{name:string,count:number}[]` / null | Top ten tools with stable ordering |
| `runtimeEventsUnknown` | boolean | Range exceeds retained runtime-event history |
| `projects` | object | Project distribution with `items`, `totalTokens`, `totalOutput`, `totalCost`; items include name, output tokens, cost, percentage |

Hourly buckets are fixed epoch hours and daily buckets follow local calendar boundaries, including DST. Cache data is included here and requires no separate metric API request. Runtime events are retained for seven rolling days. Wider ranges return null for rotations/tools. Results can be reused for up to 15 seconds within the current bucket, and usage or message deletions invalidate cached results.

**Errors:** 400 `invalid_range`; 503 `unavailable` when the usage query cannot complete; common read errors.

Example: `GET /api/usage/series?range=30d`.

### GET /api/usage/pricing

**Access:** Read. **Parameters:** none; always covers the latest seven local calendar days.

Returns range/boundary/time-zone fields as above, `models:Array<{runtime:string,model:string|null,cost:number}>` for stored priced costs, and `unmatched:Array<{runtime:string,model:string|null,tokens:number}>` for usage without matching cost evidence. Legacy token rows with a corresponding legacy cost row are not listed as unmatched.

**Errors:** common read errors, including 503 `unavailable` when the pricing query cannot complete.

Example: `GET /api/usage/pricing`.

## Components and Skills

The "Components & Skills" tab (after Usage; under "More" on a phone) lists the
installed components (version and newer version from the last upgrade check,
source, service state, locally changed files, plus PM2 services and component
directories that belong to no component) and every skill under
`~/zylos/.claude/skills`, grouped as core, from a component, custom or
third-party, and invalid (no SKILL.md). It only reads; it never shows component
configuration. "Check for updates" runs the activity monitor's upgrade check
without notifying. A machine opened from the fleet with its admin key shows the
tab and works the same way; a machine registered with a read key has no such tab.

**Access (every route here):** Admin — the local password session or an admin API key, which may read and also check for updates, upgrade and uninstall. Read keys get 403 `insufficient_scope`; custom keys are refused by the key gate with 403 `insufficient_scope` (these routes are not in the custom-key permission table). Writes from the password session also require a same-origin browser request (403 `same_origin_required`); admin API keys need no browser origin. Through the Fleet proxy (`/fleet/:name/...`), reads and writes alike are relayed only for administrators of this machine (403 `admin_required` otherwise; writes from its password session also need the same origin) and then reach the other machine with the key saved at registration, so a machine registered with a read key answers its own 403. Without a login: 401.

The page reads Core's own records: `~/zylos/.zylos/components.json`, each component's `SKILL.md`, PM2, `zylos info`/`zylos upgrade --check`/`zylos uninstall --check` output, and the upgrade check result file written by the activity monitor (`~/zylos/activity-monitor/upgrade-check-result.json`, format in [docs/upgrade-check-result.md](https://github.com/zylos-ai/zylos-core/blob/main/docs/upgrade-check-result.md)). Component configuration files are never read or returned. Dashboard never upgrades or uninstalls anything itself: a confirmed upgrade or uninstall queues one fixed English instruction to Origin, and returns as soon as C4 has queued it; the agent reports the outcome in the Origin conversation.

A child command that fails answers with a fixed code and sentence; its own output goes to the Dashboard service log only. `:name` must be a component registered in `components.json` (404 `unknown_component` otherwise). GET routes take no query parameters (400 `invalid_parameter` for any); the lists are returned whole, without paging, and `nextCursor` is always `null`.

The component list, detail and update summary compare each saved release version
with the currently installed version, including prerelease precedence. If either
version cannot be compared, they use the saved update flag. The detail returns
the saved target in `update.latest` when a check record exists. The list sets
`latestVersion` only for an available update. Summary entries use the current
installed version for `current` and are empty when the registry cannot be read.
Reading these endpoints does not start an update check.

| Method/path | Parameters and result | Errors / example |
|---|---|---|
| `GET /api/components` | Returns `{items,nextCursor:null,unowned,updates}`. Items: `{name,summary,version,latestVersion,updateAvailable,source,service:{name,status},localChanges}`. `summary` is the first sentence of the SKILL.md description; `source` is `{kind:"github",repo}` or `{kind:"local",path}` for a component installed from a local directory or tarball; `service.status` is `online`, `stopped` (in PM2 but not online, or declared in SKILL.md and absent from PM2) or `none` (no service; `name` null). A component row uses the request-time PM2 status from a successful `zylos info` result with matching component and service names, or falls back to the Dashboard PM2 snapshot. `localChanges` counts modified + deleted program files (added files only appear in the detail), or null when unknown. Order: components with an update first, then by name. `unowned:{services:[{name,status}],directories:[{name,path}]}` lists PM2 services that belong to no component and are not zylos-core's own (`zylos-dashboard`, `scheduler`, `c4-dispatcher`, `activity-monitor`, `caddy`, and the `pm2-logrotate` module), and directories under `~/zylos/components/` with no registered component. `unowned.services` comes from the Dashboard PM2 snapshot, which is normally collected every 60 seconds and can be older if collection fails. If no snapshot exists yet, the Dashboard reads PM2 directly. `updates` is as in `GET /api/components/updates`. | 503 `components_unreadable`. Example: `GET /api/components`. |
| `GET /api/components/updates` | Returns the last upgrade check: `{checkedAt,available:[{name,current,latest}],failed:[name]}`; `checkedAt` null and empty lists when no check has written a result. | Example: `GET /api/components/updates`. |
| `POST /api/components/updates/check` | No body. Runs the upgrade check without notifying (`upgrade-check.js --no-notify`, up to 300 s) and returns `{ok:true,checkedAt,available,failed}`. A request while a check runs waits for that same check. | 502 `update_check_failed`. Example: `POST /api/components/updates/check`. |
| `GET /api/components/:name` | Detail from `zylos info :name --json`: `{name,version,description,source,installedAt,upgradedAt,dependencies,dependents,skillDir,dataDir,service:{name,status,uptimeSince},changes:{modified,added,deleted}|null,update:{latest,updateAvailable}|null}`. `dependents` are registered components whose SKILL.md lists this one; `uptimeSince` is the ISO start of an online service; `dataDir` is a path only. Service status and `uptimeSince` use the request-time PM2 reading from `zylos info` when it reports a status, with the Dashboard PM2 snapshot as fallback. The snapshot is normally collected every 60 seconds and can be older if collection fails. | 404 `unknown_component`; 502 `component_info_failed`. Example: `GET /api/components/telegram`. |
| `GET /api/components/:name/upgrade-preview` | From `zylos upgrade :name --check --json --skip-eval` (no Claude evaluation of local changes; up to 120 s): `{name,current,latest,updateAvailable,changelog,localChanges:{modified:[path],added:[path]}}`. `changelog` is text (at most 20,000 characters) or null. | 404 `unknown_component`; 502 `upgrade_preview_failed` (including components installed from a local source, which have no upgrade source). Example: `GET /api/components/telegram/upgrade-preview`. |
| `GET /api/components/:name/uninstall-preview` | From `zylos uninstall :name --check --json`: `{name,version,service,skillDir,dataDir,bin,dependents,canConfirm}`. `canConfirm` is false while another component depends on this one. | 404 `unknown_component`; 502 `uninstall_preview_failed`. Example: `GET /api/components/telegram/uninstall-preview`. |
| `POST /api/components/:name/upgrade` | JSON `{targetVersion}` — the version the owner saw in the preview. Queues the instruction: the owner confirmed upgrading `:name` from its installed version to `targetVersion`; run `zylos upgrade :name --yes --skip-eval --json` through the component-management skill, stop and ask the owner if the latest version is no longer `targetVersion`, handle merge conflicts, new configuration, failed post-upgrade scripts and a service that does not come back, and report in Origin. Returns `{ok:true,controlId,sessionGroup}`. | 400 `invalid_version`, `invalid_request`; 404 `unknown_component`; 502 `RESULT_UNKNOWN` when delivery cannot be confirmed, 503 `CONTROL_TARGET_REQUIRED` when no target is available. Example body: `{"targetVersion":"0.4.5"}`. |
| `POST /api/components/:name/uninstall` | JSON `{purge?:boolean,confirmName?:string}`. Purging requires `purge:true` and `confirmName` equal to `:name`; otherwise nothing is queued. The server re-runs the uninstall preview and refuses while dependents exist. The instruction keeps the data directory (`zylos uninstall :name --yes --json` without `--purge`) unless purging was confirmed (`--purge`), and always says never to use `--force` and to stop and report if another component depends on it. Returns `{ok:true,controlId,sessionGroup}`. | 400 `confirm_name_mismatch`, `invalid_request`; 404 `unknown_component`; 409 `component_has_dependents` (with `dependents`); 502 `uninstall_preview_failed`; 502 `RESULT_UNKNOWN` when delivery cannot be confirmed, 503 `CONTROL_TARGET_REQUIRED` when no target is available. Example body: `{"purge":true,"confirmName":"telegram"}`. |
| `GET /api/skills` | Every directory under `~/zylos/.claude/skills`: `{items,nextCursor:null,counts:{core,component,custom,invalid}}`. Items: `{name,group,component,summary,description,version,path}`. `group` is `core` (same name as a skill shipped in the installed zylos-core package's `skills/`), `component` (the `skillDir` of a registered component, named in `component`), `custom` (any other directory with SKILL.md) or `invalid` (no SKILL.md). Ordered by group, then name. | Example: `GET /api/skills`. |

## Component Sandbox

**Access (every route here):** Admin — the local password session or an admin API key, reads and writes alike. Read keys get 403 `insufficient_scope` at the read boundary and custom keys at the key gate (these routes are not in the custom-key permission table), both `required:"admin"`; this gate gives the same answer. Without a login: 401 `authentication_required`. Writes from the password session also require a same-origin browser request (403 `same_origin_required`); admin API keys need no browser origin. Sandboxed components never reach these routes: their Dashboard socket refuses `/api/sandbox/*` (see [Sandbox internal channel](#sandbox-internal-channel)) and they are never given an admin key. Through the Fleet proxy (`/fleet/:name/api/sandbox/...`), reads and writes alike are relayed only for administrators of this machine (403 `admin_required` otherwise; writes from its password session also need the same origin). Writes are relayed for the five write routes below; any other write returns 403 `not_allowed_via_fleet`. The other machine then applies this rule to the key saved at registration, so a machine registered with a read key answers its own 403, and a machine whose Dashboard has no sandbox control plane answers 404; the Components page hides its sandbox parts in both cases. An unknown path under `/api/sandbox/` returns 404 `not_found`; a known path with another method returns 405 `method_not_allowed`.

The Dashboard reads and writes files under `~/zylos/sandbox/` in the format of Core's component sandbox contract: it writes only component profiles (`profiles/components/<name>.json`, atomically, mode 0600, directories 0700), and only reads run records (`run/*.json`, written by Core's runner) and `denied.json` (written by `sandbox-gateway`). It never writes or clears `denied.json`: after a profile change the gateway drops the entries it no longer refuses. Profiles are checked twice, by the contract checks shared with the page (`public/js/wb/sandbox-profile.js`) and by Core's own `validateComponentProfile`. `:name` must be a component registered in `components.json` (404 `unknown_component` otherwise).

**Isolation state.** `isolation` is `{state,lastError,run}` and comes from the run records, never from the profile alone. `run` is `{id,state,startedAt,live}` for the live run (or the newest one) or null. A run is live when its record is from this boot and its runner PID still has the recorded start time. `state` is:

| State | Meaning |
|---|---|
| `unisolated` | No live sandbox, and the profile does not ask for one. |
| `sandboxed` | A live sandbox whose `profileHash` equals the current profile's launch hash. |
| `pending_restart` | A live sandbox started with an older launch boundary, a live sandbox the profile no longer wants, or an assigned component that has not yet started in a sandbox. |
| `blocked` | The newest run failed to start and the profile still asks for a sandbox; `lastError` is the runner's reason. |
| `unknown` | The run records or the profile could not be read. |

The launch hash is Core's `hashComponentProfile` encoding (sorted keys, JSON scalars, SHA-256) over the launch boundary `{enabled,mount,env,publicWeb,hooks}`. Changing only network, Dashboard API, messaging, control or auto-upgrade rules takes effect through the gateway without a restart.

**Gateway reload.** Profile writes ask `sandbox-gateway` to apply the change over its admin socket (`~/zylos/sandbox/admin.sock`, `POST /admin/reload` with `{source?}`, up to 10 s). A failed reload returns 503 `GATEWAY_RELOAD_FAILED` with `reason`; the profile stays written (`saved:true`):

| `reason` | When |
|---|---|
| `GATEWAY_APPLY_FAILED` | The gateway answered with a non-2xx status: the public web listener for the affected component closes when the gateway cannot apply its profile. Its `{status,error,message}` is returned as `gateway`. A gateway answer naming one of these three reasons is passed through. |
| `GATEWAY_UNREACHABLE` | The socket was missing or refused the connection and PM2 confirms `sandbox-gateway` is not online. |
| `GATEWAY_RELOAD_TIMEOUT` | Anything less certain: a timeout, a connection that broke mid-request, or a refused connection while PM2 still reports the gateway online or cannot be asked. Old grants and long-lived connections may still be in force. |

| Endpoint | Purpose and response | Failures / example |
|---|---|---|
| `GET /api/sandbox/support` | Runs Core's support probe (up to 15 s): `{status:"supported",code:null,executable,repair:null,checkedAt}`, `{status:"unsupported",code,repair,exitCode,stderr,checkedAt}` (`code` is the probe code, for example `APPARMOR_BLOCKED` or `NODE_VERSION_UNSUPPORTED`; `repair` is Core's repair text). | 502 `probe_failed`. Example: `GET /api/sandbox/support`. |
| `GET /api/sandbox/components` | Every registered component, sorted by name: `{items:[{name,enabled,state,lastError}]}`. `enabled` is the profile's value, false without a profile, or null when the profile cannot be read (`state` is then `unknown`). One request fills the isolation column of the component list. | 503 `components_unreadable`. Example: `GET /api/sandbox/components`. |
| `GET /api/sandbox/components/:name` | `{name,profile,preview:{profile,requested},switch,operation,inferQuota,isolation,hostDefaults,paths:{root,home}}`. `profile` is the saved profile or null; `preview.profile` is the default profile for a first assignment (off, `dashboardApi:[{action:"instance.read"}]`, `messaging.outboundChannels:[<name>]`, nothing else). `preview.requested` is what the component's SKILL.md `sandbox:` block asks for, as `{env,domains,dashboardApi,publicWeb}`: `env` the valid variable names from `env`, `domains` the lowercased exact hosts, wildcard subdomains, and `*` (all public domains) from `domains`, `dashboardApi` the known tier-2 grants from `dashboard_api` (`scope: own_channel` becomes `{channel:<name>}`; `instance.read` and unknown actions are left out), and `publicWeb` the routes from `public_web.routes` (`/` or normalized absolute paths, deduplicated), read the same way Core reads them for upgrade requests. Nothing in `requested` is granted until the owner picks it. `inferQuota` is `{effective:{rpm,concurrency},source:"default"|"approved",requested:{rpm,concurrency}|null}`. Inference quota requests appear in `inferQuota.requested`, outside `preview.requested` and `switch.items`. The saved `infer.use` grant’s optional `quota` determines the approved limit. A first grant of `infer.use` during a switch or install starts at the default quota. Switching preserves an already approved quota. `switch` is null for sandboxed components and otherwise contains `{eligible,reason,items,notice?,systemPackages?,schedules?,legacySchedules?,tasksDigest?,proxyWarning?}` with CLI permission items. Unless rejected by `PROVIDER_HOST_REQUIRED`, `notice` is `"NO_SANDBOX_SECTION"` if its SKILL.md has no `sandbox:` section (otherwise `null`), and `systemPackages` is included when the manifest declares `sandbox.system_packages`. Eligible previews include `schedules` with the declared jobs and `legacySchedules` with the affected script tasks (ID, name, command, status and update time). Send the preview’s `tasksDigest` to confirm the listed tasks. The digest covers each listed task’s ID, name, command and eligibility for pausing (pending or running). When the component is eligible, `proxyWarning` may contain an upstream proxy setup message to show before confirmation. Use the support endpoint to check sandbox support separately. `hostDefaults` lists the Dashboard API grants the component holds on the [host component socket](#host-component-socket) whatever its profile says (the non-sensitive actions it requests), as `[{action,scope?}]`; it is null when the component is assigned to the sandbox or its grants cannot be read. The page shows them as on and not editable while the component runs on the host. `paths` lets the page warn about sensitive mounts. | 404 `unknown_component`; 503 `profile_unreadable`, `components_unreadable`. Example: `GET /api/sandbox/components/pages`. |
| `PUT /api/sandbox/components/:name` | Body: the whole profile (up to 64 KiB). Validates and writes the profile. An enabled profile starts the gateway if needed and reloads it for `component:<name>`. A disabled profile reloads when the gateway is required or healthy. If neither holds, the save succeeds without a reload. Changes to sandbox assignment or public web grants also update the component's managed Caddy routes. New grants take effect after restart and successful revocations close active requests and WebSockets when the gateway reloads. Returns `{ok:true,profile,changes:{channel,boundary},effect,isolation,hostDefaults,caddy?,proxyWarning?}`. When enabling sandboxing, `proxyWarning` may contain an upstream proxy setup message. A saved profile with a failed gateway reload can also return this message. The optional `caddy` result includes `success` and can include `action`, `notice`, or `error`; `changes` lists the changed top-level fields, `effect` is `immediate` when only gateway rules changed and `restart_required` when the launch boundary changed. Unassigning with `enabled:false` uses Core to apply the profile, reconcile routes, restart the online component service, and reclaim the idle gateway. The response includes the observed isolation state. For an unassignment, `effect` is `immediate` when isolation is already `unisolated`. A component that has never been in the sandbox can be given an `enabled:false` profile here too, to grant it Dashboard API actions on the host; it also closes that component's host socket requests that lost their grants. | 400 `invalid_profile` (`field`, `reason`); a rejected public web route includes `field: "publicWeb.routes"`, `route` and `reason: "PUBLIC_WEB_ROUTE_CONFLICT"`. Also `invalid_request`; 404 `unknown_component`; 409 `UPGRADE_IN_PROGRESS`, `operation_in_progress`, `bin_conflict` when unassigning with an occupied host command name, `sandbox_switch_required` when enabling a Host component; 413 `payload_too_large`; 503 `UPGRADE_STATE_UNREADABLE`, `profile_unreadable`, `GATEWAY_RELOAD_FAILED` (with the saved `profile`, `changes`, `effect`, `isolation`, `hostDefaults`). Use the switch endpoint for a Host-to-Sandbox transition. |
| `POST /api/sandbox/components/:name/switch` | Starts an installed Host component's switch to Sandbox in a detached Core process. Body `{items:[id...],decline:[id...],tasksDigest}`. Send the `tasksDigest` from the detail endpoint, including for an empty task list. Send every preview item ID in `items` and optionally send unchecked IDs in `decline`. Returns 202 `{ok:true,operation}` once the worker claims the operation. Poll the detail endpoint for progress. If switching and rollback both fail, Core queues a notice for the agent. Delivery to the owner follows the [operational alert setting](../../../docs/status-notices.md#system-alert-destinations), which defaults to off. Example body: `{"items":["domain:*"],"decline":["domain:*"],"tasksDigest":"<preview digest>"}`. | 400 `invalid_request`, `unknown_item`; 404 `unknown_component`; 409 `already_sandboxed`, `switch_not_eligible` with a reason, `switch_items_changed`, `switch_tasks_changed` for a missing or mismatched digest, `operation_in_progress`, `UPGRADE_IN_PROGRESS`; 413 `payload_too_large`; 502 `switch_start_failed` if the worker cannot start or claim the operation within 10 seconds; 503 `UPGRADE_STATE_UNREADABLE`. |
| `POST /api/sandbox/components/:name/restart` | No body. Restarts the PM2 service named by SKILL.md `lifecycle.service.name`, by replacing its saved PM2 definition with the Core ecosystem entry for the current profile. Restart requests wait for existing profile saves and grant requests. Use this endpoint to apply a pending launch boundary or retry an unassignment when the detail still reports `pending_restart`. After a successful restart with sandboxing disabled, Core checks whether it can retire the idle gateway. A cleanup failure is logged and the restart still returns success. Returns `{ok:true,service,isolation}`. | 404 `unknown_component`; 409 `no_service`, `UPGRADE_IN_PROGRESS`, `operation_in_progress`; 502 `restart_failed`; 503 `UPGRADE_STATE_UNREADABLE`. Example: `POST /api/sandbox/components/pages/restart`. |
| `POST /api/sandbox/reload` | Optional JSON `{source}`, where `source` is `component:<registered name>`; an empty body reloads everything. Starts the gateway if required, then reloads it. If the gateway is idle and its socket is unavailable, returns `{ok:true}` without a reload. Used after a failed reload ("Apply again"). | 400 `invalid_request`; 409 `UPGRADE_IN_PROGRESS`; 503 `GATEWAY_RELOAD_FAILED`. Example body: `{"source":"component:pages"}`. |
| `POST /api/sandbox/gateway/restart` | No body. Starts or restarts the gateway through Core and waits for its admin socket health check. This also works when the gateway has no PM2 registration. Returns `{ok:true,ready:true}`. | 502 `restart_failed`; 503 `gateway_not_ready`. Example: `POST /api/sandbox/gateway/restart`. |
| `GET /api/sandbox/denied` | Returns the entries of `denied.json` in `{items,count}`, newest `lastSeen` first. Items have `{id,source,action,target,reasonCode,grantable,firstSeen,lastSeen,count}`. The current grant mapping determines `grantable` for `RPC_NOT_ALLOWED` entries, including older records. For grantable hosted notice records, `currentHost` is the current host's full group name or null if unavailable. The gateway does not store that field. Missing fields are null, `count` is at least 1, and entries without `id`, `source`, `action` or `target` are skipped. A missing file is an empty list. | 503 `denied_unreadable` (including a file that is not `schemaVersion:1`). Example: `GET /api/sandbox/denied`. |
| `POST /api/sandbox/denied/:id/grant` | An automatic-upgrade grant requires the JSON body `{"acknowledged":true}`. All other grants need no body. Adds the rule from the table below to the component's profile, validates, writes and reloads as in `PUT`. Returns the `PUT` result plus `granted:{id,field,value}`. Grants and saves are serialized. | 400 `grant_unsupported`, `invalid_profile`, `invalid_request`, `auto_upgrade_ack_required`; 403 `not_grantable`; 404 `denied_entry_not_found`, `unknown_component`; 409 `no_profile`, `UPGRADE_IN_PROGRESS`, `operation_in_progress`, `hosted_target_unavailable`; 413 `payload_too_large`; 503 as in `PUT`. Example: `POST /api/sandbox/denied/d-7f3a/grant`. |

For profile saves (including unassignment), denial grants, switches and component service restarts, HTTP 409 `UPGRADE_IN_PROGRESS` includes `error.phase` for Core upgrades. The value is `install` during installation or `restart` while waiting for sessions to restart. In the restart phase, `error.waiting` is the number of distinct sessions still pending. When `error.phase` is absent, the conflict is a component upgrade. These routes return HTTP 503 `UPGRADE_STATE_UNREADABLE` if Core upgrade state cannot be verified.

`operation` is the latest applicable operation for a Host or Sandbox component, or null when there is no applicable record. It includes `kind` (`switch`), `opId`, `initiator` (`cli` or `dashboard`), `phase` (`pending`, `preparing`, `installing`, `switching`, `switched`, `restart_pending` or `failed`), `startedAt`, `updatedAt` and nullable `finishedAt` (ISO 8601), `failure` (an error code or null), `rollback` (`none`, `succeeded`, `failed` or null) and `status`.

| Status | Meaning |
|---|---|
| `running` | The current process is alive, including when Dashboard is waiting for a worker to claim the operation. |
| `recovering` | The process ended and a transaction or restart receipt for this operation remains for Core to recover. |
| `switched` | The component is assigned to Sandbox. This can also be inferred after the process exits. |
| `restart_pending` | Core committed the switch and still needs to finish the restart or cleanup. |
| `failed` | Core recorded a failure. A rollback failure remains visible even if the profile is enabled. Read `failure` and `rollback` for its outcome. |
| `interrupted` | The process ended without committing and has no pending recovery, or the operation stayed unclaimed for over 30 seconds. |

`GET /api/sandbox/network-errors` uses the same owner session and admin key access as denied requests. It is a read-only [collection](list-api-standard.md). It accepts `limit` (1–100, default 50), `cursor` and `include=total`. Rows are ordered by descending `lastSeen`, then ascending `id`. Each row contains a string `id`, `component`, `domain` and `errorCode`, a positive integer `count`, and ISO 8601 timestamps `firstSeen` and `lastSeen`. The resolver error code is the value recorded by the gateway, including `UNKNOWN` when the gateway could not record the original code. Invalid queries return 400 `invalid_parameter` or `invalid_cursor`. A missing, unreadable or malformed diagnostics file returns an empty collection. Example response to `GET /api/sandbox/network-errors` with no diagnostics is `{"items":[],"nextCursor":null}`.

**Public egress.** Set `network.allowDomains` to `["*"]` to allow connections to public destinations. The gateway still blocks loopback, private and other non-public addresses for names allowed only by `*`, including when proxy resolution below is on.

**Upstream proxies.** The gateway selects one upstream per request kind per instance. CONNECT uses `HTTPS_PROXY` then `https_proxy`. Plain HTTP uses `HTTP_PROXY` then `http_proxy`. For each name, a non-empty value in the instance `.env` takes precedence over the process environment. When neither name for a request kind supplies an upstream, the gateway connects directly for that kind. The gateway warns about invalid values and skips them. The gateway ignores its own listener at `127.0.0.1:18080`. Component-specific variables such as `TELEGRAM_PROXY_URL` apply to host mode only.

**Proxy resolution.** `network.proxyResolve` is an optional boolean that only the owner sets on this page; a component cannot ask for it in SKILL.md, and a missing field means off. The page writes it only while it is on. It applies when an upstream proxy is configured for the request kind, to host names matched by an `allowDomains` entry other than `*` (an exact name such as `api.example.com`, or a `*.example.com` pattern). For such a name the gateway does not look it up itself: it sends `CONNECT <host>:<port>` to the upstream proxy, which resolves and connects, on both the `CONNECT` and the plain HTTP path. This is for hosts whose own DNS is unavailable or poisoned while the proxy resolves correctly. A name allowed only by `*` is still resolved on this host and must be public, so `*` cannot reach host or private services through the proxy. The gateway cannot see the address the proxy connects to, so a listed name that resolves to a loopback or private address is reachable; the page states this next to the switch. Literal non-public IP addresses and `localhost` or `*.localhost` are still refused with `NON_PUBLIC_ADDRESS`, which cannot be granted. A proxy that refuses or fails is answered like a failed connection on the normal path (502 to `CONNECT`) and is not written to network errors, because the gateway made no DNS query. Turning the option off, or removing the entry that listed a name, closes the tunnels opened for that name. The option stays on across component upgrades, so a domain that an upgrade newly requests also goes to the proxy once the owner approves it; the upgrade approval marks such domains (`proxyResolve: true` on the approval item), and a declined domain is not added.

**Grant mapping.** Shared by the server and the page (`deniedGrant` in `public/js/wb/sandbox-profile.js`). `:name` is the component in the entry's `source` (`component:<name>`).

| Denied `action` | `target` | Rule added |
|---|---|---|
| `network.connect` | A bare host, lowercased | `network.allowDomains` gets the host. A target with a port or any wildcard has no grant. |
| `c4.control` | Full source group name on a grantable `CROSS_CHANNEL_FORBIDDEN` denial | `control.hostedTargets` gets that exact group. The source must still be an existing hosted group in the component's namespace. `control.allowActions` is independent. |
| `c4.control` | `enqueue` on an `RPC_NOT_ALLOWED` denial | `control.allowActions` gets `enqueue` for control notices to unhosted conversations in the component's channel. |
| `component.upgrade` | `upgrade` on an `RPC_NOT_ALLOWED` denial | `autoUpgrade` is set to `true` after acknowledgement. |
| `dashboard.api` | `GET /api/health`, `/api/instance`, `/api/instance/resources` | `dashboardApi` `{action:"instance.read"}` |
| `dashboard.api` | `GET /api/groups/counts`; `GET /api/groups/origin` (grantable only when refused in single-session mode) | `{action:"groups.counts"}`, an optional instance-wide grant. |
| `dashboard.api` | `GET /api/groups`, `/api/groups/activity`, `/api/groups/:id`, `:id/runs`, `:id/events`, `:id/backlog`, `:id/usage` | `{action:"groups.read",scope:{channel:<name>}}` — the component's own channel only; sensitive, the page asks for a second confirmation. |
| `dashboard.api` | `POST /api/groups/:id/actions/restart`, `/actions/chop-chop`, `/actions/interrupt` | `{action:"groups.control",scope:{channel:<name>}}` — default off, own channel only, with a dedicated second confirmation. |
| `dashboard.api` | `GET /api/schedules`, `/api/schedules/:id`, `/api/schedules/:id/history` | `{action:"schedules.read",scope:{channel:<name>}}` — sensitive, as above. |
| `dashboard.api` | `GET /api/usage/summary`, `/api/usage/series` | `{action:"usage.read"}` |
| `dashboard.api` | `GET /api/stream` | `{action:"instance.read"}`, the default stream carrier. |
| `dashboard.api` | Any other method or path (group messages, unlisted writes, `/api/sandbox/*`, `/api/keys/*`, `/api/auth/token`) | None: 400 `grant_unsupported`. |
| Other host RPC denials | Any | Fixed boundary. The grant endpoint returns 403 `not_grantable`. |

Dependency staging records an unapproved network request as `action: "network.connect"`
and `reasonCode: "STAGING_NOT_ALLOWED"`, with `grantable: false`. The grant
endpoint returns 403 `not_grantable` for that record.

**Gateway permission refusals.** When a registered Dashboard request lacks a grant, the component receives HTTP 403 with `code: "SANDBOX_PERMISSION_DENIED"`. The grantable denial list entry uses `reasonCode: "API_NOT_ALLOWED"`. For example, a profile with only `groups.read` sees this response and denial entry on `GET /api/groups/counts`.

The optional profile field `control.hostedTargets` is a list of up to 200 distinct full C4 group names excluding `origin`. Omitted and empty lists are equivalent. Saving an empty list omits the field from the profile. A saved grant stops applying while its source is deleted or unhosted. For example, `"control":{"allowActions":[],"hostedTargets":["openmax:dm-example"]}` permits that source to send ordinary notices to its current host.

### Sandbox internal channel

A sandboxed component reaches Dashboard only through `sandbox-gateway`, which forwards its allowed requests to `~/zylos/sandbox/dashboard-internal.sock` ([internal-channel.js](../src/lib/sandbox/internal-channel.js)). Dashboard creates that socket at startup (directory 0700 and owned by this user, socket 0600; a stale socket is replaced, a live one or a non-socket refuses startup of the channel with a log line, and the rest of Dashboard runs on). The socket is never mounted into a sandbox. Its only upgrade route is the [STT stream](#ws-apicapabilitiesv1sttstream). The gateway forwards that route for components with `stt.use`, and Dashboard requires a ticket whose issuing principal matches the gateway's component context.

**Trusted context.** Only requests on this socket carry trusted context, in three headers the gateway sets after dropping the component's own `Authorization`, `Cookie` and every `X-Zylos-*` header:

| Header | Value |
|---|---|
| `X-Zylos-Sandbox-Source` | `component:<name>` |
| `X-Zylos-Sandbox-Channel` | The component's own name; must equal `<name>` when present. |
| `X-Zylos-Sandbox-Actions` | Comma-separated granted actions, for example `instance.read,groups.counts`. A well-formed action this Dashboard does not know grants nothing. |
| `X-Zylos-Sandbox-Grants` | Gateway snapshot of action grants and scopes. Dashboard intersects it with the saved, enabled profile. The effective profile grants also drive `/api/host/grants` and full-access stream revalidation. |

The TCP listener (HTTP and WebSocket upgrades alike) deletes every `X-Zylos-Sandbox-*` header before anything reads it, so such headers there change nothing: the request still needs a session or API key. The internal socket ignores `Authorization` and `Cookie`.

**Routes and refusals.** Only the methods and paths in the table below are served. The internal channel returns 403 `{ok:false,error:{code,message}}` for route and grant refusals.

| Code | When |
|---|---|
| `SANDBOX_CONTEXT_INVALID` | Source or actions missing or malformed, or a channel other than the source component. |
| `API_NOT_REGISTERED` | The method and path combination is absent from the table below. |
| `API_NOT_ALLOWED` | The route's action is not granted; `GET /api/stream` without either `instance.read` or `groups.counts`, or with `?chat=`; `GET /api/groups/:id?include=raw`; in single-session mode, `GET /api/groups/origin` with a nonempty `include` value. |
| `SANDBOX_CHANNEL_REQUIRED` | A channel-scoped route without `X-Zylos-Sandbox-Channel`. |
| `CROSS_CHANNEL_FORBIDDEN` | A named group or task outside the channel (below). |

| Action | Routes | What the component sees |
|---|---|---|
| `instance.read` | `GET /api/health`, `/api/instance`, `/api/instance/resources` | Health and resources as on TCP. `/api/instance` returns only `agent` (`name`, `color`, `avatar_version`), `tz`, `public_address`, `session_mode` (`{sessionMode}`), `default_runtime`, `defaults`, `versions`, `runtimeHealth`, `resources` and `services`; accounts, supervisor and restart state, the running operation and any field added later are left out. |
| `instance.settings.request` | `POST /api/instance/settings/requests`, `GET /api/instance/settings/requests/:requestId` | Tier 2. Submit a setting change for owner approval and poll requests submitted by this component. See [Instance setting requests](#instance-setting-requests). |
| `groups.counts` | `GET /api/groups/counts` | [Instance-wide aggregate counts](#get-apigroupscounts), including the slot pool when available. The response contains no group identifiers, names, channel labels or message text. Existing profiles need an explicit `groups.counts` grant. |
| `groups.control` (channel) | `POST /api/groups/:id/actions/restart`, `/actions/chop-chop`, `/actions/interrupt` | Both the gateway and Dashboard require a group belonging to the component's own channel. Origin, foreign and unknown groups return 403 `CROSS_CHANNEL_FORBIDDEN`. Restart and chop-chop require a current nonblank `runId` and accept an optional nonblank `sessionId`. Interrupt accepts optional nonblank `runId` and `sessionId`, plus `cancelQueued`, `requestId` and `notice` as documented above. Invalid notices return 400 `INVALID_NOTICE`. Invalid JSON, extra keys and other invalid fields return 400 `INVALID_ARGUMENT`. Bodies over 4096 bytes return 413. Single-session mode returns 409 `not_multi`. |
| `groups.counts` (single-session Origin) | `GET /api/groups/origin` (this literal path only), while `~/zylos/.zylos/config.json` is readable and explicitly sets `session_mode` to `"single"` | Origin's metrics view, needing no channel: `id` (`"origin"`), `presence`, `side`, `state` (`kind`, `since`, and `stale`, `sampledAt`, `lastState` when observed), `duration`, `mainAgent`, `contextPct`, `readAt`, `runtimeInfo` (`runtime`, `model`, `effort`, `runningVersion`, `installedVersion`, `update`, `pendingRestart`, and `modelMatches` when observed) and `effective` (`runtime`, `model`, `effort`, `runtimeOverridden`, `modelOverridden`), as in [group detail](#get-apigroupsid). In single-session mode Origin takes every channel's messages, so everything else is left out, including the display name, the message preview, current action, tools, queue, `flags` and `lastActivityAt` (their queued counts and times cover every channel), live and raw message fields, configuration, run identity and fields added later. Any nonempty `include` value is refused with `API_NOT_ALLOWED` (an empty `include=` is accepted); without `groups.counts` the gateway returns 403 `SANDBOX_PERMISSION_DENIED` and records a grantable denied entry that adds `groups.counts`. `sandbox-gateway` reads the mode the same way, on each such request, and maps this path to `groups.counts` only then. Origin's runs, events, backlog and usage, the group list and activity, and Origin control keep the rules of their rows. In multi-session mode, or when the file, the key or its value is missing, invalid or unreadable, this row does not exist and the `groups.read` row below answers: the gateway refuses Origin with `CROSS_CHANNEL_FORBIDDEN` (not grantable) before Dashboard is asked. The mode is read on each such request. Example: `GET /api/groups/origin`. |
| `groups.read` (channel) | `GET /api/groups`, `/api/groups/activity`, `/api/groups/:id`, `:id/runs`, `:id/events`, `:id/backlog`, `:id/usage` | Only groups whose C4 catalog row names this channel's component. The list filters before paging, so `limit`, `nextCursor` and `total` count this channel only. Activity without `ids`/`groups` returns this channel's groups. A `:id`, or any entry of `ids`/`groups`, of another channel or of unknown ownership refuses the whole request with `CROSS_CHANNEL_FORBIDDEN`. `include=raw` on group detail is refused (it carries message content). |
| `usage.read` | `GET /api/usage/summary`, `/api/usage/series` | Instance-wide usage as on TCP. |
| `schedules.read` (channel) | `GET /api/schedules`, `/api/schedules/:id`, `/api/schedules/:id/history` | Only tasks whose delivery target resolves to a complete session group that the C4 catalog lists under this channel. Origin tasks, other channels, unresolved targets and missing tasks return `CROSS_CHANNEL_FORBIDDEN` on detail and history requests. A visible task whose reply goes to another channel shows `reply:null`. History uses the same [paging parameters and response](#schedules) as the regular Dashboard route, for example `GET /api/schedules/daily-report/history?limit=20`. |
| `instance.read` or `groups.counts` | `GET /api/stream` (no `?chat=`) | `instance.read` emits initial and updated projected `instance` events. `groups.counts` emits initial and updated aggregate `groups` events plus `history_changed`. `usage.read` adds `metric_update` on an admitted stream. |

The gateway disconnects an open stream when a grant used by that stream is withdrawn from the profile. Own-channel `groups.read` does not include aggregate counts or history invalidation.

### Instance setting requests

Components read the instance time zone from `GET /api/instance` (`tz`). The same response includes
`public_address: { public_url, listen: { domain, protocol, port } }`. Each field is null when unset.
`public_url` is the recorded public address. Reachability and the current address on managed deployments
are determined by the hosting platform.

- `POST /api/instance/settings/requests` accepts JSON such as
  `{"key":"tz","value":"Asia/Shanghai","reason":"Sync with the workspace time zone"}`.
  Supported keys are `tz` and `public_url`. Time zones follow the Dashboard's selection rules.
  A public URL is a bare HTTP(S) origin, with an optional port for HTTP. A trailing slash is accepted.
  The reason must be single-line and contain 1 to 200 characters.
- A new request returns 202 `{ok:true,requestId,status:"pending",expiresAt}` and expires after 24 hours.
  An unchanged setting returns 200 `{ok:true,status:"unchanged"}`. A pending request for the same
  component and setting returns 409 with `error.code: "REQUEST_PENDING"` and the existing `requestId`.
  Invalid values return 400 with `INVALID_SETTING_KEY`, `INVALID_TIMEZONE`,
  `TIMEZONE_NOT_ACCEPTED_BY_PLATFORM`, `INVALID_PUBLIC_URL` or `INVALID_REASON`.
- `GET /api/instance/settings/requests/:requestId` returns
  `{requestId,key,value,status,createdAt,decidedAt?,error?}`; for example, poll the ID returned by POST.
  Status is `pending`, `applied`, `declined`, `expired` or `failed`.
  An unknown ID or a request owned by another component returns 404 `REQUEST_NOT_FOUND`.
  If polling returns 503 `SETTINGS_REQUEST_STORE_UNAVAILABLE` while an approval is in progress, retry after a short delay.
- The owner decides through their assistant. After an explicit decision, the assistant runs
  `zylos settings-request approve <requestId>` or `zylos settings-request decline <requestId>`.
  `zylos settings-request list` shows pending requests. Approval compares the current setting
  with the value recorded at submission. Time zone changes use the Dashboard service restart workflow.
  Once the time zone is saved, the request is `applied`. If service discovery or restart does not complete,
  the response also includes `error: "RESTART_INCOMPLETE"` and the CLI prompts the owner to restart the affected services.
  Public address changes affect generated Dashboard links and preserve the web listener settings.

### Host component socket

A component that runs on the host (not in the sandbox) reaches the same routes on `~/zylos/sock/dashboard.sock`, the path a sandboxed component sees at `/zylos/sock/dashboard.sock`. Dashboard creates it at startup on the same terms as the internal socket (directory 0700 and owned by this user, socket 0600). If it cannot be created, Dashboard logs the failure and continues to run. Its only upgrade route is the [STT stream](#ws-apicapabilitiesv1sttstream), which authenticates using the ticket. The socket closes other upgrade requests. Core refuses a profile that mounts `~/zylos/sock` or anything under it, so no sandbox reaches this socket.

**Identity.** The caller names itself in `X-Zylos-Component: <name>`, the `ZYLOS_COMPONENT` value Core starts host component processes with. The name is not a credential (any process of this user can already read the instance); it decides which grants and channel apply, so a component's bugs and mistakes stay within its own grants. Before anything reads the request, the socket drops every `X-Zylos-Sandbox-*` header the caller sent, and `Authorization` and `Cookie`; trusted context is never taken from the caller. Core resolves the name and its grants on every request:

- The grants are the component's saved profile's `dashboardApi` (the default profile's, `instance.read` only, when it has none) plus `groups.counts`, `usage.read` and `instance.settings.request` when requested in SKILL.md under `sandbox.dashboard_api`. Sensitive actions (`groups.read`, `groups.control`, `schedules.read`) apply only when the owner grants them in the profile. Nothing is written back to the profile.
- A channel-scoped grant applies only to the component's own channel, its name.

**Routes and refusals.** The routes, scope rules, trimmed responses and stream events are those of the [internal channel](#sandbox-internal-channel), and the checks the gateway makes before it forwards a request (route shape, `channel` queries, group ownership) are made here too, with Core's same functions. Refusals are 403 `{ok:false,error:{code,message}}`:

| Code | When |
|---|---|
| `COMPONENT_IDENTITY_REQUIRED` | `X-Zylos-Component` is missing or empty. |
| `COMPONENT_IDENTITY_INVALID` | Not a valid component name, not installed, assigned to the sandbox (`enabled:true`), or the installed components could not be read or the caller could not be looked up for another reason. |
| `INVALID_SANDBOX_PROFILE` | The component's saved profile cannot be read or is invalid. |
| `API_NOT_REGISTERED`, `API_NOT_ALLOWED`, `CROSS_CHANNEL_FORBIDDEN` | As on the internal channel. |

Example: `curl --unix-socket ~/zylos/sock/dashboard.sock -H 'X-Zylos-Component: openmax' http://localhost/api/groups/counts`.

#### Effective grants and full access

On either component socket, `GET /api/host/grants` returns the caller's effective grants with HTTP 200.
Example response: `{"component":"example","dashboardApi":[{"action":"schedules.read","scope":{"channel":"*"}}]}`.
An empty list is valid. Only host profiles inherit requested `groups.counts`, `usage.read` and
`instance.settings.request`. A request still needs owner approval before it can change a setting.
The owner can grant `groups.read`, `groups.control` and `schedules.read` for the component's own channel or
for all channels (`*`). The latter wins when both exist. A component cannot request the wildcard through SKILL.md.
Other grants take no scope. The instance response and SSE projection add only `accounts` when the component
also holds `instance.accounts`. API keys retain their existing instance view.

Full access uses the custom key route table and the remote chat switch. The legacy metrics and instance
views stay restricted. Components cannot manage keys, sandbox settings, chat settings, Fleet machines or
session hosts, exchange tokens, proxy Fleet requests, delete groups or drafts, preview deletion, manage
skills, upgrade or remove components, control terminals or write conversations. Grant `memory.write` and
`schedules.write` individually. Both are excluded from bulk grants.

For `PUT /api/sandbox/components/:name`, first GET the detail and edit the profile, then PUT the complete
replacement. Preserve all unrelated grants. The detail adds `lastUsedAt`, the most recent successful access
timestamp in either retained log, or null. The CLI reports this as `lastUsed`.
Full requests, including failed peer checks, append one JSON record to `sandbox/host-access.log` (0600).
Streams log start and end. Records omit query strings and include time, component, sandbox flag, method,
path, permission, status and duration in milliseconds. Rotation at 10 MiB keeps one previous log.

#### Unix socket peer checks for full access

Full-access requests require a matching local process. On the host socket the peer is the component. On the internal socket the peer is Core's `sandbox-gateway` PM2 app, which carries an empty `ZYLOS_COMPONENT` value and forwards the sandbox identity. Own-channel requests keep their existing peer-check behavior. A program able to change component code or its launch configuration and restart it remains outside this check.

On Linux, Dashboard uses `/proc` and `ss -xpnH` (iproute2) to identify the sole holder of the connection. It matches that process to a single online Node.js fork-mode PM2 app, compares the kernel start time with PM2's launch time, and requires `--disable-sigusr1` in PM2's Node arguments. It checks PM2's Node arguments, the process command line, and the process's actual Node options in `/proc/<pid>/environ` for debug flags. PM2 can rewrite the process title, so the title marker is advisory. A missing or mismatched record allows a refresh once per identity every five seconds. Successful peer checks are cached per connection. The sandbox gateway uses Linux and opens a fresh upstream connection for each request.

On macOS, Dashboard uses system Perl to read the kernel's PID for the process that most recently operated on the client side of the connection. It reads the PID and process start time twice, requires complete argument data, and matches the PID, Node executable, and start time to one online PM2 Node fork. The process must have started before Dashboard accepted the connection. Dashboard takes fresh kernel evidence on every full-access request. A missing or mismatched PM2 record allows a refresh once per identity every five seconds. The first lookup that finds the peer PID leaves this refresh available. Dashboard takes new kernel evidence after a PM2 refresh. Kernel evidence collection has been verified on Apple Silicon. Intel is unverified, and failed evidence collection returns HTTP 403.

On a shared macOS connection, several processes can hold the socket, and Dashboard cannot attribute the request bytes to one of those holders. The start-time comparison reduces PID reuse risk, with a remaining window before Dashboard records acceptance and a dependency on the wall clock.

macOS relies on the matching PM2 record to represent the startup configuration. It checks `node_args`, `NODE_OPTIONS`, and `PM2_NODE_OPTIONS` from that record, requires `--disable-sigusr1` in `node_args`, and checks kernel argv for additional evidence. Kernel argv can be rewritten. PID and start time associate the record with the process instance. The flag check covers Node arguments and options supplied through that PM2 record, so flags can be missed if the record differs from the actual launch. Core's generated launch configuration does not use Node configuration files. Changes to the PM2 daemon environment or other launch configuration, such as adding a Node configuration file, fall outside this guarantee.

An unavailable or failed check returns HTTP 403. The audit entry includes the reason and any available peer PID and executable. Common reasons and remedies follow.

For entries without an explicit interpreter, Core adds the Node flag to `.js`, `.cjs` and `.mjs` scripts. To use full access from another Node entry, including a TypeScript or extensionless script that PM2 resolves to Node, set the app's interpreter to `node`, regenerate the PM2 configuration and restart the service.

| Reason | What to check |
| --- | --- |
| `linux_required` | Use Linux, or macOS for a host component on `dashboard.sock`. |
| `ss_or_socket_unavailable`, `process_unverifiable` | On Linux, check that procfs is readable and that `ss` and `getconf` are available. A tool timeout also causes a refusal. |
| `macos_peer_unavailable` | On macOS, check that system Perl is available and can read the required peer and process data. A timeout or incomplete result also causes a refusal. |
| `pm2_unavailable`, `single_pm2_node_fork_required`, `not_node` | Check PM2 availability and use one direct Node.js service. Shell wrappers, cluster mode and multiple online apps for the same component cannot use full access. |
| `single_peer_required`, `peer_pid_mismatch`, `start_time_mismatch`, `peer_changed` | Open a fresh connection directly from the component's current main process. Linux also requires a single holder. |
| `node_entry_requires_interpreter` | Use a `.js`, `.cjs` or `.mjs` entry or set the interpreter explicitly to `node`. Regenerate the PM2 configuration and restart the service. |
| `unsafe_node_flags` with a restart instruction | Restart the component from the regenerated ecosystem with `--disable-sigusr1`. Remove debug flags from Node arguments, `NODE_OPTIONS`, and `PM2_NODE_OPTIONS`. |

Dashboard rechecks grants after a profile save. While requests are open it also watches the component
profile at 150 ms intervals for CLI changes. Losing a required grant closes the connection.
The sandbox gateway rechecks its own open connections when it reloads a profile.

Differences from the sandbox entry: there is no per-component limit on concurrent requests, and refusals are not added to the denied request list.

## Memory

Read-scope callers can list entries and read the backlog. File bodies and Git metadata require admin access. PUT requires admin and browser same origin. Paths are relative to the memory root; absolute paths, traversal, symlinks and unsupported text files are rejected.

| Method/path | Parameters and result | Errors / example |
|---|---|---|
| `GET /api/memory/entries` | A list under the list API standard, one directory level per request so a large memory tree opens folded and loads as folders are opened. Filters (bound to the cursor): `dir` (a directory relative to the memory root; default the root, or `session-groups` with `view=groups`) and `view=all|shared|groups` (default `all`; `shared` leaves out `session-groups/`, `groups` covers only `session-groups/`). Also `q`, `limit=1..100` (default 50) and `cursor`. Returns `{items,nextCursor}`. Each item has `path` (relative to the memory root), `name` and `type`: `file` rows add `size_bytes`, `mtime` and `renderable` (a supported text file within the size limit); `group` rows (a valid session-group directory directly under `session-groups/`) add `sessionGroup`, `displayName` (or null) and `backlog:{count}` or null, read only for the groups on the page from the same 30-second per-group cache as `GET /api/memory/backlog`, so badges match the backlog card; `directory` rows are other folders, and a folder directly under `session-groups/` whose name is not a session group adds `diagnostic:"invalid_session_group"`. Git's directory, symbolic links and in-flight save files are never listed. Order: folders first: session groups by their latest received message, newest first (list API standard 6.2, or the first message when none was received, 6.3), then groups with no message, then other folders by path; then files by `mtime` DESC; the path breaks ties. A file saved while a client pages moves to the top of the files (standard 5.2) and may be read twice; clients keep one row per `path`. With `q` the list is the shallowest matches in the subtree of `dir`, depth first by name: an entry matches when its path below `dir` (or a group's display name) contains `q`, case-insensitive, and a matching folder stands for everything under it, so its contents are not listed. For example `GET /api/memory/entries?view=groups&q=tel` returns the matching group rows only (their files are not searched), and `GET /api/memory/entries?q=identity` returns the root `identity.md` when present. | 400 `invalid_parameter` (with `error.param`) for an unknown, repeated or invalid parameter, including `dir` outside the memory root, through a link or into `.git`, `dir` naming a file, and a `view` that does not cover `dir`; 400 `invalid_cursor` for a cursor that is forged, from other filters or `q`, or from before a Dashboard restart (reload the first page); 404 `not_found` when `dir` does not exist; 503 `unavailable` when the directory cannot be read, or when C4 cannot be read for the group order of the `session-groups` level without `q` (a search, the root, other folders and the files inside a group do not read C4). Example: `GET /api/memory/entries?dir=session-groups%2Ftelegram%3Adm-1001&limit=50`. |
| `GET /api/memory/file` | Required `path`. Returns `{path,name,size_bytes,mtime,sha256,markdown,text}`. `mtime` is ISO; `sha256` is the optimistic-write version. | 400 `invalid_memory_path`, 404 `memory_file_not_found`, 413 `memory_file_too_large`, 415 `unsupported_memory_file` (not a supported text file name, or not valid UTF-8), 500 `memory_browser_failed`. Example: `GET /api/memory/file?path=identity.md`. |
| `PUT /api/memory/file` | Required `path`; JSON `{text:string,sha256:string}`. Returns `{ok:true,...file}` after Core's lock, conflict check and atomic save. | 400 `invalid_memory_write` (body, text or sha256 invalid), `memory_write_empty`, `invalid_memory_path`; 404 `memory_file_not_found`; 409 `memory_conflict` (with current file); 413 `memory_file_too_large`; 415 `unsupported_memory_file`; 503 `memory_write_unavailable`, `memory_lock_timeout`; 502 `memory_write_unknown`; 500 `memory_write_failed` or `memory_browser_failed`. Example body: `{"text":"# Current work\n","sha256":"<64 hex characters>"}`. |
| `GET /api/memory/git` | Required `path` (empty root allowed). Returns `{path,commit:null|{hash,short_hash,author_name,author_date,subject}}`. Missing Git history yields `commit:null`. | 400 `invalid_memory_path`, 404 `memory_file_not_found`, 500 `memory_browser_failed`. Example: `GET /api/memory/git?path=identity.md`. |
| `GET /api/memory/backlog` | Accepts `q` (case-insensitive group ID or name), `limit=1..100` (default 50), and `cursor`. Returns `{items,nextCursor,summary,budgets}`. Each item has `sessionGroup,displayName,c4,count,firstAt,aged` and optional failure `reason`. `aged` is true once the Dream that should read the oldest pending message started more than an hour ago: Dream reads up to local midnight, so that is the first instant of the next local day at `memory_dream_hour` (default 8) in the workspace time zone. When the time zone or a Dream hour of 0-23 cannot be read, or the Dream time cannot be worked out, `aged` is true after 24 hours. While daily dreaming is turned off (as the supervisor reads `memory_dream_enabled`) no Dream is scheduled, so `aged` is false and counts are still reported. Counts are delivered conversations awaiting a Dream checkpoint. Rows describe groups with pending conversations or a failed read. Order is `aged` groups first, then count descending, oldest message ascending, then group ID ascending. Unknown count and time sort last. `summary:{groups,waiting,aged,unknown}` covers all listed groups before filtering and paging. | 400 `invalid_parameter` (with `error.param`) or `invalid_cursor`. 503 `unavailable` when the backlog cannot be read. Example `GET /api/memory/backlog?q=telegram&limit=50`. |

Backlog counts and oldest timestamps can be null. `budgets` is an object or null. Its `limits` map gives byte limits for reference indexes and `{maxChars,maxTokens}` for the identity and references startup files. `warnings` gives byte thresholds for indexes and `{chars,estimatedTokens}` for startup files. `checks` gives current usage and status for the two startup files. These fields report usage independently of runtime.

## Schedules

All reads allow read scope; all writes require admin and browser same origin. A schedule ID is an ASCII letter/digit followed by at most 127 letters, digits, `_` or `-`. Writes go through the scheduler CLI and return `{ok:true,data}`. A rejected CLI result becomes an HTTP error; an unknown outcome is HTTP 502 `scheduler_cli_failed` and must not be automatically repeated.

The list's 24-hour preview (`kpi.next24h`, `kpi.partialPreview`, and `timelineTasks` run times) may be reused for up to 60 seconds. A change to the instance time zone or an enabled task's scheduling fields refreshes the preview on the next request.

| Method/path | Parameters and result | Errors / example |
|---|---|---|
| `GET /api/schedules` | Collection under the [list API standard](list-api-standard.md). Filters: `status=all|enabled|paused|failed|completed` (default all; `enabled` is pending or running) and `target=<session-group ID>|origin`; `q` matches the task name only (trimmed, at most 64 characters, case-insensitive substring); `limit=1..100` (default 50), `cursor`, `include=total`. Filters and `q` are bound to the cursor. **Order:** by section — enabled, failed, paused, completed — then enabled tasks by `next_run_at` ascending and the other sections by `updated_at` descending, then task ID ascending; the cursor holds (section, that key, ID). **Target:** a task's delivery target is resolved as at dispatch: its `session_component` (or `reply_channel` when that is empty) is mapped to the namespace of the first session group of that component in the group snapshot, plus `session_group_name` when set; a task with neither column is `origin`. `target` selects tasks whose target is that group ID, in SQL before paging. Returns `{items,nextCursor,total?}` plus page fields `available,readAt,tz,kpi,daily7d,timelineTasks,counts`: `kpi`, `daily7d` and `counts` cover all tasks whatever the filters; `timelineTasks` lists every enabled task with a run in the next 24 hours as `{id,name,priority,nextRuns:{in24h}}`. Rows contain `id,name,promptSummary,promptTruncated,commandSummary,commandTruncated,timeoutSeconds,type,status,cron,intervalSeconds,nextRunAt,lastRunAt,updatedAt,priority,requireIdle,missThreshold,recent,nextRuns,target,reply,reenable`. `commandSummary` holds the first 200 Unicode code points of the script command or `null` for a prompt task. `commandTruncated` is true when the script command exceeds that limit. `timeoutSeconds` is the stored timeout in seconds or `null`, which means the 600-second default for a script and no script timeout for a prompt task. `recent` (last 12 results) is read only for the rows of the page. Without a scheduler database: `{available:false,items:[],nextCursor:null}`. | 400 `invalid_parameter` (with `error.param`), `invalid_cursor`; 503 `unavailable` (scheduler database, schedule previews, or the group snapshot for a group `target`). Example: `GET /api/schedules?status=completed&q=report&limit=50`. |
| `GET /api/schedules/preview` | `kind=cron|every|at`, `value`; optional `reenable=1`, `locale=en|zh`. Returns `{valid,runs?,text?,iso?,error?}`; invalid input is an HTTP error. | 400 `invalid_preview`, `invalid_cron`, `invalid_duration`, `invalid_time`, `reschedule_not_future`; 503 preview/timezone unavailable. Example: `GET /api/schedules/preview?kind=every&value=1h`. |
| `GET /api/schedules/:id` | Full task including `prompt`, full `command` (string for scripts and `null` for prompt tasks), `timeoutSeconds` (number or `null`, as in the list), recent executions and resolved delivery target; returns `{task}`. A script can have an empty `prompt`. A nonempty prompt gives the Agent instructions if the script fails. | 400 `invalid_task`; 404 `task_not_found`; 503 `scheduler_unreadable` for the scheduler database or `unavailable` for the run preview. Example: `GET /api/schedules/daily-report`. |
| `GET /api/schedules/:id/history` | Collection under the [list API standard](list-api-standard.md): `limit=1..100` (default 50), `cursor`. **Order:** `executed_at` descending, then execution ID descending; a cursor is valid only for the same task. Returns `{items,nextCursor}`; rows contain `id,status,executedAt,completedAt,duration,error`. | 400 `invalid_task` for malformed URL encoding, `invalid_parameter` (with `error.param`), `invalid_cursor`; 404 `not_found` (no such task or no scheduler database); 503 `unavailable`. Example: `GET /api/schedules/daily-report/history?limit=20`. |
| `POST /api/schedules` | JSON `{name?,prompt,schedule:{kind:"cron"|"every"|"at",value},priority?,requireIdle?,missThreshold?}`. Routing/delivery fields are not accepted by this form. | 400 invalid form/schedule; CLI validation errors. Example body: `{"name":"Report","prompt":"Summarize progress","schedule":{"kind":"every","value":"1h"}}`. |
| `PUT /api/schedules/:id` | Same editable fields, all optional. A supplied schedule replaces the schedule. | 404 missing task, 409 conflicting task state. Example body: `{"name":"Weekly report"}`. |
| `DELETE /api/schedules/:id` | No body. Removes the named task through Core. | 404 missing task; CLI rejection/unknown errors. Example: `DELETE /api/schedules/daily-report`. |
| `POST /api/schedules/:id/actions/pause` | No body. Pauses the named task. | 404 missing task; 409 invalid current state. Example: `POST /api/schedules/daily-report/actions/pause`. |
| `POST /api/schedules/:id/actions/resume` | No body. Resumes the named task. | 404 missing task; 409 invalid current state. Example: `POST /api/schedules/daily-report/actions/resume`. |

Schedule `nextRunAt`, `lastRunAt`, `updatedAt`, history `executedAt`/`completedAt`, every `runs[]`/`in24h[]` entry and `readAt` are ISO strings (or null where the source is unknown). Scheduler CLI write results project task `created_at`, `updated_at`, `next_run_at`, `last_run_at` and completion/failure fields to ISO too. `duration` is a millisecond duration and `intervalSeconds` is a duration in seconds. Cursor fields are opaque continuation values, not display timestamps.

## Settings and Credentials

| Method/path | Access, input and result | Errors / example |
|---|---|---|
| `GET /api/settings/pricing` | Read. Returns `{active,runtimes}`; `active` is the saved instance default and `runtimes` is keyed by the runtime IDs that support pricing. Runtime objects contain built-in model names, built-in prices (`defaultModelPrices`, and `defaultPriorityModelPrices` where a priority tier exists, otherwise null), effective model prices, priority prices where applicable, configured prices and fast-mode metadata. Prices use input/output/cacheRead/cacheCreation per million tokens. | Common read errors. Example: `GET /api/settings/pricing`. |
| `PUT /api/settings/pricing` | Admin. JSON `{runtimes:{[runtimeId]:{modelPrices?,priorityModelPrices?,fastModeMultiplier?}}}`. Only the fast-mode setting advertised for each runtime may be sent. Returns `{ok:true,active,runtimes}`. Claude multiplier can be null to restore default. Prices must be finite nonnegative numbers. A sent table replaces that runtime's saved table: rows equal to the current built-in price are not stored, and built-in models left out use the built-in price, so both follow built-in price updates. | 400 `invalid_pricing` / `invalid_request`; 500 save failure. Example body: `{"runtimes":{"claude":{"fastModeMultiplier":2}}}`. The single-runtime request format is removed. |
| `GET /api/settings/timezone` | Read. Returns `{tz,writable,read_only_reason,timezone_options,configured_tz_outside_table,restart_services,restart_status}`. `tz` is an IANA name or null. `timezone_options` is an array of `{tz:string,countries:string[],search_terms:string[]}` with supported names from the host's `zone1970.tab` plus UTC, or null if the table cannot be read. Search terms are legacy city names derived from the same directory's optional `zone.tab`. `configured_tz_outside_table` is true when a saved `TZ` is outside a readable table. The service list is advisory. | Common read errors. Example: `GET /api/settings/timezone`. |
| `PUT /api/settings/timezone` | Admin. JSON `{tz:string}`. A readable time zone table limits saves to its listed names plus UTC, subject to runtime recognition and the host's installed zone files. Saves instance `.env` without restarting services and returns `{ok:true,previous,changed,...settings}` with the GET settings fields. | 400 `invalid_timezone`, `timezone_unavailable_on_host`; 503 `tz_env_read_error` when `.env` cannot be read; 500 `tz_write_failed` when saving `.env` fails. A body that cannot be read also uses the `invalid_timezone` code rather than the common ones: invalid JSON returns 400 `invalid_timezone` and a body over 4 KiB returns 413 `invalid_timezone`. Example body: `{"tz":"Asia/Singapore"}`. |
| `POST /api/settings/timezone/actions/restart-services` | Admin. JSON confirmation required by the timezone restart action. Restarts only services identified as belonging to this instance. Returns `{ok:true,restarted,failed,restart_services,restart_status}`; failures carry the same fields. A confirmed service that is no longer running when its turn comes is skipped: it appears in neither `restarted` nor `failed`, and the request still returns 200. | 400 `confirmation_required` (body is not exactly `{tz,confirm:true,services}`, `tz` is not a valid time zone name, or `services` is empty, longer than the number of restartable services, or contains unknown or repeated names), `invalid_timezone` (`tz` is not in Dashboard's list of selectable time zones), `timezone_unavailable_on_host`; 409 `timezone_changed` when the saved timezone no longer equals `tz`; 503 `service_discovery_unavailable` (`restart_status:"unknown"`) or `tz_env_read_error`; 502 `restart_failed` when at least one service failed to restart (`failed` names them); 500 `restart_failed` for an unexpected failure (`restart_status:"unknown"`). Example body: `{"tz":"Asia/Singapore","confirm":true,"services":["scheduler"]}`. |
| `GET /api/settings/chat` | Read, including Fleet read proxies. Returns `{chat_allow_remote:boolean}`. This is the sole source of the remote chat/terminal visibility setting. | Common read errors. Example: `GET /api/settings/chat`. |
| `PUT /api/settings/chat` | Local password session only; local only (see Access). JSON `{chat_allow_remote:boolean}`. Returns `{ok:true,chat_allow_remote}`; disabling revokes remote chat/terminal access. | 403 `local_cookie_required` for any API key, admin included; 400 `invalid_chat_settings`; 500 `chat_settings_write_failed`. Example body: `{"chat_allow_remote":false}`. |
| `POST /api/auth/token` | Public credential exchange; requires `Authorization: Bearer <API key>`. Returns `{ok:true,token,expires_at,ttl_seconds,scope}`. The API key is not itself a data-access bearer token. | 401 `invalid_api_key`. Example: `POST /api/auth/token` with the key header. |
| `GET /api/keys` | Admin, including through Fleet. A list under the list API standard: `q` (matches the key name, case-insensitive), `limit=1..100` (default 50), `cursor`, `include=total`. Returns `{items,nextCursor,total?,counts:{active,revoked}}`; each item is `{name,scope,created_at,last_used_at,revoked_at,status:"active"|"revoked"}` (key material and hashes are never returned). Order: active keys before revoked ones, then `created_at` DESC, then key ID DESC. `total` counts the keys matching `q`; `counts` covers every key, whatever the search. | 400 `invalid_parameter` (with `error.param`) for an unknown, repeated or invalid parameter; 400 `invalid_cursor` for a cursor that is forged, from another search or from before a Dashboard restart (reload the first page); 503 `unavailable` when the key table cannot be read; common access errors. Example: `GET /api/keys?q=ci&limit=8&include=total`. |
| `POST /api/keys` | Admin, including through Fleet. JSON `{name,scope}`; `scope` is `read` (default), `admin` or a comma-separated permission list (see [API key scopes](#api-key-scopes)) and is stored normalized. Returns `{ok:true,key,plaintext_key}`. The key is shown once; the list is read again with `GET /api/keys`. | 400 `invalid_name`, `invalid_scope` (empty list or unknown name) or `duplicate_name` when the name already exists at validation; 403 `local_cookie_required` when an API key asks for `admin`; 409 `name_taken` if a concurrent insert wins the database unique constraint. Example body: `{"name":"restarter","scope":"groups.read,groups.control"}`. |
| `PATCH /api/keys/:name` | Admin, including through Fleet. JSON `{scope}` in the same form as creation. Changes an active key's scope and returns `{ok:true,key}`; the key's existing tokens follow on their next request. | 400 `invalid_name`, `invalid_scope`; 403 `local_cookie_required` when an API key changes a key to or from `admin`; 404 `unknown_key` (no active key of that name). Example: `PATCH /api/keys/restarter` with `{"scope":"groups.read,groups.control,groups.settings"}`. |
| `POST /api/keys/:name/rotate` | Admin, including through Fleet. Returns `{ok:true,key,plaintext_key}` with replacement material once; the scope is kept. | 403 `local_cookie_required` when an API key rotates an admin key; 404 `unknown_key`. Example: `POST /api/keys/reader/rotate`. |
| `DELETE /api/keys/:name` | Admin, including through Fleet. `permanent=1` permanently removes revoked keys with that name and returns `{ok:true,deleted}`. If any of those keys are admin, the entire removal requires a local password session. With no `permanent=1`, revokes the active key and returns `{ok:true}`. | 403 `local_cookie_required` when an API session revokes or permanently deletes an admin key; 404 `unknown_key`; 409 `must_revoke_first`. Example: `DELETE /api/keys/reader`. |
| `POST /api/keys/purge-revoked` | Admin, including through Fleet. Returns `{ok:true,purged}`. An admin API session purges only revoked non-admin keys. A local password session purges all revoked keys. | Common write errors. Example: `POST /api/keys/purge-revoked`. |
| `GET /login`, `POST /login` | Public password login form and submission (`application/x-www-form-urlencoded`, password, optional remember). Success redirects and sets the scoped secure session cookie. Failure renders HTML. | Invalid credentials/rate limit are rendered on the form. Example: `GET /login`. |
| `POST /logout` | Browser session logout; clears cookie and redirects. | Always clears the session, including when Origin is missing or mismatched; no same-origin precondition. Example: `POST /logout`. |

Remote views read `chat_allow_remote` from `GET /api/settings/chat` and hide the
Conversations and Observer tabs while it is false. A fleet Dashboard too old to
read it still shows the tabs, and their requests are refused with 403
`remote_chat_disabled`.

The API key routes return `last_component` (string or null) on each listed
item and each `key` metadata object. It names the most recent host component
to create, rotate, or change the key's scope via `api-key.js`. Owner scope
changes and rotations retain the mark. Revoking the marked key and creating a
replacement as the owner gives the replacement an empty mark.

## Device pairing

A device creates a request and displays the returned code. The owner opens the
Dashboard approval page and selects permissions from the device's request.
After approval, the device claims an ordinary custom API key and exchanges it
through `POST /api/auth/token`. The owner can change or revoke the key in
Settings or through the API key management routes.

| Method/path | Access, input and result | Errors |
|---|---|---|
| `POST /api/device-pairing` | Public. JSON `{clientName,deviceName,permissions}`. Each name is nonblank text, 1–64 characters. `permissions` is a nonempty array of known custom permission names. Example `{"clientName":"G2","deviceName":"Living-room G2","permissions":["conversations.read","conversations.send"]}`. Returns 201 `{ok:true,pairingSecret,userCode,verificationPath,expiresAt,interval:5}`. | 400 `invalid_parameter` with `error.param`, 401 `unauthorized` without a configured password, 403 `remote_chat_disabled` while the remote switch is off, 429 `pairing_limit` when the request table is full. |
| `POST /api/device-pairing/claim` | Public. JSON `{pairingSecret}`. Returns `{ok:true,apiKey,key}` on the first successful claim. The `key` metadata matches `POST /api/keys`. Its `device-<slug>-<4 hex digits>` name follows the existing API key naming rules and its scope contains exactly the approved permissions. | 409 `pairing_pending`, 403 `pairing_denied`, 404 `pairing_not_found` for an unknown secret, an expired request or a previous successful claim, 500 `failed_to_save_key` if the key could not be saved. |
| `GET /api/device-pairing/requests/:userCode` | Local owner and same origin. Returns `{userCode,clientName,deviceName,permissions,status,createdAt,expiresAt,remoteChatAllowed}`. `permissions` lists the requested permissions, `status` is `pending`, `approved` or `denied`, and both timestamps are ISO 8601, and `remoteChatAllowed` is a boolean. Example `GET /api/device-pairing/requests/BCDF-GHJK`. | 404 `pairing_not_found` for an unknown or expired request. |
| `POST /api/device-pairing/requests/:userCode/approve` | Local owner and same origin. JSON `{permissions}` with a nonempty subset of the requested permissions. Returns `{ok:true}`. | 400 `invalid_parameter` with `error.param:"permissions"`, 404 `pairing_not_found`, 409 `pairing_not_pending`. |
| `POST /api/device-pairing/requests/:userCode/deny` | Local owner and same origin. Send `{}`. Returns `{ok:true}`. | 404 `pairing_not_found`, 409 `pairing_not_pending`. |

All three review routes require a signed-in password session. API sessions
receive 403 `local_cookie_required`. A Fleet proxy request receives 403
`local_endpoint_not_proxyable`. Approval and denial apply only to pending
requests. The key is created at claim time.

The code is eight characters displayed as `XXXX-XXXX`. Lookup ignores case
and hyphens. Use the device's configured Dashboard URL, preserve its subpath
and append the relative `verificationPath`. For example, use
`https://example.com/agent-a/pair?code=BCDF-GHJK` for the base
`https://example.com/agent-a` and path `pair?code=BCDF-GHJK`.
Keep the `pairingSecret` and returned `apiKey` in private storage. Put only the
short code in the URL or QR code. The suggested claim poll interval is five
seconds. Requests live in memory, expire in ten minutes, and must be started
again after a Dashboard restart. The table holds at most ten unexpired,
unclaimed requests.

### Cross-origin device clients

Cross-origin clients can use `fetch` with `credentials: "omit"` for the two
public pairing routes, `POST /api/auth/token`, `GET /api/conversations` and
its GET subroutes, `POST /api/conversations/:id/send`,
`PUT /api/conversations/:id/read`, and `GET /api/stream?chat=1`. Use a Bearer
session token on authenticated API calls and read the chat stream with
`fetch` to supply the Authorization header.

Those methods and paths receive `Access-Control-Allow-Origin: *` and
`Access-Control-Allow-Headers: Authorization, Content-Type, X-Zylos-Locale`.
Matching OPTIONS preflights return 204 before sign-in. They list `POST` for
the pairing and token routes, `GET` for the chat stream, and `GET` plus the
write method the path accepts (`POST` for send, `PUT` for read) for
conversation paths. The list is not a route list: `GET` on a send or read path
still returns 404. Credentialed CORS is disabled. The local pairing
review routes use the same-origin session described above.

## Conversations

A local password session can access its instance's conversations independently of the remote chat switch. Cookie-authenticated writes require browser same origin. Direct API sessions require the remote switch and an admin scope or the corresponding custom permission. `conversations.read` covers conversation data and chat push, including external channels. `conversations.send` allows text to existing Dashboard conversations, including Origin and existing Mine drafts. A first send to a draft requires multi mode and promotes the draft to a conversation. For an API session with `conversations.send` and without admin scope, a nonempty attachments array returns 403 `insufficient_scope` with `required:"admin"`. Dashboard agents handle device messages with the same owner trust as messages typed in Dashboard. `conversations.mark_read` allows the read position to advance for Mine conversations. Other writes require admin, and draft deletion and its preview require the local owner. Fleet conversation reads and proxyable writes require admin at both instances. `GET /api/settings/chat` remains read-scoped because it exposes only the access setting.

Conversation IDs are opaque and must be URL-encoded; query parameters are validated per route. Take `items[].id` from `GET /api/conversations` (or `conversation.id` from draft creation). For example, Origin has ID `g:6F726967696E`, encoded as `g%3A6F726967696E`; the group key `origin` is not a chat conversation ID. Use the returned ID for subsequent conversation requests, with the same `tab` where supported. Message IDs come from `items[].id` in that conversation’s `/messages` response.

| Method/path | Contract and minimal example |
|---|---|
| `GET /api/conversations` | Optional `tab` (`mine` by default or `external`), `q`, `limit` (1–100, default 50), and `cursor`. Returns `{items,nextCursor,tz,deletionAllowed,summary?}`. Example `GET /api/conversations?tab=mine&q=work&limit=20`. |
| `PUT /api/conversations/pins` | Optional `tab` (`mine` by default or `external`). JSON `{ids:string[]}` replaces the complete set of pinned conversations for that tab and returns `{ok:true,ids}`. Use `[]` to clear the set. An identical replacement is idempotent. Example `PUT /api/conversations/pins?tab=mine` with `{"ids":["g:64617368626F6172643A776F726B"]}`. |
| `GET /api/conversations/:id` | Returns reconciliation receipt plus conversation metadata. Example: `GET /api/conversations/g%3A6F726967696E`. |
| `POST /api/conversations/drafts` | JSON `{displayName?}` → `{ok:true,conversation}` (201). Example body: `{}`. |
| `PATCH /api/conversations/:id` | JSON `{displayName}` → `{ok:true,conversation}`. Example body: `{"displayName":"Work"}`. |
| `POST /api/conversations/:id/send` | JSON `{content,retry?,attachments?,quote?,launchConfig?}` → `{ok:true,...receipt}`. Uncertain delivery is not safe to repeat automatically. Example body: `{"content":"Hello"}`. |
| `GET /api/conversations/:id/messages` | `tab`, `limit`, `cursor`, `direction` (`before` by default or `after`), and `recheckIds`. Mine supports `q` for message search and first-page `anchor=read` or `anchor=<messageId>` for an unfiltered page. Returns `items`, `nextCursor`, `afterCursor`, and `tz`. Anchored pages also return `readUpTo` and `unreadCount`. Example `GET /api/conversations/g%3A6F726967696E/messages?anchor=123`. |
| `PUT /api/conversations/:id/read` | JSON `{upTo:number}` advances the recorded read position for a `mine` conversation, including Origin. Returns `{ok:true,readUpTo}`. The ID must belong to that conversation's message page. Example `PUT /api/conversations/g%3A6F726967696E/read` with `{"upTo":123}`. |
| `GET /api/conversations/:id/status` | Optional `tab`; required `ids` is a comma-separated list of 1–100 distinct positive message IDs from `/messages` → `{items:Array<{id,direction,status,delivery_action,deliveryState}>}`. Example: after `/messages` returns an item with `id:123`, `GET /api/conversations/g%3A6F726967696E/status?ids=123`. |
| `GET /api/conversations/:id/activity` | `tab,subtask` → current conversation activity. `steps` can include `{kind:"commentary",at,text}`. A tool label summarizing several commands can include `count` and `more` (`files` or `commands`); labels do not carry command lines or output. Example: `GET /api/conversations/g%3A6F726967696E/activity`. |
| `GET /api/conversations/:id/questions` | Optional `limit=1..100` (default 50), `cursor`. Returns `{items,nextCursor}` with interactive questions for the stored conversation. Example: `GET /api/conversations/g%3A6F726967696E/questions`. |
| `POST /api/conversations/:id/answers` | JSON control answer payload validated against the stored question/control; returns `{ok:true,...receipt}`. Example: JSON `{interruptId,action,retry?}`, using the stored question/control action from the question response. |
| `GET /api/conversations/:id/uploads/config` | Returns `{maxUploadBytes:number,maxAttachments:number}` for a writable conversation. Example: `GET /api/conversations/g%3A6F726967696E/uploads/config`. |
| `POST /api/conversations/:id/uploads` | Multipart file upload → `{ok:true,id,name,size,mime,kind}` (201). Example: multipart field `file` containing one supported file. |
| `GET /api/conversations/:id/attachments` | Mine only. Requires `kind=image\|file`, accepts `tab=mine`, `limit` (1–100, default 50), and `cursor`. Returns `{items,nextCursor}`. Example `GET /api/conversations/g%3A6F726967696E/attachments?kind=image&limit=20`. |
| `GET /api/conversations/:id/attachments/:attachmentId` | Streams authorized file bytes with safe content type/disposition. Optional `thumbnail=true` serves an inline WebP when available. Example `GET /api/conversations/g%3A6F726967696E/attachments/<id>?thumbnail=true`. |
| `GET /api/conversations/drafts/:id/deletion` | Local-owner-only draft deletion preview. Here `:id` is the bare `conversation.localId` returned by `POST /api/conversations/drafts`, also available as `items[].localId` on draft rows in the conversation list. Do not pass the `d:`-prefixed conversation ID. Example: with `localId:"550e8400-e29b-41d4-a716-446655440000"`, `GET /api/conversations/drafts/550e8400-e29b-41d4-a716-446655440000/deletion`. |
| `DELETE /api/conversations/drafts/:id` | Local-owner-only; `:id` is the same bare `localId` used for the preview. JSON `{confirmed:true,operationId,cutoffId,interrupt?:boolean}` from the preview. An unbound draft has no running session to interrupt. Returns `{ok:true,...deletionResult}`. Example: `DELETE /api/conversations/drafts/550e8400-e29b-41d4-a716-446655440000` with the preview's confirmation values. Passing `d:<uuid>` returns 404 `chat_conversation_not_found`. |

A first send in a draft (`d:<localId>`) can include
`"launchConfig":{"runtime":"codex"}` or
`"launchConfig":{"runtime":"codex","model":"<model-id>","effort":"<effort-id>"}`.
An adapter that supports custom session models also accepts its model object.
Model and effort must be provided together. Selecting only a runtime uses that
runtime's current model and effort. Either form may add `credential`, a
credential id (or `builtin`) of that runtime, for example
`"launchConfig":{"runtime":"codex","credential":"a1b2c3d4e5f6"}`; Core checks
it when it prepares the session. A credential that no longer exists, belongs
to another runtime, is overridden by the engine's own settings on the machine or
cannot be read fails the send with `CREDENTIAL_NOT_FOUND`,
`CREDENTIAL_RUNTIME_MISMATCH`, `CREDENTIAL_OVERRIDDEN` or
`CREDENTIAL_UNAVAILABLE` as its reason, keeping the input. This requires multi-session mode and both
`conversations.send` and `groups.settings`. The message and overrides are
committed together. The receipt includes the normalized `launchConfig` when
supplied, and the draft detail's `conversation.pendingLaunchConfig` shows the
frozen selection during reconciliation (otherwise `null`).

While the first send is pending, retry with the original content and selection.
A changed request returns HTTP 409 `launch_config_mismatch`, with
`preserveInput:true` and the frozen `launchConfig`. A value of `null` means the first request had no
configuration. Omit the `launchConfig` field from the retry in this case.
A matching retry after activation using the original draft address returns the
first message ID. A different request on that address returns HTTP 409
`chat_conversation_started`. Sending a configuration to a `g:` address
returns HTTP 400 `launch_config_not_draft`. Configured sends in single-session
mode return HTTP 409 `not_multi`.

Dashboard validation of the submitted launch configuration, including its
shape and custom model encoding, returns HTTP 400 with
`error.code:"launch_config_invalid"`. Here `error` is an object. A Core
launch rejection after Dashboard validation returns HTTP 200 with the send
receipt. In that receipt, `error` is the string `launch_config_invalid` or
`launch_target_unavailable`. Both responses include `stored:false`,
`preserveInput:true`, and a separate `reason` with the underlying code.
`launch_target_unavailable` is returned only in the HTTP 200 receipt.
Other Core errors use the same receipt shape with their own code as the
`error` string.

Attachment thumbnails fit within 512 × 512 pixels without enlargement and
respect EXIF orientation. Animated images use their first frame. Files that
cannot be thumbnailed return the same 200 response as the original download.
Other query parameters, repeated parameters, and values other than `true`
return 400 `invalid_chat_parameters`. The Fleet proxy forwards the thumbnail
query and relays an older target's 400 response.

Draft deletion preview and confirmation return HTTP 503 with
`GROUP_DELETE_CORE_UNAVAILABLE` if the Core database cannot be opened. An
unsent draft can be deleted before Dashboard has a Core namespace binding.

Message items can include an optional string `displayContent` for a successfully unwrapped external inbound message. It contains Markdown with the quoted reply, current message and top-level `[MEDIA:…]` notices when present. Use it for display and localize the media notices as attachment labels. The stored `content` remains available for technical details. Dashboard, web-console and internal messages, outbound messages, and messages without a readable projection omit the field. Clients can fall back to `content` when the field is absent.

An outbound text message sent with `c4-send.js --attach` is stored in C4 with its files as trailing `[ATTACHED: <host path>]` lines. Message items never carry those lines: for every outbound text item, `content` is the stored text without its trailing run of up to ten such lines, and the files are listed by name in the item's `attachments`. On Dashboard rows these are the copies Dashboard linked at delivery, with `available:false` when the copy failed; on other channels they are name-only items with `available:false` and `external:true`. Previews, search and quotes likewise show only the file names. Inbound messages keep such lines as typed text.

A Dashboard reply sent through the agent's `<conversation-id>|msg:<id>`
route carries a `quote` object in message history when a newer owner message
in that conversation arrived before the reply. The object has `id`,
`direction`, `internal`, `timestamp`, `preview`, and `available`. Target
visibility follows the existing quote rules. BeforeSend rejects a
message-specific route before storing anything if it does not identify an
earlier Dashboard inbound message in the same conversation. Bare routes remain
available for proactive sends. Origin keeps its fixed routing.

On the Mine tab, admin credentials also receive `summary: {latest,unread_conversations}` for the whole tab, independent of search, cursor and page size. `latest` is null when no visible non-internal message exists, otherwise `{at,title,preview}`. `at` is the ISO 8601 timestamp of the newest incoming or outgoing message across Mine, including Origin. `title` and `preview` use the conversation list's display values. Drafts without messages do not contribute. `unread_conversations` counts conversations with at least one unread reply to their own Dashboard address. Existing remote chat access rules apply.

`GET /api/conversations`, `GET /api/conversations/:id/messages`, `GET /api/conversations/:id/status`, and `GET /api/conversations/:id/activity` read the optional `X-Zylos-Locale` request header. The exact value `en` selects English. An omitted header or any other value selects Chinese (`zh`). The locale controls server-generated preview text in list and message responses, including attachment labels and quoted-message previews. List searches also match unnamed conversations against the localized fallback title. Preview text for external inbound messages uses the extracted message body in conversation, message and quote previews. A wrapper with no readable body can yield an empty preview or an attachment label.

Messages with an attached [quotes block](../../comm-bridge/references/c4-receive.md#quotes-in-a-channel-message) show localized quote labels in the timeline. Previews show the sender's text and use a localized quote count when the body is empty or contains only mentions.

The list follows the [Dashboard List API Standard](list-api-standard.md). It returns the newest received message time as the row's ISO 8601 `stamp`, with the conversation ID as a unique ascending tie-breaker. If a conversation has never received a message, its first visible message sets the time. The latest eligible message supplies `preview`, `previewDirection` and `previewChannel` under rule 6.4. The string `previewChannel` is the message's original channel, which can differ from the conversation's `channel` when the message was hosted into the group. If no message qualifies, `preview` is empty and both fields are null. Received internal relays and tasks can set the sort time. Drafts in `mine` retain their own time and omit both preview metadata fields. Legacy history with an empty session group stays accessible by its `l:` message route but is omitted from the collection.

An external session group with only internal relays in its visible history appears in the collection and can be opened by its group conversation ID. The latest relay by C4 ID supplies the row's `stamp`, `preview`, `previewDirection` and `previewChannel` (`internal`). The message page uses the usual internal relay display, and a new relay can invalidate the external list.

In multi-session mode, a Dashboard-owned group with only internal relays in its visible history also appears in Mine and can be opened by its group conversation ID. The latest relay by C4 ID supplies the row's `stamp`. The timeline includes the relays. The row has an empty `preview`, null `previewDirection` and `previewChannel`, and `unreadCount: 0`. The group does not contribute to `summary.latest`. An internal relay pointing to a Dashboard-owned group that opens in Mine has `peerExists: true` and `peerChannel: "dashboard"` in its `internal` object. A group with only system, scheduler, or control rows is excluded.

In multi-session mode, ordinary Mine conversations use the session group recorded on each message for their timeline, preview and list time. Hosted messages stay in that timeline after hosting ends. Timeline rows carry their original `channel` and `endpoint_id`. External conversations show messages recorded under their own session groups.

In this mode, Origin uses messages at its own Dashboard address for the preview and list time, including in the Mine summary. For Origin and ordinary Mine rows, the latest eligible message in either direction supplies `stamp`, so an outbound reply can change the list order. Ordinary Mine previews skip internal relays and incoming scheduled task messages on every channel. In single-session mode and when the mode is unreadable, Origin uses the whole Origin group for the preview and list time. The Origin message timeline and its read anchor use the full history scope in either mode.

Message search uses the selected Mine timeline's scope. It matches a literal, case-insensitive substring of the message body, including displayed reply text. Attachment annotations and envelope metadata are excluded. `q` is trimmed, limited to 64 characters, and an empty value uses the ordinary timeline. As on the ordinary timeline, each search page lists message objects in ascending message ID order. The default `direction=before` starts at the latest matches and pages toward older ones. Reuse the same `q` and `tab` when paging, with `nextCursor` for the current direction and `afterCursor` to read newer matches. Example `GET /api/conversations/g%3A6F726967696E/messages?q=meeting&limit=20`. A nonempty `q` on the External tab returns 400 `invalid_parameter` for `q`.

A numeric anchor is a positive C4 message ID. Its page contains the target and nearby messages in timeline order, using the existing before and after cursors to continue in either direction. An anchor requires Mine, `direction=before`, and no cursor or nonempty `q`. A malformed, missing, or out-of-scope anchor ID returns 400 `invalid_parameter` for `anchor`. The read fields report the conversation's saved read position and unread count for either anchor.

Each attachment item has a string `id`, `name`, `mime` and `kind`, a byte count `size`, a boolean `available`, a numeric `messageId`, and an ISO 8601 `timestamp` (null if unknown). Items sort by message ID and then attachment ID, both descending. The list uses the latest linked message for an attachment and includes registered agent attachments whose messages have never been opened in history. Files the agent sent with `--attach` are included once Dashboard has copied them. Origin lists attachments at the Origin address. Use the existing download route when `available` is true. Videos are stored as files. A cursor is valid for the same conversation, tab, and kind. An external tab or missing kind returns 400 `invalid_parameter` for `tab` or `kind` respectively.

The unfiltered first `mine` page puts Origin first. Each tab shows its own pinned conversations before the ordinary rows on its unfiltered first page. Pinned conversations use the same time order and ID tie-breaker as ordinary rows. An integer `pinOrder` indicates that a row is pinned. Origin and pins do not use a slot or affect the cursor. Search trims and matches `q` case-insensitively against display names and session group IDs, up to 64 characters. It never searches message content. For nonempty `q`, all matches, including pins and Origin, take part in normal ordering, paging and limits. Matching pins retain `pinOrder`. Cursors must be reused with the same tab and trimmed query. After `invalid_cursor`, request the first page with those filters.

`PUT /api/conversations/pins` uses chat admin and browser same-origin checks. Pass unique IDs of established conversations belonging to the selected tab. Conversations whose visible history consists entirely of internal relays are eligible in External and in multi-session Mine. Origin, drafts, missing conversations, IDs from another tab, and duplicates are rejected as `invalid_chat_pin` (400). Malformed encoded IDs can return `invalid_chat_conversation` (400). Invalid write parameters return `invalid_chat_parameters` (400). Validation failures preserve the previous pins.

`mine` list rows, including Origin, carry an integer `unreadCount` capped at 100. The list and anchored history count only visible outgoing Dashboard replies after the saved read position at the conversation's own address. That address is `origin` in either session mode for Origin and the conversation's local ID for other Mine conversations. A reply address may include a `|msg:<id>` suffix on an ordinary conversation. Hosted messages and internal relays do not contribute. Drafts have `unreadCount: 0`. The existing `unread` boolean is true when `unreadCount` is greater than zero. After upgrading, existing messages start as read. An accepted send with a stored message ID advances the sender's read position to that ID. `PUT /api/conversations/:id/read` uses the access checks above, including the separate Fleet requirements. A valid lower position leaves the position unchanged. An invalid or unrelated message ID returns 400 `invalid_parameter` with `error.param: "upTo"`. An ID outside the `mine` conversation set returns 404 `not_found`.

The read anchor returns messages on both sides of the saved position, with up to half the page after it and earlier messages filling any remaining space. It uses the saved ID even if that message was removed. `unreadCount` uses the same address rule and cap as the Mine list. `nextCursor` reads earlier messages and `afterCursor` reads later messages. A first page without an anchor uses normal timeline paging and leaves out `readUpTo` and `unreadCount`. `anchor=read` is only valid without a cursor and in `mine`.

The list, messages, status and activity use the common error envelope with 400 `invalid_parameter` (includes `error.param`), 400 `invalid_cursor`, 404 `not_found`, or 503 `unavailable` as applicable. Existing access and other write error codes still apply. Authenticated requests to the retired `/api/chat/*` path family return 404. Chat settings stay at `/api/settings/chat`. Attachment downloads are binary. The existing `chat_messages_changed` hint also reports changes to the relevant tab's ordering, pins and read positions so clients can fetch current data.

## Mobile Push Targets

### POST /api/push-targets

**Access:** Local Dashboard login cookie and a [same-origin request](#same-origin-writes);
native clients send `Sec-Fetch-Site: same-origin`. **Body limit:** 64 KiB.

Send `{"token":"example-fcm-token","relay":"https://push.zylos.ai/v1/wake"}`.
`token` is a nonblank string of at most 4,096 characters. `relay` is a complete
HTTPS endpoint URL without userinfo. Dashboard registers the token
with that relay and the current login. Registering the same token again replaces
the relay and associates the token with the new login. Success returns HTTP 200
with `{"ok":true}`.

### DELETE /api/push-targets

**Access:** Same as POST. **Body limit:** 64 KiB. Send `{"token":"example-fcm-token"}`.
Success returns HTTP 200 with `{"ok":true}`, including when the token was absent.

Both methods return 400 `invalid_push_token` for an invalid token, 400
`invalid_json` for malformed JSON, and 413 `payload_too_large` above the body
limit. POST returns 400 `invalid_push_relay` for an invalid relay. The common
auth gate returns 401 `unauthorized` for missing or expired credentials or 403
`insufficient_scope` for a read or custom API session. An admin API session
receives 403 `local_cookie_required`. Cookie writes that are not
[same-origin](#same-origin-writes) receive 403 `same_origin_required`.

See the [mobile wake relay protocol](mobile-wake-relay.md) for the request that
Dashboard sends after a reply.

## Terminal Observer and History

**Access:** Read for observer status; Admin for every terminal-history route and live terminal resource. Read-scope callers can read observer status when remote access is enabled. All four terminal-history reads require admin at both the local and destination instances; read keys receive 403. Administration, terminal-size changes and leases require admin and browser same origin. `/observer/frame` and `/observer/stream` are lease-bound terminal resources, not read-key data APIs. Install/enable/disable/uninstall retain their existing coordinator semantics.

| Method/path | Contract and minimal example |
|---|---|
| `GET /api/observer/status` | Optional `session_group` (default Origin); returns installation/enable state, target/runtime/startup status and agent size. Example: `GET /api/observer/status?session_group=origin`. |
| `POST /api/observer/agent-size` | JSON size and optional `sessionGroup`; optional query `session_group`. Returns `{ok:true,...sizeResult}`. Example body: `{"cols":120,"rows":40,"sessionGroup":"origin"}`. |
| `POST /api/observer/install` | Installs/enables observer; returns `{ok:true,...publicStatus}`. Example body: `{}`. |
| `POST /api/observer/enable` | Enables installed observer; returns `{ok:true,...publicStatus}`. Example body: `{}`. |
| `POST /api/observer/disable` | Revokes leases/streams, disables observer; returns `{ok:true,...publicStatus}`. Example body: `{}`. |
| `DELETE /api/observer/install` | Uninstalls and revokes access; returns `{ok:true,...publicStatus}`. Example: `DELETE /api/observer/install`. |
| `POST /api/observer/leases` | Optional JSON `{sessionGroup}`; returns `{ok:true,...lease}` (201). The lease binds identity and target. Managed Origin/group targets support `claude`, `codex` and `agy` with the same validated tmux target and run identity checks. Example body: `{"sessionGroup":"origin"}`. |
| `POST /api/observer/leases/:id/renew` | Renews the same principal's lease → `{ok:true,...lease}`. Example: `POST /api/observer/leases/<id>/renew`. |
| `POST /api/observer/leases/:id/release` | Releases owned lease → `{ok:true,released:true}`; missing owned lease is idempotent. Example: `POST /api/observer/leases/<id>/release`. |
| `GET /observer/frame` | HTML terminal frame; `X-Observer-Lease` header required. HEAD is supported. Example: `GET /observer/frame` with lease header. |
| `GET /observer/stream` | WebSocket upgrade with the observer protocol and lease credentials. Query parameters are rejected. Example: connect to `/observer/stream` using the issued lease. |
| `GET /api/observer/history/sessions` | Optional `session_group` (default Origin), `limit` and `cursor` → `{items,nextCursor,runtime,current}`. Rows contain `id`, `kind`, `title` and ISO `updatedAt` or null, ordered by `updatedAt` descending then ID ascending, even across runtimes. `current` is a session ID or null and may refer to a later page. Example: `GET /api/observer/history/sessions?session_group=telegram%3Ateam`. |
| `GET /api/observer/history/entries` | Same group, required `session`, optional `internal=true\|false` (default false), `direction=before\|after` (default before), `limit` and `cursor`. First page opens at the newest entries or at `anchor=<entry-id>`. Returns `{items,nextCursor,afterCursor,updates}`. Example: `GET /api/observer/history/entries?session_group=origin&session=<id>`. |
| `GET /api/observer/history/content` | Same group, required `session,entry,field`, optional text `offset` → UTF-16 text chunk `{text,offset,next,total}` or binary bytes. Example: `GET /api/observer/history/content?session_group=origin&session=<id>&entry=o:0&field=text`. |
| `GET /api/observer/history/search` | Same group, required `session,q` (2–200 chars), optional `limit=1..200`, `before` and `internal=1` to include internal entries → `{matches:Array<{entry,snippet}>,before,hasMore}`. Example: `GET /api/observer/history/search?session_group=origin&session=<id>&q=hello`. |

Both lists use `limit=1..100` (default 50) and signed cursors bound to the group and, for entries, the session and `internal` filter. Unknown, repeated or invalid parameters return 400 `invalid_parameter` with `error.param`; invalid cursors return 400 `invalid_cursor` and the affected list silently retries without the cursor. An unreadable dependency returns 503 `unavailable`. There is no alternate legacy list format.

Entries are ordered oldest to newest within a page by transcript order: numeric source-record position and then the entry ID's numeric block index (an unnumbered block sorts first). The stable entry ID encodes both parts; a cursor is not a row offset. `nextCursor` reads older entries and is null when there are no more. `afterCursor` is always a signed position, including at the newest boundary or in an empty session. Pass it as `cursor` with `direction=after`; fewer than `limit` items means the reader has caught up for now. Forward reads also return `updates` for late replacements of already visible tool or outbound entries. `anchor` cannot be combined with `cursor`. The session list rescans discovery per request and the entry route still reads the scoped transcript; this change does not add an index or cache.

All four history routes validate group scope as in group detail. In single mode only Origin is valid; offline groups are available in multi mode using imported attribution and transcript files without acquiring a terminal lease. Entries, content and search use the session's recorded runtime. Antigravity scopes return an empty list because native transcript reading is not integrated. Unknown or out-of-scope sessions return 404 `not_found` for entries and 404 `session_not_found` for content/search. Content and search retain their original group errors (400 `invalid_session_group`, 502 `group_catalog_unreadable`). Search is a find-in-transcript operation, like Ctrl+F, not a collection list; it retains its own match and continuation format. Content retrieves text chunks or binary data, not a list.

Missing/disabled observer history returns 404. Rejected `/observer/stream` upgrades use the common JSON error envelope (including 401 `unauthorized`, 403 `same_origin_required` and 404 `not_found`); terminal stream failures close the connection after upgrade.

## Fleet

`GET /api/fleet` is a read-scoped status API. Configuration and probe routes are admin and local only (see Access). A remote request is authorized both on the local proxy and the destination. Fleet checks the remote `GET /api/instance` field `versions.zylos.installed` before opening its page or reading its other APIs. Versions before `1.0.0-beta.16` and peers that answer `/api/instance` with 404 show `health_reason: "version_unsupported"`. Direct Fleet page and API requests for these peers return 502 `version_unsupported`. An instance response whose version is missing, empty or unparsable, or whose body cannot be read, is a `bad_payload` failure and does not change an earlier version check. After a complete successful read, `timeout`, `conn_refused`, `unreachable` and `bad_payload` failures keep the last state and data until reads have kept failing for 30 seconds, counted from the first failure since that success; the first failure after that marks the machine `OFFLINE`. `last_seen` remains the time of the last complete successful read. `auth_failed`, `version_unsupported` and failures of a machine never read successfully apply immediately.

| Method/path | Contract and minimal example |
|---|---|
| `GET /api/fleet` | Read. Returns `{items,nextCursor,total?,summary,updated_at}` with self and remote status records. Ordered with this machine first, then the remote machines in registry order (see Machine order). Accepts `q` for name search and `name` for an exact match (zero or one row). A failed local snapshot or cost read returns 503 `unavailable`. For example, `GET /api/fleet?limit=8`. |
| `GET /api/fleet/agents` | Local admin. Returns `{items,nextCursor,total?,self:{name}}` in registry order (see Machine order). `q` searches names. A row contains `{name,base_url,key_masked,access,connection,latency}`. `access` is `"admin"` with a cached admin session, otherwise `"read"`. `connection.kind` is `unknown`, `pending`, `auth`, `version`, `down` (with `reason`), or `ok` (with `latency` in milliseconds or null). `latency.samples` contains `{at,ms}` probe samples. For example, `GET /api/fleet/agents?limit=8&include=total`. |
| `POST /api/fleet/agents` | JSON `{name,base_url,read_api_key}` → `{ok:true,agent:{name,base_url,key_masked,access}}` (200). Input is validated, then the destination is probed before saving; a failed probe does not reject the addition. `access` is `"admin"` or `"read"` when the probe established that API-session scope, or `"unknown"` when the probe failed (including invalid credentials or an unreachable destination). Validation returns 400 `invalid_name`, `reserved_name`, `duplicate_name`, `invalid_url` or `missing_read_api_key`; save failure returns 500 `failed_to_save_config`. Example body: `{"name":"worker","base_url":"https://worker.example/dashboard","read_api_key":"<key>"}`. |
| `PUT /api/fleet/agents` | Local admin. JSON `{order:[name,...]}` → `{ok:true,order}` (200). `order` must list every registered remote machine name exactly once (this machine is not registered and is not listed). The registry is saved in that order and both lists follow it. Any other `order` (a missing, unknown or repeated name, or not an array of strings) returns 409 `order_mismatch` and changes nothing; the client reloads the list and retries. Bad JSON returns 400 `invalid_json` and an oversized body 413 `payload_too_large`, as for `POST`; save failure returns 500 `failed_to_save_config`. Example body: `{"order":["worker-b","worker-a"]}`. |
| `POST /api/fleet/agents/test` | JSON `{base_url,read_api_key}` → `{ok:true,reachable:true,scope,version}`. Validation returns 400 `invalid_url` or `missing_read_api_key`. A failed destination probe returns HTTP 502 with `{ok:false,reachable:false,error:{code,message}}`; the code is `auth_failed`, `version_unsupported` or `unreachable`. Example: same destination/key as an add request. |
| `DELETE /api/fleet/agents/:name` | Removes the configured remote → `{ok:true}`. Returns 400 `invalid_name` for an undecodable name, 404 `unknown_agent` when no remote has that name, and 500 `failed_to_save_config` when saving fails. For example, `DELETE /api/fleet/agents/worker`. |
| `GET /fleet/:name/*` | Proxies allowed read routes/assets using configured credentials. Reads of local-only routes return 403 `local_endpoint_not_proxyable`. Deletion previews, session hosting, API key management, the [components and skills](#components-and-skills) routes and the [component sandbox](#component-sandbox) routes need an administrator (403 `admin_required`). Secret-bearing read responses are blocked with 502 `secret_leak_blocked`. Example: `GET /fleet/worker/api/settings/chat`. |
| `PUT`, `PATCH`, `POST`, `DELETE /fleet/:name/*` | Only explicit object-write allowlist entries are proxyable, with admin and browser same origin. Allowed writes include session hosting, API key management, the component update check, upgrade and uninstall, the component sandbox writes (`PUT /api/sandbox/components/:name`, `POST /api/sandbox/components/:name/restart`, `POST /api/sandbox/components/:name/switch`, `POST /api/sandbox/reload`, `POST /api/sandbox/gateway/restart`, `POST /api/sandbox/denied/:id/grant`), group display names, the machine avatar, marking a Mine conversation read, and deleting a group or draft (`DELETE /api/groups/:id`, `DELETE /api/conversations/drafts/:id`). Two refusals apply: a local-only route (see Access; reads and writes alike) returns 403 `local_endpoint_not_proxyable`; any other write outside the allowlist returns 403 `not_allowed_via_fleet`. Only the successful JSON responses for API key creation and rotation can relay their one-time `plaintext_key` (see Fleet response protection below). Example: `POST /fleet/worker/api/schedules/report/actions/pause`. |

**Fleet response protection.** Fleet blocks secret-bearing response headers and ordinary response bodies with 502 `secret_leak_blocked`. For a successful JSON object from `POST /api/keys` or `POST /api/keys/:name/rotate`, Fleet can relay the new API key once in the top-level `plaintext_key` string. Fleet serializes the validated JSON object for the caller. The rest of the object must pass the existing secret check, and the key value must not contain Fleet's upstream session token. The existing checks still apply to response headers, HEAD requests, and event streams.

Machine order: remote machines keep the order of the registry (`fleet.agents` in the Dashboard config). A new machine is added at the end; a deleted machine leaves the registry, so adding it again places it at the end. `PUT /api/fleet/agents` is the only way to change the order. A cursor carries the registry position, so a reorder between two page reads may repeat or skip a row.

Both Fleet lists accept `limit` (1–100, default 50), `cursor`, `q` (trimmed, case-insensitive name substring, up to 64 characters), and `include=total` (matching row count). A bad parameter returns 400 `invalid_parameter` with `error.param`. An invalid cursor returns 400 `invalid_cursor`. An unavailable source returns 503 `unavailable`. The client starts from page one if a cursor expires after a restart.

`summary` covers the whole fleet even when filters are active. It contains `count`, `counts:{busy,idle,stuck,offline}`, and `daily_cost` and `weekly_cost` (numbers, or null when no machine reports that tier). The Fleet wall reloads its current page after a `fleet` event and plays start/finish cues for machines on that page. Wall rows carry the current `link` observation and an `avatar_version` (string or null). A remote row uses the last version reported by the peer's instance API. Unset avatars and older peers without the field report null. Probe sample history is returned on the configured-machine list.

Self and remote records in `GET /api/fleet` include `chat` for admin password sessions and admin API keys. The value is the Mine conversation summary described above, or null when unavailable. Remote summaries use the registered Fleet token and the peer's remote conversation access setting. They use the peer's default locale. Read-scope and custom API keys receive records with the field omitted, including through the Fleet proxy. The `fleet` SSE event carries only the fleet status summary and timestamp.

Fleet rejects unknown agents with 404, invalid memory path queries with 400 `invalid_memory_path`, and upstream failures with 502/504. Suffix handling depends on the path:

- Encoded slash `%2F` (case-insensitive), undecodable percent encoding, and paths whose decoded/normalized suffix reaches a local-only endpoint (including through `..`) return 403 `local_endpoint_not_proxyable`.
- `/fleet/peer//api/...` bypasses API proxy dispatch and falls through to page serving: GET returns 404 plain text `not found`; POST returns 405 plain text `method not allowed`.
- Encoded `%2e%2e` reaching another route is not rejected as `local_endpoint_not_proxyable`; a write outside the explicit proxy allowlist returns 403 `not_allowed_via_fleet` with message "This change can't be made when opening another agent from the fleet".
- Encoded backslash `%5C` is forwarded unchanged in an otherwise allowed API request.

Other forbidden routes return 403. Same-version peers return the common JSON error envelope, which the proxy relays unchanged. Attachment, observer WebSocket and SSE relays keep their streaming content types.

## Push

### GET /api/stream

**Access:** Read for the ordinary stream. Chat subscriptions additionally use the existing chat-access rules (local owner or permitted remote chat access). The ordinary stream does not check the request method: `GET`, `HEAD` and `OPTIONS` need read access, and any other method (for example `POST`) opens the same stream after passing the common write check (admin scope, and same origin for browser cookies). A chat subscription (a request with the `chat` parameter) accepts only `GET`; any other method, including `HEAD` and `OPTIONS`, returns 404 `not_found`.

**Parameters:** no parameters for ordinary instance events. Chat opt-in uses `chat=1`, optional `chat_tab=mine|external` (default mine) and `chat_conversation` (an encoded conversation ID). Custom keys need `conversations.read` and the remote access switch. Repeated subscription parameters and legacy `chat_ids` are invalid. Response is `text/event-stream`.

An ordinary custom-key stream requires either `instance.read` or `groups.counts`. Initial events and later broadcasts follow the current scope. `instance.read` includes the full `instance` event with accounts, `groups.counts` includes `groups` and `history_changed`, `fleet.read` includes `fleet`, and `usage.read` includes `metric_update`. Read and admin preset keys receive all ordinary events.

Opening the stream samples current session state immediately. While at least one Dashboard stream is connected, session observations refresh every 2.5 seconds and are shared by Origin, group and Fleet projections. Closing the last stream stops periodic session reads. HTTP instance reads still sample on demand. Fleet reads use the shared observation cache while a stream is connected and force a fresh local observation when no stream is connected.

| SSE event | Data | Meaning |
|---|---|---|
| `instance` | Same object as `GET /api/instance` | Instance overview changed; also sent when the ordinary stream opens |
| `groups` | Same object as `GET /api/groups/counts` | Counts or running-list observations changed; fetch lists if needed |
| `fleet` | `{summary,updated_at}` as in `GET /api/fleet` | Remote or local Fleet changed. Fleet may be sent separately after instance and groups while its cost read completes. Fetch the current page if it is open. |
| `history_changed` | Existing history invalidation payload | Imported events changed |
| `metric_update` | Existing metric-update payload | A collector published a metric sample |
| `chat_*` | Existing chat subscription event payloads | Conversation data/activity invalidation |
| `auth_expired` | Existing expiry payload | Authorization expired; reconnect after authentication |

Fleet shows instance and group summaries only. It does not fetch Origin group detail, read Origin session metadata, or expose `model`, `effort`, `context_pct` or `new_session_threshold` on Fleet records. These observations remain in group detail and runtime settings. Single-session cards show only the actual state pill. Fleet records do not include current-action text or feeds; aggregate `BUSY` retains the Working label without implying a thinking or tool-activity observation. A known runtime authentication failure remains an error for a running-list row whose activity state is unknown. Its independent no-response count comes from `counts.running.flags.noResponse`; problem durations use `flags.noResponse.since`. Error precedence still keeps the summary categories mutually exclusive, so its no-response category can be smaller than the independent no-response count.

The self Fleet record's `daily_cost` and `weekly_cost` (in `GET /api/fleet`) use the same local-day windows and cost calculation as `GET /api/usage/summary`. The self record may reuse its own results for up to 30 seconds. A new instance-local day or a time-zone change reads them again immediately. Group usage reads query current data on every request.

Multi-session Fleet `group_summary` optionally includes `attention`, projected from the same observations as Overview. Supported kinds are `channel_send_failed`, `channel_restarting`, `start_failed`, `rate_limited` and `data_unreadable`. Items carry only applicable bounded text fields (`group`, `displayName`, `runtime`, `channel`, `service`, `reasonCode`, `source`), nonnegative `count`/`count30m`, and `until:string|null` (ISO UTC recovery time; null means unknown). Channel items have no group link. Group unreadability includes the group name/key and diagnostic reason; clients render reason text through text nodes. Existing running/counts/problems semantics remain unchanged, and older remote summaries without `attention` remain valid. Offline start failures use the existing filtered offline resource, including pagination; a failed read remains a diagnostic observation.

If the group catalog cannot be read, ordinary stream and Fleet retain known rows and publish counts with `listKnown:false`; they do not drop unrelated updates. Direct counts, offline and search reads retain their explicit catalog errors.

The ordinary stream does not emit `state_change` or `fleet_state`. Chat connection-limit exhaustion returns an explicit HTTP 429; it does not silently fall back to the ordinary stream.

The Dashboard reconnects an established conversation stream directly with its existing backoff after a database generation change or transport closure. An admission-status probe is needed only when a conversation stream fails before opening; a confirmed HTTP 429 selects the ordinary stream while the conversation subscription is retried later. Database absence alone keeps the existing stream open; restoration to a new generation resumes live updates through one application reconnect.

A `chat_ready` catchup hint remains pending when a metadata read is superseded by reselecting the same conversation. The existing polling scheduler immediately retries that hint for the still-selected subscription; a changed conversation or instance does not inherit it.

**Errors:** 503 `unavailable` if the initial snapshot event read fails for an ordinary stream; 400 `invalid_chat_subscription`, `invalid_chat_tab` or `invalid_chat_conversation`; 403 chat-access refusal; 429 `chat_connection_limit`; common read errors. After headers are sent, authentication failure is delivered through stream lifecycle/events rather than a new JSON response.

Example: `GET /api/stream` with `Accept: text/event-stream`.

## Implementation Navigation

- HTTP dispatch, instance projection and object action routing: [src/index.js](../src/index.js).
- Group states, flags, membership and pagination: [groups-api.js](../src/lib/workbench/groups-api.js).
- Group config/actions/runs/backlog/deletion: adjacent Workbench modules.
- Usage windows, attribution and pricing: [usage-api.js](../src/lib/workbench/usage-api.js), [cost-query.js](../src/lib/workbench/cost-query.js), [usage-series.js](../src/lib/workbench/usage-series.js).
- Components and skills: [components-skills/routes.js](../src/lib/components-skills/routes.js), [catalog.js](../src/lib/components-skills/catalog.js), [instructions.js](../src/lib/components-skills/instructions.js).
- Component sandbox: [sandbox/routes.js](../src/lib/sandbox/routes.js), internal channel [internal-channel.js](../src/lib/sandbox/internal-channel.js), [gateway.js](../src/lib/sandbox/gateway.js), [files.js](../src/lib/sandbox/files.js), [state.js](../src/lib/sandbox/state.js), shared profile rules [sandbox-profile.js](../public/js/wb/sandbox-profile.js).
- Readiness and push: [readiness.js](../src/lib/readiness.js), [sse.js](../src/lib/sse.js), [chat/stream.js](../src/lib/chat/stream.js).

Retired state/system/metric/Workbench group and usage paths are absent from the public API and return 404; callers must use the object APIs above. Fleet mixed-version reads do not fall back to retired state paths.

### Session hosting

`GET /api/session-hosts` returns the instance's session hosting settings. Access
requires a local Dashboard password session or an admin API session. Through
Fleet, both the caller and the registered upstream session must have admin
access. Browser-cookie `POST` requests require same origin (403
`same_origin_required`).

```json
{
  "items": [
    {
      "source_group": "multica:issue-12",
      "target_group": "telegram:topic-1",
      "source_display_name": "Release follow-up",
      "target_display_name": null,
      "attached_by": "telegram:topic-2",
      "attached_by_display_name": "Release coordinator",
      "attached_at": "2025-10-09T08:53:20.000Z"
    }
  ],
  "nextCursor": null,
  "allowlist": ["multica"]
}
```

Each active relationship lists its source, effective target, initiating group
and creation time. `source_display_name`, `target_display_name`, and
`attached_by_display_name` each hold the corresponding session group's saved
display name as a string, or `null` when the group has no saved name. Clients
can use `attached_by` as the initiating group ID when its name is missing.
The timestamp is an ISO 8601 UTC string or null. The
allowlist holds channel names whose attach notifications are muted. Relationships
are ordered by `source_group` ascending (binary order, unique primary key).
`q` searches the source or target group by case-insensitive substring (trimmed,
up to 64 characters). Use `limit` (1–100, default 50), `cursor`, and
`include=total` for the matching count, for example
`GET /api/session-hosts?limit=8&include=total`. A bad parameter returns 400
`invalid_parameter` with `error.param`, and an invalid cursor returns 400
`invalid_cursor`. If the store cannot be read, this list returns 503 `unavailable`.

`GET /api/session-hosts/channels` takes no parameters and lists the channel
component names registered in the local C4 database. Names appear once, in
alphabetical order. Channels already on the notification allowlist are included.

```json
{"channels":["dashboard","multica","telegram"]}
```

An unauthenticated request returns HTTP 401. Direct reads with a read-scope API
session return 403 `local_cookie_required`. Read-scope writes and all requests
with custom scopes return 403 `insufficient_scope`. An unavailable C4 store
returns HTTP 502 from the channel options route.

`POST /api/session-hosts` accepts a JSON object with one of these actions.

| Action | Additional field |
|---|---|
| `detach` | `group`, the source session group |
| `allow` or `disallow` | `channel`, the component name |

For example, `{"action":"detach","group":"multica:issue-12"}` ends the
relationship. The response is `{changed,allowlist}`, with a boolean `changed` and the current channel list. A change to the notification allowlist sends an owner
notice. Invalid input returns HTTP 400, failed access checks return 403,
and an unavailable C4 store returns 502.


## Speech capabilities (v1)

The local Dashboard session and admin keys may use both capabilities. Custom
keys and host components require `stt.use` or `tts.use` for the respective
capability. Host components may request these automatic permissions in
`SKILL.md`. Cookie-authenticated POST requests require same-origin requests.

### GET /api/capabilities/v1

Requires any capability permission. Returns one entry per allowed capability.
The fields on each speech capability describe its default provider. The
`providers` array lists the installed providers registered for that
capability in registry order. Each item follows the same metadata rules
and adds a boolean `default`. The array is empty when the capability has
no registered providers.

Available STT entries have `native`, `interim`, and `endpointing` in
`stream`. Available TTS entries have `native` in `stream`. Core emulates
streaming on batch providers.

```json
{
  "stt": {"available":false,"reason":"provider_not_configured","providers":[]},
  "tts": {
    "available":true,"provider":"local-speech","batch":true,"output_formats":["wav"],
    "voices":[],"max_chars":500,"instructions":"unknown","stream":{"native":false},
    "providers":[
      {"available":true,"provider":"local-speech","default":true,"batch":true,"output_formats":["wav"],
        "voices":[],"max_chars":500,"instructions":"unknown","stream":{"native":false}},
      {"available":false,"provider":"cloud-speech","default":false,"reason":"provider_unreachable"}
    ]
  }
}
```

Available STT entries carry `input_formats`, `languages`, `max_seconds`,
and tri-state `timestamps`. The input formats include
`audio/pcm;rate=16000`. Available TTS entries carry `output_formats`,
`voices`, `max_chars`, and tri-state `instructions`. Tri-state fields
default to `"unknown"`. A registered provider whose info is unreadable returns
`available:false`, `provider`, and reason `provider_unreachable` in its own
entry. Discovery reads provider info in parallel with a 5-second timeout
per read and caches successful info for 60 seconds.

### POST /api/capabilities/v1/stt/transcribe

Requires `stt.use`. Send raw audio with its MIME type in `Content-Type`.
Discovery reports the accepted formats. Core wraps mono signed little-endian
16-bit PCM at 16000 Hz as WAV. Optional query fields are `provider` (a
component name), `language`, `model`, boolean `timestamps`, and JSON
`provider_options`. For example, append `?provider=local-speech` to select
that provider.
The upload limit is `DASHBOARD_MAX_UPLOAD_MB` (default 20 MiB).

Example result

```json
{"text":"Hello","provider":"local-speech","warnings":[]}
```

The result may include `language`, `duration_ms` and `segments`.

### POST /api/capabilities/v1/tts/synthesize

Requires `tts.use`. Request JSON example

```json
{"text":"Hello","format":"wav","stream":false,"provider":"local-speech"}
```

Text must contain at least one non-whitespace character and is limited to 4096
characters and the provider limit. Optional parameters
are `provider` (a component name), `voice`, `language`, `speed`,
`instructions`, and `provider_options`. Both batch and streaming TTS
accept `provider` in the JSON body.
Format defaults to WAV. The result is raw audio with the provider's audio
Content-Type. With `stream:true`, the response is SSE with base64 PCM audio.

Across batch and streaming requests, omitting `provider` selects the
default. An explicit value must be a non-empty string. Core selects from the
installed providers registered for the requested capability. The speech
permission for that capability covers all of its registered providers.

`provider_options` is an object keyed by provider name. Core uses `provider`
for routing and forwards only the selected provider's options object, unwrapped. Caller
credentials are never forwarded. Batch calls time out after 120 seconds.
Responses with a selected provider carry `X-Zylos-Provider`. STT returns
warnings in the JSON body and batch TTS in the optional ASCII JSON
`X-Zylos-Warnings` header (array of objects with `code` and optional `field`).
CORS exposes both headers. Unsupported options may produce
`unsupported_option` warnings.

| Error | HTTP | Recoverable |
|---|---|---|
| insufficient_scope | 403 | false |
| provider_not_configured | 503 | false |
| provider_unreachable | 502 | true |
| provider_timeout | 504 | true |
| invalid_request | 400 | false |
| unsupported_format | 415 | false |
| input_too_long | 413 | false |
| rate_limited | 429 | true |
| quota_exceeded | 429 | false |
| provider_auth_failed | 502 | false |
| provider_error | 502 | true |

Speech errors use the Dashboard error envelope with a code, message and
recoverable flag. Permission failures use the existing insufficient-scope
error format.

An empty `provider` or a value of the wrong type returns `invalid_request`.
A name outside the capability's installed registry returns
`provider_not_configured` with the requested name in the message.
Unreachable providers, timeouts, and provider errors return the applicable
error for the selected provider. The request ends with that error.

### POST /api/capabilities/v1/stt/stream-ticket

Requires `stt.use`. Returns `{"ticket":"<opaque>","expires_in":30}`. Cookie
requests require same-origin provenance. The ticket may be used once before
expiry and is tied to the issuing principal.

### WS /api/capabilities/v1/stt/stream

Offer the WebSocket protocols `zylos.stt.v1, ticket.<ticket>`. The server
selects `zylos.stt.v1` and authenticates using the ticket only. The issuing
principal must retain `stt.use` throughout the connection.

The stream is available on the Dashboard TCP listener and on the component
`dashboard.sock` in both host and sandbox environments. For sandboxed
components, the gateway checks the component's `stt.use` grant and forwards
the upgrade to Dashboard. The ticket must match that component's principal,
and revoking the grant through the gateway closes the stream. Each sandbox
stream uses one Dashboard RPC slot until the connection closes. A failed
upstream handshake over the sandbox socket returns the Dashboard HTTP status
with an empty response body.

Send a JSON start event. Wait for `ready` before sending audio, `commit` or
`end`. Send binary 16 kHz mono signed 16-bit little-endian PCM frames
(maximum 64 KiB per message).

```json
{"type":"start","format":{"encoding":"pcm_s16le","rate":16000,"channels":1},"interim":true,"endpointing":"client","provider":"local-speech"}
```

Optional start fields are `provider`, `language`, `interim`, `endpointing`
(`client` or `auto`), and `provider_options`. The same selection and error
rules apply. Invalid or unregistered selections produce an `error` event
with `recoverable:false` and close the session. The `ready.provider` field
names the provider in use. Send `{"type":"commit"}` to end a segment and
`{"type":"end"}` to finish the session.

| Event | Fields |
|---|---|
| ready | session, provider, effective {native, interim, endpointing}, warnings[] |
| partial | seg, text |
| final | seg, text, start_ms?, end_ms? |
| warning | code, field?, message?, seg? |
| error | code, message, recoverable |
| done | text |

Each partial replaces the full text of its segment. Finals are immutable and
released in ascending segment order. Core emulates streaming by wrapping
committed PCM segments as WAV. Emulated sessions report interim false.
Emulated segment length is bounded by 60 seconds or the provider limit, with
a two-segment buffer. Native providers manage their own segment length.
Session length is bounded by 10 minutes and inactivity by 30 seconds.
Waiting for a batch call uses its own 120-second timeout.

### Streaming TTS events

For `stream:true` the synthesis response uses these SSE events.
The `start.provider` field names the provider in use.

| Event | Fields |
|---|---|
| start | format {encoding:"pcm_s16le", rate, channels}, provider, warnings[] |
| audio | seg, data (base64 PCM) |
| segment_end | seg, text |
| error | code, message, recoverable |
| done | — |

Batch-only providers are called per sentence. Core removes WAV framing and
checks that PCM rates and channel counts remain consistent. Failures after
response headers have been written are reported through the SSE error event.

## Inference capability (v1)

Use `POST /api/capabilities/v1/infer` with `infer.use`. Host components request
this automatic permission in `SKILL.md` and call `~/zylos/sock/dashboard.sock`
with `X-Zylos-Component: <component-name>`. Sandboxed components use
`/zylos/sock/dashboard.sock` through the gateway with the same permission.
Local sessions and admin keys can also call the route. Cookie-authenticated
POST requests require the same origin.

Discovery at `GET /api/capabilities/v1` includes `infer.providers` for callers
with `infer.use`. The built-in provider `core` comes first. Its `runtimes`
list reports each runtime's `available` status, with `default: true` on the
instance default and a `reason` of `runtime_unavailable` or `not_signed_in`
when unavailable. Its `models` list excludes unavailable runtimes, deprecated
models, and models requiring a newer installed CLI. Each Core model uses
`<runtime>/<model ID>` and carries `runtime`, `vision` (the runtime adapter's
declaration), and `efforts` (the supported values).

External providers follow in registration order and use the component name as
their ID. Their model IDs are the exact profile names in their provider
metadata, and their `efforts` arrays are empty. Each selectable model belongs
to one provider. Core reserves the provider ID `core`.

A provider is `available` when it has a selectable model. Core reports
`no_runtime_available` when all runtimes are unavailable or `no_models` when
its available runtimes offer no selectable models. An external provider can
report `provider_unreachable` or `no_models`. The top-level `infer.available`
is true when any provider is available. Otherwise its `reason` is
`provider_not_configured` without external providers, or the first provider's
reason when external providers are registered.

Core checks local sign-in state without a model call, using the runtime's
inference environment. Confirmed sign-out hides that runtime's models.
An inconclusive check leaves them selectable. Status commands have a
five-second timeout. Results are cached for 60 seconds. Credentials can
expire between discovery and inference.

Select a model with `provider` and `model`. Supply one listed `effort` when
the selected model has efforts and omit it when the list is empty. Runtime
requests ignore `max_tokens` and return the raw model ID as `backend`. For
JSON output, ask explicitly for a JSON object in the prompt. Runtime CLI
startup can take several seconds, so consider `timeout_ms` of at least 30000.

The `providers` array replaces the `profiles` discovery field from v1.2.2.
Requests containing `profile` return 400. Update consumers such as Desk v0.4.2
to use the new API when upgrading Core.

Runtime inference uses the owner's runtime account and retains per-caller
quotas. The instance-wide concurrency limit defaults to two and applies only
to runtime inference. Set it with `zylos config set infer_runtime_concurrency N`,
where N is a positive safe integer, or restore the default with
`zylos config unset infer_runtime_concurrency`. Each concurrent call uses
roughly one CLI process's memory. A full instance returns 429 with
`Retry-After: 1` before charging the caller's rolling limit.

Runtime inference usage counts toward **Other** in Dashboard once the CLI
exits successfully and the runtime decodes valid usage. It still counts if the
request subsequently times out, disconnects, or returns `output_not_json`.
CLI failures, timeouts or cancellations during execution, and decoding
failures can leave Dashboard totals lower than actual usage.

The CLI receives the base environment and the runtime adapter's declared
variables. Deployments that supply credentials only through session
environment additions may receive `provider_error`. Runtime inference
disables tools and MCP and starts in an empty temporary directory. It runs
without Core OS sandboxing, so a CLI that bypasses its tool restrictions can
access files available to the owner.

Send a JSON object up to 8 MiB with the provider ID and model ID.
Optional fields include a string `system`, a `messages` array, positive integer
`max_tokens`, and `response_format` with value `"text"` or `"json"`.
Each message has a string `role` and `content` containing a string or an array
of typed blocks. A text block has `type: "text"` and a string `text`. An image
block has `type: "image_base64"`, `media_type: "image/jpeg"` or
`"image/png"`, and a base64 `data` string. Use images with vision models.
The optional integer `timeout_ms` defaults to 15000 and accepts 1 through
60000 ms. This timeout covers the inference call itself. Provider metadata
lookup precedes it and has a separate 5-second timeout. Successful metadata
reads are cached for 60 seconds.

```json
{"provider":"model-provider","model":"fast-vision","messages":[{"role":"user","content":"Summarize this."}]}
```

A successful response has HTTP 200 and this shape.

```json
{"ok":true,"text":"Summary","backend":"local-model","latency_ms":40,"usage":{"input_tokens":8,"output_tokens":1}}
```

Core measures `latency_ms` and adds `json` by parsing `text` when the request
asks for `"json"`. Failures use the Dashboard error envelope. Malformed input
and oversized bodies return 400 `invalid_request` and 413 `input_too_long`
when handled by Dashboard. Permission failures use the existing access-check
error format. An unknown provider, runtime or model returns 404
`model_not_found` with `recoverable:false`. A known Core model returns 503
`provider_not_configured` when its runtime is unavailable or 502
`provider_auth_failed` when the local check confirms sign-out. Unreadable
metadata from the selected external provider returns 502
`provider_unreachable`. CLI execution failures return `provider_error`.
Invalid JSON output returns 502 `output_not_json`,
and an expired inference returns 504 `provider_timeout`.
Other provider errors follow the speech error mapping.

Core defaults to 30 requests per rolling minute and two concurrent requests
per authenticated caller. API keys always use the default. After reaching the
RPM limit, a 429 `rate_limited` response gives the seconds until another RPM
slot opens in `Retry-After`, rounded up. At the concurrency limit, it gives
`Retry-After: 1`. Back off for the indicated time. Dashboard restarts reset
the in-memory counters.

A component can request a quota in its `SKILL.md` frontmatter.

```yaml
sandbox:
  dashboard_api:
    - action: infer.use
      quota: { rpm: 60, concurrency: 2 }
```

Both fields must be integers. RPM accepts 1–600 and concurrency accepts 1–8.
Core ignores invalid quota requests. The owner approves a quota with
`zylos component access <name> grant infer.use --rpm 60 --concurrency 2`.
The next request uses the approved quota, stored on the `infer.use` grant
in the component profile. Run the grant command without flags to restore the
default or use `zylos component access <name> show` to see the effective and
requested values.

The provider protocol uses `GET /v1/info` with protocol 1 and
`infer: {batch:true, profiles:[{name, vision}]}`. Each profile
uses a boolean `vision`. Other profile fields are ignored.
Core sends the selected model ID as `profile` with the validated request
and an absolute Unix millisecond `deadline_ms` to `POST /v1/infer`. The provider response uses the success
shape above without Core's `latency_ms`. An unknown provider error is
reported as `provider_error`.
