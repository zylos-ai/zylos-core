import Database from '../../../comm-bridge/scripts/sqlite-driver.js';
import { progressFunctions } from '../../../comm-bridge/scripts/c4-store-progress.js';
import path from 'node:path';
import fs from 'node:fs';
import { originVisible, visible } from './chat/visibility.js';
import { listFailure } from './list-query.js';
import { timelinePage, timelineQuery } from './workbench/timeline-page.js';

// Keep this predicate aligned for list ordering and incremental invalidation.
export const receivedMessage = "c.direction='in' AND c.channel<>'' AND c.channel NOT IN ('void','control')";
export const groupSortMessagesSql = `SELECT c.session_group AS sessionGroup, c.id, c.timestamp
  FROM (SELECT DISTINCT session_group FROM conversations INDEXED BY idx_conv_group_id) groups
  JOIN conversations c ON c.id = COALESCE(
    (SELECT c.id FROM conversations c INDEXED BY idx_conv_group_id
      WHERE c.session_group=groups.session_group AND ${receivedMessage} ORDER BY c.id DESC LIMIT 1),
    (SELECT c.id FROM conversations c INDEXED BY idx_conv_group_id
      WHERE c.session_group=groups.session_group AND ((c.session_group='origin' AND ${originVisible}) OR (${visible}))
      ORDER BY c.id LIMIT 1)
  )`;

// A channel that stops sending would otherwise keep an old failure alerting forever.
const SEND_FAILURE_ALERT_MS = 24 * 60 * 60 * 1000;

export function prepareLatestReceived(db) {
  return db.prepare(`SELECT c.id, c.timestamp FROM conversations c INDEXED BY idx_conv_group_id
    WHERE c.session_group=? AND ${receivedMessage} ORDER BY c.id DESC LIMIT 1`);
}

export class C4Reader {
  constructor(zylosDir) {
    this._dbPath = path.join(zylosDir, 'comm-bridge', 'c4.db');
    this._db = null;
    this._fileIdentity = null;
    this._generation = 0;
  }

  _open() {
    if (this._db) {
      let identity = null;
      try { const stat = fs.statSync(this._dbPath); identity = `${stat.dev}:${stat.ino}`; } catch { /* missing */ }
      if (identity === this._fileIdentity) return this._db;
      this.close();
    }
    if (!fs.existsSync(this._dbPath)) return null;
    try {
      const before = fs.statSync(this._dbPath);
      this._db = new Database(this._dbPath, { readonly: true });
      this._db.pragma('busy_timeout = 3000');
      const stat = fs.statSync(this._dbPath);
      if (before.dev !== stat.dev || before.ino !== stat.ino) throw new Error('Database replaced while opening');
      this._fileIdentity = `${stat.dev}:${stat.ino}`;
      this._generation++;
    } catch {
      try { this._db?.close(); } catch { /* failed open */ }
      this._db = null;
      this._fileIdentity = null;
    }
    return this._db;
  }

  // data_version observes commits made by other connections. File identity,
  // rather than mtime, prevents a replaced database from leaving a stale handle.
  readVersion() {
    try {
      const stat = fs.statSync(this._dbPath);
      const identity = `${stat.dev}:${stat.ino}`;
      if (this._db && identity !== this._fileIdentity) this.close();
      const db = this._open();
      if (!db) return null;
      const version = db.pragma('data_version', { simple: true });
      if (!Number.isSafeInteger(version)) return null;
      return { generation: this._generation, version };
    } catch {
      this.close();
      return null;
    }
  }

  messageDeletionVersion() {
    const db = this._open();
    if (!db) return null;
    const generation = this._generation;
    try {
      const dataVersion = db.pragma('data_version', { simple: true });
      const previous = this._messageDeletionVersion;
      if (previous?.generation === generation && previous.dataVersion === dataVersion) return previous.value;
      // Audit completion commits together with the message deletion. Normal
      // C4 inserts and the earlier Dashboard cleanup do not advance it.
      const statement = previous?.generation === generation ? previous.statement
        : db.prepare("SELECT COUNT(*) FROM group_deletion_audit WHERE status='done' AND deleted_messages>0").pluck();
      const count = statement.get();
      const value = `${generation}:${count}`;
      this._messageDeletionVersion = { generation, dataVersion, value, statement };
      return value;
    } catch {
      return generation;
    }
  }

  listSlotOccupancy(now = Date.now()) {
    const failure = () => new Error('Pool occupancy unavailable');
    const db = this._open();
    if (!db) throw failure();
    try {
      return db.prepare(`SELECT session_group AS sessionGroup, run_id AS runId, state,
        held_until AS heldUntil, created_at AS createdAt FROM slot_occupancy
        WHERE state='running' OR held_until > ? ORDER BY session_group COLLATE BINARY`).all(Math.floor(now / 1000));
    } catch { throw failure(); }
  }

