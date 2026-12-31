#!/usr/bin/env node
/**
 * C4 Communication Bridge - Database Module
 * Provides database operations for message logging and checkpoint management.
 */

import { replyEndpoint } from './dashboard-endpoint.js';
import { isMainModule } from './is-main-module.js';
import Database from './sqlite-driver.js';
import * as schema from './c4-schema.js';
import { guardDatabase, assertCoreDatabaseAvailable } from './sqlite-schema.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { DATA_DIR, DB_PATH, CONTROL_MAX_RETRIES, SKILLS_DIR } from './c4-config.js';
import { buildReplyViaSuffix, truncateForDelivery } from './c4-utils.js';
import { projectC4Content } from './c4-content-projection.js';
import { dashboardSource, readOwnerName, resolveDashboardQuote } from './dashboard-source.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export { migrateSchema, stripTrailingAckSuffix } from './c4-migrations.js';

let db = null;

import { createStore } from './c4-v2-store.js';
import { validateChannel } from './c4-validate.js';
import { loadCoreConfig, resolveCoreConfigModule } from './core-config-loader.js';
import { pathToFileURL } from 'node:url';
import { observeCoreTarget } from './c4-runtime-observer.js';
import { assertTestDatabasePath } from './c4-database-path.js';
const coreConfig = await loadCoreConfig();
const credentialModuleDir = path.join(path.dirname(resolveCoreConfigModule()), 'credentials');
const credentialStore = await import(pathToFileURL(path.join(credentialModuleDir, 'store.js')).href);
const { assertCredentialNotOverridden } = await import(pathToFileURL(path.join(credentialModuleDir, 'override.js')).href);
let modelValidation;
let modelValidationPromise;
let modelValidationError;

// Model-setting entry points await this before invoking the synchronous store.
export async function loadModelValidation() {
  modelValidationPromise ??= (async () => {
    const runtimeDir = path.join(path.dirname(resolveCoreConfigModule()), 'runtime');
    const runtimeCommand = await import(pathToFileURL(path.join(runtimeDir, 'session-command.js')).href);
    const { SUPPORTED_RUNTIMES, getRuntime } = await import(pathToFileURL(path.join(runtimeDir, 'index.js')).href);
    const runtimes = new Map(await Promise.all(SUPPORTED_RUNTIMES.map(async id => [id, await getRuntime(id)])));
    const modelCatalog = await import(pathToFileURL(path.join(runtimeDir, '..', 'model-catalog.js')).href);
    modelValidation = { runtimeCommand, runtimes, modelCatalog };
    modelValidationError = undefined;
  })().catch(error => {
    modelValidationError = error;
    modelValidationPromise = undefined;
  });
  await modelValidationPromise;
}

export { composeSessionGroup, parseSessionGroup } from './c4-session-group.js';

