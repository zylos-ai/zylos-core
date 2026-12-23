import fs from 'node:fs';
import path from 'node:path';
import { UNSUPPORTED } from '../runtime/contract.js';
import { sameSourceFile } from '../source-file-identity.js';
import { loadCoreModule } from '../core-modules.js';

const { runtimesWith } = await loadCoreModule('runtime/descriptors.js');

const DAY = 86400000;
export const INACTIVE_MS = 30 * 60000;
// Healthy snapshots reuse existing identity/lifecycle signals between refreshes.
const SNAPSHOT_FALLBACK_MS = 10 * 60000;
// Persisted lifecycle signals still work when Origin is asleep and costKey is
// unavailable. Turn stops and tool events do not change a session's identity.
const SESSION_LIFECYCLE_EVENTS = ['session_start', 'activate_new', 'start_always',
  'activate_continuation', 'adopt_ready', 'activate_failed', 'activate_timeout',
  'reclaim_done', 'rotate_done', 'crash_detected', 'manual_restart_done', 'unowned_start_stopped'];
const RUN_ENDED_EVENTS = ['reclaim_done', 'rotate_done', 'crash_detected', 'manual_restart_done'];

/** A non-origin group's own main transcript (not a subagent file): its assistant words belong to that group. */
export function groupMainTranscript(mapping) {
  return !mapping?.parent_path && mapping?.kind !== 'child' &&
    typeof mapping?.session_group === 'string' && mapping.session_group !== 'origin';
}

/** A child runtime's transcript (and its subagents): counted for cost only. */
export const childTranscript = mapping => mapping?.kind === 'child';

export class UsageTranscripts {
  constructor(store, config, { collectors = {}, getSnapshot, getSnapshotKey, now = Date.now } = {}) {
    this.store = store;
    this.config = config;
    this.collectors = collectors;
    this.getSnapshot = getSnapshot;
    this.getSnapshotKey = getSnapshotKey;
    this._lifecycleSequence = null;
    this._lastLiveSnapshotKey = null;
    this.now = now;
    this._lastDiscovery = null;
    this._round = null;
    this._pending = new Map();
    this.snapshot = null;
    this._snapshotAt = null;
    this._snapshotKey = undefined;
    this._legacy = null;
    this._lastChecked = new Map();
  }

