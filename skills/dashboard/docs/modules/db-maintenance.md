# Dashboard DB Maintenance

`dashboard.db` uses SQLite. New databases enable `auto_vacuum=INCREMENTAL` before creating tables, so retention can reclaim completely free pages without rewriting the whole database.

## Automatic Maintenance

The dashboard runs hourly retention cleanup, deleting up to 10 rows per batch and yielding to the event loop after each batch that removes rows. Batches are small because deleting a row also updates every index on its table, and random-id indexes spread those updates across the file: with a cold page cache, a 1,000-row `runtime_events` batch reads about 3,000 pages, so on a saturated disk one batch can block the event loop for minutes. Small batches do the same total I/O in short steps.

Set `usageRetentionDays` in `components/dashboard/config.json` to retain `usage_event`, `ttft`, `turn_duration`, and other legacy metrics (such as `statusline_summary`) for an integer number of days from 7 through 365. A missing or invalid value uses 90 days. Dashboard reads the file on each hourly cleanup, so changes take effect on the next run without a restart.

Lowering the setting deletes expired rows at the next cleanup. The database file shrinks gradually as the hourly incremental vacuum reclaims up to 10,000 pages per run.

- `system_summary`: 14 days
- `pm2_summary` and state snapshots: 7 days
- `activity_facts`: 365 days
- Historical samples named `pm2_cpu`, `pm2_memory`, `pm2_restarts`, `pm2_status`, or `pm2_uptime`: removed when older than the cleanup start time
- `otel_*` sources: preserved (sample data for future use)
- `usage_transcripts` (transcripts registered for usage collection): missing rows and finished session rows are removed 8 days after their last update. Finished child-runtime rows (`kind = 'child'`, schema version 28) stay while their transcript file exists, because they keep the child's session out of Observer history; once the file is gone they become missing rows and follow the same 8 days.
- `runtime_events` (hook / rollout activity events): 7 days. The timeline reads the last 30 minutes and the state engine reads events after its last snapshot; for usage ranges longer than 7 days, the `runtime_events` tool-call weights used to attribute output tokens that carry no project cover only the stored 7 days (Codex rollout weights are read elsewhere and are unaffected).

After each hourly cleanup, incremental reclamation runs in chunks of at most 50 pages, yielding to the event loop between chunks. Each run requests at most 10,000 pages (about 39 MiB at a 4 KiB page size); remaining free pages wait for later hourly runs. The page limit bounds work, not wall-clock latency, which depends on disk speed. WAL checkpointing makes the recovered space visible in the database file. Incremental vacuum frees completely empty pages; it does not repack partially empty pages.

Existing databases are **not converted during startup**. During hourly maintenance on Sunday (UTC), an unconverted database is considered for a one-time switch:

- Effective data is `(page_count - freelist_count) * page_size` and must be at most 2 GiB. The bloated file size is not the limit.
- Available space on the database filesystem must be at least twice that effective data size. If space cannot be determined, conversion is skipped.
- Eligible databases run `PRAGMA auto_vacuum=INCREMENTAL; VACUUM` once. The `VACUUM` is synchronous and holds a write lock: the dashboard and Observer can pause for several seconds (or longer on slower storage). It runs after service startup, never on the startup readiness path.
- Ineligible databases log the reason, effective bytes, available bytes, and this document's path. The process retries on a later Sunday, not on every hourly tick that day.
- `PRAGMA auto_vacuum=2` is the persistent completion marker; no schema migration number is consumed. Once converted, there is no weekly full `VACUUM`.

The automatic conversion is transactional at SQLite's file-rewrite boundary: a failed `VACUUM` leaves the original database usable, and maintenance logs the error. The attempt date is retained even on failure, so it retries on a later Sunday rather than every hourly tick in the same process. Keep normal database backups; for a planned manual conversion, take the backup below first.

## SQLite Query Planner Statistics

Dashboard checks planner statistics once in background startup and again after each hourly retention pass. Startup and hourly maintenance share one run slot. SQLite selects tables for refresh based on missing index statistics or a large change in estimated row count, roughly a factor of ten. Dashboard uses the same checks every hour.

Dashboard runs a full `ANALYZE` one index at a time and yields to the event loop between steps. Tables without indexes, tables whose indexes are all partial, and `WITHOUT ROWID` tables are analyzed in a single table-wide step. Analyzing a partial index alone does not record the table's row count, so SQLite would keep selecting that table. For a `WITHOUT ROWID` table, the primary key statistics are stored under the table name, so analyzing its primary key as a separate index can leave duplicate entries. A full scan avoids distorted statistics from capping the number of rows sampled with `analysis_limit`. Each step can still hold the write lock and block the Dashboard while SQLite runs it. The existing `PRAGMA optimize` after the one-time Sunday database rewrite can also block independently.

After an interrupted or failed step, the same Dashboard process resumes the unfinished work on the next check. Progress is held in memory. If Dashboard restarts midway, some indexes may retain old statistics until SQLite selects the table again. Committed statistics persist in the database across restarts.

SQLite can repeatedly select an empty table that has only partial indexes. Dashboard compares the stored statistics before and after analyzing each table, so it only retires the read workers if statistics changed or Sunday conversion succeeded. Each worker finishes its current request before retiring. The next queued read opens a connection with the updated statistics.

