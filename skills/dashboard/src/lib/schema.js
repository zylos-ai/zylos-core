import { EVENT_AGENT_ID } from './runtime-event-agent.js';
import { SUMMARY_GROUP, SUMMARY_HOUR, SUMMARY_TOOL, SUMMARY_TYPES } from './runtime-event-summary.js';
import { migrateUsageTranscriptRuntime, runtimeConstraint } from './usage-transcript-migration.js';

const SCHEMA_V2_SESSIONS = `
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  remember INTEGER NOT NULL DEFAULT 0
);
`;

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS runtime_events (
  id TEXT PRIMARY KEY,
  ingest_id TEXT NOT NULL UNIQUE,
  event_seq INTEGER NOT NULL,
  timestamp TEXT NOT NULL,
  runtime TEXT NOT NULL DEFAULT 'claude',
  session_id TEXT,
  event_type TEXT NOT NULL,
  category TEXT NOT NULL,
  summary TEXT,
  duration_ms INTEGER,
  metadata TEXT,
  source TEXT NOT NULL DEFAULT 'hook',
  confidence TEXT NOT NULL DEFAULT 'actual'
);
CREATE INDEX IF NOT EXISTS idx_events_seq ON runtime_events(event_seq);
CREATE INDEX IF NOT EXISTS idx_events_type ON runtime_events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON runtime_events(timestamp);
CREATE INDEX IF NOT EXISTS idx_events_session ON runtime_events(session_id);

CREATE TABLE IF NOT EXISTS metric_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  runtime TEXT NOT NULL DEFAULT 'claude',
  session_id TEXT,
  metric_name TEXT NOT NULL,
  metric_value REAL NOT NULL,
  dimensions TEXT,
  source TEXT NOT NULL,
  confidence TEXT NOT NULL DEFAULT 'actual'
);
CREATE INDEX IF NOT EXISTS idx_metrics_name_ts ON metric_points(metric_name, timestamp);

CREATE TABLE IF NOT EXISTS activity_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  fact_type TEXT NOT NULL,
  runtime TEXT NOT NULL DEFAULT 'claude',
  session_id TEXT,
  project TEXT,
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_facts_type_ts ON activity_facts(fact_type, timestamp);

CREATE TABLE IF NOT EXISTS source_health (
  name TEXT NOT NULL,
  signal_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  extra TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (name, signal_type)
);

CREATE TABLE IF NOT EXISTS state_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runtime TEXT NOT NULL,
  session_id TEXT,
  running_tool TEXT,
  open_turn TEXT,
  pending_permission TEXT,
  -- Retired state-engine field; retained to avoid a schema migration.
  possibly_stuck_since TEXT,
  last_progress_cursor INTEGER NOT NULL,
  last_message TEXT,
  snapshot_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_snapshots_latest ON state_snapshots(runtime, session_id, snapshot_at DESC);
