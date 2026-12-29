import { migrateToV10, RUN_COLUMNS } from './c4-migrations-v10.js';
import { migrateSchema } from './c4-migrations.js';
import { migrateToV2 } from './c4-migrations-v2.js';
import { migrateToV3 } from './c4-migrations-v3.js';
import { migrateToV4 } from './c4-migrations-v4.js';
import { migrateToV5 } from './c4-migrations-v5.js';
import { migrateToV6 } from './c4-migrations-v6.js';
import { migrateToV7 } from './c4-migrations-v7.js';
import { migrateToV8 } from './c4-migrations-v8.js';
import { migrateToV9 } from './c4-migrations-v9.js';
import { inspectLayout } from './sqlite-schema.js';
import { rejectLegacySchemaProbe } from './upgrade-admission.js';

rejectLegacySchemaProbe();

export const SUPPORTED_SCHEMA_VERSION = 11;
export const supportsNewDatabase = true;

export const COLUMN_DEFINITIONS = {
  checkpoints: {
    id: { type: 'INTEGER', pk: true },
    timestamp: { type: 'DATETIME', pk: false },
    summary: { type: 'TEXT', pk: false },
    start_conversation_id: { type: 'INTEGER', pk: false },
    end_conversation_id: { type: 'INTEGER', pk: false },
    session_group: { type: 'TEXT', pk: false },
    no_content: { type: 'INTEGER', pk: false }
  },
  conversations: {
    id: { type: 'INTEGER', pk: true },
    timestamp: { type: 'DATETIME', pk: false },
    direction: { type: 'TEXT', pk: false },
    channel: { type: 'TEXT', pk: false },
    endpoint_id: { type: 'TEXT', pk: false },
    content: { type: 'TEXT', pk: false },
    status: { type: 'TEXT', pk: false },
    delivery_action: { type: 'TEXT', pk: false },
    priority: { type: 'INTEGER', pk: false },
    require_idle: { type: 'INTEGER', pk: false },
    retry_count: { type: 'INTEGER', pk: false },
    session_group: { type: 'TEXT', pk: false },
    session_id: { type: 'TEXT', pk: false }
  },
  control_queue: {
    id: { type: 'INTEGER', pk: true },
    raw_content: { type: 'TEXT', pk: false },
    content: { type: 'TEXT', pk: false },
    priority: { type: 'INTEGER', pk: false },
    require_idle: { type: 'INTEGER', pk: false },
    bypass_state: { type: 'INTEGER', pk: false },
    ack_deadline_at: { type: 'INTEGER', pk: false },
    status: { type: 'TEXT', pk: false },
    retry_count: { type: 'INTEGER', pk: false },
    available_at: { type: 'INTEGER', pk: false },
    last_error: { type: 'TEXT', pk: false },
    created_at: { type: 'INTEGER', pk: false },
    updated_at: { type: 'INTEGER', pk: false },
    session_group: { type: 'TEXT', pk: false },
    target_binding: { type: 'TEXT', pk: false },
    escape_input_followed: { type: 'INTEGER', pk: false }
  },
  status_notice_cooldowns: {
    cooldown_key: { type: 'TEXT', pk: true },
    channel: { type: 'TEXT', pk: false },
    endpoint: { type: 'TEXT', pk: false },
    status_type: { type: 'TEXT', pk: false },
    reason: { type: 'TEXT', pk: false },
    last_notified_at: { type: 'INTEGER', pk: false },
    expires_at: { type: 'INTEGER', pk: false },
    updated_at: { type: 'INTEGER', pk: false }
  },
  channel_namespaces: {
    namespace: { type: 'TEXT', pk: true },
    component_name: { type: 'TEXT', pk: false }
  },
  group_heads: {
    session_group: { type: 'TEXT', pk: true },
    head_id: { type: 'INTEGER', pk: false }
  },
  origin_sync_cursors: {
    session_group: { type: 'TEXT', pk: true },
    synced_id: { type: 'INTEGER', pk: false },
    checkpoint_id: { type: 'INTEGER', pk: false },
    updated_at: { type: 'INTEGER', pk: false }
  },
  group_deletion_audit: {
    operation_id: { type: 'TEXT', pk: true },
    draft_local_id: { type: 'TEXT', pk: false },
    session_group: { type: 'TEXT', pk: false },
    actor: { type: 'TEXT', pk: false },
    run_id: { type: 'TEXT', pk: false },
    target_key: { type: 'TEXT', pk: false },
    cutoff_id: { type: 'INTEGER', pk: false },
    started_at: { type: 'INTEGER', pk: false },
    completed_at: { type: 'INTEGER', pk: false },
    status: { type: 'TEXT', pk: false },
    preview_messages: { type: 'INTEGER', pk: false },
    preview_attachments: { type: 'INTEGER', pk: false },
    preview_files: { type: 'INTEGER', pk: false },
    deleted_messages: { type: 'INTEGER', pk: false },
    deleted_attachments: { type: 'INTEGER', pk: false },
    deleted_files: { type: 'INTEGER', pk: false },
    retained_messages: { type: 'INTEGER', pk: false },
    counts_estimated: { type: 'INTEGER', pk: false },
    cleanup_attempts: { type: 'INTEGER', pk: false }
  },
  drain_fences: {
    operation_id: { type: 'TEXT', pk: false },
    actor: { type: 'TEXT', pk: false },
    session_group: { type: 'TEXT', pk: true },
    reason: { type: 'TEXT', pk: false },
    run_id: { type: 'TEXT', pk: false },
    created_at: { type: 'INTEGER', pk: false }
  },
  mode_transitions: {
    run_id: { type: 'TEXT', pk: true },
    source_mode: { type: 'TEXT', pk: false },
    target_mode: { type: 'TEXT', pk: false },
    phase: { type: 'TEXT', pk: false },
    cutoff: { type: 'INTEGER', pk: false },
    coverage_snapshot: { type: 'TEXT', pk: false },
    absorbed_ids: { type: 'TEXT', pk: false },
    reason: { type: 'TEXT', pk: false },
    created_at: { type: 'INTEGER', pk: false },
    updated_at: { type: 'INTEGER', pk: false }
  },
  group_runtime_overrides: {
    session_group: { type: 'TEXT', pk: true },
    runtime: { type: 'TEXT', pk: false }
  },
  run_endings: {
    session_group: { type: 'TEXT', pk: true },
    run_id: { type: 'TEXT', pk: false },
    reason: { type: 'TEXT', pk: false },
    ended_at: { type: 'INTEGER', pk: false },
    continuation_pending: { type: 'INTEGER', pk: false },
    evict_exempt: { type: 'INTEGER', pk: false },
    ttl_exempt: { type: 'INTEGER', pk: false }
  },
  origin_run: {
    session_group: { type: 'TEXT', pk: true },
    run_id: { type: 'TEXT', pk: false },
    created_at: { type: 'INTEGER', pk: false },
    ...RUN_COLUMNS,
  },
  slot_occupancy: {
    ...RUN_COLUMNS,
    session_group: { type: 'TEXT', pk: true },
    run_id: { type: 'TEXT', pk: false },
    state: { type: 'TEXT', pk: false },
    held_until: { type: 'INTEGER', pk: false },
    created_at: { type: 'INTEGER', pk: false },
    evict_exempt: { type: 'INTEGER', pk: false },
    ttl_exempt: { type: 'INTEGER', pk: false }
  },
  group_credential_overrides: {
    session_group: { type: 'TEXT', pk: true },
    runtime: { type: 'TEXT', pk: true },
    credential_id: { type: 'TEXT', pk: false },
  },
  group_model_overrides: {
    session_group: { type: 'TEXT', pk: true },
    runtime: { type: 'TEXT', pk: true },
    model: { type: 'TEXT', pk: false },
    effort: { type: 'TEXT', pk: false }
  },
  session_hosts: {
    source_group: { type: 'TEXT', pk: true },
    target_group: { type: 'TEXT', pk: false },
    attached_by: { type: 'TEXT', pk: false },
    attached_at: { type: 'INTEGER', pk: false },
  },
  session_host_allowlist: {
    channel: { type: 'TEXT', pk: true },
  },
  queue_cancel_cutoffs: {
    session_group: { type: 'TEXT', pk: true },
    cutoff_id: { type: 'INTEGER', pk: false },
    global_cutoff_id: { type: 'INTEGER', pk: false },
  },
  queue_cancel_requests: {
    request_id: { type: 'TEXT', pk: true },
    session_group: { type: 'TEXT', pk: false },
    created_at: { type: 'INTEGER', pk: false },
    result: { type: 'TEXT', pk: false },
  },
};
export const TABLES = Object.fromEntries(
  Object.entries(COLUMN_DEFINITIONS).map(([table, columns]) => [table, Object.keys(columns)]),
);