## WAL Checkpoint

When the bundled SQLite is 3.51.3 or newer, every Dashboard write connection sets `wal_autocheckpoint=0` and `journal_size_limit` to 64 MiB. A worker thread runs `PRAGMA wal_checkpoint(PASSIVE)` on its own connection every 5 seconds, so in normal operation commits do not run checkpoints and their fsyncs. PASSIVE never waits for readers or writers. Hourly retention also requests its checkpoints through the worker. Three cases still checkpoint on the main thread: while one of the fallback conditions below holds, a commit on the main connection can run an automatic checkpoint; the one-time Sunday `auto_vacuum` conversion runs `wal_checkpoint(TRUNCATE)` after its `VACUUM`; and at shutdown, closing the database can checkpoint the WAL when no other connection has it open. With an older SQLite the worker stays off and write connections keep SQLite's default threshold of 1000 frames.

The main connection temporarily restores automatic checkpointing at 1000 frames while any of these holds, and returns to 0 once all have cleared:

- **Worker failure**: 3 consecutive worker runs failed or timed out. Retries back off from 5 seconds to at most 60 seconds. The next successful run with frame counts clears it.
- **Backlog**: the logical WAL size reported by the worker (`log`, in frames) is at least the high watermark (64 MiB expressed in frames) and the frames not yet copied back reach that watermark, or stay above half of it for two rounds without progress. It clears when the pending frames drop to half the watermark or below.
- **WAL not reused**: `log` is at least 4 times the high watermark and is not smaller than in the previous valid sample (busy results are ignored). Sustained writes can keep SQLite from restarting the WAL from the beginning even though every PASSIVE run copies all frames back. It clears when `log` falls below the high watermark. The `-wal` file size on disk is used only for the warning below.

Messages on stderr, each followed by a JSON object:

- `[checkpoint] checkpoint`: a worker run took 1 second or longer (`busy`, `log`, `checkpointed`, `duration_ms`, `at`).
- `[checkpoint] transition`: one of the three conditions started or cleared. The object is the new state (`auto_checkpoint`, `worker_failure`, `backlog`, `wal_not_reused`).
- `[checkpoint] failure`: a worker run failed or timed out (`consecutive`).
- `[checkpoint] warning`: the `-wal` file has stayed above 256 MiB for one minute, or free space on the database filesystem is below 1 GiB (each repeated at most every 10 minutes), or frames are pending and no valid worker sample has shown backfill progress for 5 minutes, which includes time while the worker is failing (repeated at most every minute). Fields: `wal_bytes`, `stalled_ms`, `free_bytes`.
- `[checkpoint] error`: an unexpected error in the scheduling timer (`message`).

The current state is in the `checkpoint` field of the authenticated `GET /api/health` response; see [GET /api/health](../api.md#get-apihealth).

## Manual Compaction For Large Databases

Use this for already-bloated databases after retention has removed old rows.

1. Check effective data and available disk. Budget at least twice the effective data size as free space for conversion, plus space for the rollback backup. Allow a maintenance window for the synchronous rewrite.

   ```bash
   df -h ~/zylos
   ls -lh ~/zylos/components/dashboard/dashboard.db
   sqlite3 ~/zylos/components/dashboard/dashboard.db "SELECT (p.page_count - f.freelist_count) * s.page_size AS effective_bytes FROM pragma_page_count p, pragma_freelist_count f, pragma_page_size s;"
   ```

2. Stop the dashboard so no live writes compete with the exclusive SQLite lock.

   ```bash
   pm2 stop zylos-dashboard
   ```

3. Take a rollback backup before rewriting the file.

   ```bash
   cp ~/zylos/components/dashboard/dashboard.db ~/zylos/components/dashboard/dashboard.db.bak
   cp ~/zylos/components/dashboard/dashboard.db-wal ~/zylos/components/dashboard/dashboard.db-wal.bak 2>/dev/null || true
   cp ~/zylos/components/dashboard/dashboard.db-shm ~/zylos/components/dashboard/dashboard.db-shm.bak 2>/dev/null || true
   ```

4. Enable incremental reclamation and compact the database once.

   ```bash
   sqlite3 ~/zylos/components/dashboard/dashboard.db "PRAGMA auto_vacuum=INCREMENTAL; VACUUM; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize; PRAGMA auto_vacuum;"
   ```

   The last result must be `2`. Later hourly maintenance can now reclaim free pages automatically.

5. Restart and validate.

   ```bash
   pm2 start zylos-dashboard
   npm run smoke:api
   ```

6. If validation fails, stop the dashboard, restore the `.bak` files, then start it again.

   ```bash
   pm2 stop zylos-dashboard
   cp ~/zylos/components/dashboard/dashboard.db.bak ~/zylos/components/dashboard/dashboard.db
   cp ~/zylos/components/dashboard/dashboard.db-wal.bak ~/zylos/components/dashboard/dashboard.db-wal 2>/dev/null || true
   cp ~/zylos/components/dashboard/dashboard.db-shm.bak ~/zylos/components/dashboard/dashboard.db-shm 2>/dev/null || true
   pm2 start zylos-dashboard
   ```