const store = createStore(getDb, {
  validateComponent: name => validateChannel(name, true),
  hasChannelSender: name => fs.statSync(path.join(SKILLS_DIR, name, 'scripts', 'send.js'), { throwIfNoEntry: false })?.isFile() === true,
  readConfig: coreConfig.readZylosConfigStrict,
  readSessionMode: coreConfig.readSessionMode,
  resolveTarget: observeCoreTarget,
  readCredentialMeta: id => credentialStore.readCredentialMeta(coreConfig.ZYLOS_DIR, id),
  checkCredentialOverride: (runtime, id) => {
    if (id === 'builtin') return;
    const adapter = modelValidation?.runtimes.get(runtime)?.credentials;
    const credential = credentialStore.loadCredential(runtime, id, { adapter });
    assertCredentialNotOverridden(adapter, credential);
  },
  validateModel: (runtime, pair, { currentModel }) => {
    if (!modelValidation) {
      const error = new Error('Runtime adapter validation is not loaded', { cause: modelValidationError });
      error.code = 'MODEL_CONFIG_INVALID';
      throw error;
    }
    const { runtimeCommand, runtimes, modelCatalog } = modelValidation;
    const implementation = runtimes.get(runtime);
    try {
      if (!implementation) throw runtimeCommand.adapterError('RUNTIME_UNSUPPORTED');
      const entry = modelCatalog.modelEntry(runtime, pair.model);
      let installedVersion;
      if (entry?.minRuntimeVersion && entry.id !== currentModel) {
        try {
          const probe = implementation.install.probeVersionSync;
          if (typeof probe === 'function') installedVersion = probe({ profile: 'dashboard' });
        } catch { /* Unavailable versions do not restrict model selection. */ }
      }
      if (typeof implementation.launch.validateOverride === 'function') {
        const error = modelCatalog.modelSelectionError(entry, installedVersion, currentModel);
        if (error) throw runtimeCommand.adapterError('MODEL_CONFIG_REJECTED', error);
        return implementation.launch.validateOverride(pair);
      }
      const command = runtimeCommand.runtimeExecutable(runtime);
      const help = runtimeCommand.runtimeHelp(command);
      return runtimeCommand.validateLaunchConfig(implementation, { runtime, mode: 'override', ...pair }, help, { installedVersion, currentModel });
    } catch (cause) {
      const error = new Error(typeof implementation?.launch.validateOverride === 'function'
        ? cause.message : cause.message === 'MODEL_CONFIG_REJECTED' ? 'Runtime rejected model/effort configuration' : cause.message);
      error.code = 'MODEL_CONFIG_INVALID'; error.cause = cause;
      throw error;
    }
  },
});


/**
 * Get database connection, initializing if needed
 */
export function getDb() {
  assertTestDatabasePath(DB_PATH);
  assertCoreDatabaseAvailable(path.dirname(DATA_DIR));
  if (!db) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const connection = new Database(DB_PATH);
    try {
      guardDatabase(connection, schema);
      connection.pragma('journal_mode = WAL');
      connection.pragma('busy_timeout = 5000');
      connection.pragma('foreign_keys = ON');
      db = connection;
    } catch (error) { connection.close(); throw error; }
  }
  return db;
}

function nowSeconds() { return Math.floor(Date.now() / 1000); }

/**
 * Reserve or suppress an unhealthy/status notice cooldown.
 * Uses SQLite as the comm-bridge persistence/concurrency boundary so
 * concurrent c4-receive processes cannot both reserve the same cooldown key.
 */