  getChannelSendState(channel) {
    const db = this._open();
    if (!db) return null;
    try {
      const latest = db.prepare("SELECT status, timestamp FROM conversations WHERE direction='out' AND channel=? ORDER BY id DESC LIMIT 1").get(channel);
      if (latest?.status !== 'failed') return { lastSendFailed: false, consecutiveFailures: 0 };
      // C4 timestamps are UTC 'YYYY-MM-DD HH:MM:SS'; an unreadable one keeps the alert.
      const failedAt = typeof latest.timestamp === 'string'
        ? Date.parse(latest.timestamp.includes('T') ? latest.timestamp : latest.timestamp.replace(' ', 'T') + 'Z') : NaN;
      if (Date.now() - failedAt > SEND_FAILURE_ALERT_MS) return { lastSendFailed: false, consecutiveFailures: 0 };
      const row = db.prepare(`SELECT COUNT(*) AS count FROM conversations
        WHERE direction='out' AND channel=? AND status='failed' AND id > COALESCE(
          (SELECT MAX(id) FROM conversations WHERE direction='out' AND channel=? AND status='delivered'), 0)`).get(channel, channel);
      return { lastSendFailed: true, consecutiveFailures: row.count };
    } catch { return null; }
  }

  /** Latest received message, or the first visible message when there has been no input. */
  getGroupSortMessage(sessionGroup) {
    const db = this._open();
    if (!db) throw new Error('Group message order unavailable');
    if (this._groupSort?.db !== db) {
      this._groupSort = { db,
        received: prepareLatestReceived(db),
        first: db.prepare(`SELECT c.id, c.timestamp FROM conversations c INDEXED BY idx_conv_group_id
          WHERE c.session_group=? AND ((c.session_group='origin' AND ${originVisible}) OR (${visible}))
          ORDER BY c.id LIMIT 1`) };
    }
    return this._groupSort.received.get(sessionGroup) ?? this._groupSort.first.get(sessionGroup) ?? null;
  }

  getGroupSortMessages() {
    const db = this._open();
    if (!db) throw new Error('Group message order unavailable');
    return new Map(db.prepare(groupSortMessagesSql).all().map(row => [row.sessionGroup, row]));
  }

  getInboundTimes({ since, groups }) {
    // Omitting groups reads the inbound stream consumed by single-session Origin.
    if (groups?.length === 0) return [];
    const failure = () => Object.assign(new Error('Inbound activity unavailable'), { code: 'READ_FAILED', reason: 'READ_FAILED', statusCode: 502 });
    const db = this._open();
    if (!db) throw failure();
    try {
      return db.prepare(`SELECT session_group, timestamp FROM conversations
        WHERE direction='in' AND channel<>'internal'
          AND timestamp >= ?
          ${groups ? `AND session_group IN (${groups.map(() => '?').join(',')})` : ''}
        ORDER BY timestamp, id`).all(new Date(since).toISOString().slice(0, 19).replace('T', ' '), ...(groups ?? [])).map(row => ({
          session_group: row.session_group,
          timestamp: Date.parse(row.timestamp.includes('T') ? row.timestamp : row.timestamp.replace(' ', 'T') + 'Z'),
        }));
    } catch { throw failure(); }
  }

  // Read historical names without passing them through Core's write/path grammar.
  // Match Core progressFunctions.range: checkpoint coverage, then the delivered
  // frontier before the first unfinished inbound message, in one DB snapshot.
  getGroupBacklog(key) {
    const failure = () => Object.assign(new Error('Group backlog unavailable'), { code: 'READ_FAILED', statusCode: 502 });
    const db = this._open();
    if (!db) throw failure();
    try {
      return db.transaction(() => {
        const baseline = db.prepare("SELECT COALESCE(end_conversation_id,0) AS n FROM checkpoints WHERE session_group='*' ORDER BY id DESC LIMIT 1").get()?.n ?? 0;
        const covered = Math.max(baseline, db.prepare('SELECT COALESCE(MAX(end_conversation_id),0) AS n FROM checkpoints WHERE session_group=?').get(key).n);
        const gap = db.prepare("SELECT MIN(id) AS n FROM conversations WHERE id>? AND session_group=? AND direction='in' AND status NOT IN ('delivered','failed','switch_absorbed','cancelled')").get(covered, key).n;
        const safeEnd = gap === null ? db.prepare('SELECT COALESCE(MAX(id),?) AS n FROM conversations WHERE id>? AND session_group=?').get(covered, covered, key).n : gap - 1;
        const row = db.prepare("SELECT count(*) AS count,MIN(id) AS firstId FROM conversations WHERE id>? AND id<=? AND status='delivered' AND session_group=?").get(covered, safeEnd, key);
        return { count: row.count, firstAt: row.count ? db.prepare('SELECT timestamp FROM conversations WHERE id=?').get(row.firstId).timestamp : null };
      })();
    } catch { throw failure(); }
  }

