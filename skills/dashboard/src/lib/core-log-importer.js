import { sameSourceFile } from './source-file-identity.js';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { loadCoreModule } from './core-modules.js';
import { Sanitizer } from './sanitizer.js';
import { getDashboardRuntime } from './runtime/index.js';
import { createRedactor, UNAVAILABLE } from './redaction/engine.js';

const { runtimesWith } = await loadCoreModule('runtime/descriptors.js');

const GROUP_RESCAN_MS = 60_000;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = row => `${row.file_dev}:${row.file_ino}`;
const sameSnapshot = (a, b) => a && a.dev === b.dev && a.ino === b.ino
  && a.size === b.size && a.mtimeMs === b.mtimeMs;
const ROUTINE_ROUTER_EVENTS = new Set([
  'enter_attempt', 'enter_sent', 'input_check', 'periodic_armed',
  'periodic_attempt', 'periodic_sent', 'periodic_exhausted', 'periodic_disarmed',
]);
const HOOKS = {
  session_start: ['SessionStart', 'session_start', 'session'],
  prompt: ['UserPromptSubmit', 'user_prompt_submit', 'turn'],
  pre_tool: ['PreToolUse', 'pre_tool_use', 'tool'],
  post_tool: ['PostToolUse', 'post_tool_use', 'tool'],
  post_tool_failure: ['PostToolUseFailure', 'post_tool_failure', 'tool'],
  permission_request: ['PermissionRequest', 'permission_request', 'permission'],
  stop: ['Stop', 'stop', 'turn'], idle: ['Notification', 'idle', 'session'],
  subagent_start: ['SubagentStart', 'subagent_start', 'subagent'],
  subagent_stop: ['SubagentStop', 'subagent_stop', 'subagent'],
};
const DIAGNOSTIC_FIELDS = ['decision', 'reason', 'request_id', 'conversation_id', 'control_id',
  'phase', 'result', 'action', 'target_run_id', 'ready', 'starting', 'reclaiming', 'waiting',
  'capacity', 'busy', 'idle', 'queue_depth', 'from', 'to', 'error_code', 'error',
  'requestId', 'runId', 'sessionId', 'oldSessionId', 'sessionGroup',
  'type', 'reason_code', 'channel', 'endpoint', 'detail', 'pasted_at'];
const IDENTITY_FIELDS = new Set(['sessionGroup', 'runId', 'sessionId', 'oldSessionId',
  'target_run_id', 'requestId', 'request_id', 'control_id', 'conversation_id']);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]+$/.test(value)
  ? value : typeof value === 'number' && Number.isFinite(value) ? value : null;
const string = value => typeof value === 'string' && value.length > 0 ? value : null;

/** Serial, restartable observer. Never drives current state or Core decisions. */
/**
 * A child runtime's cost record (written by the hook entry instead of any hook
 * activity) becomes a cost-only transcript registration, never an event.
 */
export function childTranscriptMapping(row) {
  const text = value => typeof value === 'string' && value ? value : null;
  const transcript = text(row.transcript_path);
  if (!runtimesWith('usage').includes(row.runtime) || !text(row.session_id) || !transcript ||
    !path.isAbsolute(transcript) || !transcript.endsWith('.jsonl')) return { warning: 'invalid_record' };
  return { mapping: { transcript_path: transcript, runtime: row.runtime, session_group: text(row.session_group),
    run_id: text(row.run_id), session_id: row.session_id, kind: 'child' }, warning: row.v > 1 ? 'unknown_version' : null };
}