export function reserveStatusNoticeCooldown({
  cooldownKey,
  channel,
  endpoint,
  statusType,
  reason,
  ttl,
  now = nowSeconds()
}, database = getDb()) {
  const expiresAt = now + ttl;

  const tx = database.transaction(() => {
    database.prepare('DELETE FROM status_notice_cooldowns WHERE expires_at <= ?').run(now);

    const insertResult = database.prepare(`
      INSERT OR IGNORE INTO status_notice_cooldowns (
        cooldown_key, channel, endpoint, status_type, reason,
        last_notified_at, expires_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(cooldownKey, channel, endpoint, statusType, reason, now, expiresAt, now);

    if (insertResult.changes === 1) {
      return { suppressed: false, key: cooldownKey, ttl, reservedAt: now, expiresAt };
    }

    const previous = database.prepare(`
      SELECT cooldown_key, channel, endpoint, status_type, reason,
             last_notified_at, expires_at, updated_at
      FROM status_notice_cooldowns
      WHERE cooldown_key = ?
    `).get(cooldownKey);

    return { suppressed: true, key: cooldownKey, ttl, previous };
  });

  return tx();
}

export function clearStatusNoticeCooldownReservation(cooldownKey, reservedAt, database = getDb()) {
  database.prepare(`
    DELETE FROM status_notice_cooldowns
    WHERE cooldown_key = ? AND last_notified_at = ?
  `).run(cooldownKey, reservedAt);
}

export function clearStatusNoticeCooldownsByPrefix(prefix, database = getDb()) {
  database.prepare('DELETE FROM status_notice_cooldowns WHERE substr(cooldown_key, 1, ?) = ?')
    .run(prefix.length, prefix);
}

export function getStatusNoticeCooldowns() {
  const database = getDb();
  return database.prepare(`
    SELECT cooldown_key, channel, endpoint, status_type, reason,
           last_notified_at, expires_at, updated_at
    FROM status_notice_cooldowns
    ORDER BY cooldown_key ASC
  `).all();
}

/**
 * Get count of pending messages
 * @returns {number}
 */
export function getPendingCount() {
  const db = getDb();
  const result = db.prepare(`
    SELECT COUNT(*) as count FROM conversations
    WHERE direction = 'in' AND status = 'pending'
  `).get();
  return result?.count || 0;
}

/**
 * Get count of pending control items
 * @returns {number}
 */
export function getPendingControlCount() {
  const db = getDb();
  const result = db.prepare(`
    SELECT COUNT(*) as count FROM control_queue
    WHERE status = 'pending'
  `).get();
  return result?.count || 0;
}

/**
 * Get one control record by id
 * @param {number} id - control id
 * @returns {object|null}
 */
export function getControlById(id) {
  const database = getDb();
  return database.prepare(`
    SELECT id, raw_content, content, priority, require_idle, bypass_state, ack_deadline_at,
           status, retry_count, available_at, last_error, created_at, updated_at,
           session_group, target_binding
    FROM control_queue
    WHERE id = ?
  `).get(id) || null;
}

/**
 * Return a running control record back to pending
 * @param {number} id - control id
 * @param {string|null} lastError - optional reason
 */
export function requeueControl(id, lastError = null) {
  const database = getDb();
  database.prepare(`
    UPDATE control_queue
    SET status = 'pending', updated_at = ?, last_error = COALESCE(?, last_error)
    WHERE id = ? AND status = 'running'
  `).run(nowSeconds(), lastError, id);
}

/**
 * Mark control as done via ack (idempotent for final states)
 * @param {number} id - control id
 * @returns {object} result
 */
export function ackControl(id) {
  const database = getDb();
  const tx = database.transaction((controlId) => {
    const row = database.prepare('SELECT status, ack_deadline_at FROM control_queue WHERE id = ?').get(controlId);
    if (!row) {
      return { found: false };
    }

    const current = nowSeconds();
    if (
      (row.status === 'pending' || row.status === 'running') &&
      row.ack_deadline_at !== null &&
      row.ack_deadline_at < current
    ) {
      database.prepare(`
        UPDATE control_queue
        SET status = 'timeout', updated_at = ?, last_error = COALESCE(last_error, 'ACK_DEADLINE_EXCEEDED')
        WHERE id = ?
      `).run(current, controlId);
      return { found: true, alreadyFinal: true, status: 'timeout' };
    }

    if (row.status === 'done' || row.status === 'failed' || row.status === 'timeout' || row.status === 'superseded') {
      return { found: true, alreadyFinal: true, status: row.status };
    }

    database.prepare(`
      UPDATE control_queue
      SET status = 'done', updated_at = ?, last_error = NULL
      WHERE id = ? AND status IN ('pending', 'running')
    `).run(current, controlId);

    return { found: true, alreadyFinal: false, status: 'done' };
  });

  return tx(id);
}

/**
 * Retry control delivery, or mark as failed when retries exceed max
 * @param {number} id - control id
 * @param {string} lastError - failure reason
 * @param {number} maxRetries - max retries before failure
 * @returns {object|null} transition info
 */
export function retryOrFailControl(id, lastError, maxRetries = CONTROL_MAX_RETRIES) {
  const database = getDb();
  const tx = database.transaction((controlId, errorMsg, retries) => {
    const row = database.prepare(`
      SELECT retry_count, status
      FROM control_queue
      WHERE id = ?
    `).get(controlId);

    if (!row || row.status !== 'running') {
      return null;
    }

    const nextRetryCount = (row.retry_count || 0) + 1;
    const current = nowSeconds();

    if (nextRetryCount >= retries) {
      database.prepare(`
        UPDATE control_queue
        SET status = 'failed', retry_count = ?, last_error = ?, updated_at = ?
        WHERE id = ? AND status = 'running'
      `).run(nextRetryCount, errorMsg, current, controlId);
      return { status: 'failed', retry_count: nextRetryCount };
    }

    database.prepare(`
      UPDATE control_queue
      SET status = 'pending', retry_count = ?, last_error = ?, updated_at = ?
      WHERE id = ? AND status = 'running'
    `).run(nextRetryCount, errorMsg, current, controlId);

    return { status: 'pending', retry_count: nextRetryCount };
  });

  return tx(id, lastError, maxRetries);
}

/**
 * Mark matching control records timeout based on ack deadline
 * @param {number} current - unix seconds
 * @returns {number} updated rows
 */
export function expireTimedOutControls(current = nowSeconds()) {
  const database = getDb();
  const result = database.prepare(`
    UPDATE control_queue
    SET status = 'timeout', updated_at = ?, last_error = COALESCE(last_error, 'ACK_DEADLINE_EXCEEDED')
    WHERE status IN ('pending', 'running')
      AND ack_deadline_at IS NOT NULL
      AND ack_deadline_at < ?
  `).run(current, current);
  return result.changes || 0;
}

/**
 * Cleanup final control records older than cutoff
 * @param {number} cutoff - unix seconds
 * @returns {number} deleted rows
 */
export function cleanupControlQueue(cutoff) {
  const database = getDb();
  const result = database.prepare(`
    DELETE FROM control_queue
    WHERE status IN ('done', 'failed', 'timeout', 'superseded')
      AND updated_at < ?
  `).run(cutoff);
  return result.changes || 0;
}

/** Get conversations by id range (inclusive), in id order. */
export function getConversationsByRange(beginId, endId, db = getDb()) {
  return db.prepare(
    'SELECT * FROM conversations WHERE id >= ? AND id <= ? ORDER BY id ASC'
  ).all(beginId, endId);
}

/**
 * Get conversations recorded at or after a point in time
 * @param {string} since - UTC time as 'YYYY-MM-DD HH:MM:SS', the format of the timestamp column
 * @returns {array} - conversation records in chronological order
 */
export function getConversationsSince(since) {
  const db = getDb();
  return db.prepare(
    'SELECT * FROM conversations WHERE timestamp >= ? ORDER BY timestamp ASC, id ASC'
  ).all(since);
}

/**
 * Get recent conversations (for debugging/testing)
 * @param {number} limit - max records to return
 * @returns {array} - latest N conversation records in chronological order
 */
export function getRecentConversations(limit = 20, db = getDb()) {
  return db.prepare(
    'SELECT * FROM (SELECT * FROM conversations ORDER BY timestamp DESC, id DESC LIMIT ?) ORDER BY timestamp ASC, id ASC'
  ).all(limit);
}

/**
 * Get all checkpoints
 * @returns {array} - array of checkpoint records
 */
export function getCheckpoints() {
  const db = getDb();
  return db.prepare('SELECT * FROM checkpoints ORDER BY timestamp DESC').all();
}

/**
 * Format conversation records into readable text
 * @param {array} conversations - array of conversation records
 * @returns {string} - formatted text
 */
export function formatConversations(conversations) {
  if (!conversations || conversations.length === 0) {
    return '';
  }

  const lines = [];
  for (const conv of conversations) {
    const dir = conv.direction === 'in' ? 'IN' : 'OUT';
    const endpoint = conv.endpoint_id ? `:${conv.endpoint_id}` : '';
    lines.push(`[${conv.timestamp}] ${dir} (${conv.channel}${endpoint}):`);
    lines.push(projectC4Content(conv.content, { c4Id: conv.id }));
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Format conversation records for agent-facing context. Unlike
 * formatConversations(), this adds reply routing only while each original
 * record is still available, never by post-processing the flattened output.
 * @param {array} conversations - array of conversation records
 * @param {object} [options]
 * @param {boolean} [options.spill=true] - when true, messages over the
 *   per-message delivery threshold are replaced by a preview + attachment
 *   pointer (dispatch-style). Pass false when a caller has its own size
 *   control (e.g. the session-start shard's whole-message budget packer)
 *   and wants complete projected content inline (#724).
 * @param {function} [options.ownerName] - owner display-name reader
 * @returns {string} - formatted text for agent delivery/session init
 */
export function formatConversationsForAgent(conversations, { spill = true, ownerName = readOwnerName,
  lookupQuote = row => resolveDashboardQuote(row, getDb()) } = {}) {
  if (!conversations || conversations.length === 0) {
    return '';
  }

  const lines = [];
  for (const conv of conversations) {
    const dir = conv.direction === 'in' ? 'IN' : 'OUT';
    const endpoint = conv.endpoint_id ? `:${conv.endpoint_id}` : '';
    const projected = projectC4Content(conv.content || '', { c4Id: conv.id });
    const content = conv.channel === 'dashboard' && conv.direction === 'in'
      ? dashboardSource(projected, ownerName(), { row: conv, lookupQuote }) : projected;
    const replyViaSuffix = conv.direction === 'in' && conv.endpoint_id
      ? buildReplyViaSuffix(conv.channel, replyEndpoint(conv)) : '';
    lines.push(`[${conv.timestamp}] ${dir} (${conv.channel}${endpoint}):`);
    lines.push(spill
      ? truncateForDelivery(content, replyViaSuffix, conv.id)
      : content + replyViaSuffix);
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Close database connection
 */
export function close() {
  if (db) {
    db.close();
    db = null;
  }
}

export const getChannelNamespace = (...args) => store.getChannelNamespace(...args);
export const getComponentByNamespace = (...args) => store.getComponentByNamespace(...args);
export const ensureChannelNamespace = (...args) => store.ensureChannelNamespace(...args);
export const registerChannelNamespace = (...args) => store.registerChannelNamespace(...args);
export const resolveSessionGroup = (...args) => store.resolveSessionGroup(...args);
export const insertConversation = (...args) => store.insertConversation(...args);
export const getSessionHost = (...args) => store.getSessionHost(...args);
export const attachSessionHost = (...args) => store.attachSessionHost(...args);
export const detachSessionHost = (...args) => store.detachSessionHost(...args);
export const listSessionHostChannels = (...args) => store.listSessionHostChannels(...args);
export const listSessionHostsPage = (...args) => store.listSessionHostsPage(...args);
export const getSessionHostAllowlist = (...args) => store.getSessionHostAllowlist(...args);
export const listSessionHosts = (...args) => store.listSessionHosts(...args);
export const setSessionHostAllowlist = (...args) => store.setSessionHostAllowlist(...args);
export const insertInternalMessage = (...args) => store.insertInternalMessage(...args);
export const observeCurrentInterruptTarget = (...args) => store.observeCurrentInterruptTarget(...args);
export const buildTargetBinding = async (...args) => await store.buildTargetBinding(...args);
export const getOriginNeed = (...args) => store.getOriginNeed(...args);
export const getNextPending = (...args) => store.getNextPending(...args);
export const cancelQueued = (...args) => store.cancelQueued(...args);
export const getQueueCancellationReplay = (...args) => store.getQueueCancellationReplay(...args);
export const claimConversation = (...args) => store.claimConversation(...args);
export const requeueConversation = (...args) => store.requeueConversation(...args);
export const markDelivered = (...args) => store.markDelivered(...args);
export const failDelivery = (...args) => store.failDelivery(...args);
export const recoverOrphanRunning = () => store.recoverOrphanRunning();
export const expireOrphanGroupControls = (...args) => store.expireOrphanGroupControls(...args);
export const listGroupQueues = (...args) => store.listGroupQueues(...args);
export const listPendingSessionGroups = (...args) => store.listPendingSessionGroups(...args);
export const listOldPendingInboundGroups = (...args) => store.listOldPendingInboundGroups(...args);
export const countRunningConversations = (...args) => store.countRunningConversations(...args);
export const countGlobalRunningConversations = (...args) => store.countGlobalRunningConversations(...args);
export const hasOutboundAfter = (...args) => store.hasOutboundAfter(...args);
export const hasDeliveredOutboundTo = (...args) => store.hasDeliveredOutboundTo(...args);
export const getLastActivity = (...args) => store.getLastActivity(...args);
export const markStatusNoticeSuppressed = (...args) => store.markStatusNoticeSuppressed(...args);
export const getSessionCredentialConfig = (...args) => store.getSessionCredentialConfig(...args);
export const setSessionCredentialConfig = (...args) => store.setSessionCredentialConfig(...args);
export const resetSessionCredentialConfig = (...args) => store.resetSessionCredentialConfig(...args);
export const getSessionModelConfig = (...args) => store.getSessionModelConfig(...args);
export const setSessionModelConfig = (...args) => store.setSessionModelConfig(...args);
export const resetSessionModelConfig = (...args) => store.resetSessionModelConfig(...args);
export const getSessionRuntimeConfig = (...args) => store.getSessionRuntimeConfig(...args);
export const setSessionRuntimeConfig = (...args) => store.setSessionRuntimeConfig(...args);
export const resetSessionRuntimeConfig = (...args) => store.resetSessionRuntimeConfig(...args);
export const readSessionLaunchConfig = (...args) => store.readSessionLaunchConfig(...args);
export const resolveSessionLaunchConfig = (...args) => store.resolveSessionLaunchConfig(...args);
export const listGroupRuntimeOverrides = (...args) => store.listGroupRuntimeOverrides(...args);
export const listOverridesForGroups = (...args) => store.listOverridesForGroups(...args);
export const listRuntimeOverridesPage = (...args) => store.listRuntimeOverridesPage(...args);
export const readBaseline = (...args) => store.readBaseline(...args);
export const getCoverageEnd = (...args) => store.getCoverageEnd(...args);
export const getGlobalCoverageEnd = (...args) => store.getGlobalCoverageEnd(...args);
export const getDeliveredFrontier = (...args) => store.getDeliveredFrontier(...args);
export const getGlobalDeliveredFrontier = (...args) => store.getGlobalDeliveredFrontier(...args);
export const createCheckpoint = (...args) => store.createCheckpoint(...args);
export const getLatestContentCheckpoint = (...args) => store.getLatestContentCheckpoint(...args);
export const hasPendingStartupReply = (...args) => store.hasPendingStartupReply(...args);
export const getRecentDeliveredConversations = (...args) => store.getRecentDeliveredConversations(...args);
export const getDeliveredSince = (...args) => store.getDeliveredSince(...args);
export const getGlobalDeliveredSince = (...args) => store.getGlobalDeliveredSince(...args);
export const getUnsummarizedRange = (...args) => store.getUnsummarizedRange(...args);
export const getGlobalUnsummarizedRange = (...args) => store.getGlobalUnsummarizedRange(...args);
export const getUnsummarizedConversations = (...args) => store.getUnsummarizedConversations(...args);
export const getDreamConversations = options => store.getDreamConversations(options);
export const getGlobalUnsummarizedConversations = (...args) => store.getGlobalUnsummarizedConversations(...args);
export const getContentCheckpointsSince = (...args) => store.getContentCheckpointsSince(...args);
export const takeSlot = (...args) => store.takeSlot(...args);
export const releaseSlot = (...args) => store.releaseSlot(...args);
export const adoptSlot = (...args) => store.adoptSlot(...args);
export const listSlotOccupancy = (...args) => store.listSlotOccupancy(...args);
export const markSlotEvictExempt = (...args) => store.markSlotEvictExempt(...args);
export const clearSlotEvictExempt = (...args) => store.clearSlotEvictExempt(...args);
export const markSlotTtlExempt = (...args) => store.markSlotTtlExempt(...args);
export const clearSlotTtlExempt = (...args) => store.clearSlotTtlExempt(...args);
export const pruneSlots = (...args) => store.pruneSlots(...args);
export const recordRunEnd = (...args) => store.recordRunEnd(...args);
export const listRunEndings = (...args) => store.listRunEndings(...args);
export const listPendingContinuations = (...args) => store.listPendingContinuations(...args);
export const prepareGroupStart = (...args) => store.prepareGroupStart(...args);
export const markGroupStart = (...args) => store.markGroupStart(...args);
export const clearContinuation = (...args) => store.clearContinuation(...args);
export const clearContinuationsExceptOrigin = (...args) => store.clearContinuationsExceptOrigin(...args);
export const recordInputAfterEscape = (...args) => store.recordInputAfterEscape(...args);
export const queueBoundInterrupt = (...args) => store.queueBoundInterrupt(...args);
export const insertControl = (...args) => store.insertControl(...args);
export const getNextPendingControl = (...args) => store.getNextPendingControl(...args);
export const claimControl = (...args) => store.claimControl(...args);
export const expirePendingControls = (...args) => store.expirePendingControls(...args);
export const expireStaleRunningControls = (...args) => store.expireStaleRunningControls(...args);
export const expireLegacyRunningControls = (...args) => store.expireLegacyRunningControls(...args);
export const countNonTerminalControls = (...args) => store.countNonTerminalControls(...args);
export const listRunningControlsWithoutDeadline = (...args) => store.listRunningControlsWithoutDeadline(...args);
export const expireControlById = (...args) => store.expireControlById(...args);
export const failStaleTargetControl = (...args) => store.failStaleTargetControl(...args);
export const setDrainFence = (...args) => store.setDrainFence(...args);
export const getDrainFence = (...args) => store.getDrainFence(...args);
export const listDrainFences = (...args) => store.listDrainFences(...args);
export const clearDrainFence = (...args) => store.clearDrainFence(...args);
export const beginModeTransition = (...args) => store.beginModeTransition(...args);
export const getLastCompletedModeTransition = (...args) => store.getLastCompletedModeTransition(...args);
export const claimUngroupedPendingForOrigin = (...args) => store.claimUngroupedPendingForOrigin(...args);
export const voidInternalForSingle = (...args) => store.voidInternalForSingle(...args);
export const setModeTransitionPhase = (...args) => store.setModeTransitionPhase(...args);
export const getModeTransition = (options = {}) => store.getModeTransition(options);

// CLI mode: import after the facade has initialized to avoid a module cycle.
if (isMainModule(import.meta.url)) {
  import('./c4-public-cli.js').then(({ runCli }) => runCli('database', process.argv.slice(2)));
}

// Core-owned deletion writes; Dashboard uses the shared Core coordinator.
export const beginGroupDeletion = (...args) => store.beginGroupDeletion(...args);
export const getActiveDeletion = (...args) => store.getActiveDeletion(...args);
export const getGroupDeletionAudit = (...args) => store.getGroupDeletionAudit(...args);
export const listDeletionMessages = (...args) => store.listDeletionMessages(...args);
export const finalizeGroupDeletion = (...args) => store.finalizeGroupDeletion(...args);
export const markDeletionCleanup = (...args) => store.markDeletionCleanup(...args);
export const beginDraftDeletion = (...args) => store.beginDraftDeletion(...args);
export const finalizeDraftDeletion = (...args) => store.finalizeDraftDeletion(...args);

export const claimOriginRun = (...args) => store.claimOriginRun(...args);
export const releaseOriginRun = (...args) => store.releaseOriginRun(...args);
export const settleRun = (...args) => store.settleRun(...args);
export const listSessionRuns = (...args) => store.listSessionRuns(...args);
