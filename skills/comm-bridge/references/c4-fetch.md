# c4-fetch.js — Fetch Conversations

Retrieves the last checkpoint summary and conversations within a specified id range or from a point in time.

## Usage

```bash
~/zylos/.claude/skills/comm-bridge/scripts/c4-fetch.js --begin <id> --end <id> [--group <session group>]
~/zylos/.claude/skills/comm-bridge/scripts/c4-fetch.js --since <duration|datetime>
```

Message IDs are shared by all session groups, so an ID range can contain other groups' messages. `--group` keeps only the rows of that session group and shows that group's own last checkpoint summary, never the global one; when the group has no current checkpoint, no summary is shown.

`--since` accepts:
- a relative duration in minutes, hours or days: `30m`, `6h`, `24h`, `1d`
- a datetime: `2026-06-04`, `2026-06-04 12:00`, `2026-06-04 12:00:00`, optionally with `T`, milliseconds and a `Z` or `±HH:MM` offset (`2026-06-04T20:00+08:00`, `2026-06-04T12:00:00.000Z`)

A datetime without an offset is UTC, like the conversation timestamps in the output. Conversations at or after that time are returned. `--since` cannot be combined with `--begin`/`--end` or another fetch mode such as `--unsummarized`. Like `--begin`/`--end` without `--group`, it covers all session groups and shows the global last checkpoint summary. With `--json`, the result is `{checkpoint, since, rows}`.

## Unsummarized Export

`--unsummarized [--group G] [--after ID] [--up-to ID] [--limit N] --out FILE`
writes exactly the direct output to a new private file (0600). Stdout carries
its absolute `path`, `count`, `firstId`, `lastId`, `bytes`, and `sha256`. Use a
private directory for exports and read large files in bounded byte ranges.

## Absorbed Messages

Messages absorbed by a session-mode switch are read by the switch's run ID
(see [Handoff Follow-up](handoff-follow-up.md)):

```bash
c4-fetch.js --absorbed --run-id <uuid> --summary [--scope-after <scope>] [--limit N] [--json]
c4-fetch.js --absorbed --run-id <uuid> [--group <scope>] [--after <id>] [--limit N] [--json]
c4-fetch.js --absorbed --run-id <uuid> --id <id> [--field text|endpoint] [--out <file>] [--json]
```

- `--summary` lists scopes with `count`, `firstId` and `lastId`, 50 scopes per
  page by default (maximum 200). Continue with `--scope-after` set to the
  returned `nextScope` until it is `none`.
- Without `--summary` or `--id`, items are paged 20 at a time by default
  (maximum 100); `--group` keeps one scope. Each item shows its `reply:`
  command and the first 300 characters of its text. Continue with `--after` set
  to the returned `next` value until it is `none`.
- `--id` returns one message's complete field; text output ends with an `end`
  line. `--field text` (default) is the projected text; `--field endpoint` is
  the original routing field. `--out` writes that field to a new file and refuses
  to overwrite an existing one.
- Summary, page and `--id` options cannot be mixed. An `--id` that is not in
  the run fails with `ABSORBED_NOT_IN_RUN`.

## Output

Outputs to stdout:
1. Last checkpoint summary (if exists; the group's own with `--group`)
2. Formatted conversations in the specified range (chronological order). With `--since`, the header shows the resolved UTC start time and the id range found, for use with `--begin`/`--end`.

Range and `--since` text may end with a counted reminder and a complete internal-message template for each foreign session group. Reminders are absent when `ZYLOS_SESSION_GROUP` is missing or empty, the caller is `origin`, or all returned rows belong to the caller (or there are no rows). JSON and `--unsummarized` reads never append reminders; `c4-db.js recent` always retains its JSON output, including without `--json`.

## Example

```bash
~/zylos/.claude/skills/comm-bridge/scripts/c4-fetch.js --begin 10 --end 50
```

Output:
```
[Last Checkpoint Summary] Synced conversations 1-9
[Conversations] (id 10 ~ 50)
[2025-01-15 10:00:00] IN (telegram:8101553026):
hello

[2025-01-15 10:01:00] OUT (telegram:8101553026):
Hi there!
```

```bash
~/zylos/.claude/skills/comm-bridge/scripts/c4-fetch.js --since 24h
```

Output:
```
[Last Checkpoint Summary] Synced conversations 1-9
[Conversations] (since 2025-01-14 10:30:00 UTC, id 10 ~ 50)
[2025-01-15 10:00:00] IN (telegram:8101553026):
hello
...
```
