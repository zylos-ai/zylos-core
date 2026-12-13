# Memory File Tooling Internals

This page records implementation details of the zylos-memory file tools:
the reference index generator, the startup budget measurement and the locked
writer. It is for maintainers and reviewers. Agents and component authors use
the format and API pages under `skills/zylos-memory/references/`.

## Reference index generation

`reference-index.js rebuild` writes `INDEX.md` for `reference/projects/` and
`reference/decisions/` (and their `archive/` directories) from page headers.

- Project rows sort by status in the order active, planning, paused,
  completed, abandoned; decision rows sort active, then archived. Within a
  status, rows sort by Updated, newest first.
- Titles and other cells are copied with `|` replaced by `／` so they cannot
  break the table.

## Startup budget measurement

`measureMemoryText` in `scripts/memory-budget.js` derives `maxChars` and
`maxTokens` from the startup dual budget minus a wrapper reserve:

- The reserve uses the shard-name length bound and the decimal width of
  `Number.MAX_SAFE_INTEGER` for positions, totals and waiting milliseconds.
- Both `identity.md` and `references.md` reserve the longest section label and
  predecessor-wait header, even though identity is normally first and has no
  predecessor.

So a passing result always fits startup, and a conservatively over-limit result
can still fit a shorter normal header.

## Locked writes

`memory-write.js` chooses its lock by path:

- `session-groups/<group>/...` takes that group's file lock.
- Shared paths take the dream writer's lock.

In replacement mode the writer checks the current content hash under the lock
and publishes the replacement with a same-directory rename, preserving
permissions. Append mode takes the same lock.
