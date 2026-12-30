import Database from '../../../comm-bridge/scripts/sqlite-driver.js';
import { configureWalWriter } from './wal-settings.js';
import path from 'node:path';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { INVALIDATE_USAGE_SERIES, SUMMARY_GROUP, SUMMARY_HOUR, SUMMARY_TOOL, SUMMARY_TYPES } from './runtime-event-summary.js';
import { inspectDatabase, migrateDatabase } from './schema.js';
import { EVENT_AGENT_ID } from './runtime-event-agent.js';
import { loadCoreModule } from './core-modules.js';

const { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/descriptors.js');

// Each deleted row touches a page in every index of its table (several of them
// keyed by random ids), so a batch costs pages, not just rows. Keep each
// synchronous batch to a few hundred page reads even when the cache is cold.
const RETENTION_BATCH_SIZE = 10;

async function deleteRetentionBatches(statement, params, signal, afterDeletion) {
  let changes = 0;
  try {
    while (!signal?.aborted) {
      const batch = statement.run({ ...params, limit: RETENTION_BATCH_SIZE });
      changes += batch.changes;
      if (batch.changes > 0) await yieldToEventLoop();
      if (batch.changes < RETENTION_BATCH_SIZE) break;
    }
  } finally {
    if (changes > 0) afterDeletion?.();
  }
  return { changes };
}

function quoteIdentifier(name) {
  return '"' + name.replaceAll('"', '""') + '"';
}

// Use SQLite's time conversion for both the full read and the merge. Only
// admit fixed, timezone-qualified timestamps to the incremental cache.
const EVENT_TIME = 'julianday(timestamp)';
const ISO_DATE_MINUTE = '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]';
const ISO_OFFSET = '[+-][0-9][0-9]:[0-9][0-9]';
const FIXED_EVENT_TIME = `(${EVENT_TIME} IS NOT NULL
  AND substr(timestamp, 1, 16) GLOB '${ISO_DATE_MINUTE}'
  AND (substr(timestamp, -1) = 'Z' OR substr(timestamp, -6) GLOB '${ISO_OFFSET}'))`;
// Hex preserves SQLite's bytewise text equality through the JS boundary.
const TEXT_AGENT_KEY = `CASE WHEN typeof(${EVENT_AGENT_ID}) = 'text' THEN hex(${EVENT_AGENT_ID}) END`;
const SAFE_EVENT_SEQUENCE = "typeof(event_seq) = 'integer' AND event_seq BETWEEN -9007199254740991 AND 9007199254740991";
const WORKING_EVENT_COLUMNS = `runtime_events.*, (rowid + 0) AS eventRowId, ${EVENT_TIME} AS eventTime,
  ${TEXT_AGENT_KEY} AS agentKey, ${FIXED_EVENT_TIME} AS fixedTime, (${SAFE_EVENT_SEQUENCE}) AS safeSequence`;

function rawWorkingRow({ runtime_events: row, '$': keys }) {
  return { row, ...keys };
}

function addEventIdentity(clauses, params, { sessionId, sessionGroup, runId, runtime, includeLegacyOrigin }) {
  for (const [column, value] of Object.entries({
    session_id: sessionId, session_group: sessionGroup, run_id: runId, runtime,
  })) {
    // Single-session hooks write origin; older single-session records use null.
    if (column === 'session_group' && includeLegacyOrigin && (value === null || value === 'origin')) {
      clauses.push("(session_group = 'origin' OR session_group IS NULL)");
    } else if (value === null) {
      clauses.push(`${column} IS NULL`);
    } else if (value !== undefined) {
      clauses.push(`${column} = @${column}`);
      params[column] = value;
    }
  }
}

export class Store {
  #pendingStatSteps = [];
  // Keep the original rows until the final step, even across an hourly retry.
  #statRowsBeforeTable;

  constructor(dbPath, schemaOptions) {
    const readonly = schemaOptions?.readonly === true;
    // History attribution and transcript discovery stay warm between imports.
    // This generation is process-local; opening the store always starts cold.
    this.historyRevision = 0;
    const dir = path.dirname(dbPath);
    if (!readonly && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const mask = readonly ? undefined : process.umask(0o177);
    try {
      this.db = new Database(dbPath, { readonly, fileMustExist: readonly });
    } finally {
      if (!readonly) process.umask(mask);
    }
    try {
      // Empty databases can enable pointer maps without rewriting existing data.
      if (!readonly && this.db.pragma('page_count', { simple: true }) === 0) {
        this.db.pragma('auto_vacuum = INCREMENTAL');
      }
      this.db.pragma('busy_timeout = 5000');
      if (readonly) return;
      this.checkSchema(schemaOptions);
      this.db.pragma('journal_mode = WAL');
      this.checkpointWorkerEnabled = configureWalWriter(this.db);
      this._prepareStatements();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  // Opening only checks. Existing data is migrated by the upgrade transaction
  // or the first Dashboard takeover; an empty file is built at the current layout.
  checkSchema(schemaOptions) {
    const empty = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get() === undefined;
    if (empty) {
      this.db.transaction(() => migrateDatabase(this.db, schemaOptions))();
      return;
    }
    const { currentVersion, targetVersion, needsMigration } = inspectDatabase(this.db);
    if (currentVersion > targetVersion) {
      throw Object.assign(new Error(`Dashboard schema ${currentVersion} is newer than supported ${targetVersion}`), { code: 'SCHEMA_TOO_NEW' });
    }
    if (needsMigration) {
      throw Object.assign(new Error(`${this.db.name}: schema version ${currentVersion} is older than supported ${targetVersion} and was not migrated; run "zylos upgrade --self" to migrate it.`), {
        code: 'SCHEMA_UPGRADE_REQUIRED', schemaVersion: currentVersion, supportedVersion: targetVersion,
      });
    }
  }

  _prepareStatements() {
    this._transcriptStarts = this.db.prepare(`
      SELECT session_group, run_id, session_id, runtime, timestamp,
             json_extract(metadata, '$.transcript_path') AS transcript_path
      FROM runtime_events WHERE event_type = 'session_start' AND source = 'core-log'
        AND timestamp >= ? ORDER BY timestamp, event_seq
    `);
    this._insertUsageTranscript = this.db.prepare(`
      INSERT OR IGNORE INTO usage_transcripts
        (transcript_path, parent_path, runtime, session_group, run_id, session_id, byte_offset, first_seen_at, updated_at, kind)
      VALUES (@transcript_path, @parent_path, @runtime, @session_group, @run_id, @session_id, @byte_offset, @now, @now, @kind)
    `);
    this._getUsageTranscript = this.db.prepare('SELECT * FROM usage_transcripts WHERE transcript_path = ?');
    this._activeUsageTranscripts = this.db.prepare("SELECT * FROM usage_transcripts WHERE status = 'active' ORDER BY transcript_path LIMIT ?");
    this._currentOriginTranscript = this.db.prepare(`SELECT * FROM usage_transcripts
      WHERE status = 'active' AND runtime = ? AND run_id = ?
        AND (session_group = 'origin' OR session_group IS NULL) AND parent_path IS NULL AND kind = 'session'
      ORDER BY rowid DESC LIMIT 1`);
    // A child that resumes a session (`claude -p --resume`) shares its id; that session stays listed.
    this._childSessionIds = this.db.prepare(`SELECT DISTINCT child.session_id FROM usage_transcripts child
      WHERE child.kind = 'child' AND NOT EXISTS (
        SELECT 1 FROM usage_transcripts own WHERE own.session_id = child.session_id AND own.kind = 'session')`);
    this._mainTranscripts = this.db.prepare("SELECT * FROM usage_transcripts WHERE status = 'active' AND runtime = ? AND parent_path IS NULL");
    this._missingUsageTranscripts = this.db.prepare("SELECT * FROM usage_transcripts WHERE status = 'missing'");
    this._restoreUsageTranscript = this.db.prepare("UPDATE usage_transcripts SET status = 'active' WHERE transcript_path = ? AND status = 'missing'");
    this._updateUsageTranscript = this.db.prepare(`UPDATE usage_transcripts
      SET byte_offset = COALESCE(@byte_offset, byte_offset), status = @status, updated_at = @now
      WHERE transcript_path = @transcript_path`);
    // Finished child rows stay while their file exists: they keep the child out of Observer history.
    this._pruneUsageTranscripts = this.db.prepare(`DELETE FROM usage_transcripts
      WHERE (status = 'missing' OR (status = 'finished' AND kind = 'session')) AND updated_at < ?`);
    this._getGroupDisplayName = this.db.prepare('SELECT session_group, display_name, source, updated_at FROM group_display_names WHERE session_group = ?');
    this._listGroupDisplayNames = this.db.prepare('SELECT session_group, display_name, source, updated_at FROM group_display_names ORDER BY updated_at DESC');
    this._searchGroupDisplayNames = this.db.prepare('SELECT session_group, display_name, source FROM group_display_names WHERE instr(lower(display_name), lower(?)) > 0 ORDER BY updated_at DESC LIMIT ?');
    this._setGroupDisplayName = this.db.prepare(`INSERT INTO group_display_names(session_group, display_name, source) VALUES(?,?,?)
      ON CONFLICT(session_group) DO UPDATE SET display_name=excluded.display_name, source=excluded.source, updated_at=datetime('now')`);
    this._clearGroupDisplayName = this.db.prepare('DELETE FROM group_display_names WHERE session_group = ?');
    this._writeGroupDisplayName = this.db.transaction((key, name, source, clear) => {
      const current = this._getGroupDisplayName.get(key);
      if (source === 'agent' && current?.source === 'human') return false;
      if (clear) this._clearGroupDisplayName.run(key);
      else this._setGroupDisplayName.run(key, name, source);
      return true;
    });

    const insertEvent = this.db.prepare(`
      INSERT OR IGNORE INTO runtime_events
        (id, ingest_id, event_seq, timestamp, runtime, session_id, session_group, run_id, event_type, category, summary, duration_ms, metadata, source, confidence)
      VALUES
        (@id, @ingest_id, @event_seq, @timestamp, @runtime, @session_id, @session_group, @run_id, @event_type, @category, @summary, @duration_ms, @metadata, @source, @confidence)
    `);

    this._nextSeq = this.db.prepare('SELECT COALESCE(MAX(event_seq), 0) + 1 AS seq FROM runtime_events');

    // Read the stored row so backfill, live writes and retention use the
    // same SQLite representation for tool names and unassigned groups.
    const incrementHourly = this.db.prepare(`
      INSERT INTO runtime_event_hourly(hour, session_group, event_type, tool_name, count)
      SELECT ${SUMMARY_HOUR}, ${SUMMARY_GROUP}, event_type, ${SUMMARY_TOOL}, 1
      FROM runtime_events WHERE rowid = ? AND event_type IN ${SUMMARY_TYPES}
      ON CONFLICT(hour, session_group, event_type, tool_name) DO UPDATE SET count = count + 1
    `);
    this._insertWithSummary = this.db.transaction(event => {
      const seq = this._nextSeq.get().seq;
      const result = insertEvent.run({ ...event, event_seq: seq });
      if (result.changes && (event.event_type === 'post_tool_use' || event.event_type === 'rotate_done')) {
        incrementHourly.run(result.lastInsertRowid);
      }
      return { inserted: result.changes > 0, event_seq: seq };
    });


    this._latestEventByType = this.db.prepare(`
      SELECT * FROM runtime_events WHERE event_type = ? ORDER BY event_seq DESC LIMIT 1
    `);

    this._eventsSince = this.db.prepare(`
      SELECT * FROM runtime_events WHERE event_seq > ? ORDER BY event_seq ASC
    `);

    const deleteOldEvents = this.db.prepare(`
      DELETE FROM runtime_events WHERE rowid IN (
        SELECT rowid FROM runtime_events
        WHERE timestamp < strftime('%Y-%m-%dT%H:%M:%fZ', @anchor, '-' || @days || ' days')
        LIMIT @limit
      )
      RETURNING ${SUMMARY_HOUR} AS hour, ${SUMMARY_GROUP} AS session_group,
        event_type, ${SUMMARY_TOOL} AS tool_name
    `);
    const bucketKey = 'hour = @hour AND session_group = @session_group AND event_type = @event_type AND tool_name = @tool_name';
    const removeEmptyHour = this.db.prepare(`DELETE FROM runtime_event_hourly WHERE ${bucketKey} AND count = 1`);
    const decrementHour = this.db.prepare(`UPDATE runtime_event_hourly SET count = count - 1 WHERE ${bucketKey}`);
    const invalidateUsageSeries = this.db.prepare(INVALIDATE_USAGE_SERIES);
    this._deleteOldEvents = { run: this.db.transaction(params => {
      const rows = deleteOldEvents.all(params);
      for (const row of rows) {
        if (row.event_type === 'post_tool_use' || row.event_type === 'rotate_done') {
          if (!removeEmptyHour.run(row).changes) decrementHour.run(row);
        }
      }
      if (rows.length) invalidateUsageSeries.run();
      return { changes: rows.length };
    }) };

    this._insertMetric = this.db.prepare(`
      INSERT INTO metric_points (timestamp, runtime, session_id, session_group, metric_name, metric_value, dimensions, source, confidence)
      VALUES (@timestamp, @runtime, @session_id, @session_group, @metric_name, @metric_value, @dimensions, @source, @confidence)
    `);

    this._insertMetricIgnore = this.db.prepare(`
      INSERT OR IGNORE INTO metric_points (timestamp, runtime, session_id, session_group, metric_name, metric_value, dimensions, source, confidence)
      VALUES (@timestamp, @runtime, @session_id, @session_group, @metric_name, @metric_value, @dimensions, @source, @confidence)
    `);

    this._updateMetric = this.db.prepare(`
      UPDATE metric_points
         SET metric_value = COALESCE(@metric_value, metric_value),
             dimensions   = COALESCE(@dimensions, dimensions),
             timestamp    = COALESCE(@timestamp, timestamp),
             session_group = COALESCE(session_group, @session_group),
             session_id   = CASE WHEN @timestamp IS NOT NULL THEN @session_id ELSE session_id END
       WHERE id = @id
    `);

    this._metricExistsByEventId = this.db.prepare(`
      SELECT 1 FROM metric_points
      WHERE metric_name = @metric_name
        AND COALESCE(session_id, '') = COALESCE(@session_id, '')
        AND source = @source
        AND json_extract(dimensions, '$.event_id') = @event_id
      LIMIT 1
    `);

    this._queryMetrics = this.db.prepare(`
      SELECT * FROM metric_points
      WHERE metric_name = @name AND timestamp >= @since AND timestamp <= @until
      ORDER BY timestamp ASC
    `);

    this._latestMetric = this.db.prepare(`
      SELECT * FROM metric_points
      WHERE metric_name = @name AND source = @source
        AND timestamp >= @since AND timestamp <= @until
        AND (@runtime IS NULL OR COALESCE(NULLIF(runtime, ''), 'claude') = @runtime)
      ORDER BY timestamp DESC, id DESC LIMIT 1
    `);

    this._deleteOldMetrics = this.db.prepare(`
      DELETE FROM metric_points WHERE timestamp < datetime('now', '-' || ? || ' days')
    `);

    this._deletePm2Metrics = this.db.prepare(`
      DELETE FROM metric_points WHERE metric_name LIKE 'pm2_%' AND timestamp < datetime('now', '-' || ? || ' days')
    `);

    this._deleteMetricsByExactName = this.db.prepare(`
      DELETE FROM metric_points WHERE rowid IN (
        SELECT rowid FROM metric_points
        WHERE metric_name = @name
          AND timestamp < strftime('%Y-%m-%dT%H:%M:%fZ', @anchor, '-' || @days || ' days')
        LIMIT @limit
      )
    `);

    this._deleteMetricsByName = this.db.prepare(`
      DELETE FROM metric_points
      WHERE metric_name LIKE @metric_name_pattern
        AND timestamp < datetime('now', '-' || @days || ' days')
    `);

    this._deleteMetricsExcludingPatterns = this.db.prepare(`
      DELETE FROM metric_points WHERE rowid IN (
        SELECT rowid FROM metric_points
        WHERE timestamp < strftime('%Y-%m-%dT%H:%M:%fZ', @anchor, '-' || @days || ' days')
          AND metric_name NOT IN ('usage_event', 'system_summary', 'pm2_summary', 'ttft', 'turn_duration')
          AND metric_name NOT LIKE 'pm2_%'
          AND source NOT LIKE 'otel%'
        LIMIT @limit
      )
    `);

    for (const key of ['_deleteOldMetrics', '_deleteMetricsByExactName', '_deleteMetricsByName', '_deleteMetricsExcludingPatterns']) {
      const statement = this[key];
      this[key] = { run: this.db.transaction(params => {
        const result = statement.run(params);
        if (result.changes) invalidateUsageSeries.run();
        return result;
      }) };
    }

    this._upsertPm2State = this.db.prepare(`
      INSERT INTO pm2_latest_state
        (process_name, status, cpu, memory_bytes, restarts, uptime_ms, updated_at)
      VALUES
        (@process_name, @status, @cpu, @memory_bytes, @restarts, @uptime_ms, @updated_at)
      ON CONFLICT(process_name) DO UPDATE SET
        status = @status,
        cpu = @cpu,
        memory_bytes = @memory_bytes,
        restarts = @restarts,
        uptime_ms = @uptime_ms,
        updated_at = @updated_at
    `);

    this._getAllPm2State = this.db.prepare(`
      SELECT * FROM pm2_latest_state ORDER BY process_name ASC
    `);

    this._deleteOldSnapshots = this.db.prepare(`
      DELETE FROM state_snapshots WHERE rowid IN (
        SELECT rowid FROM state_snapshots
        WHERE snapshot_at < datetime(@anchor, '-' || @days || ' days')
        LIMIT @limit
      )
    `);

    this._insertFact = this.db.prepare(`
      INSERT INTO activity_facts (timestamp, fact_type, runtime, session_id, project, data)
      VALUES (@timestamp, @fact_type, @runtime, @session_id, @project, @data)
    `);

    this._queryFacts = this.db.prepare(`
      SELECT * FROM activity_facts
      WHERE timestamp >= @since AND timestamp <= @until
      ORDER BY timestamp DESC
      LIMIT @limit
    `);

    this._deleteOldFacts = this.db.prepare(`
      DELETE FROM activity_facts WHERE rowid IN (
        SELECT rowid FROM activity_facts
        WHERE timestamp < datetime(@anchor, '-' || @days || ' days')
        LIMIT @limit
      )
    `);

    this._upsertSourceHealth = this.db.prepare(`
      INSERT INTO source_health (name, signal_type, status, extra, updated_at)
      VALUES (@name, @signal_type, @status, @extra, datetime('now'))
      ON CONFLICT(name, signal_type) DO UPDATE SET
        status = @status, extra = @extra, updated_at = datetime('now')
    `);

    this._getSourceHealth = this.db.prepare('SELECT * FROM source_health');

    this._getCollectorLiveness = this.db.prepare(
      "SELECT * FROM source_health WHERE signal_type = 'collector_liveness'"
    );

    this._saveSnapshot = this.db.prepare(`
      INSERT INTO state_snapshots
        (runtime, session_id, running_tool, open_turn, pending_permission, last_progress_cursor, last_message, last_prompt, last_progress_at)
      VALUES
        (@runtime, @session_id, @running_tool, @open_turn, @pending_permission, @last_progress_cursor, @last_message, @last_prompt, @last_progress_at)
    `);

    this._latestSnapshot = this.db.prepare(`
      SELECT * FROM state_snapshots
      WHERE runtime = @runtime AND (session_id = @session_id OR (@session_id IS NULL AND session_id IS NULL))
      ORDER BY snapshot_at DESC LIMIT 1
    `);

    this._insertSession = this.db.prepare(
      'INSERT OR REPLACE INTO auth_sessions (token_hash, created_at, last_activity_at, remember) VALUES (?, ?, ?, ?)'
    );
    this._getSession = this.db.prepare(
      'SELECT * FROM auth_sessions WHERE token_hash = ?'
    );
    this._touchSession = this.db.prepare(
      'UPDATE auth_sessions SET last_activity_at = ? WHERE token_hash = ?'
    );
    this._deleteSession = this.db.prepare(
      'DELETE FROM auth_sessions WHERE token_hash = ?'
    );
    this._cleanupSessions = this.db.prepare(
      'DELETE FROM auth_sessions WHERE created_at < ? OR last_activity_at < ?'
    );

    this._upsertCodexRolloutPath = this.db.prepare(`
      INSERT INTO codex_rollout_paths (runtime, session_id, transcript_path, last_event_at, updated_at)
      VALUES (@runtime, @session_id, @transcript_path, @last_event_at, datetime('now'))
      ON CONFLICT(runtime, session_id) DO UPDATE SET
        transcript_path = @transcript_path,
        last_event_at = @last_event_at,
        updated_at = datetime('now')
    `);

    this._latestCodexRolloutPath = this.db.prepare(`
      SELECT * FROM codex_rollout_paths
      WHERE runtime = @runtime
      ORDER BY last_event_at DESC, updated_at DESC, rowid DESC
      LIMIT 1
    `);

    this._getCodexRolloutCursor = this.db.prepare(`
      SELECT * FROM codex_rollout_cursors WHERE transcript_path = ?
    `);

    this._upsertCodexRolloutCursor = this.db.prepare(`
      INSERT INTO codex_rollout_cursors (transcript_path, byte_offset, session_id, updated_at)
      VALUES (@transcript_path, @byte_offset, @session_id, datetime('now'))
      ON CONFLICT(transcript_path) DO UPDATE SET
        byte_offset = @byte_offset,
        session_id = @session_id,
        updated_at = datetime('now')
    `);

    this._insertApiKey = this.db.prepare(`
      INSERT INTO api_keys (name, key_hash, scope, last_component)
      VALUES (@name, @key_hash, @scope, @last_component)
    `);

    this._getApiKeyByHash = this.db.prepare(`
      SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL
    `);

    this._listActiveApiKeys = this.db.prepare(`
      SELECT * FROM api_keys WHERE revoked_at IS NULL
    `);

    this._getApiKeyByName = this.db.prepare(`
      SELECT * FROM api_keys WHERE name = ? AND revoked_at IS NULL
    `);

    this._countRevokedApiKeysByName = this.db.prepare(`
      SELECT COUNT(*) AS count FROM api_keys WHERE name = ? AND revoked_at IS NOT NULL
    `);

    this._hasRevokedAdminKeyByName = this.db.prepare(`
      SELECT 1 FROM api_keys WHERE name = ? AND revoked_at IS NOT NULL AND scope = 'admin' LIMIT 1
    `);

    this._listApiKeys = this.db.prepare(`
      SELECT id, name, scope, created_at, last_used_at, revoked_at, last_component FROM api_keys ORDER BY created_at DESC
    `);

    // One page of the key list: active before revoked, then created_at DESC, id DESC, after a keyset position;
    // q matches the name.
    this._listApiKeysPage = this.db.prepare(`
      SELECT id, name, scope, created_at, last_used_at, revoked_at, last_component, (revoked_at IS NOT NULL) AS revoked FROM api_keys
      WHERE (@q IS NULL OR instr(lower(name), lower(@q)) > 0)
        AND (@afterRevoked IS NULL OR (revoked_at IS NOT NULL) > @afterRevoked OR ((revoked_at IS NOT NULL) = @afterRevoked
          AND (created_at < @afterCreated OR (created_at = @afterCreated AND id < @afterId))))
      ORDER BY revoked ASC, created_at DESC, id DESC LIMIT @limit
    `);

    this._countApiKeys = this.db.prepare(`
      SELECT
        COUNT(*) FILTER (WHERE revoked_at IS NULL) AS active,
        COUNT(*) FILTER (WHERE revoked_at IS NOT NULL) AS revoked,
        COUNT(*) FILTER (WHERE @q IS NULL OR instr(lower(name), lower(@q)) > 0) AS matched
      FROM api_keys
    `);

    this._revokeApiKey = this.db.prepare(`
      UPDATE api_keys SET revoked_at = datetime('now') WHERE name = ? AND revoked_at IS NULL
    `);

    this._updateApiKeyHash = this.db.prepare(`
      UPDATE api_keys SET key_hash = ?, last_component = coalesce(?, last_component) WHERE id = ? AND revoked_at IS NULL
    `);

    this._setApiKeyScope = this.db.prepare(`
      UPDATE api_keys SET scope = ?, last_component = coalesce(?, last_component) WHERE name = ? AND revoked_at IS NULL
    `);

    this._touchApiKey = this.db.prepare(`
      UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?
    `);

    this._insertApiSession = this.db.prepare(`
      INSERT INTO api_sessions (token_hash, api_key_id, scope, created_at, expires_at)
      VALUES (@token_hash, @api_key_id, @scope, @created_at, @expires_at)
    `);

    this._getApiSession = this.db.prepare(`
      SELECT s.*, k.revoked_at AS key_revoked_at, k.scope AS key_scope FROM api_sessions s
      JOIN api_keys k ON s.api_key_id = k.id
      WHERE s.token_hash = ?
    `);

    this._deleteExpiredApiSessions = this.db.prepare(`
      DELETE FROM api_sessions WHERE expires_at < ?
    `);

    this._deleteApiSessionsForKey = this.db.prepare(`
      DELETE FROM api_sessions WHERE api_key_id = ?
    `);

    this._deleteApiSessionsForRevokedName = this.db.prepare(`
      DELETE FROM api_sessions
      WHERE api_key_id IN (
        SELECT id FROM api_keys WHERE name = ? AND revoked_at IS NOT NULL
      )
    `);

    this._deleteRevokedApiKeysByName = this.db.prepare(`
      DELETE FROM api_keys WHERE name = ? AND revoked_at IS NOT NULL
    `);

    this._deleteApiSessionsForRevokedKeys = this.db.prepare(`
      DELETE FROM api_sessions
      WHERE api_key_id IN (
        SELECT id FROM api_keys WHERE revoked_at IS NOT NULL AND (? OR scope <> 'admin')
      )
    `);

    this._deleteRevokedApiKeys = this.db.prepare(`
      DELETE FROM api_keys WHERE revoked_at IS NOT NULL AND (? OR scope <> 'admin')
    `);

    this._rotateApiKeyTx = this.db.transaction((name, keyHash, component) => {
      const key = this._getApiKeyByName.get(name);
      if (!key) return null;
      this._updateApiKeyHash.run(keyHash, component, key.id);
      this._deleteApiSessionsForKey.run(key.id);
      return this._getApiKeyByName.get(name) || null;
    });

    this._hardDeleteApiKeyTx = this.db.transaction((name, includeAdmin) => {
      const active = this._getApiKeyByName.get(name);
      const revokedCount = this._countRevokedApiKeysByName.get(name)?.count || 0;
      // A name can be reused. Check every historical row targeted by the delete.
      if (!includeAdmin && this._hasRevokedAdminKeyByName.get(name)) {
        return { adminProtected: true };
      }
      if (!revokedCount) return { active: !!active, deleted: 0 };
      this._deleteApiSessionsForRevokedName.run(name);
      const result = this._deleteRevokedApiKeysByName.run(name);
      return { active: !!active, deleted: result.changes };
    });

    this._purgeRevokedApiKeysTx = this.db.transaction((includeAdmin) => {
      this._deleteApiSessionsForRevokedKeys.run(includeAdmin);
      const result = this._deleteRevokedApiKeys.run(includeAdmin);
      return result.changes;
    });
  }

  getGroupDisplayName(key) { return this._getGroupDisplayName.get(key) ?? null; }
  listGroupDisplayNames() { return this._listGroupDisplayNames.all(); }
  searchGroupDisplayNames(q, limit) { return this._searchGroupDisplayNames.all(q, limit); }
  writeGroupDisplayName(key, name, source, { clear = false } = {}) {
    return this._writeGroupDisplayName.immediate(key, name, source, clear);
  }

  getHistoryAttribution() {
    // data_version changes only for commits from other connections (e.g. CLI
    // group deletion), so ordinary local imports do not force a grouped scan.
    const version = this.db.pragma('data_version', { simple: true });
    if (!this._historyAttribution || version !== this._historyDataVersion) {
      const rows = this.db.prepare(`SELECT session_id, runtime, session_group, MAX(timestamp) AS latest_timestamp, MAX(event_seq) AS latest_seq FROM runtime_events
        WHERE session_id IS NOT NULL AND runtime IN (${SUPPORTED_RUNTIMES.map(() => '?').join(', ')})
        GROUP BY session_id, runtime, session_group ORDER BY MAX(timestamp) DESC, MAX(event_seq) DESC`).all(...SUPPORTED_RUNTIMES);
      this._historyAttribution = new Map(rows.map(row => [JSON.stringify([row.session_id, row.runtime, row.session_group]), row]));
      this._historyDataVersion = version;
      this.historyRevision++;
    }
    return [...this._historyAttribution.values()].sort((a, b) =>
      (a.latest_timestamp < b.latest_timestamp ? 1 : a.latest_timestamp > b.latest_timestamp ? -1 : 0) || b.latest_seq - a.latest_seq);
  }

  insertEvent(event) {
    const result = this._insertWithSummary.immediate({
      id: event.id,
      ingest_id: event.ingest_id,
      timestamp: event.timestamp,
      runtime: event.runtime || DEFAULT_RUNTIME,
      session_id: event.session_id || null,
      session_group: event.session_group ?? null,
      run_id: event.run_id ?? null,
      event_type: event.event_type,
      category: event.category,
      summary: event.summary || null,
      duration_ms: event.duration_ms || null,
      metadata: event.metadata ? JSON.stringify(event.metadata) : null,
      source: event.source || 'hook',
      confidence: event.confidence || 'actual'
    });
    if (result.inserted && event.session_id && SUPPORTED_RUNTIMES.includes(event.runtime || DEFAULT_RUNTIME)) {
      const row = { session_id: event.session_id, runtime: event.runtime || DEFAULT_RUNTIME, session_group: event.session_group ?? null };
      const key = JSON.stringify([row.session_id, row.runtime, row.session_group]);
      if (!this._historyAttribution?.has(key)) this.historyRevision++;
      if (this._historyAttribution) {
        const previous = this._historyAttribution.get(key);
        this._historyAttribution.set(key, { ...row,
          latest_timestamp: previous?.latest_timestamp > event.timestamp ? previous.latest_timestamp : event.timestamp,
          latest_seq: result.event_seq });
      }
    }
    return result;
  }

  queryEvents({ since, until, types, sessionId, sessionGroup, runId, runtime, afterSeq,
    limit = 100, offset = 0, order = 'asc', sourceTime = false, agentScope, latestPerAgent = false, includeLegacyOrigin = false } = {}, { rawWorking = false } = {}) {
    const clauses = sourceTime
      ? ['julianday(timestamp) >= julianday(@since)', 'julianday(timestamp) <= julianday(@until)']
      : ['timestamp >= @since', 'timestamp <= @until'];
    const params = { since: since || '1970-01-01T00:00:00.000Z', until: until || '2099-12-31T23:59:59Z',
      limit: Number.isFinite(limit) ? Math.min(10000, Math.max(1, Math.floor(limit))) : 100,
      offset: Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0 };
    addEventIdentity(clauses, params, { sessionId, sessionGroup, runId, runtime, includeLegacyOrigin });
    if (agentScope === 'main') clauses.push(`${EVENT_AGENT_ID} = ''`);
    if (agentScope === 'child') clauses.push(`${EVENT_AGENT_ID} != ''`);
    if (Number.isSafeInteger(afterSeq) && afterSeq >= 0) {
      clauses.push('event_seq > @afterSeq'); params.afterSeq = afterSeq;
    }
    if (Array.isArray(types) && types.length) {
      const names = types.slice(0, 100).map((type, i) => { params[`type${i}`] = type; return `@type${i}`; });
      clauses.push(`event_type IN (${names.join(',')})`);
    }
    // Child freshness needs one event per child before applying the result cap:
    // a noisy sibling must not evict another child's most recent own tool.
    const selection = latestPerAgent && agentScope === 'child'
      ? `event_seq IN (SELECT event_seq FROM (
          SELECT event_seq, ROW_NUMBER() OVER (PARTITION BY ${EVENT_AGENT_ID}
            ORDER BY julianday(timestamp) DESC, event_seq DESC) AS agent_rank
          FROM runtime_events WHERE ${clauses.join(' AND ')}
        ) WHERE agent_rank = 1)`
      : clauses.join(' AND ');
    const statement = this.db.prepare(`SELECT ${rawWorking ? WORKING_EVENT_COLUMNS : '*'} FROM runtime_events WHERE ${selection}
      ORDER BY ${sourceTime ? `julianday(timestamp) ${order === 'desc' ? 'DESC' : 'ASC'}, ` : ''}event_seq ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT @limit OFFSET @offset`);
    return rawWorking ? statement.expand().all(params).map(rawWorkingRow)
      : statement.all(params).map(this._parseEventRow);
  }

  readEventWatermark() {
    this._eventWatermark ??= this.db.prepare(`SELECT
      (SELECT COALESCE(MAX(event_seq), 0) FROM runtime_events) AS sequence,
      COALESCE((SELECT version FROM usage_series_revision WHERE id = 1), 0) AS revision`);
    return this._eventWatermark.get();
  }

  hasDuplicateEventSequences() {
    return Boolean(this.db.prepare(`SELECT 1 FROM runtime_events
      GROUP BY event_seq HAVING count(*) > 1 LIMIT 1`).get());
  }

  eventTimeBounds(since, until) {
    this._eventTimeBounds ??= this.db.prepare('SELECT julianday(?) AS since, julianday(?) AS until');
    return this._eventTimeBounds.get(since ?? '1970-01-01T00:00:00.000Z', until);
  }

  workingEventCacheIssue(filter) {
    const clauses = [];
    const params = {};
    addEventIdentity(clauses, params, filter);
    clauses.push(`(NOT ${FIXED_EVENT_TIME} OR ${TEXT_AGENT_KEY} IS NULL OR NOT (${SAFE_EVENT_SEQUENCE}))`);
    const invalid = this.db.prepare(`SELECT ${FIXED_EVENT_TIME} AS fixedTime,
      ${TEXT_AGENT_KEY} AS agentKey, (${SAFE_EVENT_SEQUENCE}) AS safeSequence
      FROM runtime_events WHERE ${clauses.join(' AND ')} LIMIT 1`).get(params);
    if (!invalid) return null;
    if (!invalid.fixedTime) return 'nonFixedTime';
    if (invalid.agentKey === null) return 'nonTextAgent';
    return 'unsafeSequence';
  }

  readRawWorkingEvents(filter, { afterSequence, afterTime, limit }) {
    const clauses = [];
    const params = { limit };
    addEventIdentity(clauses, params, filter);
    if (afterSequence !== undefined) {
      clauses.push('event_seq > @afterSequence');
      params.afterSequence = afterSequence;
    } else {
      clauses.push(`${EVENT_TIME} > @afterTime`);
      params.afterTime = afterTime;
    }
    const sql = `SELECT ${WORKING_EVENT_COLUMNS} FROM runtime_events WHERE ${clauses.join(' AND ')} LIMIT @limit`;
    this._rawWorkingStatements ??= new Map();
    let statement = this._rawWorkingStatements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql).expand();
      this._rawWorkingStatements.set(sql, statement);
    }
    return statement.all(params).map(rawWorkingRow);
  }

  parseWorkingEvent({ row }) {
    return this._parseEventRow(row);
  }

  latestEventByType(eventType) {
    const row = this._latestEventByType.get(eventType);
    return row ? this._parseEventRow(row) : null;
  }

  eventsSince(eventSeq) {
    return this._eventsSince.all(eventSeq).map(this._parseEventRow);
  }

  deleteEventsOlderThan(days, anchor = 'now', signal) {
    return deleteRetentionBatches(this._deleteOldEvents, { days, anchor }, signal, () => {
      this._historyAttribution = null;
      this.historyRevision++;
    });
  }

  insertMetric(point) {
    return this._runMetricInsert(this._insertMetric, point);
  }

  insertMetricOnce(point) {
    return this._runMetricInsert(this._insertMetricIgnore, point);
  }

  // Correct a metric row in place. Used when a single logical event is observed
  // more than once and the later observation is the more complete one.
  // An optional timestamp/session_id pair replaces attribution atomically;
  // omitting timestamp preserves both, including for existing partial updates.
  updateMetric(id, { metric_value, dimensions, timestamp, session_id, session_group } = {}) {
    if (!id) return { updated: false };
    const info = this._updateMetric.run({
      id,
      metric_value: metric_value ?? null,
      dimensions: dimensions ? JSON.stringify(dimensions) : null,
      timestamp: timestamp ?? null,
      session_group: session_group ?? null,
      session_id: session_id || null
    });
    return { updated: info.changes > 0, changes: info.changes };
  }

  _runMetricInsert(stmt, point) {
    const info = stmt.run({
      timestamp: point.timestamp,
      runtime: point.runtime || DEFAULT_RUNTIME,
      session_id: point.session_id || null,
      session_group: point.session_group ?? null,
      metric_name: point.metric_name,
      metric_value: point.metric_value,
      dimensions: point.dimensions ? JSON.stringify(point.dimensions) : null,
      source: point.source,
      confidence: point.confidence || 'actual'
    });
    return { inserted: info.changes > 0, changes: info.changes };
  }

  hasMetricEventId({ metricName, sessionId, source, eventId }) {
    if (!metricName || !source || !eventId) return false;
    return !!this._metricExistsByEventId.get({
      metric_name: metricName,
      session_id: sessionId || null,
      source,
      event_id: eventId
    });
  }

  queryMetrics({ name, since, until }) {
    const s = since || '1970-01-01T00:00:00Z';
    const u = until || '2099-12-31T23:59:59Z';
    return this._queryMetrics.all({ name, since: s, until: u }).map(row => ({
      ...row,
      dimensions: row.dimensions ? JSON.parse(row.dimensions) : null
    }));
  }

  latestMetric({ name, source, since, until, runtime = null }) {
    const row = this._latestMetric.get({ name, source, runtime,
      since: since || '1970-01-01T00:00:00Z', until: until || '2099-12-31T23:59:59Z' });
    return row ? { ...row, dimensions: row.dimensions ? JSON.parse(row.dimensions) : null } : null;
  }

  deleteMetricsOlderThan(days) {
    return this._deleteOldMetrics.run(days);
  }

  deletePm2MetricsOlderThan(days) {
    return this._deletePm2Metrics.run(days);
  }

  deleteMetricsByExactName(name, days, anchor = 'now', signal) {
    return deleteRetentionBatches(this._deleteMetricsByExactName, { name, days, anchor }, signal);
  }

  deleteMetricsByName(metricNamePattern, days) {
    return this._deleteMetricsByName.run({
      metric_name_pattern: metricNamePattern,
      days
    });
  }

  deleteOtherLegacyMetricsOlderThan(days, anchor = 'now', signal) {
    return deleteRetentionBatches(this._deleteMetricsExcludingPatterns, { days, anchor }, signal);
  }

  upsertPm2State(processName, state = {}) {
    if (!processName) return { changes: 0 };
    const info = this._upsertPm2State.run({
      process_name: processName,
      status: state.status || 'unknown',
      cpu: Number(state.cpu) || 0,
      memory_bytes: Math.max(0, Math.floor(Number(state.memory_bytes ?? state.memory) || 0)),
      restarts: Math.max(0, Math.floor(Number(state.restarts) || 0)),
      uptime_ms: Math.max(0, Math.floor(Number(state.uptime_ms ?? state.uptime) || 0)),
      updated_at: state.updated_at || new Date().toISOString()
    });
    return { changes: info.changes };
  }

  getAllPm2State() {
    return this._getAllPm2State.all().map(row => ({
      process_name: row.process_name,
      name: row.process_name,
      status: row.status,
      cpu: row.cpu,
      memory_bytes: row.memory_bytes,
      memory: row.memory_bytes,
      restarts: row.restarts,
      uptime_ms: row.uptime_ms,
      uptime: row.uptime_ms,
      updated_at: row.updated_at
    }));
  }

  deleteSnapshotsOlderThan(days, anchor = 'now', signal) {
    return deleteRetentionBatches(this._deleteOldSnapshots, { days, anchor }, signal);
  }

  walCheckpoint() {
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  dbSizeBytes() {
    try {
      const row = this.db.prepare('PRAGMA database_list').all().find(r => r.name === 'main');
      if (!row?.file) return 0;
      return fs.statSync(row.file).size;
    } catch {
      return 0;
    }
  }

  #planStatSteps() {
    const tableInfo = this.db.prepare(`
      SELECT tables.wr FROM main.sqlite_schema AS schema
      JOIN pragma_table_list AS tables ON tables.schema = 'main' AND tables.name = schema.name
      WHERE schema.type = 'table' AND schema.name = ?
    `);
    const indexList = this.db.prepare("SELECT name, partial FROM pragma_index_list(?, 'main')");
    const steps = [];
    for (const { optimize } of this.db.pragma('main.optimize(0x10003)')) {
      const identifier = /^ANALYZE "main"\."((?:[^"]|"")*)"$/.exec(optimize)?.[1];
      const table = identifier?.replaceAll('""', '"');
      const info = table === undefined ? undefined : tableInfo.get(table);
      if (!info) {
        process.stderr.write('[db.stats] Skipped an unrecognized table from SQLite optimize\n');
        continue;
      }
      const indexes = info.wr ? [] : indexList.all(table);
      if (indexes.every(index => index.partial === 1)) steps.push({ table, target: table });
      else for (const { name } of indexes) steps.push({ table, target: name });
    }
    return steps;
  }

  #readPlannerStats(table) {
    const stat1 = this.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = 'sqlite_stat1' AND type = 'table'");
    if (!stat1.get()) return [];
    return this.db.prepare('SELECT tbl, idx, stat FROM main.sqlite_stat1 WHERE tbl = ? ORDER BY idx, stat').all(table);
  }

  async refreshPlannerStats({ signal } = {}) {
    const startedAt = performance.now();
    const analyzed = new Map();
    let error;
    const runPending = async () => {
      while (this.#pendingStatSteps.length && !signal?.aborted) {
        const { table, target } = this.#pendingStatSteps[0];
        this.#statRowsBeforeTable ??= this.#readPlannerStats(table);
        const stepStartedAt = performance.now();
        this.db.exec(`ANALYZE "main".${quoteIdentifier(target)}`);
        const ms = performance.now() - stepStartedAt;
        this.#pendingStatSteps.shift();
        const entry = analyzed.get(table) ?? { table, steps: 0, ms: 0, maxStepMs: 0, changed: false };
        entry.steps++;
        entry.ms += ms;
        entry.maxStepMs = Math.max(entry.maxStepMs, ms);
        analyzed.set(table, entry);
        if (this.#pendingStatSteps[0]?.table !== table) {
          const before = this.#statRowsBeforeTable;
          this.#statRowsBeforeTable = undefined;
          const after = this.#readPlannerStats(table);
          entry.changed ||= !isDeepStrictEqual(before, after);
        }
        await yieldToEventLoop();
      }
    };
    try {
      if (this.#pendingStatSteps.length) await runPending();
      if (!signal?.aborted) {
        this.#pendingStatSteps = this.#planStatSteps();
        await runPending();
      }
    } catch (cause) {
      error = cause;
    }
    const tables = [...analyzed.values()];
    const changed = tables.some(entry => entry.changed);
    if (changed || error) {
      const maxStepMs = tables.reduce((max, entry) => Math.max(max, entry.maxStepMs), 0);
      const status = error ? `Refresh failed: ${error.message}` : 'Refreshed planner statistics';
      process.stderr.write(`[db.stats] ${status} (${(performance.now() - startedAt).toFixed(1)}ms total, longest step ${maxStepMs.toFixed(1)}ms)\n`);
    }
    return { changed, analyzed: tables, pending: this.#pendingStatSteps.length, error };
  }

  vacuum() {
    this.db.exec('VACUUM');
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    this.db.pragma('optimize');
    return { vacuumed: true };
  }

  autoVacuumMode() {
    return this.db.pragma('auto_vacuum', { simple: true });
  }

  spaceUsage() {
    const pageCount = this.db.pragma('page_count', { simple: true });
    const freePages = this.db.pragma('freelist_count', { simple: true });
    const pageSize = this.db.pragma('page_size', { simple: true });
    return { pageCount, freePages, pageSize, effectiveBytes: (pageCount - freePages) * pageSize };
  }

  diskFreeBytes() {
    const file = this.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    if (!file) return null;
    const stats = fs.statfsSync(path.dirname(file));
    return stats.bavail * stats.bsize;
  }

  enableIncrementalVacuum(maxEffectiveBytes = 2 * 1024 * 1024 * 1024) {
    const mode = this.autoVacuumMode();
    if (mode === 2) return { converted: false, alreadyEnabled: true };
    const { effectiveBytes } = this.spaceUsage();
    let freeBytes = null;
    try { freeBytes = this.diskFreeBytes(); } catch { /* Skip when free space cannot be verified. */ }
    const reason = effectiveBytes > maxEffectiveBytes ? 'effective_data_too_large'
      : !Number.isFinite(freeBytes) ? 'disk_space_unknown'
        : freeBytes < effectiveBytes * 2 ? 'insufficient_disk_space' : null;
    if (reason) return { converted: false, skipped: true, reason, effectiveBytes, freeBytes };
    this.db.pragma('auto_vacuum = INCREMENTAL');
    // FULL already has pointer maps. NONE needs a single rewrite to create them.
    if (mode === 0) this.vacuum();
    return { converted: true, effectiveBytes, freeBytes };
  }

  incrementalVacuum(pages = 1000) {
    if (!Number.isSafeInteger(pages) || pages < 1) throw new RangeError('Invalid vacuum page limit');
    const before = this.spaceUsage().freePages;
    this.db.pragma(`incremental_vacuum(${pages})`);
    return Math.max(0, before - this.spaceUsage().freePages);
  }

  insertFact(fact) {
    this._insertFact.run({
      timestamp: fact.timestamp,
      fact_type: fact.fact_type,
      runtime: fact.runtime || DEFAULT_RUNTIME,
      session_id: fact.session_id || null,
      project: fact.project || null,
      data: fact.data ? JSON.stringify(fact.data) : null
    });
  }

  queryFacts({ since, until, types, project, limit = 100 }) {
    const s = since || '1970-01-01T00:00:00Z';
    const u = until || '2099-12-31T23:59:59Z';
    let rows = this._queryFacts.all({ since: s, until: u, limit });
    if (types && types.length > 0) {
      const typeSet = new Set(types);
      rows = rows.filter(r => typeSet.has(r.fact_type));
    }
    if (project) {
      rows = rows.filter(r => r.project === project);
    }
    return rows.map(row => ({
      ...row,
      data: row.data ? JSON.parse(row.data) : null
    }));
  }

  deleteFactsOlderThan(days, anchor = 'now', signal) {
    return deleteRetentionBatches(this._deleteOldFacts, { days, anchor }, signal);
  }

  upsertSourceHealth(name, signalType, status, extra) {
    this._upsertSourceHealth.run({
      name,
      signal_type: signalType,
      status,
      extra: extra ? JSON.stringify(extra) : null
    });
  }

  getSourceHealth() {
    return this._getSourceHealth.all().map(row => ({
      ...row,
      extra: row.extra ? JSON.parse(row.extra) : null
    }));
  }

  getCollectorLiveness() {
    return this._getCollectorLiveness.all().map(row => ({
      ...row,
      extra: row.extra ? JSON.parse(row.extra) : null
    }));
  }

  saveSnapshot(snapshot) {
    this._saveSnapshot.run({
      runtime: snapshot.runtime,
      session_id: snapshot.session_id || null,
      running_tool: snapshot.running_tool ? JSON.stringify(snapshot.running_tool) : null,
      open_turn: snapshot.open_turn ? JSON.stringify(snapshot.open_turn) : null,
      pending_permission: snapshot.pending_permission ? JSON.stringify(snapshot.pending_permission) : null,
      last_progress_cursor: snapshot.last_progress_cursor,
      last_message: snapshot.last_message || null,
      last_prompt: snapshot.last_prompt || null,
      last_progress_at: snapshot.last_progress_at || null
    });
  }

  latestSnapshot(runtime, sessionId) {
    const row = this._latestSnapshot.get({ runtime, session_id: sessionId || null });
    if (!row) return null;
    return {
      ...row,
      running_tool: row.running_tool ? JSON.parse(row.running_tool) : null,
      open_turn: row.open_turn ? JSON.parse(row.open_turn) : null,
      pending_permission: row.pending_permission ? JSON.parse(row.pending_permission) : null
    };
  }

  insertSession(tokenHash, now, remember = false) {
    this._insertSession.run(tokenHash, now, now, remember ? 1 : 0);
  }

  getSession(tokenHash) {
    return this._getSession.get(tokenHash) || null;
  }

  touchSession(tokenHash, now) {
    this._touchSession.run(now, tokenHash);
  }

  deleteSession(tokenHash) {
    this._deleteSession.run(tokenHash);
  }

  cleanupSessions(absoluteCutoff, idleCutoff) {
    return this._cleanupSessions.run(absoluteCutoff, idleCutoff);
  }

  upsertCodexRolloutPath({ runtime, sessionId, transcriptPath, lastEventAt }) {
    if (!runtime || !sessionId || !transcriptPath || typeof transcriptPath !== 'string') return { changes: 0 };
    if (!transcriptPath.endsWith('.jsonl')) return { changes: 0 };
    const previous = this.db.prepare('SELECT transcript_path FROM codex_rollout_paths WHERE runtime = ? AND session_id = ?').get(runtime, sessionId);
    const info = this._upsertCodexRolloutPath.run({
      runtime,
      session_id: sessionId,
      transcript_path: transcriptPath,
      last_event_at: lastEventAt || null
    });
    if (info.changes && previous?.transcript_path !== transcriptPath) this.historyRevision++;
    return { changes: info.changes };
  }

  transcriptStartsSince(since) { return this._transcriptStarts.all(since); }

  insertUsageTranscript(mapping, now) {
    return this._insertUsageTranscript.run({ ...mapping,
      parent_path: mapping.parent_path ?? null, session_group: mapping.session_group ?? null,
      run_id: mapping.run_id ?? null, byte_offset: mapping.byte_offset ?? 0, kind: mapping.kind ?? 'session', now });
  }

  getUsageTranscript(file) { return this._getUsageTranscript.get(file) ?? null; }
  activeUsageTranscripts(limit = 50) { return this._activeUsageTranscripts.all(limit); }
  currentOriginTranscript(runtime, runId) { return this._currentOriginTranscript.get(runtime, runId) ?? null; }
  mainTranscripts(runtime) { return this._mainTranscripts.all(runtime); }
  childSessionIds() { return this._childSessionIds.all().map(row => row.session_id); }
  missingUsageTranscripts() { return this._missingUsageTranscripts.all(); }
  restoreUsageTranscript(file) { return this._restoreUsageTranscript.run(file); }
  updateUsageTranscript(file, { byte_offset = null, status = 'active', now }) {
    return this._updateUsageTranscript.run({ transcript_path: file, byte_offset, status, now });
  }
  pruneUsageTranscripts(before) { return this._pruneUsageTranscripts.run(before); }

  latestCodexRolloutPath(runtime) {
    if (!runtime) return null;
    const row = this._latestCodexRolloutPath.get({ runtime });
    return row ? {
      runtime: row.runtime,
      session_id: row.session_id,
      transcript_path: row.transcript_path,
      last_event_at: row.last_event_at,
      updated_at: row.updated_at
    } : null;
  }

  getCodexRolloutCursor(transcriptPath) {
    if (!transcriptPath) return null;
    const row = this._getCodexRolloutCursor.get(transcriptPath);
    return row ? {
      transcript_path: row.transcript_path,
      byte_offset: row.byte_offset,
      session_id: row.session_id,
      updated_at: row.updated_at
    } : null;
  }

  upsertCodexRolloutCursor({ transcriptPath, byteOffset, sessionId }) {
    if (!transcriptPath || !Number.isFinite(byteOffset) || byteOffset < 0) return { changes: 0 };
    const info = this._upsertCodexRolloutCursor.run({
      transcript_path: transcriptPath,
      byte_offset: Math.floor(byteOffset),
      session_id: sessionId || null
    });
    return { changes: info.changes };
  }

  aggregateCost({ since, until, sessionId } = {}) {
    const { clause, params } = this._metricBoundsWhere({ since, until, sessionId });
    const sql = `
      SELECT SUM(cost) AS total, COUNT(cost) AS cnt FROM (
        SELECT metric_value AS cost FROM metric_points
        WHERE metric_name = 'api_request_cost'${clause}
        UNION ALL
        SELECT json_extract(dimensions, '$.cost') AS cost FROM metric_points
        WHERE metric_name = 'usage_event'
          AND json_extract(dimensions, '$.cost') IS NOT NULL${clause}
      )`;
    const row = this.db.prepare(sql).get(params);
    if (!row || row.cnt === 0) return null;
    return row.total;
  }

  getProjectDistribution({ since, until, toolWeights = {} } = {}) {
    const s = since || '1970-01-01T00:00:00Z';
    const u = until || '2099-12-31T23:59:59Z';

    // Get rows with project attribution from JSONL-ingested metrics
    const rows = this.db.prepare(`
      SELECT metric_value, dimensions FROM metric_points
      WHERE metric_name IN ('api_request_tokens', 'usage_event')
        AND timestamp >= @since AND timestamp <= @until
    `).all({ since: s, until: u });

    let totalTokens = 0;
    let totalOutput = 0;
    const projectOutputTokens = {};

    for (const row of rows) {
      let dims;
      try { dims = JSON.parse(row.dimensions); } catch { continue; }
      const output = dims.output || 0;
      const totalInput = Number(row.metric_value) || dims.total_input || 0;
      totalTokens += totalInput + output;
      totalOutput += output;

      const projects = dims.projects;
      if (Array.isArray(projects) && projects.length > 0) {
        const share = output / projects.length;
        for (const p of projects) {
          projectOutputTokens[p] = (projectOutputTokens[p] || 0) + share;
        }
      } else {
        // Fall back to hook-based project extraction for older data without project attribution
        // (these records were ingested before the project extraction was added)
      }
    }

    // Distribute unattributed output tokens using hook tool call proportions
    const attributedOutput = Object.values(projectOutputTokens).reduce((a, b) => a + b, 0);
    const unattributedOutput = totalOutput - attributedOutput;

    if (unattributedOutput > 0) {
      const events = this.db.prepare(`
        SELECT summary FROM runtime_events
        WHERE event_type IN ('post_tool_use', 'tool_call', 'tool_result')
          AND timestamp >= @since AND timestamp <= @until
      `).all({ since: s, until: u });

      const hookCounts = {};
      for (const e of events) {
        for (const project of this._extractProjectsFromSummary(e.summary)) {
          hookCounts[project] = (hookCounts[project] || 0) + 1;
        }
      }
      for (const [project, count] of Object.entries(toolWeights)) {
        hookCounts[project] = (hookCounts[project] || 0) + count;
      }
      const totalHookCalls = Object.values(hookCounts).reduce((a, b) => a + b, 0) || 1;
      for (const [p, count] of Object.entries(hookCounts)) {
        projectOutputTokens[p] = (projectOutputTokens[p] || 0) + unattributedOutput * (count / totalHookCalls);
      }
    }

    const totalCost = this.aggregateCost({ since: s, until: u }) || 0;

    const items = Object.entries(projectOutputTokens)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([name, outputTok]) => {
        const pct = totalOutput > 0 ? outputTok / totalOutput : 0;
        return {
          name,
          outputTokens: Math.round(outputTok),
          cost: +(totalCost * pct).toFixed(4),
          percentage: +(pct * 100).toFixed(1)
        };
      });

    return { items, totalTokens, totalOutput, totalCost };
  }

  _extractProjectsFromSummary(summary) {
    const projects = new Set();
    for (const filePath of this._extractFilePaths(summary)) {
      const project = this._extractProject(filePath);
      if (project) projects.add(project);
    }
    return [...projects];
  }

  _extractFilePaths(summary) {
    if (!summary) return [];
    const paths = new Set();
    const pathPattern = /(?:~\/|\/)?(?:Users\/[^/\s]+\/zylos\/|zylos\/)?(?:workspace|\.claude\/skills|skills)\/[^\s,'")]+/g;
    for (const match of summary.matchAll(pathPattern)) {
      paths.add(match[0]);
    }
    return [...paths];
  }

  _extractProject(filePath) {
    if (!filePath) return null;
    const parts = filePath.replace(/^\/+/, '').split('/');
    const wsIdx = parts.indexOf('workspace');
    if (wsIdx >= 0 && parts[wsIdx + 1]) return parts[wsIdx + 1];
    const skillsIdx = parts.indexOf('skills');
    if (skillsIdx >= 0 && parts[skillsIdx + 1]) return parts[skillsIdx + 1];
    return null;
  }

  _metricBoundsWhere({ since, until, sessionId } = {}) {
    let clause = '';
    const params = {};
    if (since) { clause += ' AND timestamp >= @since'; params.since = since; }
    if (until) { clause += ' AND timestamp <= @until'; params.until = until; }
    if (sessionId) { clause += ' AND session_id = @sessionId'; params.sessionId = sessionId; }
    return { clause, params };
  }

  insertApiKey({ name, keyHash, scope, component = null }) {
    return this._insertApiKey.run({ name, key_hash: keyHash, scope, last_component: component });
  }

  getApiKeyByHash(hash) {
    return this._getApiKeyByHash.get(hash) || null;
  }

  listActiveApiKeys() {
    return this._listActiveApiKeys.all();
  }

  getApiKeyByName(name) {
    return this._getApiKeyByName.get(name) || null;
  }

  listApiKeys() {
    return this._listApiKeys.all();
  }

  /** Up to `limit` keys after `after` ([revoked 0|1, created_at, id]): active first, then created_at DESC, id DESC. */
  listApiKeysPage({ after = null, limit, q = null }) {
    return this._listApiKeysPage.all({ q, afterRevoked: after?.[0] ?? null, afterCreated: after?.[1] ?? null, afterId: after?.[2] ?? null, limit });
  }

  /** Active and revoked key counts, and the number of keys whose name matches `q`. */
  countApiKeys(q = null) {
    return this._countApiKeys.get({ q });
  }

  revokeApiKey(name) {
    return this._revokeApiKey.run(name);
  }

  /** Changes an active key's scope; its existing tokens follow on their next request. Returns the updated key or null. */
  setApiKeyScope(name, scope, component = null) {
    return this._setApiKeyScope.run(scope, component, name).changes ? this.getApiKeyByName(name) : null;
  }

  rotateApiKey(name, keyHash, component = null) {
    return this._rotateApiKeyTx(name, keyHash, component);
  }

  hardDeleteApiKey(name, { includeAdmin = true } = {}) {
    return this._hardDeleteApiKeyTx(name, includeAdmin);
  }

  purgeRevokedApiKeys({ includeAdmin = true } = {}) {
    return this._purgeRevokedApiKeysTx(Number(includeAdmin));
  }

  touchApiKey(id) {
    this._touchApiKey.run(id);
  }

  insertApiSession({ tokenHash, apiKeyId, scope, createdAt, expiresAt }) {
    this._insertApiSession.run({
      token_hash: tokenHash,
      api_key_id: apiKeyId,
      scope,
      created_at: createdAt,
      expires_at: expiresAt,
    });
  }

  getApiSession(tokenHash) {
    return this._getApiSession.get(tokenHash) || null;
  }

  cleanupExpiredApiSessions() {
    this._deleteExpiredApiSessions.run(Date.now());
  }

  close() {
    this.db.close();
  }

  _parseEventRow(row) {
    return {
      ...row,
      metadata: row.metadata ? JSON.parse(row.metadata) : null
    };
  }
}