export class CoreLogImporter {
  constructor({ store, zylosDir, config = {}, sanitizer = new Sanitizer(zylosDir), redactor,
    batchLines = 200, batchBytes = 256 * 1024, intervalMs = 1000,
    onImport = () => {}, statFile = handle => handle.stat(), transactionObserver,
    readDirectory = dir => fs.readdir(dir), watchDirectory = watch, now = Date.now } = {}) {
    this.store = store;
    this.zylosDir = zylosDir;
    this.config = config;
    this.sanitizer = sanitizer;
    this.redactor = redactor || createRedactor({ zylosDir });
    this.ownsRedactor = !redactor;
    this.batchLines = Math.max(1, batchLines);
    this.batchBytes = Math.max(4096, batchBytes);
    this.intervalMs = intervalMs;
    this.onImport = onImport;
    this.statFile = statFile;
    this.transactionObserver = transactionObserver;
    this.readDirectory = readDirectory;
    this.watchDirectory = watchDirectory;
    this.now = now;
    this.stopping = false;
    this.running = null;
    this.timer = null;
    this.snapshots = new Map();
    this.groupWatchers = new Map();
    this.pendingGroups = new Set();
    this.groupsChanged = true;
    this.groupRescanAt = null;
    this.current = store.db.prepare(`SELECT * FROM core_log_cursors
      WHERE stream = ? AND file_dev = ? AND file_ino = ? ORDER BY generation DESC LIMIT 1`);
    this.cursors = store.db.prepare(`SELECT c.* FROM core_log_cursors c WHERE stream = ?
      AND generation = (SELECT MAX(generation) FROM core_log_cursors n
        WHERE n.stream=c.stream AND n.file_dev=c.file_dev AND n.file_ino=c.file_ino)`);
    this.put = store.db.prepare(`INSERT INTO core_log_cursors
      (stream,file_dev,file_ino,generation,anchor_len,anchor_sha256,file_name,byte_offset,status)
      VALUES (@stream,@file_dev,@file_ino,@generation,@anchor_len,@anchor_sha256,@file_name,@byte_offset,@status)
      ON CONFLICT(stream,file_dev,file_ino,generation) DO UPDATE SET
      anchor_len=excluded.anchor_len,anchor_sha256=excluded.anchor_sha256,file_name=excluded.file_name,
      byte_offset=excluded.byte_offset,status=excluded.status,updated_at=datetime('now')`);
    this.mark = store.db.prepare(`UPDATE core_log_cursors SET status=?,updated_at=datetime('now')
      WHERE stream=? AND file_dev=? AND file_ino=? AND generation=? AND status='active'`);
  }

  start() {
    if (this.timer || this.stopping) return;
    const tick = () => { this.poll().catch(() => {}); };
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref();
    tick();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    await this.running;
    this.rootWatcher?.close();
    for (const watcher of this.groupWatchers.values()) watcher.close();
    this.groupWatchers.clear();
    if (this.ownsRedactor) this.redactor.close();
  }

  poll() {
    if (this.stopping) return Promise.resolve();
    this.running ??= this._poll().catch(error => {
      this.health('core-log', 'error', { reason: 'import_failed', error_code: error.code || 'import_failed' });
      throw error;
    }).finally(() => { this.running = null; });
    return this.running;
  }

  async _poll() {
    const sources = await this.discover();
    this.recoverHealth('core-log');
    for (const source of sources) {
      if (this.stopping) break;
      try { await this.importStream(source); }
      catch (error) {
        if (source.group) this.pendingGroups.add(source.group);
        this.health(`core:${source.stream}`, 'error', {
          stream: source.stream, reason: 'read_failed', error_code: error.code || 'read_failed',
        });
      }
      await yieldLoop();
    }
  }

  async discover() {
    const p = await loadCoreModule('session-group-paths.js');
    const env = { ZYLOS_DIR: this.zylosDir };
    const sources = [
      ['router', p.routerDiagnosticPath(env)], ['supervisor', p.supervisorDiagnosticPath(env)],
      ['pool', p.poolMetricsPath(env)], ['receive', p.receiveDiagnosticPath(env)],
    ].map(([stream, file]) => ({ stream, file }));
    // Cost records of child runtimes refused by the hook entry; run-less children land in the legacy directory.
    sources.push({ stream: 'model-calls', file: path.join(p.legacyRunDir(env), p.RUN_FILES.MODEL_CALLS) });
    sources.push({ stream: 'children', file: path.join(p.legacyRunDir(env), p.RUN_FILES.CHILD_SESSIONS) });
    const at = this.now();
    const rescan = this.groupRescanAt === null || at < this.groupRescanAt || at - this.groupRescanAt >= GROUP_RESCAN_MS;
    if (this.groupsChanged || rescan) await this.discoverGroups(p, env, at, rescan);
    const groups = this.pendingGroups;
    this.pendingGroups = new Set();
    for (const group of groups) {
      sources.push({ group, stream: `events:${group}`, file: path.join(p.groupRunDir(group, env), p.RUN_FILES.EVENTS) });
      sources.push({ group, stream: `children:${group}`, file: path.join(p.groupRunDir(group, env), p.RUN_FILES.CHILD_SESSIONS) });
    }
    return sources;
  }