  discover(at = this.now()) {
    const stamp = new Date(at).toISOString();
    const cutoff = new Date(at - 8 * DAY).toISOString();
    let offsets = {};
    try {
      const row = this.store.db.prepare("SELECT extra FROM source_health WHERE name = 'conversation_reader' AND signal_type = 'byte_offset'").get();
      const old = JSON.parse(row?.extra ?? '{}');
      offsets = { ...(old.files ?? {}) };
      if (old.file && Number.isSafeInteger(old.offset)) offsets[old.file] ??= old.offset;
    } catch { /* No previous collector cursor. */ }
    const insert = row => this.store.insertUsageTranscript({ ...row,
      byte_offset: Number.isSafeInteger(offsets[row.transcript_path]) && offsets[row.transcript_path] >= 0
        ? offsets[row.transcript_path] : 0 }, stamp);
    for (const start of this.store.transcriptStartsSince(cutoff)) {
      if (!runtimesWith('usage').includes(start.runtime) || !start.session_id) continue;
      const collector = this.collectors[start.runtime];
      const hasResolver = typeof collector?.resolveTranscript === 'function';
      const file = hasResolver ? collector.resolveTranscript(start, this.config) : start.transcript_path;
      if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) continue;
      const row = { ...start, transcript_path: file };
      const inserted = insert(row);
      if (!inserted.changes) {
        // A resumed conversation may append to the same native path after the
        // previous run reached EOF. Retain its owner and resume at that cursor.
        const saved = this.store.getUsageTranscript(file);
        if (saved?.status === 'finished' && saved.runtime === row.runtime && saved.session_id === row.session_id &&
            saved.session_group === row.session_group) {
          const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
          // A new session_start can precede the first appended bytes. Reopen
          // now so the next collection round sees that append, even at EOF.
          if (size !== undefined && (size !== saved.byte_offset || row.timestamp > saved.updated_at)) {
            this.store.updateUsageTranscript(file, { status: 'active', now: stamp });
          }
        }
      }
      if (collector && collector.onRegistered !== UNSUPPORTED &&
          inserted.changes === 1 && ['origin', null].includes(row.session_group)) {
        collector.onRegistered(this.store, row, inserted, this.store.getUsageTranscript(row.transcript_path));
      }
    }
    this._legacy = null;
    for (const [runtime, collector] of Object.entries(this.collectors)) {
      if (collector.discover === UNSUPPORTED) continue;
      const result = collector.discover({ store: this.store, config: this.config, insert, at });
      if (result?.legacySessionId != null) {
        this._legacy = { runtime, sessionId: result.legacySessionId, stale: result.legacyStatusStale };
      }
    }
    for (const row of this.store.missingUsageTranscripts()) {
      try {
        fs.statSync(row.transcript_path);
        this.store.restoreUsageTranscript(row.transcript_path);
      } catch { /* A missing file keeps its original retention deadline. */ }
    }
    this.store.pruneUsageTranscripts(cutoff);
    this._lastDiscovery = at;
  }

  isOriginCurrent(row, snapshot) {
    if (!snapshot || childTranscript(row) || !['origin', null].includes(row.session_group)) return false;
    const current = this._currentRun(row, snapshot);
    const collector = this.collectors[row.runtime];
    if (collector && collector.currentTranscript !== UNSUPPORTED && row.run_id != null && row.run_id === current) {
      return collector.currentTranscript(this.store, row, current);
    }
    return (row.run_id != null && row.run_id === current) ||
      (row.run_id == null && row.session_group == null && this._legacy !== null && !this._legacy.stale &&
        row.session_id === this._legacy.sessionId);
  }

  _currentRun(row, snapshot) {
    const group = row.session_group ?? 'origin';
    return snapshot.rows?.find(item => (item.sessionGroup ?? 'origin') === group)?.live?.runId ?? null;
  }

  _hasEnded(row, snapshot) {
    const group = row.session_group ?? 'origin';
    const live = snapshot?.rows?.find(item => (item.sessionGroup ?? 'origin') === group)?.live;
    if (this._legacy?.runtime === row.runtime && row.run_id == null && row.session_group == null) {
      return this._legacy.stale || row.session_id !== this._legacy.sessionId;
    }
    if (live) {
      if (!childTranscript(row) && live.sessionId === row.session_id) return false;
      if (row.run_id != null && row.run_id !== live.runId) return true;
      if (!childTranscript(row) && row.run_id === live.runId && live.sessionId && row.session_id !== live.sessionId) return true;
    }
    if (snapshot && !snapshot.transcriptIdentityOnly && !live) return true;
    if (!row.run_id) return false;
    // Without an active view, supervisor diagnostics still establish that a
    // matching run ended. In-place rotations end only the superseded session.
    this._findRunEnding ??= this.store.db.prepare(`
      SELECT 1 FROM runtime_events
      WHERE session_group IS ? AND run_id = ? AND source = 'core-log'
        AND event_type IN (${RUN_ENDED_EVENTS.map(() => '?').join(',')})
        AND (event_type != 'rotate_done' OR COALESCE(json_extract(metadata, '$.oldSessionId'), session_id, ?) = ?)
      LIMIT 1
    `);
    return Boolean(this._findRunEnding.get(row.session_group, row.run_id, ...RUN_ENDED_EVENTS, row.session_id, row.session_id) ||
      (group === 'origin' && this._findRunEnding.get(row.session_group === null ? 'origin' : null,
        row.run_id, ...RUN_ENDED_EVENTS, row.session_id, row.session_id)));
  }

  async _newRound(at) {
    if (this._round && at < this._round.at) this._lastChecked.clear();
    const snapshotKey = this._readSnapshotKey();
    const discoveryDue = this._lastDiscovery == null || at - this._lastDiscovery >= 60000 ||
      at < this._lastDiscovery || snapshotKey !== this._discoveryKey;
    if (discoveryDue) {
      this.discover(at);
      this._discoveryKey = snapshotKey;
    }
    let snapshot = this.snapshot;
    // A known group list can still carry an unreadable Origin observation.
    // Retry those snapshots at the previous cadence so lost current summaries
    // are not extended by the healthy snapshot's ten-minute cache.
    const snapshotTtl = snapshot?.rows?.some(row => (row.sessionGroup ?? 'origin') === 'origin' &&
      (!row.live || row.live.error || row.presence === 'unknown')) ? 60000 : SNAPSHOT_FALLBACK_MS;
    if (this._snapshotAt == null || at < this._snapshotAt ||
        at - this._snapshotAt >= snapshotTtl || snapshotKey !== this._snapshotKey) {
      snapshot = null;
      let matchedKey;
      try {
        const candidate = await this.getSnapshot?.(at) ?? null;
        const latestKey = this._readSnapshotKey();
        if (candidate?.listKnown === true) {
          // A signal change does not invalidate a successful read. Suppressing
          // it would drop assistant events while their transcript cursor advances.
          snapshot = candidate;
          if (snapshotKey !== null && latestKey !== null && snapshotKey === latestKey) matchedKey = snapshotKey;
        }
      } catch { /* Failed snapshots cannot authorize current-session events or finishing. */ }
      this.snapshot = snapshot;
      this._snapshotAt = snapshot ? at : null;
      this._snapshotKey = matchedKey; // An unmatched key forces the next round to refresh.
    }
    const active = this.store.activeUsageTranscripts(-1);
    const paths = new Set(active.map(row => row.transcript_path));
    for (const file of this._lastChecked.keys()) {
      if (!paths.has(file)) this._lastChecked.delete(file);
    }
    active.sort((a, b) => (this._lastChecked.get(a.transcript_path) ?? -Infinity) -
      (this._lastChecked.get(b.transcript_path) ?? -Infinity) || a.transcript_path.localeCompare(b.transcript_path));
    const rows = active.slice(0, 50);
    for (const row of rows) this._lastChecked.set(row.transcript_path, at);
    return { at, snapshot, rows };
  }

  _readSnapshotKey() {
    try {
      const liveKey = this.getSnapshotKey?.();
      // An unavailable observation is not a new identity. Lifecycle events and
      // the fallback still detect changes while the live signal is absent.
      if (liveKey != null) this._lastLiveSnapshotKey = liveKey;
    }
    catch { /* The persisted lifecycle signal and fallback remain available. */ }
    try {
      this._lifecycleSequence ??= this.store.db.prepare(`SELECT event_seq,id FROM runtime_events
        WHERE source='core-log' AND event_type IN (${SESSION_LIFECYCLE_EVENTS.map(() => '?').join(',')})
        ORDER BY event_seq DESC LIMIT 1`);
      const event = this._lifecycleSequence.get(...SESSION_LIFECYCLE_EVENTS);
      // Deletion can reduce/reuse event_seq; the event ID also distinguishes a
      // newly imported lifecycle observation at a previously used sequence.
      return JSON.stringify([this._lastLiveSnapshotKey, event?.event_seq ?? null, event?.id ?? null]);
    }
    catch { return null; } // Unknown signals force another read; they do not veto valid Core facts.
  }

  collect(runtime, callback, at = this.now()) {
    if (this._pending.has(runtime)) return this._pending.get(runtime);
    const pending = this._collect(runtime, callback, at).finally(() => this._pending.delete(runtime));
    this._pending.set(runtime, pending);
    return pending;
  }

  _beginRound(at) {
    this._flushRound(this._round);
    this._round = { at, runtimes: new Set(), completed: new Set(), updates: [], data: this._newRound(at) };
    return this._round;
  }

  start(collectors, intervalMs, onError) {
    this.stop();
    this._timer = setInterval(() => this.collectAll(collectors, onError).catch(error => onError?.(error)), intervalMs);
    this._timer.unref();
  }

  stop() {
    clearInterval(this._timer);
    return this._collectingAll;
  }

  collectAll(collectors, onError, at = this.now()) {
    this._collectingAll ??= this._collectAll(collectors, onError, at)
      .finally(() => { this._collectingAll = null; });
    return this._collectingAll;
  }

  async _collectAll(collectors, onError, at) {
    const round = !this._round || this._round.runtimes.size || at < this._round.at ? this._beginRound(at) : this._round;
    try {
      const { rows, snapshot } = await round.data;
      const runtimes = new Set(rows.map(row => row.runtime));
      for (const { live } of snapshot?.rows ?? []) {
        if (live?.runtime) runtimes.add(live.runtime);
      }
      await Promise.all(collectors.filter(({ id }) => runtimes.has(id)).map(async item => {
        try {
          if (round.runtimes.has(item.id)) await this._pending.get(item.id);
          else await item.instance.collect();
        } catch (error) { onError?.(error, item); }
      }));
    } finally {
      if (this._round === round) {
        this._flushRound(round);
        this._round = null;
      }
    }
  }

  async _collect(runtime, callback, at) {
    // Runtime pollers consume one shared oldest-file selection.
    if (!this._round || this._round.runtimes.has(runtime) || at < this._round.at) {
      // A stopped runtime poller must not hold completed progress indefinitely.
      this._beginRound(at);
    }
    const round = this._round;
    round.runtimes.add(runtime);
    const { rows, snapshot } = await round.data;
    let written = 0;
    let succeeded = false;
    try {
      for (const row of rows) {
        if (row.runtime !== runtime) continue;
        const stamp = new Date(at).toISOString();
        let status = 'active', offset = row.byte_offset, identity = null;
        try {
          identity = fs.statSync(row.transcript_path);
          const result = await callback(row, this.isOriginCurrent(row, snapshot), identity);
          if (typeof result === 'number') offset = result;
          else {
            offset = result?.byteOffset ?? offset;
            written += result?.written ?? 0;
          }
          if (identity.size === offset && identity.mtimeMs < at - INACTIVE_MS && this._hasEnded(row, snapshot)) status = 'finished';
        } catch (error) {
          if (error.code === 'ENOENT') status = 'missing';
          else throw error;
        }
        if (offset !== row.byte_offset || status !== row.status) round.updates.push({ row, offset, status, identity, stamp });
      }
      succeeded = true;
    } finally {
      round.completed.add(runtime);
      if (!succeeded || rows.every(row => round.completed.has(row.runtime))) this._flushRound(round);
    }
    return written;
  }

  _flushRound(round) {
    if (!round?.updates.length) return;
    this.store.db.transaction(() => {
      for (const { row, offset, status, identity, stamp } of round.updates) {
        // Deletion may finalize a mapping while its callback awaits. Preserve
        // that EOF proof and never put an old cursor onto a replacement file.
        const current = this.store.getUsageTranscript(row.transcript_path);
        if (!current || current.status === 'finished' || current.byte_offset !== row.byte_offset) continue;
        if (identity && !sameSourceFile(row.transcript_path, identity, status === 'finished')) continue;
        if (current.byte_offset === offset && current.status === status) continue;
        this.store.updateUsageTranscript(row.transcript_path, { byte_offset: offset, status, now: stamp });
      }
    }).immediate();
    round.updates.length = 0;
  }
}
