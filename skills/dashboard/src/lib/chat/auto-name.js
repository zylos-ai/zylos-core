import { dashboardConversationId, dashboardConversationIdSql } from '../../../../comm-bridge/scripts/dashboard-endpoint.js';
import { parseC4Content } from '../../../../comm-bridge/scripts/c4-content-schema.js';
import { projectC4Content } from '../../../../comm-bridge/scripts/c4-content-projection.js';

const DEADLINE_MS = 300_000;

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
  const active = new Set();
  const lifetime = new AbortController();
  let generation, cursor, version;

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
    if (state.generation !== generation) {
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
      const deadline = received + DEADLINE_MS;
      if (!(deadline > timestamp) || !isDashboardReply(row)) continue;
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
