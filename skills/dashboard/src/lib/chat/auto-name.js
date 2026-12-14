import { dashboardConversationId, dashboardConversationIdSql } from '../../../../comm-bridge/scripts/dashboard-endpoint.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import Database from '../../../../comm-bridge/scripts/sqlite-driver.js';
import { parseC4Content } from '../../../../comm-bridge/scripts/c4-content-schema.js';
import { projectC4Content } from '../../../../comm-bridge/scripts/c4-content-projection.js';
import { Store } from '../store.js';
import { inspectDatabase, TARGET_SCHEMA_VERSION } from '../schema.js';
import { ChatConversations } from './conversations.js';

// Legacy controls already in C4 can finish via the compatibility command.
export const AUTO_NAME_PREFIX = '[Dashboard conversation naming]';
export const AUTO_NAME_DEADLINE_SECONDS = 300;
const root = env => env.ZYLOS_DIR || path.join(env.HOME || os.homedir(), 'zylos');

export function withNamingStore(env, use) {
  const zylosDir = root(env);
  const file = path.join(zylosDir, 'components/dashboard/dashboard.db');
  const check = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (inspectDatabase(check).currentVersion !== TARGET_SCHEMA_VERSION) throw new Error('Dashboard requires an upgrade.');
  } finally { check.close(); }
  const store = new Store(file);
  try { return use(store, zylosDir); } finally { store.close(); }
}

function isReply(content) {
  const parsed = parseC4Content(content);
  return parsed.kind === 'text' || parsed.kind === 'envelope' && parsed.envelope.kind === 'message';
}

export function isDashboardReply(row) {
  return row.channel === 'dashboard' && row.direction === 'out'
    && row.delivery_action !== 'system_notice' && isReply(row.content);
}

/** Naming observes committed C4 rows even when no browser is connected. */
export function createFirstReplyNaming({ c4Reader, conversations, sanitizer, resolveRuntime, nameConversation, now = Date.now }) {
  const seen = new Map();
  const active = new Set();
  const lifetime = new AbortController();
  let generation, cursor, version;
  const deadlineMs = AUTO_NAME_DEADLINE_SECONDS * 1000;

  async function name(row, first, deadline) {
    let title = null;
    try {
      const input = [first, row].map(message =>
        sanitizer.safeSummary(projectC4Content(message.content, { c4Id: message.id }), 4000));
      if (input.every(Boolean)) {
        const runtime = await resolveRuntime(row.session_group);
        title = await nameConversation(runtime, input, { deadline, signal: lifetime.signal });
      }
    } catch { /* A failed call follows the existing unknown-name rule. */ }
    finally {
      try {
        if (!lifetime.signal.aborted) {
          conversations.renameIfEmpty(row.session_group, now() < deadline && title ? title : 'unknown');
        }
      } catch { /* The conversation can disappear while the request is in flight. */ }
    }
  }

  function sample(state = c4Reader.readVersion()) {
    if (!state || lifetime.signal.aborted || active.size >= 4) return;
    const db = c4Reader._open();
    if (!db) return;
    const timestamp = now();
    for (const [id, expires] of seen) if (expires <= timestamp) seen.delete(id);
    if (state.generation !== generation) {
      seen.clear();
      cursor = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM conversations').get().id;
      generation = state.generation;
      version = state.version;
      return;
    }
    if (version === state.version) return;
    const rows = db.prepare(`SELECT id, channel, direction, endpoint_id, session_group,
      timestamp, content, delivery_action FROM conversations
      WHERE id>? AND channel='dashboard' AND direction='out' AND status='delivered' ORDER BY id LIMIT 64`).all(cursor);
    for (const row of rows) {
      if (active.size >= 4) return;
      cursor = row.id;
      const received = typeof row.timestamp === 'number' ? row.timestamp * 1000
        : Date.parse(row.timestamp.includes('T') ? row.timestamp : row.timestamp.replace(' ', 'T') + 'Z');
      const deadline = received + deadlineMs;
      if (!(deadline > timestamp) || seen.has(row.id) || !isDashboardReply(row)) continue;
      const localId = dashboardConversationId(row.endpoint_id);
      const conversation = conversations.findByGroup(row.session_group);
      if (!conversation || conversation.origin || conversation.localId !== localId || conversation.displayName) continue;
      const before = db.prepare(`SELECT id,direction,content FROM conversations WHERE session_group=?
        AND channel='dashboard' AND ${dashboardConversationIdSql('endpoint_id')}=? AND id<?
        AND COALESCE(delivery_action,'')<>'system_notice' ORDER BY id`);
      let first = null;
      for (const previous of before.iterate(row.session_group, localId, row.id)) {
        if (previous.direction === 'out' && isReply(previous.content)) { first = null; break; }
        if (previous.direction === 'in') first ??= previous;
      }
      if (!first) continue;
      seen.set(row.id, deadline);
      const work = name(row, first, deadline);
      active.add(work);
      void work.finally(() => active.delete(work));
    }
    if (rows.length < 64) version = state.version;
  }

  return { sample, close() {
    lifetime.abort();
    return Promise.allSettled(active);
  } };
}

/** Existing C4 deadlines survive Dashboard restarts; no naming state is stored. */
export function reconcileConversationNames({ store, c4Reader, now = Date.now }) {
  const core = c4Reader._open();
  if (!core) return 0;
  const conversations = new ChatConversations({ store });
  const failed = core.prepare(`SELECT DISTINCT session_group FROM control_queue
    WHERE substr(raw_content,1,@length)=@prefix AND (status IN ('failed','timeout','superseded')
      OR (ack_deadline_at IS NOT NULL AND ack_deadline_at < @now))`)
    .all({ length: AUTO_NAME_PREFIX.length, prefix: AUTO_NAME_PREFIX, now: Math.floor(now() / 1000) });
  let updated = 0;
  for (const row of failed) {
    const conversation = conversations.findByGroup(row.session_group);
    if (!conversation || conversation.displayName || store.getGroupDisplayName(row.session_group)?.display_name) continue;
    if (conversations.renameIfEmpty(row.session_group, 'unknown').code === 'NAME_WRITTEN') updated++;
  }
  return updated;
}
