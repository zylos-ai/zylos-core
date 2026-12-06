import fs from 'node:fs/promises';
import { HistoryParser } from '../../history/session-log-index.js';
import { parseInbound, parseOutbound, recoverInbound } from '../../history/inbound-parser.js';
import { transcriptPath } from './transcript.js';

export default class AgyHistory extends HistoryParser {
  constructor(options = {}) {
    super(options);
    this.store = options.store;
    this.homeDir = options.homeDir;
    this.zylosDir = options.zylosDir;
  }

  async listSessions() {
    const ids = new Set((this.store?.getHistoryAttribution?.() ?? [])
      .filter(row => row.runtime === 'agy').map(row => row.session_id));
    if (this.currentSessionId) ids.add(this.currentSessionId);
    const paths = new Map();
    const sessions = [];
    for (const id of ids) {
      if (!this.includesSession(id)) continue;
      try {
        const file = transcriptPath(id, this.homeDir);
        if (!file) continue;
        const stat = await fs.stat(file);
        paths.set(id, file);
        sessions.push({
          id, parentId: null, kind: 'main', title: id,
          startedAt: stat.birthtime.toISOString(), updatedAt: stat.mtime.toISOString(), bytes: stat.size,
        });
      } catch { /* A missing or unreadable transcript does not hide other sessions. */ }
    }
    this.paths = paths;
    return { runtime: 'agy', current: paths.has(this.currentSessionId) ? this.currentSessionId : null, sessions };
  }

  sanitizeRecord(record) {
    if (record && Object.hasOwn(record, 'thinking')) {
      const { thinking, ...visible } = record;
      return super.sanitizeRecord(visible);
    }
    return super.sanitizeRecord(record);
  }

  invalidRecord(_text, id) {
    return { id, kind: 'internal', fields: { body: {} } };
  }

  async parseRecord(record, offset) {
    const entry = { id: `o:${offset}`, ts: record?.created_at || null };
    if (record?.type === 'USER_INPUT' && record.source === 'USER_EXPLICIT' &&
        typeof record.content === 'string') {
      const inbound = await recoverInbound(parseInbound(record.content), { zylosDir: this.zylosDir });
      return [{ ...entry, ...inbound }];
    }
    if (record?.type === 'PLANNER_RESPONSE' && record.source === 'MODEL' && record.status === 'DONE') {
      const entries = [];
      if (typeof record.content === 'string' && record.content) {
        entries.push({ ...entry, kind: 'text', fields: { body: record.content } });
      }
      if (Array.isArray(record.tool_calls)) {
        for (const [index, call] of record.tool_calls.entries()) {
          if (typeof call?.name !== 'string' || !call.name) continue;
          const input = call.args ?? {};
          const outbound = call.name === 'run_command' ? parseOutbound(input.CommandLine) : null;
          entries.push({
            ...entry, id: `${entry.id}:${index}`, kind: 'tool', name: call.name,
            ...outbound, fields: { input, ...outbound?.fields },
          });
        }
      }
      if (entries.length) return entries;
    }
    // Never fall back to a raw native record: it can contain thinking text.
    return [{ ...entry, kind: 'internal', fields: { body: {} } }];
  }
}
