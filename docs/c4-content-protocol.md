# C4 content protocol

Version 1. This is a C4 transport adapter, not the full ChatWeave streaming/message protocol. Definition and fixtures require Luna's acceptance before downstream use. Authority: `zylos-internal-docs` main `ed9c041` — `core/session-architecture/implementation-plan-p14-dashboard-chat.md` v0.3.1 and `core/session-architecture/dashboard-chat.md` v0.1.6 §3 (both at that SHA). Core baseline `6436b3e255d108f097d3863d43f88a2fc140d4dc`. ChatWeave semantics are pinned to [`5c4288338e2a6a50c236d06e51e346c080ae7141`](https://github.com/zz-howard/chatweave/tree/5c4288338e2a6a50c236d06e51e346c080ae7141), `docs/protocol.md` §§3, 4.8, 5 and its `schemas/v0.1/` definitions.

Host View and conditional-form extensions follow `zylos-internal-docs` main `74b653a`, `dashboard-chat-view-extension.md` v0.4. C4 remains version 1 and actions remain protocolVersion 0.1.

`CATALOG_SOURCE.chatweaveCommit` records the current source. The `diagram@1` addition follows its `schemas/v0.1/content-block.schema.json` and Dart Core diagram validation rules. Metric and diff validation is pinned to [ChatWeave e87443f](https://github.com/zz-howard/chatweave/tree/e87443f3d5cbf63f97a892de71b0dcb632a94c63). Frozen baseline fixtures remain at `03e69a4435ce2f4913ed28884509f3db64d6ebcf` to verify the existing component definitions.

## Framing and limits

The exact first line is `[C4-JSON]` followed by LF. Prefix bytes in hex: `5b 43 34 2d 4a 53 4f 4e 5d 0a`. No BOM, leading spaces, CRLF variant, code fence or search inside the content. Without that exact prefix, content is ordinary text, including ordinary JSON. The prefix is followed by one complete JSON **object**. Standard JSON whitespace is allowed before/after that object. A string/escape-aware depth scan finds its end; never use the last `}`. JSON syntax still goes through JSON.parse.

After JSON, only JSON whitespace or exactly one existing Core suffix is accepted:

```text
\n\n[C4] Status notification suppressed by cooldown while health=<health> reason=<reason>.
```

Here `\n` denotes LF bytes, not backslash characters. `health` and `reason` are nonempty strings containing no LF; spaces are allowed. The complete template is anchored at the end of content (apart from JSON whitespace), with its final period belonging to the template. Their values are diagnostic text, not a finite enum or guaranteed token. No extra prose, second JSON, repeated suffix or prefix-matching approximation is accepted. Source: `skills/comm-bridge/scripts/c4-store-delivery.js`, `markStatusNoticeSuppressed`. The writer defaults missing health to `unavailable` and missing reason to health; it appends only to eligible failed inbound records. Parsing ignores this annotation, preserving original C4 identity and `metadata.zylos.answerId`. It neither changes storage nor claims the notification was delivered.

Marked content, including prefix/JSON/any suffix, has a maximum of **65,536 UTF-8 bytes**, inclusive. Count bytes, not UTF-16 units or characters. The parser returns unmarked ordinary text unchanged regardless of its length, preserving existing history from every channel. The Dashboard channel BeforeSend hook separately enforces a 65,536-byte sending cap on both ordinary and structured content before storage; this is a sending rule, not a general history-reading cap. No truncation of structured content. Images/large data use existing references, not inline binaries.

`parseC4Content(content)` returns `{kind:'text',text}`, `{kind:'envelope',envelope,suffix,view,viewError?,unsupportedBlocks?}` or `{kind:'invalid',reason,fallbackText?}`. Invalid tagged content never becomes ordinary text and never exposes blocks or actions. After valid object framing, JSON syntax, suffix and byte-limit checks, an `invalid_envelope` result carries only the object's own `fallbackText` when it is a string of 1–16,000 Unicode code points; no other raw payload is returned. Dashboard displays that string literally as plain text with a small “部分内容无法显示” notice; IM projection appends the existing invalid-content/C4 marker to it. Because the text is shown as written, Dashboard messages and conversation previews may show attachment IDs the agent wrote into it (for example `diagram.png (attachment att_…)`); attachment IDs are not credentials, and a browser cannot fetch an attachment from an ID alone. Missing or invalid fallback text, non-JSON content and framing errors retain the existing error/C4-reference behavior. Unsupported envelope versions/kinds and malformed known block types remain invalid and cannot be answered. BeforeSend still strictly rejects unknown block types and the whole invalid envelope; no remote code is loaded.

### Unknown block types in stored ordinary messages

Historical parsing alone accepts an unrecognized block `type` in an otherwise
valid ordinary `kind: "message"` envelope. It keeps the original envelope and
adds `unsupportedBlocks: [{id}]` for those blocks;
the marker is a parser result, not a wire field. Fully supported results have no
such member. The unknown block must still have valid common fields: a block ID,
nonempty string type, supported schemaVersion (1 or 2), a nonempty own
fallbackText containing visible text and at most 2,000 Unicode code points, and the existing closed
member/status/metadata/data shape and resource limits. Complete blocks still
require object data; reason is allowed only for error status. Duplicate IDs,
invalid framing, byte limits, bad common fields and malformed known blocks
continue to invalidate the whole message. A known type's unsupported
schemaVersion does not become an unknown type.

Dashboard renders each marked block's own fallbackText as literal plain text,
without consulting its data, actions, citations or component callbacks. Known
siblings retain their normal rendering and order, and a valid View keeps the
unknown block's position. View validation/fallback rules are unchanged. Text
projection treats the partial message as a valid envelope: it uses the required
whole-message envelope.fallbackText and existing message/C4 references, with no
invalid marker or second text assembled from blocks.

This exception does not apply when any interruptId, questionSummary or interrupt
member is present, nor to answer/control envelopes. The whole question stays
strict even if the unknown block is merely a sibling of its interrupted block.
validateAnswer, saved-question reconstruction and question registration retain
their existing strict block rules. Submission parsing with `{submission:true}`,
findC4ContentError, BeforeSend and component validation reject unknown types as
before. The strict exported BLOCK_SCHEMA and sendable type list are unchanged.

## Parse result reason categories

These fixed functional values are part of the common parser contract. Classification checks content type, then prefix. Unmarked content returns text immediately; only marked content is checked for byte limit, framing/JSON syntax, suffix and envelope schema. A marked non-object is invalid_json; unmarked JSON is text.

| reason | Meaning |
| --- | --- |
| `content_type` | Input is not a string. |
| `content_too_large` | Marked UTF-8 content exceeds 65,536 bytes. Unmarked text is never invalidated by this reading limit. |
| `invalid_json` | Marked body is not one complete syntactically valid JSON object. |
| `invalid_suffix` | The complete object has neither JSON whitespace nor the exact known suffix after it. |
| `invalid_envelope` | Parsed object has an unsupported envelope version/kind, invalid common or known-block fields, an unknown block outside the historical ordinary-message exception, or inconsistent question/answer references. A qualified whole-message `fallbackText` is retained for plain-text display only. |

Invalid fixtures state expected reason explicitly; replacing one category with another must fail a test. These are parse categories, not new hook machine reason codes.

## Envelope fields

All fields below are case-sensitive. Unknown envelope fields are rejected. IDs follow ChatWeave message/interrupt IDs: `[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}`. Block IDs follow `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`. Action IDs use the former alphabet with length 8–128. IDs are opaque; schema does not allocate them or confer permissions.

| Field | Requirement / meaning |
| --- | --- |
| `version` | Required integer `1`; independent of upstream `protocolVersion:'0.1'`. |
| `kind` | Required `message`, `answer` or `control`. |
| `messageId` | Required ID for this immutable display/transport message; not a C4 row ID or hook correlation ID. |
| `fallbackText` | Required nonempty plain readable text, max 16,000 Unicode code points. Contains no host secrets; renderer must treat text as text. Question includes question plus waiting prompt. |
| `blocks` | Required on `message`, 0–64 ordered blocks; absent on `answer`/`control`. Unique block IDs. |
| `interruptId` | For a question: ID of the one open question; for answer/control: original question ID. Required on answer/control. |
| `questionSummary` | Required on questions and answers, nonempty max 500 code points. Generated/persisted as below; answer reads it from saved question, never trusts a client's replacement summary. |
| `interrupt` | Question only: `{blockId,reason,otherInput?}`. `reason` = `confirmation` for confirmation, otherwise `input_required`; `otherInput` boolean defaults true. Must reference an open interactive block. Present together with `interruptId` and `questionSummary`, or all absent. No runtime step/stream state is invented. |
| `action` | Answer only: original ChatWeave ActionRequest (below). |
| `metadata` | Message: optional object, maximum depth 6 including the metadata root (same counting as block data). `metadata.view` is split and validated separately as below; other metadata retains the same depth limit. Answer: exactly `{zylos:{answerId}}`, where answerId equals `action.id`. Not rendered/projected. Control: absent. |
| `control` | Control only: explicit host lifecycle record described below. |

C4 row ID locates authoritative storage; messageId locates a display message; interruptId locates a question; action.id/answerId identifies one accepted user intent. The fixed answer ID path is **`metadata.zylos.answerId`**. Reconciliation parses the envelope at this path after scoping rows by original group, channel and inbound direction, never full-text contains. No new C4 columns.

### Question summary generation

`makeQuestionSummary(envelope)` finds `interrupt.blockId`. Use the first nonempty text from that block's `fallbackText`, `data.prompt`, `data.title`, `data.purpose`, then the envelope `fallbackText`. Normalize consecutive Unicode whitespace to one ASCII space, trim, take the first 500 Unicode code points. The declared questionSummary must equal that generated result. Save it with the question and its constraints only **after** the authoritative C4 row is verified. The summary is not a reconstruction from the current agent context.

Answer fallbackText is generated by the host as `回答了 interruptId=<id>（问题：<questionSummary>）：<readable answer>`. The readable answer uses saved option labels, confirm/cancel words, saved field labels/values or literal freeText. It must represent the accepted payload. The parser validates structure; permission, pending-state, summary provenance and this readable rendering are checked against the saved question by the answering host. Core projection only reads fallbackText and safe references.

## Blocks: upstream shapes and host attachments

Blocks keep ChatWeave's `{id,type,schemaVersion,data,fallbackText?,metadata?,status?,reason?}` shape and limits. Existing types use schemaVersion 1; the host also accepts form_intent schemaVersion 2 as described below. Non-markdown needs fallbackText (max 2,000 code points). Status omitted means complete; pending/error follow upstream schema, but cannot be used to create an open question without complete valid question data. C4 never updates a stored message in place, so a pending block is final for that message; the complete content must be sent as a later message. `reason` only on error. Host attachment blocks are an exception: `x-zylos.image` and `x-zylos.file` always require complete `data` and allow only `status: "complete"` or an omitted status; pending/error attachment blocks are invalid. No arbitrary HTML execution, JavaScript callbacks, colors/layout recipes or invented action types.

| Presentation | Upstream type / principal data and constraints |
| --- | --- |
| Text | `markdown`: `{text}` (max 32,768 code points and 32,768 UTF-8 bytes, subject to whole-content byte cap). |
| Chart | `time_series`: `{xType,series,title?,xLabel?,yLabel?,yUnit?,format?,summary?}`, xType date/datetime/number/category, 1–6 series `{key,label,points,unit?}`, up to 500 `{x,y}` points; x string≤64 or number, y finite number/null. For xType date, x is a calendar day: a plain `YYYY-MM-DD` (recommended), or a date-time without an offset, keeps the day it writes; an instant (epoch milliseconds, or a date-time with `Z` or an offset) is shown on its calendar day in the agent instance time zone (`TZ` in that instance's `.env`), not the browser's zone. When the instance zone is unknown (`TZ` in `.env` empty, invalid or unreadable, or an older remote instance whose pages carry no `tz`), instants are read in UTC. A date that does not exist, or an instant outside the Date range, leaves that point out of the chart. Also existing `breakdown` (2–12 nonnegative parts) and `category_series` (1–24 points, finite number/null) keep their upstream schemas. No synthetic `chart` type. |
| Single choice | `choice`: `{prompt,options,selection?,minSelect?,maxSelect?,allowFreeText?,action,state?}`, default selection single; options 2–10 `{id,label,description?}`; selected payload exactly one known option. |
| Metric | `metric` v1: `{label,value,unit?,format?,previous?,delta?,assessment?,asOf?,description?}`. Value is a number, string of at most 64 characters, or null. Optional closed `previous` has the same value constraint and permits `label?` and `asOf?`. Temporal values use the shared date/date-time format. When a delta specifies direction, submission requires a positive value for up, negative for down, and zero for flat. |
| Diff | `diff` v1: read-only `{path,oldPath?,change?,title?,summary?,hunks,omittedRows?}`. Paths are 1–500 characters, change is added/deleted/modified/renamed, and omittedRows is an integer ≥1. Each of 1–50 hunks contains nonnegative integer oldStart/newStart and 1–500 rows. Closed rows are context with text, add with new, delete with old, or replace with old and new. Each line is at most 2,000 characters with no CR or LF. Submission checks the aggregate limit of 500 rows. HTML is literal text. |
| Diagram | `diagram`: `{steps,title?,direction?,groups?,summary?}`; 2–8 ordered steps `{nodes,id?,link?}`, each with 1–3 nodes `{label,detail?,icon?,highlight?}`. Node label 1–40 characters, detail ≤120; optional step ID uses the block-ID grammar. Direction defaults to vertical; horizontal with more than five steps is valid and renders vertically. Optional link `{arrow?,label?}` connects whole steps; arrow forward/both/none defaults to forward, label ≤40, omitted link is unlabelled forward, final link ignored. Up to 3 groups `{label,from,to}`, label 1–24; endpoints must name existing unique step IDs in wire order. Ranges are inclusive, may contain one step and must share no step. These ID/group semantics apply to stored history and submissions. Icons use only `^[a-z][a-z0-9-]{0,31}$`: unknown valid names are accepted with the icon omitted. |
| Multiple choice | Same `choice`, `selection:'multiple'`; selected IDs unique, 1–10 overall and within saved minSelect/maxSelect (defaults 1/options.length). |
| Confirmation | `confirmation`: `{title,severity,action,body?,details?,confirmLabel?,cancelLabel?,state?}`; severity normal/destructive. requiresConfirmation=true only on destructive confirmation. |
| Image/file | Host `x-zylos.image` / `x-zylos.file`, schemaVersion 1: closed `{attachmentId,nameSnapshot}`. ID uses `[A-Za-z0-9_-]{1,128}`; filename is nonempty, at most 160 Unicode code points. No path, URL, bytes, MIME or size. |
| Form | `form_intent`: `{fields,action,title?,purpose?,submitLabel?,state?}`; 1–12 fields. Field key `[a-z][a-z0-9_]{0,31}`, label, type and optional required/options/min/max/maxLength/unit/placeholder/help/defaultValue. Types text, multiline_text, number, integer, date, datetime, boolean, single_select, multi_select. Select fields need declared options; submitted values must meet saved fields, types, bounds and membership, with no unknown keys. |

Dashboard renders `metric@1` and `diff@1`; a diff block is read only and carries no action. Historical reads skip the metric direction and aggregate diff row checks.

Block data also retains upstream depth ≤6 (data root =1) and per-block 5,000 JSON-node limits.

For new sends and new answers, host procedural checks require unique choice option IDs, unique select option IDs and unique form field keys in both form versions. Choice bounds must be satisfiable: minSelect defaults to 1 and must be at least 1, at most the option count, at most maxSelect, and at most 1 for single selection. Explicit minSelect:0 is rejected. Field defaults must match the field type, numeric bounds and select membership; null defaults are rejected. Only number/integer fields may declare min/max, with min ≤ max. Non-select fields cannot declare options. These checks supplement the pinned upstream BLOCK_SCHEMA without changing it.

Required fields reject missing/null values, empty strings, strings containing only Unicode whitespace or default-ignorable characters (including zero-width characters), and empty arrays. The same presence check drives activeWhen.present. Zero and false are present; optional empty strings and arrays remain legal when their field type permits them.

The pinned upstream schema and protocol enumerate `format.style: "duration"` without defining a numeric unit. This adapter interprets chart duration values as **seconds**. Tables, chart axes and tooltips use readable `h`, `m`, `s` components (59 → `59s`, 3600 → `1h`, 5400 → `1h 30m`), omit zero components, and show zero as `0s`. Values are rounded to `maximumFractionDigits` (default 6) before splitting; negative values retain one leading minus sign. The formatter supplies its own unit labels instead of appending a chart/series unit. Destructive confirmations expose `data-severity="destructive"` and use the existing danger colors for the confirmation button in both themes; normal confirmations retain their ordinary appearance.

The table selects a supported host subset; it does not rename or redefine the complete upstream block catalogue. Other upstream or future blocks are read-only fallback/error in this version. Detailed per-field limits and interaction-state shapes are the pinned upstream schema; the shared validator embeds the selected definitions so Node and browser use one contract, without runtime network/dependency loading.

Interaction states retain upstream semantics: open (default), resolved, expired, cancelled, superseded. Resolved has exactly the suitable selected/outcome/values/freeText plus resolvedAt; cancelled requires a reason; superseded requires supersededBy. Server-ended states carry no user resolvedBy. Confirmation **cancel is a resolved answer**, not the cancelled state. These states describe saved display data, not Core execution gating. C4 does not patch old question rows; Dashboard overlays current question state.

## Host attachments

Agents send ordinary files to Dashboard with `c4-send.js --attach` (next
paragraphs); registration and blocks remain for placing an image inside a
structured message. Register a private copy on the target instance using Dashboard's attachment CLI,
then send its returned ID through the original reply route. Both block and message
fallbacks should contain the filename and the ID needed for later same-group
`resolve`. An ID is a reference, never download authorization.

Dashboard BeforeSend rejects attachment `data.path` with a registration hint
before closed-Schema validation. It then validates the whole envelope and reads
existing same-group records and files without copying, migrating, registering
questions or changing content. Unlinked references must be agent registrations
with age at least zero and strictly below 25 minutes. Linked user or agent copies
have no preparation expiry. Missing, foreign, unreadable, wrong-kind or expired
references require registration again on the target instance. Unknown data keys,
including URLs, are rejected. The shared `validateAttachmentData` checks this
closed data shape for rejection diagnostics; it does not validate or authorize
an envelope. Invalid unrelated blocks get the ordinary structured-content rejection and its hint, while
an incorrect destination must use the original reply route, including its
`--session-group` flag. At most 20 distinct references are accepted.
Read-only here means no business-data/media changes, initialization or migration.
SQLite may create WAL/shared-memory sidecars or update read-lock bookkeeping;
this is not a claim of zero physical filesystem writes. The reader must close
its connections and must not block the active writer or checkpoint. See
[SQLite read-only WAL access](https://sqlite.org/wal.html#read_only_databases).

After storage, Dashboard verifies the actual C4 row's ID, channel, endpoint,
group and content before using the existing idempotent attachment association.
A stored row with failed association must not be resent; history reads and the
watermark GC repair missed links. Neither envelope messageId nor a delivery
callback grants authority to link a different row.

Deploy the compatible Core readers and the local Schema served to fleet pages
before producing these new types. A known Schema with no renderer uses the
filename fallback. An older Core or page Schema invalidates the **whole** mixed
envelope, including existing history after rollback; stopping production does
not repair those old readers. When that reader supports invalid-result fallback text, it displays a qualified whole-message `fallbackText` literally with the invalid-content notice/marker, without rendering any blocks or actions. Otherwise it keeps its existing error display. The static component list continues to include
only renderers shipped by that Core. Attachment rendering belongs to the new
conversation page.

### Dashboard and `--attach`

Dashboard declares `c4_capabilities.attachments`, so a send with `--attach`
reaches it as one packet with `attachments` (see "Post-storage stdin delivery").
`c4-send.js` refuses `--attach` with `INVALID_ARGS` when the text, before or
after the BeforeSend hook, starts with `[C4-JSON]`, for every channel: the
`[ATTACHED:]` lines would follow the envelope and invalidate it. The hook sees
only the text, as for any channel.

After `acceptDelivery` verifies the packet against the row, Dashboard opens each
`path` again with Core's `openMediaSource` under Core's `mediaSourceRoots`, so
the same allowed directories and credential rules apply; checks the size against
`DASHBOARD_MAX_UPLOAD_MB` and that the file's first bytes still give the packet's
`kind`; and copies it into private storage as an agent attachment. Only after
every file is copied does one transaction link all copies to the row in
`chat_attachment_messages`; any failure removes the copies made so far. These
links are written only here: history reads and GC never link a file to such a
row, and a row without its links shows each named file as unavailable. A
repeated delivery of a row that already has its links does nothing. Two
deliveries of the same row may copy at the same time; the link transaction
checks again, keeps the batch linked first and removes the other copies.

A failed copy cannot undo the stored row. `send.js` then exits 1 with
`ATTACHMENT_COPY_FAILED`, naming the file and the cause and telling the agent
not to resend the text but to send the files again once the cause is fixed. The
text stays visible without its files. The hook cannot catch a file over
Dashboard's limit beforehand because it does not see attachments.

Dashboard splits an outbound text row with `splitAttachedLines(content)` from
the schema module, which returns `{text, files:[{path,name}]}` for the trailing
`[ATTACHED:]` lines (at most ten), on the server: the history response carries
the text as the message's `content` and the files by name, never the host path,
and previews, search and quotes do the same. On Dashboard rows the files are
the linked copies, in line order; on rows of other channels they are
unavailable name cards.

## Host View and conditional forms

Only messages may carry `metadata.view`. Parsing first separates it, then validates the base envelope and Content. A valid View is returned as `view`; absent View returns `view:null`. Bad or unknown View on legal Content returns `kind:'envelope'`, `view:null` and `viewError`, with `metadata.view` removed from the returned envelope. The recognized suffix is preserved byte for byte. Invalid base Content remains `kind:'invalid'`; View on answer/control is invalid. `validateAnswer` uses this same base boundary, so a bad layout does not prevent answering valid Content. Dashboard BeforeSend rejects any `viewError` before storage; consumers may retain the legal Content in its original order.

View is `{schemaVersion:1,root:<nodeId>,nodes:[...]}` with closed fields. Nodes require unique `id` and one of these shapes:

| type | Additional fields |
| --- | --- |
| stack | nonempty `children` ID array; optional `gap:'compact'|'normal'` |
| columns | `children` ID array; optional `layout:'balanced'|'sidebar'`; balanced has 2–4 children, sidebar exactly 2 |
| section | optional `header`, `body`, `actions` ID arrays; at least one child in total |
| block | `blockId` naming one complete block in the same message |

Node IDs use the block-ID alphabet and 64-character limit. All nodes must be reachable from root, with no cycle or multiple parents. Every Content block, including noninteractive blocks, may be referenced at most once. Unreferenced blocks remain available for consumers to append in original Content order. At most 128 nodes and semantic tree depth 6 (root counts 1); metadata depth also counts its root as 1. Flat children/slot arrays keep a legal leaf at metadata depth 6. No nested props/slots, partial references, repeat, arbitrary text, HTML, CSS, scripts or URLs.

`form_intent` schemaVersion 2 preserves v1 fields and adds optional `activeWhen` to each field. The condition is exactly one of `{field,eq:<nonnull scalar>}`, `{field,in:[<nonnull scalars>]}` or `{field,present:true}`. Referenced fields must exist and dependencies must be acyclic. `eq`/`in` require a scalar field and same-type constants; `in` has 1–20 items. A multi_select field supports only present:true; present:false is rejected. Presence uses the required-field check above, including rejection of whitespace/zero-width-only strings, but includes 0 and false.

`evaluateFormState(fields,values)` is exported by the same import-free schema module and returns `{activeKeys,errors}`. It validates definitions and evaluates dependencies in topological order; activeKeys retain original field order. An inactive source is missing for all downstream conditions even when values retains its old draft. The function does not mutate values or persist drafts. Invalid definitions produce errors; callers must not treat that result as permission to submit.

For v2 values, `validateAnswer` first rejects every submitted inactive key, including a key whose value is null, then validates active fields with the saved required/type/range rules. Unknown keys are rejected. C4 remains v1, Action remains 0.1, context still references the original message/block, and v2 requires no View. The v1 answer and freeText/otherInput rules remain unchanged. The static capability list still advertises only implementations shipped by this Core; accepting a v2 schema does not advertise a v2 renderer.

## Actions, answers and lifecycle controls

Only three upstream block actions: `choice.select`, `confirmation.respond`, `form.submit`. ActionSpec is `{type,target,requiresConfirmation?,expiresAt?}`; target matches `[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}`, ≤64 chars. It is a label chosen by the question's author, not a reference to a host registry: no handler registry exists. `validateAnswer` only requires a submitted action to repeat the saved question's type and target exactly, and the accepted answer returns to the original group's agent, which decides what to do. This module never runs a target or creates a business handler. `expiresAt` is carried as saved data only; no consumer displays it and `validateAnswer` does not compare it with the current time, so a late answer to an open question is still accepted.

ActionRequest is `{id,protocolVersion:'0.1',type,target,context,payload,clientTs?}`; context contains required messageId/blockId and optional conversationId. User/permissions/tenant are host-derived. `validateAnswer(action,questionEnvelope)` checks the saved type, target, context, open interrupt and payload. It does not authorize a user or perform conditional persistence.

| Type | Exactly one payload form |
| --- | --- |
| choice.select | `{selected:[known option IDs]}` or `{freeText}` |
| confirmation.respond | `{outcome:'confirm'|'cancel'}` or `{freeText}` |
| form.submit | `{values:{saved field key:value}}` or `{freeText}` |

freeText is nonempty, max 500 code points, only on an open interrupt whose otherInput is not false. For choice blocks, allowFreeText must also not be false: both flags must permit free text. The other-answer input follows the same rule. It is an answer, not a new chat message and is never interpreted as an option by schema. No new ID on timeout/retry; reuse the same action.id. Idempotent acceptance and concurrency remain Dashboard responsibilities.

### New submissions and historical display

`parseC4Content(content)` preserves the previous known-type Content acceptance rules for stored history, projections, fleet rendering and savedEnvelope reconstruction, with the ordinary-message unknown-type exception above. Saved questions and answers remain outside that exception. BeforeSend explicitly uses `{submission:true}` to apply the new host consistency checks. New answer validation is strict by default, including answers to reconstructed saved questions. An unanswered old question that fails these checks is unavailable for new answers.

For already-answered question overlays, the browser uses the historical parser and `validateAnswer(action,envelope,{historical:true})`, preserving old duplicate-ID questions and empty-string answers without marking their saved actions unavailable. The historical option is for display only; submission/retry and server acceptance still use strict validation. Stored answer messages continue to display their original fallbackText. View validation still degrades an invalid layout to legal Content plus viewError, including references to pending/error blocks; complete or omitted block status is allowed. BeforeSend rejects viewError, while answer validation remains independent of layout.

Only paused question overlays use strict definition parsing because only paused questions accept new answers. Stopped and superseded overlays retain their historical lifecycle without enabling controls. Historical v2 conditional forms also preserve the previous presence semantics: a whitespace-only source still activates a present:true dependent when validating an original answer for display.

Explicit `control` is **host lifecycle metadata**, not another ChatWeave ActionSpec:

- Stop: `{operation:'stop',messageId:<question display ID>}` with top interruptId. Closes that question; never fabricates `{outcome:'cancel'}` and does not stop the whole runtime.
- Replace: `{operation:'replace',messageId:<old question display ID>,replacementInterruptId:<new question ID>}` with top interruptId identifying the old question. New question must be separately registered and authorized by the host. No text guessing, automatic replacement by ordinary messages or implicit replacement on page close.

These serialize the existing upstream stopped/superseded lifecycle meanings for host persistence. They do not add a fourth block action, execute generation endpoints or implement state transitions here.

## BeforeSend wire

A channel's own SKILL.md frontmatter declares:

```yaml
c4:
  before_send:
    hook_id: example.check
    entry: scripts/before-send.js
    timeout_ms: 1500
  delivery: stdin
```

The component chooses a finite positive `timeout_ms` and declares one synchronous script with an entry relative to its source directory. Core requires [owner approval and session scope](component-hooks.md) before execution. The explicit `all` scope is available only for `session_start`, including legacy startup shards.

With an enabled sandbox profile, Core uses bubblewrap with read-only code at `/zylos/component` and writable data at `/zylos/data`. With a missing or disabled profile, Core uses a host subprocess in the component directory with a minimal environment. An invalid or unreadable profile, or an unavailable enabled sandbox, refuses execution. Both modes recheck the approved source digest before importing the entry and receive message content through stdin.

stdout has a 1 MiB cap. On overflow Core terminates the child and reports HOOK_INVALID_OUTPUT; simultaneous overflow/timeout reports HOOK_TIMEOUT. A signal Core sends for timeout/overflow is that cause, not an independent HOOK_EXEC_FAILED signal exit. stderr is not part of the wire; drain and discard it.

Input is exactly one JSON object on stdin:

```json
{"version":1,"hook_event_name":"BeforeSend","hook_id":"dashboard.content","request_id":"core-generated","invocation_id":"core-generated","request":{"channel":"dashboard","endpoint":"conversation_a","content":"original content","options":{"groupName":"conversation_a"}},"context":{"component":"dashboard","session_group":"dashboard:conversation_a","runtime":"codex"}}
```

Required top fields are those shown, including context (may be `{}`). request requires channel (nonempty string), endpoint (string/null), content (string), options (object: optional groupName string/wholeGroup boolean). Context allows optional nonempty component/session_group/runtime/session_id/run_id only; omit unavailable identifiers. Core creates correlation IDs; caller cannot override them. No new c4_id before storage; do not write a head/namespace to fill context.

Output is `{version:1,decision:'continue'}`, `{version:1,decision:'abort',message:<string>}`, or `{version:1,decision:'rewrite',content:<nonempty string>}`. Each shape accepts only its documented fields. `validateHookInput` and `validateHookOutput` validate the wire shape. `normalizeHookMessage(message)` replaces line breaks (CR/LF/U+2028/U+2029) with spaces, then takes the first **500 Unicode code points**. This normalization preserves the machine reason code.

When the Dashboard hook finds tagged content that `parseC4Content(content,{submission:true})` does not accept, and the failure is not one of the attachment cases above, its abort message is `Invalid Dashboard structured content: ` followed by `describeC4ContentRejection(content)`, which formats the first failure `findC4ContentError(content)` reports as one line `<path> [<code>] <message>.`, for example `Invalid Dashboard structured content: /blocks/0/data/action/type [enum] must be one of "choice.select", "confirmation.respond", "form.submit".`

`findC4ContentError` returns `{code, path, message}` for the first failure in validation order, or null when `parseC4Content(content,{submission:true})` accepts the envelope (View metadata excluded). It always applies the send-time checks and runs the same code as that parser, so the two cannot disagree about acceptance. `path` is a JSON Pointer into the envelope, shown as `(root)` when empty (framing failures). `code` is the failing keyword of the embedded schema (for example `required`, `enum`, `const`, `type`, `pattern`, `maxLength`, `additionalProperties`, `anyOf`, `oneOf`, `not`; `finite` for a non-finite number), or a host rule: framing reasons (`marker`, `content_type`, `content_too_large`, `invalid_json`, `invalid_suffix`), `uniqueBlockId`, `interactiveBlock`, `derivedSummary` (with the derivation rule: fallbackText, then prompt/title/purpose, then envelope fallbackText; normalize whitespace; at most 500 characters), block limits `maxNodes`/`maxDepth`/`maxBytes`, the v2 form definition reasons from `evaluateFormState` (located by field position), and the send-time consistency checks: `uniqueOptionId` (`/blocks/<i>/data/options/<j>/id` or `/blocks/<i>/data/fields/<k>/options/<j>/id`), `minimum`/`selectionBounds` (`.../data/minSelect` or `.../data/maxSelect`), `duplicate_form_field` (`.../fields/<k>/key`), `optionsNotAllowed` (`.../fields/<k>/options`), `boundsNotAllowed` (`.../fields/<k>/min` or `/max`), `boundsOrder` (`.../fields/<k>/max`) and `invalidDefault` (`.../fields/<k>/defaultValue`). Envelope members such as a missing `questionSummary` or a wrong `interrupt.reason` get their own path (`/questionSummary [required]`, `/interrupt/reason [enum]`). For `required`, the path names the missing member. The hint never repeats submitted values or keys: paths contain only schema member names and array positions; an `additionalProperties` failure points at the containing object and lists the allowed property names; a value reached through an `additionalProperties` schema (form answer values) is reported at its parent object; `enum`, `const`, `pattern` and limit messages show only schema constants. It is a hint: `parseC4Content` still decides acceptance. Like every hook message it then passes through `normalizeHookMessage`; these lines stay under 500 code points. Oversized content is rejected earlier with its own size message. A bad View is rejected separately as `Invalid Dashboard view: ...`.

Core maps a successful abort to `HOOK_ABORTED` and a missing or stale approval to `HOOK_APPROVAL_REQUIRED`. Invalid declarations and output produce `HOOK_INVALID_OUTPUT`. Spawn, nonzero exit, and signal failures produce `HOOK_EXEC_FAILED` regardless of stdout. `HOOK_TIMEOUT` takes priority. A successful continue or rewrite permits delivery with the original or replacement body. For a normal abort, stderr includes `HOOK_ABORTED <normalized message>` and the machine response includes the reason and message.

## Channels without envelope support

After BeforeSend, Core reads [the channel's content capability](component-hooks.md#structured-content-capability)
for a message beginning with `[C4-JSON]` and a newline.

- `envelope` delivers the original envelope.
- `markdown` joins the Markdown blocks' text and the other blocks' fallback
  text in order, separated by blank lines. It uses the whole envelope's
  `fallbackText` for questions, answers, controls, and empty projections.
- An omitted declaration delivers the whole envelope's `fallbackText`.

For projection, Core validates the envelope with the submission parser.
An invalid envelope with a usable whole-message fallback delivers that
fallback. Otherwise Core returns `STRUCTURED_CONTENT_INVALID` before
recording the message or starting the sender. A valid projection retains the
recognized status suffix. Core delivers the projection through the caller's
ordinary text path, including its existing attachment checks. The component
parses the result the same way as other text it receives. The C4 audit row
keeps the original envelope as accepted by BeforeSend. The `c4-send.js` CLI
prints a hint on stderr after a successful projected send.

## Post-storage stdin delivery

```json
{"version":1,"c4_id":123,"channel":"dashboard","endpoint_id":"conversation_a","session_group":"dashboard:conversation_a","content":"original content"}
```

All six fields are required; the only optional extra is `attachments`, described below. c4_id is a positive safe integer or canonical positive decimal string up to SQLite signed 64-bit max. A channel that runs on the host, such as Dashboard, reads the authoritative row by c4_id and verifies id, channel, endpoint_id (string/null), session_group and original content **exactly** before registration. A sandboxed channel cannot: its sandbox offers no C4 row lookup and does not mount this module. It relies on the packet Core wrote to the stdin of the sender Core started, and may still use c4_id as a key. `validateDeliveryPacket(packet,row)` is a pure comparison; no C4 connection, lookup, mutation or question registration. A mismatch in any field returns false. Compare the raw stored content including any known suffix; do not compare a reserialized or projected value. No row means no registration. Existing channels' argv delivery is untouched by this module.

A channel that declares `c4_capabilities.attachments` (see [component hooks](component-hooks.md#attachment-capability)) receives files sent with `c4-send.js --attach` in the same packet:

```json
{"version":1,"c4_id":124,"channel":"example","endpoint_id":"peer","session_group":"example:peer","content":"Here is the report.","attachments":[{"kind":"file","path":"/zylos/data/.c4-outbound/<id>/report.pdf","name":"report.pdf"}]}
```

`attachments` holds 1–10 closed objects `{kind,path,name}` in the order the files were given: `kind` is `image` or `file`; `path` is the normalized absolute path (no empty, `.` or `..` segment) of the file the component can open (the staged copy for a sandboxed component, otherwise the checked host file with links resolved); `name` is the file name of the path the caller passed, never containing `/` (for a link this is the link's name, which can differ from the resolved file's). `content` is the text alone, possibly empty. The stored row is that text, then a line break if the text is not empty, then one `[ATTACHED: <host path as the caller passed it>]` line per attachment in the same order, so the row never shows a staged path and the recipient never sees a host path.

A sandboxed component cannot see host paths, so Core stages each file at
`~/zylos/components/<component>/.c4-outbound/<id>/<file name>` on the host,
which the component sees as `/zylos/data/.c4-outbound/<id>/<file name>`. Staged
copies are removed after one hour. Copies of a send that is refused or never
starts, and of any part whose sender fails or that is not sent, are removed at
once. If staging fails, the send fails `MEDIA_STAGE_FAILED`.

With `attachments` present, `validateDeliveryPacket` compares the row against exactly that shape instead of comparing `content` directly, and also checks each attachment against its `[ATTACHED:]` line: the last path segment of the line equals `name`, and a path inside the staging directory `/zylos/data/.c4-outbound/` must be exactly a copy's path, `/zylos/data/.c4-outbound/<32 lowercase hex>/<name>`. Without `attachments`, the comparison is unchanged. Being a pure comparison, it cannot tell whether an unstaged `path` holds the file the row names, since links were resolved before delivery. A component that publishes the file (turns it into a public URL or route) or registers it to serve later must first open `path` itself and check it against its own allowed locations. A component that only uploads the file to its platform needs no such check.

## Browser delivery and consumers

`skills/comm-bridge/scripts/c4-content-schema.js` is one ESM file with **zero imports**, using only standard JavaScript/Web globals. Node and browser import these same bytes. Public exact alias `/_assets/chat-schema.js` maps only this file; it does not expose the scripts directory. The client adapter at `/_assets/js/wb/chat-blocks.js` imports `../../chat-schema.js`, so root, base and fleet prefixes stay local and are not doubled. A missing source file fails rather than using a copied schema.

The schema machine-data region is generated from `skills/comm-bridge/scripts/c4-component-catalog.js` by `node scripts/generate-component-catalog.js`; edit the catalog rather than the generated region.

Each implemented component has a `description` (what the block is) and a `useWhen` (when an agent should choose it; for example a chart only when enough data points exist, with one or two sentences explaining the takeaway and no invented values). Both reach agents through the generated model instructions, where each component lists `When to use`, and through the Dashboard `components.js list --json` output. `components.js validate [<file>|-] [--json]` checks one message, read from the file or stdin, with `findC4ContentError` and then the View rules of `parseC4Content(content,{submission:true})`, so it accepts exactly what BeforeSend's content checks accept, exits 0 when valid and 1 otherwise, and prints the formatted error (or with `--json`, `{ok:false,error:{code,path,message}}`); content without the C4 marker fails with code `marker`. It does not check attachment registration or reply routing, which only the send-time hook can see. Each inbound Dashboard message delivered live to the agent (not the session-start history) carries, after its content and before the reply-via line, a one-line reminder, `Prefer a Dashboard component over plain text whenever one fits: node <components.js> list --json`. This guidance is advisory; the parser remains the only acceptance authority.

Fleet pages use the local Dashboard's schema source, not the remote instance's code. Unsupported envelope versions degrade to the existing whole-message fallback/error without actions; unknown ordinary-message block types use only their own fallback text while known siblings remain available. Do not fetch remote schema or execute remote components.

Consumers share parse results: hook rejects invalid tagged content; projection emits only fallback and safe references; registration/reconciliation use validated IDs and the authoritative row; rendering supplies whole-message fallback/error without actions for invalid content, or inert per-block fallback for the historical unknown-type exception. Projection, persistence, access control, runtime hooks, migrations and UI rendering are separate tasks. This definition does not activate structured production.

Fixture contract: `test/fixtures/c4-content-protocol.json` contains literal valid/invalid content, action/payload checks, wire and delivery examples. Boundary-sized Unicode cases are generated in tests to keep the fixture reviewable. Tests directly import the module; no source evaluation, patching, or test-generated negative mutation.