  async discoverGroups(p, env, at, rescan) {
    const root = p.sessionGroupRunRoot(env);
    this.groupsChanged = false;
    this.rootWatcher ??= this.watchPath(root, (event, name) => {
      if (event === 'rename' && name === path.basename(root)) {
        this.rootWatcher?.close();
        this.rootWatcher = null;
      }
      this.groupsChanged = true;
    }, () => {
      this.rootWatcher = null;
      this.groupsChanged = true;
    });
    if (!this.rootWatcher) this.groupsChanged = true;
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.groupsChanged = true;
        throw error;
      }
      entries = [];
      this.groupsChanged = true;
    }
    const groups = new Set();
    let watchUnavailable = !this.rootWatcher;
    const files = [p.RUN_FILES.EVENTS, p.RUN_FILES.CHILD_SESSIONS];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try { p.assertSessionGroup(entry.name); } catch { continue; }
      const group = entry.name;
      groups.add(group);
      if (rescan || !this.groupWatchers.has(group)) this.pendingGroups.add(group);
      if (this.groupWatchers.has(group)) continue;
      const changed = () => {
        this.groupWatchers.delete(group);
        this.pendingGroups.add(group);
        this.groupsChanged = true;
      };
      const watcher = this.watchPath(p.groupRunDir(group, env), (event, name) => {
        if (event === 'rename' && name === group) {
          this.groupWatchers.get(group)?.close();
          changed();
        } else if (!name || files.some(file => name === file || name.startsWith(`${file.slice(0, -6)}.`))) {
          this.pendingGroups.add(group);
        }
      }, changed);
      if (watcher) this.groupWatchers.set(group, watcher);
      else {
        this.groupsChanged = true;
        watchUnavailable = true;
      }
    }
    for (const [group, watcher] of this.groupWatchers) {
      if (groups.has(group)) continue;
      watcher.close();
      this.groupWatchers.delete(group);
      this.pendingGroups.add(group);
    }
    if (this.groupRescanAt === null) {
      // Recover missing sources of active cursors even if they disappeared
      // while Dashboard was stopped and no watcher could report their removal.
      const cursors = this.store.db.prepare("SELECT DISTINCT stream FROM core_log_cursors WHERE status='active' AND (stream LIKE 'events:%' OR stream LIKE 'children:%')").all();
      for (const { stream } of cursors) {
        const group = stream.slice(stream.indexOf(':') + 1);
        try { p.assertSessionGroup(group); } catch { continue; }
        if (!groups.has(group)) this.pendingGroups.add(group);
      }
    }
    if (watchUnavailable) this.health('core-log:watch', 'warning', { reason: 'watch_unavailable' });
    else this.recoverHealth('core-log:watch');
    if (rescan) this.groupRescanAt = at;
  }

  watchPath(dir, onChange, onError) {
    // The periodic reconciliation retries unavailable watchers and recovers
    // missed notifications, including filesystem or inotify resource errors.
    try {
      const watcher = this.watchDirectory(dir, { persistent: false }, onChange);
      watcher.on('error', () => {
        watcher.close();
        onError();
      });
      return watcher;
    } catch { return null; }
  }

  health(name, status, extra) {
    // A quiet poll must not rewrite an unchanged health observation.
    const previous = this.store.db.prepare("SELECT status,extra FROM source_health WHERE name=? AND signal_type='history'").get(name);
    if (previous?.status === status && previous.extra === JSON.stringify(extra)) return;
    this.store.upsertSourceHealth(name, 'history', status, extra);
  }

  recoverHealth(name) {
    const previous = this.store.db.prepare("SELECT status FROM source_health WHERE name=? AND signal_type='history'").get(name);
    if (previous && previous.status !== 'healthy') {
      this.store.db.prepare("UPDATE source_health SET status='healthy',updated_at=datetime('now') WHERE name=? AND signal_type='history' AND status!='healthy'").run(name);
    }
  }

  diagnostic(stream, reason, details = {}, suffix = reason) {
    this.health(`core:${stream}:${suffix}`, 'warning', { stream, reason, ...details });
  }

  async importStream({ stream, file }) {
    const dir = path.dirname(file);
    const base = path.basename(file, '.jsonl');
    let names;
    try { names = await this.readDirectory(dir); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const active = this.cursors.all(stream).filter(row => row.status === 'active');
      const recordMissing = () => this.diagnostic(stream, 'source_missing');
      if (active.length) this.store.db.transaction(() => {
        for (const row of active) this.mark.run('source_missing', stream, row.file_dev, row.file_ino, row.generation);
        recordMissing();
      }).immediate();
      else recordMissing();
      this.recoverHealth(`core:${stream}`);
      return;
    }
    const orderedNames = entries => [
      ...entries.filter(name => name.startsWith(`${base}.`) && name.endsWith('.jsonl') && /^\d+$/.test(name.slice(base.length + 1, -6)))
        .sort((a, b) => Number(a.slice(base.length + 1, -6)) - Number(b.slice(base.length + 1, -6))),
      ...(entries.includes(path.basename(file)) ? [path.basename(file)] : []),
    ];
    const opened = [];
    const retained = new Set();
    const scan = async entries => {
      for (const name of orderedNames(entries)) {
        let handle;
        try {
          const source = path.join(dir, name);
          const snapshot = await fs.stat(source);
          const cursor = this.current.get(stream, snapshot.dev, snapshot.ino);
          const cacheKey = `${stream}:${source}`;
          const cached = this.snapshots.get(cacheKey);
          const rotated = name !== path.basename(file);
          if ((rotated && cursor?.status === 'done') || (!rotated && cursor?.status === 'active'
            && sameSnapshot(cached?.stat, snapshot) && cached.cursor === JSON.stringify(cursor))) {
            retained.add(`${snapshot.dev}:${snapshot.ino}`);
            continue;
          }
          this.snapshots.delete(cacheKey);
          handle = await fs.open(source, 'r');
          const stat = await this.statFile(handle);
          const key = `${stat.dev}:${stat.ino}`;
          if (retained.has(key)) {
            // A rescan can discover a descriptor under its rotated name.
            const previous = opened.find(item => `${item.stat.dev}:${item.stat.ino}` === key);
            if (previous) previous.name = name;
            await handle.close();
          } else {
            retained.add(key);
            opened.push({ handle, name, stat, snapshot });
          }
        } catch (error) {
          await handle?.close();
          if (error.code !== 'ENOENT') throw error;
        }
      }
    };
    try {
      await scan(names);
      const cursors = this.cursors.all(stream);
      if (cursors.some(row => row.status === 'active' && !retained.has(identity(row)))) {
        // Rotation between readdir and open may hide the old active filename.
        // Reconcile one fresh directory view before declaring history missing.
        try { names = await this.readDirectory(dir); }
        catch (error) { if (error.code !== 'ENOENT') throw error; names = []; }
        await scan(names);
      }
      const order = orderedNames(names);
      opened.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
      const missing = cursors.filter(row => row.status === 'active' && !retained.has(identity(row)));
      if (missing.length) this.store.db.transaction(() => {
        for (const row of missing) {
          if (!this.mark.run('gap', stream, row.file_dev, row.file_ino, row.generation).changes) continue;
          this.diagnostic(stream, 'file_missing', { file_dev: row.file_dev, file_ino: row.file_ino,
            generation: row.generation, byte_offset: row.byte_offset }, `${identity(row)}:g${row.generation}:missing`);
        }
      }).immediate();
      if (!retained.size && cursors.length) this.diagnostic(stream, 'source_missing');
      for (const { handle, name, stat, snapshot } of opened) {
        if (this.stopping) return;
        const source = path.join(dir, name);
        if (await this.importFile(stream, source, name !== path.basename(file), handle)
          && name === path.basename(file)) {
          const cursor = this.current.get(stream, stat.dev, stat.ino);
          this.snapshots.set(`${stream}:${source}`, { stat: snapshot, cursor: JSON.stringify(cursor) });
        }
      }
      if (!this.stopping) {
        if (retained.size || !cursors.length) this.recoverHealth(`core:${stream}:source_missing`);
        this.recoverHealth(`core:${stream}`);
      }
    } finally {
      await Promise.all(opened.map(({ handle }) => handle.close()));
    }
  }

  async prefix(handle, length) {
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const result = await handle.read(bytes, read, length - read, read);
      if (!result.bytesRead) throw Object.assign(new Error('File changed during read'), { code: 'SOURCE_CHANGED' });
      read += result.bytesRead;
    }
    return bytes;
  }

  async anchor(handle, size) {
    // Scan backwards in bounded chunks: a trailing partial line may be arbitrarily
    // large. C is the snapshot's last newline, never the first batch boundary.
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - this.batchBytes);
      const bytes = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
      if (bytesRead !== bytes.length) throw Object.assign(new Error('File changed during read'), { code: 'SOURCE_CHANGED' });
      const newline = bytes.lastIndexOf(10);
      if (newline !== -1) {
        const length = Math.min(4096, start + newline + 1);
        return { anchor_len: length, anchor_sha256: sha(await this.prefix(handle, length)) };
      }
      end = start;
      await yieldLoop();
    }
    return { anchor_len: 0, anchor_sha256: null };
  }

  async readBatch(handle, size, offset) {
    const lines = [];
    let position = offset, start = offset, chunks = [], buffered = 0;
    while (position < size) {
      const bytes = Buffer.alloc(Math.min(this.batchBytes, size - position));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, position);
      if (!bytesRead) break;
      const data = bytes.subarray(0, bytesRead);
      let from = 0;
      for (let i = 0; i < data.length; i++) {
        if (data[i] !== 10) continue;
        chunks.push(data.subarray(from, i)); buffered += i - from;
        const end = position + i + 1;
        lines.push({ offset: start, text: Buffer.concat(chunks, buffered).toString('utf8') });
        chunks = []; buffered = 0; from = i + 1; start = end;
        if (lines.length >= this.batchLines || end - offset >= this.batchBytes) return { lines, offset: end };
      }
      chunks.push(data.subarray(from)); buffered += data.length - from;
      position += bytesRead;
      await yieldLoop();
    }
    return { lines, offset: start };
  }

  async normalize(text, stream, ingestId) {
    let row;
    try { row = JSON.parse(text); } catch { return { warning: 'malformed_line' }; }
    if (!row || typeof row !== 'object' || Array.isArray(row) || !Number.isInteger(row.v) || row.v < 1 ||
      !Number.isSafeInteger(row.ts) || row.ts < 0 || Number.isNaN(new Date(row.ts).valueOf())) return { warning: 'invalid_record' };
    if ((stream === 'router' && ROUTINE_ROUTER_EVENTS.has(row.event)) ||
      (stream === 'supervisor' && row.event === 'reclaim_cancelled')) return {};
    if (stream === 'model-calls') return this.modelCallMetrics(row);
    if (stream === 'children' || stream.startsWith('children:')) return childTranscriptMapping(row);
    const healthEvent = stream.startsWith('events:') && row.type === 'runtime_health';
    const hook = stream.startsWith('events:') && !healthEvent ? HOOKS[row.event] : null;
    const safe = hook ? this.sanitizer.sanitizeHookPayload(hook[0], row) : { metadata: {}, summary: string(row.event) || 'Unknown event' };
    const metadata = { ...safe.metadata, stream, v: row.v };
    for (const key of DIAGNOSTIC_FIELDS) {
      const value = row[key];
      if (IDENTITY_FIELDS.has(key)) {
        const id = identifier(value);
        if (id !== null) metadata[key] = id;
      } else if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) metadata[key] = value;
    }
    const event = {
      id: randomUUID(), ingest_id: ingestId, timestamp: new Date(row.ts).toISOString(),
      runtime: string(row.runtime) || 'unknown', session_group: string(row.session_group),
      run_id: string(row.run_id) || (!stream.startsWith('events:') ? string(row.runId) : null),
      session_id: string(row.session_id) || (!stream.startsWith('events:') ? string(row.sessionId) : null),
      event_type: healthEvent ? `runtime_health:${string(row.event) || 'unknown'}` : stream === 'pool' ? 'pool_sample' : hook?.[1] || string(row.event) || 'unknown',
      category: healthEvent ? 'runtime_health' : hook?.[2] || 'diagnostic', summary: this.sanitizer.safeSummary(safe.summary),
      duration_ms: Number.isFinite(row.duration_ms) ? row.duration_ms : null,
      metadata, source: 'core-log', confidence: 'actual',
    };
    for (const field of ['event_type', 'runtime']) {
      const value = event[field];
      if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(value) || this.sanitizer.redactCredentials(value) !== value) {
        metadata[field] = value;
        event[field] = 'unknown';
      }
    }
    return { event, warning: row.v > 1 ? 'unknown_version' : null };
  }

  async modelCallMetrics(row) {
    if (row.v !== 1 || !runtimesWith('usage').includes(row.runtime) ||
        typeof row.id !== 'string' || !identifier(row.id) ||
        typeof row.caller !== 'string' || !identifier(row.caller) ||
        this.sanitizer.redactCredentials(row.caller) !== row.caller ||
        !Array.isArray(row.entries) || !row.entries.length) return { warning: 'invalid_record' };
    const { collector } = await getDashboardRuntime(row.runtime);
    if (typeof collector?.callUsageDims !== 'function') return { warning: 'invalid_record' };
    const metrics = [];
    for (const [index, entry] of row.entries.entries()) {
      if (!entry || typeof entry.model !== 'string' || !entry.model ||
          this.sanitizer.redactCredentials(entry.model) !== entry.model ||
          !entry.usage || typeof entry.usage !== 'object' || Array.isArray(entry.usage)) {
        return { warning: 'invalid_record' };
      }
      const dims = collector.callUsageDims(entry, this.config);
      if (!Number.isSafeInteger(dims.total_input) || dims.total_input < 0 ||
          !Number.isSafeInteger(dims.output) || dims.output < 0) return { warning: 'invalid_record' };
      metrics.push({
        timestamp: new Date(row.ts).toISOString(), runtime: row.runtime,
        session_id: null, session_group: null, metric_name: 'usage_event',
        metric_value: dims.total_input,
        dimensions: { ...dims, child: true, caller: row.caller, request_id: row.id + ':' + index },
        source: 'model_call', confidence: 'actual',
      });
    }
    return { metrics };
  }

  sanitizeValue(value) {
    if (typeof value === 'string') return this.sanitizer.redactCredentials(value);
    if (Array.isArray(value)) return value.map(item => this.sanitizeValue(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.sanitizeValue(item)]));
    return value;
  }

  async redactContents(records, context) {
    const parts = records.map(record => {
      const gap = Object.hasOwn(record, 'extra');
      const field = gap ? 'extra' : 'metadata';
      const { stream, ...text } = record[field] || {};
      const identities = {};
      for (const key of IDENTITY_FIELDS) {
        if (!Object.hasOwn(text, key)) continue;
        const id = identifier(text[key]);
        if (id !== null) identities[key] = id;
        delete text[key];
      }
      return { field, stream, identities, payload: gap ? { extra: text } : { metadata: text, summary: record.summary } };
    });
    const result = await this.redactor.redactValue(this.sanitizeValue(parts.map(part => part.payload)), context);
    const valid = Array.isArray(result.value) && result.value.length === records.length
      && result.value.every(item => item && typeof item === 'object' && !Array.isArray(item));
    return { value: records.map((record, index) => {
      const { field, stream, identities } = parts[index];
      const content = valid ? result.value[index] : {};
      const details = content[field] && typeof content[field] === 'object' && !Array.isArray(content[field]) ? content[field] : {};
      return { ...record,
        ...(field === 'metadata' ? { summary: typeof content.summary === 'string' || content.summary === null ? content.summary : UNAVAILABLE } : {}),
        [field]: { ...details, ...identities, ...(stream !== undefined ? { stream } : {}) },
      };
    }), failed: result.failed || !valid };
  }

  async sanitizeEvents(events) {
    return (await this.redactContents(events, 'timeline')).value;
  }

  async importFile(stream, file, rotated = false, openedHandle) {
    let handle = openedHandle;
    try { handle ||= await fs.open(file, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    try {
      while (!this.stopping) {
        const stat = await this.statFile(handle);
        const sourceIdentity = await handle.stat();
        const old = this.current.get(stream, stat.dev, stat.ino);
        if (stat.nlink === 0 && old?.status === 'active') {
          this.store.db.transaction(() => {
            this.mark.run('gap', stream, stat.dev, stat.ino, old.generation);
            this.diagnostic(stream, 'file_missing', { file_dev: stat.dev, file_ino: stat.ino,
              generation: old.generation, byte_offset: old.byte_offset }, `${stat.dev}:${stat.ino}:g${old.generation}:missing`);
          }).immediate();
          return;
        }
        let reason;
        if (old?.anchor_len) {
          if (stat.size < old.anchor_len) reason = 'shorter_than_anchor';
          else if (stat.size < old.byte_offset) reason = 'shorter_than_offset';
          else if (sha(await this.prefix(handle, old.anchor_len)) !== old.anchor_sha256) reason = 'anchor_mismatch';
        }
        const generation = reason ? old.generation + 1 : old?.generation || 1;
        const offset = reason ? 0 : old?.byte_offset || 0;
        const anchor = !reason && old?.anchor_len ? { anchor_len: old.anchor_len, anchor_sha256: old.anchor_sha256 } : await this.anchor(handle, stat.size);
        const batch = await this.readBatch(handle, stat.size, offset);
        const prepared = [];
        for (const line of batch.lines) {
          const key = `core:${stream}:${stat.dev}:${stat.ino}:g${generation}:${line.offset}`;
          prepared.push({ ...await this.normalize(line.text, stream, key), offset: line.offset });
        }
        const eventItems = prepared.filter(item => item.event);
        if (eventItems.length) {
          const result = await this.redactContents(eventItems.map(item => item.event),
            `core:${stream}:${stat.dev}:${stat.ino}:g${generation}:${offset}:${batch.offset}`);
          for (const [index, item] of eventItems.entries()) {
            item.event = result.value[index];
            if (result.failed) item.warning = 'redaction_failed';
          }
        }
        const row = { stream, file_dev: stat.dev, file_ino: stat.ino, generation, ...anchor,
          file_name: path.basename(file), byte_offset: batch.offset,
          status: rotated && (batch.offset === stat.size || batch.offset === offset) ? 'done' : 'active' };
        if (!reason && old && Object.entries(row).every(([key, value]) => old[key] === value)) break;
        let inserted = 0;
        const types = new Set();
        const committed = this.store.db.transaction(() => {
          // Deletion removes the source while holding this same database writer lock.
          // A descriptor opened before that operation cannot restore its old rows.
          if (!sameSourceFile(file, sourceIdentity)) return false;
          const now = this.current.get(stream, stat.dev, stat.ino);
          if (JSON.stringify(now) !== JSON.stringify(old)) return false;
          if (reason) this.mark.run('gap', stream, stat.dev, stat.ino, old.generation);
          for (const item of prepared) {
            if (item.event && this.store.insertEvent(item.event).inserted) { inserted++; types.add(item.event.event_type); }
            if (item.mapping) this.store.insertUsageTranscript(item.mapping, new Date().toISOString());
            for (const metric of item.metrics || []) this.store.insertMetricOnce(metric);
            if (item.warning) this.diagnostic(stream, item.warning, { file_dev: stat.dev, file_ino: stat.ino,
              generation, byte_offset: item.offset }, `${stat.dev}:${stat.ino}:g${generation}:${item.warning}`);
          }
          this.transactionObserver?.('afterInsert');
          this.put.run(row);
          if (reason) this.diagnostic(stream, reason, { file_dev: stat.dev, file_ino: stat.ino,
            old_generation: old.generation, generation, old_byte_offset: old.byte_offset }, `${stat.dev}:${stat.ino}:g${generation}:replaced`);
          this.transactionObserver?.('beforeCommit');
          return true;
        }).immediate();
        if (!committed) return;
        this.transactionObserver?.('afterCommit');
        if (inserted) this.onImport({ stream, inserted, types: [...types] });
        if (batch.offset === offset || batch.offset >= stat.size) break;
        await yieldLoop();
      }
      return !this.stopping;
    } finally { if (!openedHandle) await handle.close(); }
  }
}