  /**
   * Core's own unsummarized range (`progressFunctions().api`, the calculation behind `c4-db.js unsummarized`) for
   * each scope, all in one snapshot of this read-only connection; null is the whole machine (Origin in single
   * mode). `readConfig` is Core's strict config read, which Origin's range needs. One entry per scope:
   * `{ count, firstAt }`, or null when that scope cannot be read.
   */
  getUnsummarizedRanges(scopes, { readConfig }) {
    const db = this._open();
    if (!db) throw Object.assign(new Error('Group backlog unavailable'), { code: 'READ_FAILED', statusCode: 502 });
    const refuse = () => { throw new Error('The backlog connection is read-only'); };
    const snapshot = operation => db.transaction(() => operation(db))();
    const { api } = progressFunctions({
      read: operation => operation(db), snapshot, write: refuse, run: refuse,
      get: (c, sql, ...args) => c.prepare(sql).get(...args), all: (c, sql, ...args) => c.prepare(sql).all(...args),
      seconds: () => Math.floor(Date.now() / 1000), dependencies: { readConfig },
    });
    return snapshot(() => scopes.map(scope => {
      try {
        const { count, firstAt } = scope === null ? api.getGlobalUnsummarizedRange() : api.getUnsummarizedRange(scope);
        return { count, firstAt };
      } catch { return null; }
    }));
  }

  getGroupMessagePage(key, search) {
    const query = timelineQuery(`group-messages:${key ?? ''}`, search);
    const failure = () => listFailure(503, 'unavailable', 'Group messages unavailable');
    const db = this._open();
    if (!db) throw failure();
    try {
      const rows = db.prepare(`SELECT id, direction, channel, timestamp FROM conversations
        WHERE session_group IS @key AND channel <> 'internal'
          ${query.after === null ? '' : `AND id ${query.operator} @cursor`}
        ORDER BY id ${query.order} LIMIT @limit`).all({ key, cursor: query.after, limit: query.limit + 1 });
      return timelinePage(rows, query, row => row.id, 0);
    } catch { throw failure(); }
  }

  getMessageSeries({ since, until, bucketSeconds = 3600, intervals } = {}) {
    const sampledAt = intervals ? new Date().toISOString() : null;
    const empty = () => intervals
      ? { points: intervals.map(({ at }) => ({ at, in: null, out: null })),
        total: { in: null, out: null }, reason: 'messages_unreadable', sampledAt }
      : { points: [], total: { in: 0, out: 0 } };
    const db = this._open();
    if (!db) return empty();
    try {
      if (intervals) {
        if (!intervals.length) return { points: [], total: { in: 0, out: 0 } };
        const parameters = { since, until };
        const branch = (first, last) => {
          if (first === last) return String(first);
          const middle = Math.floor((first + last + 1) / 2);
          parameters[`edge${middle}`] = intervals[middle].since;
          return `CASE WHEN stamp < julianday(@edge${middle}) THEN ${branch(first, middle - 1)} ELSE ${branch(middle, last)} END`;
        };
        // Convert the mixed C4 timestamp formats once per row, then assign the
        // precomputed calendar intervals in one query instead of scanning daily.
        const rows = db.prepare(`WITH messages AS MATERIALIZED (
          SELECT julianday(timestamp) AS stamp, direction FROM conversations
          WHERE julianday(timestamp) BETWEEN julianday(@since) AND julianday(@until)
        ) SELECT ${branch(0, intervals.length - 1)} AS slot,
          SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END) AS msg_in,
          SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS msg_out
          FROM messages GROUP BY slot ORDER BY slot`).all(parameters);
        const points = intervals.map(({ at }) => ({ at, in: 0, out: 0 }));
        const total = { in: 0, out: 0 };
        for (const row of rows) {
          points[row.slot].in = row.msg_in;
          points[row.slot].out = row.msg_out;
          total.in += row.msg_in;
          total.out += row.msg_out;
        }
        return { points, total, reason: null, sampledAt };
      }
      const sinceEpoch = Math.floor(new Date(since).getTime() / 1000);
      const untilEpoch = Math.floor(new Date(until).getTime() / 1000);

      const sql = `
        SELECT (CAST(CAST(strftime('%s', timestamp) AS INTEGER) / @bucket AS INTEGER) * @bucket) AS bucket_start,
               SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END) AS msg_in,
               SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS msg_out
        FROM conversations
        WHERE CAST(strftime('%s', timestamp) AS INTEGER) >= @sinceEpoch
          AND CAST(strftime('%s', timestamp) AS INTEGER) <= @untilEpoch
        GROUP BY bucket_start ORDER BY bucket_start`;
      const points = db.prepare(sql).all({ sinceEpoch, untilEpoch, bucket: bucketSeconds });

      const totalSql = `
        SELECT SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END) AS total_in,
               SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS total_out
        FROM conversations
        WHERE CAST(strftime('%s', timestamp) AS INTEGER) >= @sinceEpoch
          AND CAST(strftime('%s', timestamp) AS INTEGER) <= @untilEpoch`;
      const totRow = db.prepare(totalSql).get({ sinceEpoch, untilEpoch });

      return {
        points,
        total: { in: totRow?.total_in || 0, out: totRow?.total_out || 0 }
      };
    } catch {
      return empty();
    }
  }

  close() {
    this._db?.close();
    this._groupSort = null;
    this._db = null;
    this._fileIdentity = null;
  }
}