`;

// Shared by the service and the side-effect-free schema owner.
export const TARGET_SCHEMA_VERSION = 35;

const EVENT_AGENT_INDEX = 'idx_events_group_run_type_agent';
const EVENT_AGENT_INDEX_KEYS = `session_group, run_id, event_type, ${EVENT_AGENT_ID}, timestamp, event_seq`;

function verifyEventAgentIndex(db) {
  const index = db.pragma('index_list(runtime_events)').find(item => item.name === EVENT_AGENT_INDEX);
  const columns = db.pragma(`index_info(${EVENT_AGENT_INDEX})`).map(column => column.name);
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").pluck().get(EVENT_AGENT_INDEX);
  // SQLite omits IF NOT EXISTS in stored DDL. Normalize whitespace outside string literals.
  const sqlTokens = value => value?.match(/'(?:[^']|'')*'|[a-zA-Z_][a-zA-Z_0-9]*|[^\s]/g)?.join(' ');
  const expected = `CREATE INDEX ${EVENT_AGENT_INDEX} ON runtime_events (${EVENT_AGENT_INDEX_KEYS})`;
  if (!index || index.unique || index.partial
      || columns.join(',') !== 'session_group,run_id,event_type,,timestamp,event_seq'
      || sqlTokens(sql) !== sqlTokens(expected)) {
    throw new Error('Unsupported Dashboard event agent index');
  }
}

export function inspectDatabase(db) {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  const currentVersion = hasTable ? (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v ?? 0) : 0;
  if (!Number.isInteger(currentVersion) || currentVersion < 0) throw new Error('Unsupported Dashboard schema version');
  if (currentVersion === TARGET_SCHEMA_VERSION) {
    const required = {
      chat_pins: 'tab conversation_id position',
      chat_read_positions: 'conversation_id last_read',
      chat_attachments: 'id local_id namespace storage_name name size mime kind source principal created_at c4_watermark scanned_c4_id scan_upper_id next_check_at',
      chat_attachment_messages: 'attachment_id c4_id',
      chat_answers: 'answer_id question_c4_id session_group endpoint_id content action created_at',
      chat_answer_deliveries: 'answer_id state c4_id error updated_at',
      chat_question_controls: 'question_c4_id operation replacement_interrupt_id control_message_id created_at',
      chat_questions: 'c4_id session_group endpoint_id message_id interrupt_id question_summary constraints status created_at',
      runtime_event_hourly: 'hour session_group event_type tool_name count',
      usage_series_revision: 'id version',
      runtime_events: 'id ingest_id event_seq timestamp runtime session_id event_type category summary duration_ms metadata source confidence session_group run_id',
      metric_points: 'id timestamp runtime session_id metric_name metric_value dimensions source confidence session_group',
      group_display_names: 'session_group display_name source updated_at',
      chat_conversations: 'local_id namespace display_name state created_at updated_at first_message_id first_content pending_content last_message_id last_outcome',
      usage_transcripts: 'transcript_path parent_path runtime session_group run_id session_id byte_offset status first_seen_at updated_at kind',
      activity_facts: 'id timestamp fact_type runtime session_id project data',
      source_health: 'name signal_type status extra updated_at',
      state_snapshots: 'id runtime session_id running_tool open_turn pending_permission possibly_stuck_since last_progress_cursor snapshot_at last_message last_prompt last_progress_at',
      auth_sessions: 'token_hash created_at last_activity_at remember',
      push_targets: 'token relay session_hash created_at',
      codex_rollout_paths: 'runtime session_id transcript_path last_event_at updated_at',
      codex_rollout_cursors: 'transcript_path byte_offset session_id updated_at',
      api_keys: 'id name key_hash scope created_at last_used_at revoked_at last_component',
      api_sessions: 'token_hash api_key_id scope created_at expires_at',
      pm2_latest_state: 'process_name status cpu memory_bytes restarts uptime_ms updated_at',
      core_log_cursors: 'stream file_dev file_ino generation anchor_len anchor_sha256 file_name byte_offset status updated_at',
    };
    for (const [table, columns] of Object.entries(required)) {
      db.prepare(`SELECT ${columns.split(' ').join(', ')} FROM ${table} LIMIT 0`).all();
    }
    for (const [table, expected] of [
      ['chat_attachments', 'id'], ['chat_attachment_messages', 'attachment_id,c4_id'],
    ]) {
      const actual = db.pragma(`table_info(${table})`).filter(column => column.pk)
        .sort((a, b) => a.pk - b.pk).map(column => column.name).join(',');
      if (actual !== expected) throw new Error('Unsupported Dashboard attachment identity');
    }
    for (const [table, name, expected] of [
      ['chat_attachments', 'idx_chat_attachments_due', 'next_check_at,id'],
      ['chat_attachments', 'idx_chat_attachments_conversation', 'namespace,local_id,id'],
      ['chat_attachment_messages', 'idx_chat_attachment_messages_row', 'c4_id,attachment_id'],
    ]) {
      const index = db.pragma(`index_list(${table})`).find(item => item.name === name);
      if (!index || index.unique || index.partial
          || db.pragma(`index_info(${name})`).map(column => column.name).join(',') !== expected) {
        throw new Error('Unsupported Dashboard attachment lookup index');
      }
    }
    const questionKey = db.pragma('table_info(chat_questions)').filter(column => column.pk).map(column => column.name);
    const questionReference = db.pragma('index_list(chat_questions)').some(index => index.unique
      && db.pragma(`index_info(${index.name})`).map(column => column.name).join(',') === 'session_group,interrupt_id');
    if (questionKey.join(',') !== 'c4_id' || !questionReference) throw new Error('Unsupported Dashboard question identity');
    for (const [table, key, required] of [
      ['chat_answers', 'answer_id', ['answer_id', 'question_c4_id', 'session_group', 'endpoint_id', 'content', 'action', 'created_at']],
      ['chat_answer_deliveries', 'answer_id', ['answer_id', 'state', 'updated_at']],
      ['chat_question_controls', 'question_c4_id', ['question_c4_id', 'operation', 'control_message_id', 'created_at']],
    ]) {
      const columns = db.pragma(`table_info(${table})`);
      if (columns.filter(column => column.pk).map(column => column.name).join(',') !== key
          || required.some(name => !columns.find(column => column.name === name)?.notnull)
          || columns.some(column => column.type.toUpperCase() !==
            (['created_at', 'updated_at', 'c4_id'].includes(column.name) ? 'INTEGER' : 'TEXT'))) {
        throw new Error('Unsupported Dashboard answer persistence');
      }
    }
    const answerUnique = db.pragma('index_list(chat_answers)').some(index => index.unique
      && db.pragma(`index_info(${index.name})`).map(column => column.name).join(',') === 'question_c4_id');
    if (!answerUnique) throw new Error('Unsupported Dashboard answer identity');
    for (const [table, name, expected] of [
      ['chat_answers', 'idx_chat_answers_group', 'session_group,answer_id'],
      ['chat_answer_deliveries', 'idx_chat_answer_deliveries_state', 'state,answer_id'],
    ]) {
      const index = db.pragma(`index_list(${table})`).find(item => item.name === name);
      if (!index || index.unique || index.partial
          || db.pragma(`index_info(${name})`).map(column => column.name).join(',') !== expected) {
        throw new Error('Unsupported Dashboard answer lookup index');
      }
    }
    const indexes = db.pragma('index_list(core_log_cursors)');
    const active = indexes.find(index => index.name === 'idx_core_log_cursors_active');
    const activeColumns = db.pragma('index_info(idx_core_log_cursors_active)').map(column => column.name);
    const activeSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_core_log_cursors_active'").get()?.sql || '';
    if (!active?.unique || !active.partial || activeColumns.join(',') !== 'stream,file_dev,file_ino'
        || !/WHERE\s+status\s*=\s*'active'\s*;?$/i.test(activeSql)) throw new Error('Unsupported Dashboard active cursor index');
    const groupColumns = db.pragma('index_info(idx_events_group_seq)').map(column => column.name);
    const group = db.pragma('index_list(runtime_events)').find(index => index.name === 'idx_events_group_seq');
    if (!group || group.unique || group.partial || groupColumns.join(',') !== 'session_group,event_seq') throw new Error('Unsupported Dashboard event group index');
    verifyEventAgentIndex(db);
    const runColumns = db.pragma('index_info(idx_events_group_run_seq)').map(column => column.name);
    const run = db.pragma('index_list(runtime_events)').find(index => index.name === 'idx_events_group_run_seq');
    if (!run || run.unique || run.partial || runColumns.join(',') !== 'session_group,run_id,event_seq') throw new Error('Unsupported Dashboard event run index');
    for (const [table, name, columns] of [
      ['metric_points', 'idx_metric_points_group_ts', 'metric_name,session_group,timestamp'],
      ['usage_transcripts', 'idx_usage_transcripts_status_updated', 'status,updated_at'],
    ]) {
      const index = db.pragma(`index_list(${table})`).find(item => item.name === name);
      const actual = db.pragma(`index_info(${name})`).map(column => column.name);
      if (!index || index.unique || index.partial || actual.join(',') !== columns) throw new Error('Unsupported Dashboard group data index');
    }
    const usageTableSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='usage_transcripts'").get()?.sql;
    if (!usageTableSql?.includes(runtimeConstraint)
        || !db.pragma('table_info(usage_transcripts)').find(column => column.name === 'runtime')?.notnull) {
      throw new Error('Unsupported Dashboard usage transcript runtime constraint');
    }
    const draftIndex = db.pragma('index_list(chat_conversations)').find(index => index.name === 'idx_chat_conversations_drafts_page');
    const draftIndexSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_chat_conversations_drafts_page'").get()?.sql ?? '';
    if (!draftIndex || draftIndex.unique || !draftIndex.partial
        || !/ON\s+chat_conversations\s*\(updated_at\s*\/\s*86400000\.0\s*\+\s*2440587\.5\s+DESC,\s*\('d:'\s*\|\|\s*local_id\)\s+COLLATE\s+BINARY\)\s+WHERE\s+state\s*<>\s*'active'\s*;?$/i.test(draftIndexSql)) {
      throw new Error('Unsupported Dashboard draft page index');
    }
    const drafts = db.pragma('table_info(chat_conversations)');
    if (drafts.filter(column => column.pk).map(column => column.name).join(',') !== 'local_id'
        || drafts.find(column => column.name === 'local_id')?.type.toUpperCase() !== 'TEXT'
        || ['namespace', 'display_name'].some(name => drafts.find(column => column.name === name)?.notnull)
        || ['local_id', 'state', 'created_at', 'updated_at'].some(name => !drafts.find(column => column.name === name)?.notnull)) {
      throw new Error('Unsupported Dashboard conversation registration');
    }
    const cursorColumns = db.pragma('table_info(core_log_cursors)');
    const primary = cursorColumns.filter(column => column.pk).sort((a,b) => a.pk-b.pk).map(column => column.name);
    if (primary.join(',') !== 'stream,file_dev,file_ino,generation') throw new Error('Unsupported Dashboard cursor primary key');
    const identity = db.pragma('table_info(runtime_events)').filter(column => ['session_group','run_id'].includes(column.name));
    if (identity.some(column => column.notnull || column.dflt_value !== null || column.type.toUpperCase() !== 'TEXT')) throw new Error('Unsupported Dashboard nullable event identity');
  }
  return { currentVersion, targetVersion: TARGET_SCHEMA_VERSION, needsMigration: currentVersion < TARGET_SCHEMA_VERSION };
}

export function migrateDatabase(db, { conversationHighwater = () => 0 } = {}) {
  const { currentVersion } = inspectDatabase(db);
  if (currentVersion > TARGET_SCHEMA_VERSION) {
    const error = new Error(`Dashboard schema ${currentVersion} is newer than supported ${TARGET_SCHEMA_VERSION}`);
    error.code = 'SCHEMA_TOO_NEW';
    throw error;
  }
    if (currentVersion < 1) {
      db.exec(SCHEMA_V1);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(1);
    }
    if (currentVersion < 2) {
      db.exec(SCHEMA_V2_SESSIONS);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(2);
    }
    if (currentVersion < 3) {
      const cols = db.pragma('table_info(state_snapshots)').map(c => c.name);
      if (!cols.includes('last_message')) {
        db.exec('ALTER TABLE state_snapshots ADD COLUMN last_message TEXT');
      }
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(3);
    }
    if (currentVersion < 4) {
      const cols = db.pragma('table_info(state_snapshots)').map(c => c.name);
      if (!cols.includes('last_prompt')) {
        db.exec('ALTER TABLE state_snapshots ADD COLUMN last_prompt TEXT');
      }
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(4);
    }
    if (currentVersion < 5) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_metric_points_name_session_ts
        ON metric_points (metric_name, session_id, timestamp)
      `);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(5);
    }
    if (currentVersion < 6) {
      const cols = db.pragma('table_info(state_snapshots)').map(c => c.name);
      if (!cols.includes('last_progress_at')) {
        db.exec('ALTER TABLE state_snapshots ADD COLUMN last_progress_at TEXT');
      }
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(6);
    }
    if (currentVersion < 7) {
      const cols = db.pragma('table_info(auth_sessions)').map(c => c.name);
      if (!cols.includes('remember')) {
        db.exec('ALTER TABLE auth_sessions ADD COLUMN remember INTEGER NOT NULL DEFAULT 0');
      }
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(7);
    }
    if (currentVersion < 8) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS codex_rollout_paths (
          runtime TEXT NOT NULL,
          session_id TEXT NOT NULL,
          transcript_path TEXT NOT NULL,
          last_event_at TEXT,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (runtime, session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_codex_rollout_paths_updated
        ON codex_rollout_paths (runtime, updated_at DESC);

        CREATE TABLE IF NOT EXISTS codex_rollout_cursors (
          transcript_path TEXT PRIMARY KEY,
          byte_offset INTEGER NOT NULL DEFAULT 0,
          session_id TEXT,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(8);
    }
    if (currentVersion < 9) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS api_keys (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          key_hash TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'read',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          last_used_at TEXT,
          revoked_at TEXT
        );

        CREATE TABLE IF NOT EXISTS api_sessions (
          token_hash TEXT PRIMARY KEY,
          api_key_id INTEGER NOT NULL REFERENCES api_keys(id),
          scope TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_api_sessions_expires ON api_sessions(expires_at);
      `);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(9);
    }
    if (currentVersion < 10) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pm2_latest_state (
          process_name TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          cpu REAL NOT NULL DEFAULT 0,
          memory_bytes INTEGER NOT NULL DEFAULT 0,
          restarts INTEGER NOT NULL DEFAULT 0,
          uptime_ms INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_event_dedup
        ON metric_points (
          COALESCE(session_id, ''),
          source,
          metric_name,
          json_extract(dimensions, '$.event_id')
        )
        WHERE metric_name = 'usage_event'
          AND json_extract(dimensions, '$.event_id') IS NOT NULL;
      `);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(10);
    }
    if (currentVersion < 11) {
      const foreignKeys = db.pragma('foreign_keys', { simple: true });
      db.pragma('foreign_keys = OFF');
      try {
        db.transaction(() => {
          db.exec(`
            DROP TABLE IF EXISTS api_keys_new;
            CREATE TABLE api_keys_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              key_hash TEXT NOT NULL,
              scope TEXT NOT NULL DEFAULT 'read',
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              last_used_at TEXT,
              revoked_at TEXT
            );
            INSERT INTO api_keys_new (id, name, key_hash, scope, created_at, last_used_at, revoked_at)
            SELECT id, name, key_hash, scope, created_at, last_used_at, revoked_at FROM api_keys;
            DROP TABLE api_keys;
            ALTER TABLE api_keys_new RENAME TO api_keys;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_active_name
              ON api_keys(name)
              WHERE revoked_at IS NULL;
            UPDATE sqlite_sequence
              SET seq = (SELECT COALESCE(MAX(id), 0) FROM api_keys)
              WHERE name = 'api_keys';
          `);
          db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(11);
        })();
      } finally {
        db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
      }
    }
    if (currentVersion < 12) {
      // One Claude API response becomes several transcript lines, so usage must
      // be unique per request, not per line. Belt-and-braces behind the
      // collector's own request-level dedup. Partial index: pre-fix rows carry
      // no request_id dimension, so they are excluded and this cannot fail on
      // existing data.
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_event_request_dedup
        ON metric_points (
          source,
          metric_name,
          json_extract(dimensions, '$.request_id')
        )
        WHERE metric_name = 'usage_event'
          AND json_extract(dimensions, '$.request_id') IS NOT NULL;
      `);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(12);
    }
    if (currentVersion < 13) {
      process.stderr.write('[store] Building metric lookup and cost indexes (migration 13)\n');
      db.transaction(() => {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_metric_latest
            ON metric_points(metric_name, source, timestamp);
          CREATE INDEX IF NOT EXISTS idx_metric_cost_time
            ON metric_points(metric_name, timestamp, json_extract(dimensions, '$.cost'));
          CREATE INDEX IF NOT EXISTS idx_metric_cost_session
            ON metric_points(metric_name, session_id, timestamp, json_extract(dimensions, '$.cost'));
        `);
        db.prepare('INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)').run(13);
      })();
    }
    if (currentVersion < 20) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS core_log_cursors (
            stream TEXT NOT NULL,
            file_dev INTEGER NOT NULL,
            file_ino INTEGER NOT NULL,
            generation INTEGER NOT NULL CHECK (generation >= 1),
            anchor_len INTEGER NOT NULL DEFAULT 0 CHECK (anchor_len BETWEEN 0 AND 4096),
            anchor_sha256 TEXT,
            file_name TEXT NOT NULL,
            byte_offset INTEGER NOT NULL DEFAULT 0 CHECK (byte_offset >= 0),
            status TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','done','gap','source_missing')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (stream, file_dev, file_ino, generation),
            CHECK ((anchor_len = 0) = (anchor_sha256 IS NULL)),
            CHECK (anchor_len > 0 OR byte_offset = 0)
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_core_log_cursors_active
            ON core_log_cursors(stream, file_dev, file_ino) WHERE status = 'active';
          ALTER TABLE runtime_events ADD COLUMN session_group TEXT;
          ALTER TABLE runtime_events ADD COLUMN run_id TEXT;
          CREATE INDEX IF NOT EXISTS idx_events_group_seq ON runtime_events(session_group, event_seq);
          INSERT OR IGNORE INTO schema_migrations (version) VALUES (20);
        `);
      })();
    }
    if (currentVersion < 21) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS group_display_names (
            session_group TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('human','agent')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          ALTER TABLE metric_points ADD COLUMN session_group TEXT;
          CREATE INDEX IF NOT EXISTS idx_metric_points_group_ts ON metric_points(metric_name, session_group, timestamp);
          CREATE TABLE IF NOT EXISTS usage_transcripts (
            transcript_path TEXT PRIMARY KEY,
            parent_path TEXT,
            runtime TEXT NOT NULL CHECK (runtime IN ('claude','codex')),
            session_group TEXT, run_id TEXT, session_id TEXT NOT NULL,
            byte_offset INTEGER NOT NULL DEFAULT 0 CHECK (byte_offset >= 0),
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','finished','missing')),
            first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX IF NOT EXISTS idx_usage_transcripts_status_updated ON usage_transcripts(status, updated_at);
          INSERT OR IGNORE INTO schema_migrations (version) VALUES (21);
        `);
      })();
    }
    if (currentVersion < 22) {
      db.transaction(() => {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_events_group_run_seq
            ON runtime_events(session_group, run_id, event_seq);
          INSERT OR IGNORE INTO schema_migrations (version) VALUES (22);
        `);
      })();
    }

    if (currentVersion < 23) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS chat_questions (
            c4_id TEXT PRIMARY KEY NOT NULL,
            session_group TEXT NOT NULL,
            endpoint_id TEXT,
            message_id TEXT NOT NULL,
            interrupt_id TEXT NOT NULL,
            question_summary TEXT NOT NULL,
            constraints TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'paused',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE(session_group, interrupt_id)
          );
          INSERT OR IGNORE INTO schema_migrations (version) VALUES (23);
        `);
      })();
    }
    if (currentVersion < 24) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS chat_conversations (
            local_id TEXT PRIMARY KEY NOT NULL,
            namespace TEXT,
            display_name TEXT,
            state TEXT NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','unknown','active')),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            first_message_id INTEGER,
            first_content TEXT,
            pending_content TEXT,
            last_message_id INTEGER,
            last_outcome TEXT,
            CHECK(state <> 'active' OR (namespace IS NOT NULL AND display_name IS NULL))
          );
          CREATE INDEX IF NOT EXISTS idx_chat_conversations_drafts_page
            ON chat_conversations(updated_at / 86400000.0 + 2440587.5 DESC, ('d:' || local_id) COLLATE BINARY)
            WHERE state <> 'active';
          INSERT OR IGNORE INTO schema_migrations(version) VALUES(24);
        `);
      })();
    }
    if (currentVersion < 25) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS chat_answers (
            answer_id TEXT PRIMARY KEY NOT NULL,
            question_c4_id TEXT NOT NULL UNIQUE,
            session_group TEXT NOT NULL,
            endpoint_id TEXT NOT NULL,
            content TEXT NOT NULL,
            action TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_chat_answers_group ON chat_answers(session_group, answer_id);
          CREATE TABLE IF NOT EXISTS chat_answer_deliveries (
            answer_id TEXT PRIMARY KEY NOT NULL,
            state TEXT NOT NULL DEFAULT 'pending',
            c4_id INTEGER,
            error TEXT,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_chat_answer_deliveries_state ON chat_answer_deliveries(state, answer_id);
          CREATE TABLE IF NOT EXISTS chat_question_controls (
            question_c4_id TEXT PRIMARY KEY NOT NULL,
            operation TEXT NOT NULL,
            replacement_interrupt_id TEXT,
            control_message_id TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          INSERT OR IGNORE INTO schema_migrations(version) VALUES(25);
        `);
      })();
    }
    if (currentVersion < 26) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS chat_attachments (
            id TEXT PRIMARY KEY NOT NULL,
            local_id TEXT NOT NULL,
            namespace TEXT NOT NULL,
            storage_name TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            size INTEGER NOT NULL CHECK(size >= 0),
            mime TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('image','file')),
            source TEXT NOT NULL CHECK(source IN ('user','agent')),
            principal TEXT,
            created_at INTEGER NOT NULL,
            c4_watermark INTEGER NOT NULL CHECK(c4_watermark >= 0),
            scanned_c4_id INTEGER NOT NULL CHECK(scanned_c4_id >= c4_watermark),
            scan_upper_id INTEGER,
            next_check_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_chat_attachments_due ON chat_attachments(next_check_at,id);
          CREATE INDEX IF NOT EXISTS idx_chat_attachments_conversation ON chat_attachments(namespace,local_id,id);
          CREATE TABLE IF NOT EXISTS chat_attachment_messages (
            attachment_id TEXT NOT NULL,
            c4_id INTEGER NOT NULL,
            PRIMARY KEY(attachment_id,c4_id)
          );
          CREATE INDEX IF NOT EXISTS idx_chat_attachment_messages_row ON chat_attachment_messages(c4_id,attachment_id);
          INSERT OR IGNORE INTO schema_migrations(version) VALUES(26);
        `);
      })();
    }
    if (currentVersion < 27) {
      db.transaction(() => {
        // Conversation activity reads one group's turn boundaries and steps by type and time.
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_events_group_type_ts ON runtime_events(session_group, event_type, timestamp);
          INSERT OR IGNORE INTO schema_migrations(version) VALUES(27);
        `);
      })();
    }
    if (currentVersion < 28) {
      db.transaction(() => {
        // A child runtime started inside a session (`claude -p`, `codex exec`) is
        // registered only so its tokens count: kind 'child' never yields messages,
        // activity, working state or history.
        if (!db.pragma('table_info(usage_transcripts)').some(column => column.name === 'kind')) {
          db.exec("ALTER TABLE usage_transcripts ADD COLUMN kind TEXT NOT NULL DEFAULT 'session' CHECK(kind IN ('session','child'))");
        }
        db.exec('INSERT OR IGNORE INTO schema_migrations(version) VALUES(28)');
      })();
    }
    if (currentVersion < 29) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS chat_pins (
            conversation_id TEXT NOT NULL PRIMARY KEY,
            position INTEGER NOT NULL UNIQUE CHECK(position >= 0)
          );
          INSERT OR IGNORE INTO schema_migrations(version) VALUES(29);
        `);
      })();
    }


    if (currentVersion < 30) {
      db.transaction(() => {
        if (!db.pragma('table_info(chat_pins)').some(column => column.name === 'tab')) {
          db.exec(`
            ALTER TABLE chat_pins RENAME TO chat_pins_v29;
            CREATE TABLE chat_pins (
              tab TEXT NOT NULL CHECK(tab IN ('mine','external')),
              conversation_id TEXT NOT NULL,
              position INTEGER NOT NULL CHECK(position >= 0),
              PRIMARY KEY(tab, conversation_id),
              UNIQUE(tab, position)
            );
            INSERT INTO chat_pins(tab, conversation_id, position)
              SELECT 'mine', conversation_id, position FROM chat_pins_v29;
            DROP TABLE chat_pins_v29;
          `);
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS chat_read_positions (
            conversation_id TEXT NOT NULL PRIMARY KEY,
            last_read INTEGER NOT NULL CHECK(last_read >= 0)
          );
        `);
        // The empty ID is the deployment watermark, shared by conversations
        // without their own read position. Public IDs always have a prefix.
        if (!db.prepare("SELECT 1 FROM chat_read_positions WHERE conversation_id=''").get()) {
          db.prepare("INSERT INTO chat_read_positions VALUES ('', ?)").run(conversationHighwater());
        }
        db.exec('INSERT OR IGNORE INTO schema_migrations(version) VALUES(30)');
      }).immediate();
    }
    if (currentVersion < 31) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS push_targets (
            token TEXT NOT NULL PRIMARY KEY,
            relay TEXT NOT NULL,
            session_hash TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          INSERT OR IGNORE INTO schema_migrations(version) VALUES(31);
        `);
      }).immediate();
    }
    if (currentVersion < 32) {
      db.transaction(() => {
        migrateUsageTranscriptRuntime(db);
        db.exec('INSERT INTO schema_migrations(version) VALUES(32)');
      }).immediate();
    }
    if (currentVersion < 33) {
      db.transaction(() => {
        if (!db.pragma('table_info(api_keys)').some(column => column.name === 'last_component')) {
          db.exec('ALTER TABLE api_keys ADD COLUMN last_component TEXT');
        }
        db.exec('INSERT OR IGNORE INTO schema_migrations(version) VALUES(33)');
      }).immediate();
    }
    if (currentVersion < 34) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS runtime_event_hourly (
            hour TEXT NOT NULL,
            session_group TEXT NOT NULL,
            event_type TEXT NOT NULL,
            tool_name NOT NULL,
            count INTEGER NOT NULL CHECK(count > 0),
            PRIMARY KEY(hour, session_group, event_type, tool_name)
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS idx_runtime_event_hourly_group ON runtime_event_hourly(session_group);
          CREATE INDEX IF NOT EXISTS idx_events_type_seq ON runtime_events(event_type, event_seq);

          CREATE TABLE IF NOT EXISTS usage_series_revision (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            version INTEGER NOT NULL
          );
          INSERT OR IGNORE INTO usage_series_revision(id, version) VALUES(1, 0);

          DELETE FROM runtime_event_hourly;

          INSERT INTO runtime_event_hourly(hour, session_group, event_type, tool_name, count)
          SELECT ${SUMMARY_HOUR}, ${SUMMARY_GROUP}, event_type, ${SUMMARY_TOOL}, COUNT(*)
          FROM runtime_events WHERE event_type IN ${SUMMARY_TYPES}
          GROUP BY 1, 2, 3, 4;
          INSERT INTO schema_migrations(version) VALUES(34);
        `);
      }).immediate();
    }
    if (currentVersion < 35) {
      db.transaction(() => {
        db.exec(`CREATE INDEX IF NOT EXISTS ${EVENT_AGENT_INDEX} ON runtime_events (${EVENT_AGENT_INDEX_KEYS})`);
        verifyEventAgentIndex(db);
        db.exec('INSERT INTO schema_migrations(version) VALUES(35)');
      }).immediate();
    }
}