function migrateToV11(db) {
  db.exec(`CREATE TABLE group_credential_overrides (
    session_group TEXT NOT NULL,
    runtime TEXT NOT NULL,
    credential_id TEXT NOT NULL,
    PRIMARY KEY (session_group, runtime)
  )`);
}

export const MIGRATIONS = Object.freeze({
  10: Object.freeze({ to: 11, migrate: migrateToV11, changes: {
    addTables: { group_credential_overrides: COLUMN_DEFINITIONS.group_credential_overrides },
  } }),
  9: Object.freeze({ to: 10, migrate: migrateToV10, changes: {
    addColumns: { slot_occupancy: RUN_COLUMNS },
    addTables: { origin_run: COLUMN_DEFINITIONS.origin_run },
  } }),
  8: Object.freeze({ to: 9, migrate: migrateToV9, changes: {
    addColumns: {
      slot_occupancy: { ttl_exempt: COLUMN_DEFINITIONS.slot_occupancy.ttl_exempt },
      run_endings: { ttl_exempt: COLUMN_DEFINITIONS.run_endings.ttl_exempt },
    },
  } }),
  7: Object.freeze({ to: 8, migrate: migrateToV8, changes: {
    addColumns: { control_queue: { escape_input_followed: COLUMN_DEFINITIONS.control_queue.escape_input_followed } },
    addTables: {
      queue_cancel_cutoffs: COLUMN_DEFINITIONS.queue_cancel_cutoffs,
      queue_cancel_requests: COLUMN_DEFINITIONS.queue_cancel_requests,
    },
  } }),
  6: Object.freeze({ to: 7, migrate: migrateToV7, changes: {
    addColumns: { run_endings: { evict_exempt: COLUMN_DEFINITIONS.run_endings.evict_exempt } },
  } }),
  5: Object.freeze({ to: 6, migrate: migrateToV6, changes: {
    addColumns: { slot_occupancy: { evict_exempt: COLUMN_DEFINITIONS.slot_occupancy.evict_exempt } },
  } }),
  4: Object.freeze({ to: 5, migrate: migrateToV5, changes: {
    addTables: {
      session_hosts: COLUMN_DEFINITIONS.session_hosts,
      session_host_allowlist: COLUMN_DEFINITIONS.session_host_allowlist,
    },
  } }),
  3: Object.freeze({ to: 4, migrate: migrateToV4, changes: { rebuildTables: ['run_endings'] } }),
  2: Object.freeze({ to: 3, migrate: migrateToV3, changes: {
    rebuildTables: ['run_endings'],
    addColumns: { drain_fences: { operation_id: { type: 'TEXT', pk: false }, actor: { type: 'TEXT', pk: false } } },
    addTables: { group_deletion_audit: COLUMN_DEFINITIONS.group_deletion_audit },
  } }),
  0: Object.freeze({ to: 1, migrate: migrateSchema }),
  1: Object.freeze({
    to: 2,
    migrate: migrateToV2,
    changes: {
      addColumns: {
        conversations: {
          session_group: { type: 'TEXT', pk: false },
          session_id: { type: 'TEXT', pk: false }
        },
        checkpoints: {
          session_group: { type: 'TEXT', pk: false },
          no_content: { type: 'INTEGER', pk: false }
        },
        control_queue: {
          session_group: { type: 'TEXT', pk: false },
          target_binding: { type: 'TEXT', pk: false }
        }
      },
      addTables: Object.fromEntries(
        [
          'channel_namespaces', 'group_heads', 'origin_sync_cursors', 'drain_fences',
          'mode_transitions', 'group_runtime_overrides', 'group_model_overrides', 'run_endings', 'slot_occupancy',
        ]
          .map(table => [table, Object.fromEntries(Object.entries(COLUMN_DEFINITIONS[table])
            .filter(([name]) => !(table === 'drain_fences' && ['operation_id', 'actor'].includes(name)) &&
              !(['slot_occupancy', 'run_endings'].includes(table) && ['evict_exempt', 'ttl_exempt', ...Object.keys(RUN_COLUMNS)].includes(name))))]),
      ),
    },
  }),
});

export function inspectSchema(db, { allowNew = false, strict = true, allowExtraTables, allowExtraColumns, rejectUnsafeExtensions = strict } = {}) {
  return inspectLayout(db, 'c4', SUPPORTED_SCHEMA_VERSION, TABLES, { allowNew, strict, allowExtraTables, allowExtraColumns, rejectUnsafeExtensions, definitions: COLUMN_DEFINITIONS, migrateFromOlder: true });
}
