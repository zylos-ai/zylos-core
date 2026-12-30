import { migrateSchema } from './migrations.js';
import { migrateToV2 } from './migrations-v2.js';
import { migrateToV3 } from './migrations-v3.js';
import { migrateToV4 } from './migrations-v4.js';
import { migrateToV5 } from './migrations-v5.js';
import { inspectLayout } from '../../comm-bridge/scripts/sqlite-schema.js';
export const SUPPORTED_SCHEMA_VERSION = 5;
export const supportsNewDatabase = true;
// Unmarked released layouts enter the explicit schema migration chain at 0.
const scriptColumns = {
  command: { type: 'TEXT', pk: false },
  timeout_seconds: { type: 'INTEGER', pk: false },
};
const ownershipColumns = {
  owner_component: { type: 'TEXT', pk: false },
  owner_schedule_id: { type: 'TEXT', pk: false },
};
export const MIGRATIONS = Object.freeze({
  0: Object.freeze({ to: 1, migrate: migrateSchema }),
  1: Object.freeze({
    to: 2,
    changes: { addColumns: { tasks: {
      session_component: { type: 'TEXT', pk: false },
      session_group_name: { type: 'TEXT', pk: false },
    } } },
    migrate: migrateToV2,
  }),
  2: Object.freeze({
    to: 3,
    changes: {},
    migrate: migrateToV3,
  }),
  3: Object.freeze({
    to: 4,
    changes: { addColumns: { tasks: scriptColumns } },
    migrate: migrateToV4,
  }),
  4: Object.freeze({
    to: 5,
    changes: { addColumns: { tasks: ownershipColumns } },
    migrate: migrateToV5,
  }),
});
export const TABLES = {
  "tasks": [
    "id",
    "name",
    "description",
    "prompt",
    "type",
    "cron_expression",
    "interval_seconds",
    "timezone",
    "next_run_at",
    "last_run_at",
    "priority",
    "status",
    "require_idle",
    "miss_threshold",
    "reply_channel",
    "reply_endpoint",
    "retry_count",
    "max_retries",
    "created_at",
    "updated_at",
    "last_error",
    "failed_at",
    "session_component",
    "session_group_name",
    "command",
    "timeout_seconds",
    "owner_component",
    "owner_schedule_id"
  ],
  "task_history": [
    "id",
    "task_id",
    "executed_at",
    "completed_at",
    "status",
    "duration_ms",
    "error"
  ],
  "system_state": [
    "key",
    "value",
    "updated_at"
  ]
};
export const COLUMN_DEFINITIONS = {"tasks": { ...scriptColumns, ...ownershipColumns, "session_component": {"type": "TEXT", "pk": false}, "session_group_name": {"type": "TEXT", "pk": false}, "id": {"type": "TEXT", "pk": true}, "name": {"type": "TEXT", "pk": false}, "description": {"type": "TEXT", "pk": false}, "prompt": {"type": "TEXT", "pk": false}, "type": {"type": "TEXT", "pk": false}, "cron_expression": {"type": "TEXT", "pk": false}, "interval_seconds": {"type": "INTEGER", "pk": false}, "timezone": {"type": "TEXT", "pk": false}, "next_run_at": {"type": "INTEGER", "pk": false}, "last_run_at": {"type": "INTEGER", "pk": false}, "priority": {"type": "INTEGER", "pk": false}, "status": {"type": "TEXT", "pk": false}, "require_idle": {"type": "INTEGER", "pk": false}, "miss_threshold": {"type": "INTEGER", "pk": false}, "reply_channel": {"type": "TEXT", "pk": false}, "reply_endpoint": {"type": "TEXT", "pk": false}, "retry_count": {"type": "INTEGER", "pk": false}, "max_retries": {"type": "INTEGER", "pk": false}, "created_at": {"type": "INTEGER", "pk": false}, "updated_at": {"type": "INTEGER", "pk": false}, "last_error": {"type": "TEXT", "pk": false}, "failed_at": {"type": "INTEGER", "pk": false}}, "task_history": {"id": {"type": "INTEGER", "pk": true}, "task_id": {"type": "TEXT", "pk": false}, "executed_at": {"type": "INTEGER", "pk": false}, "completed_at": {"type": "INTEGER", "pk": false}, "status": {"type": "TEXT", "pk": false}, "duration_ms": {"type": "INTEGER", "pk": false}, "error": {"type": "TEXT", "pk": false}}, "system_state": {"key": {"type": "TEXT", "pk": true}, "value": {"type": "TEXT", "pk": false}, "updated_at": {"type": "INTEGER", "pk": false}}};
export function inspectSchema(db, { allowNew = false, strict = true, allowExtraTables, allowExtraColumns, rejectUnsafeExtensions = strict } = {}) {
  return inspectLayout(db, 'scheduler', SUPPORTED_SCHEMA_VERSION, TABLES, { allowNew, strict, allowExtraTables, allowExtraColumns, rejectUnsafeExtensions, definitions: COLUMN_DEFINITIONS, migrateFromOlder: true });
}
