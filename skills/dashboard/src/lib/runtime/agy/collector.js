import fs from 'node:fs';
import path from 'node:path';
import { UNSUPPORTED } from '../contract.js';
import { UsageTranscripts, childTranscript } from '../../collectors/usage-transcripts.js';
import { sameSourceFile } from '../../source-file-identity.js';
import { loadCoreModule } from '../../core-modules.js';
import { Sanitizer } from '../../sanitizer.js';
import { transcript, transcriptPath } from './transcript.js';
import { usageCost } from './pricing.js';

const { isModelOutputStep, readTranscriptStep } = await loadCoreModule('runtime/agy/transcript-steps.js');

const runtime = 'agy';
const source = 'agy_transcript';
const readSize = 256 * 1024;
const maxRecordBytes = 4 * 1024 * 1024;
const maxBatchBytes = 2 * maxRecordBytes;
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

function readBatch(fd, offset, size, visit, withinBudget) {
  const buffer = Buffer.allocUnsafe(Math.min(readSize, size - offset));
  const fragments = [];
  let length = 0;
  let position = offset;
  const end = Math.min(size, offset + maxBatchBytes);
  if (offset > 0) {
    const previous = Buffer.alloc(1);
    fs.readSync(fd, previous, 0, 1, offset - 1);
    // A cursor can be inside an oversized record discarded by a prior batch.
    if (previous[0] !== 10) length = maxRecordBytes + 1;
  }

  while (position < end) {
    withinBudget?.();
    const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - position), position);
    if (!read) break;
    const bytes = buffer.subarray(0, read);
    let from = 0;
    let newline = bytes.indexOf(10);
    while (newline !== -1) {
      if (length + newline - from <= maxRecordBytes) {
        visit(Buffer.concat([...fragments, bytes.subarray(from, newline)]).toString('utf8'));
      }
      fragments.length = 0;
      length = 0;
      from = newline + 1;
      offset = position + from;
      newline = bytes.indexOf(10, from);
    }
    // One block per pass when it contained a complete record. Leave the
    // trailing partial record for the next batch.
    if (from) return offset;
    length += read;
    if (length <= maxRecordBytes) fragments.push(Buffer.from(bytes));
    else fragments.length = 0;
    position += read;
  }
  return length > maxRecordBytes ? position : offset;
}

export class AgyUsageCollector {
  constructor(store, config, { transcripts, getSnapshot } = {}) {
    this.store = store;
    this.config = config;
    this.sanitizer = new Sanitizer(config.zylosDir);
    this.inputCursors = new Map();
    this.transcripts = transcripts ?? new UsageTranscripts(store, config, { collectors: { [runtime]: collector }, getSnapshot });
  }

  collect() {
    return this.transcripts.collect(runtime, (row, current, identity) => {
      const result = this.collectMapping(row, undefined, identity);
      if (current) {
        this.store.upsertSourceHealth(source, 'collector_liveness', 'healthy', {
          last_success: new Date().toISOString(), byte_offset: result.byteOffset,
        });
      }
      return result;
    });
  }

  collectMapping(row, withinBudget, snapshot) {
    if (snapshot?.size === row.byte_offset) return { written: 0, byteOffset: row.byte_offset };
    if (transcriptPath(row.session_id, this.config.homeDir) !== row.transcript_path) {
      throw Object.assign(new Error('Antigravity transcript is unavailable'), { code: 'ENOENT' });
    }
    const fd = fs.openSync(row.transcript_path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const identity = fs.fstatSync(fd);
      const start = row.byte_offset <= identity.size ? row.byte_offset : 0;
      if (start === identity.size) return { written: 0, byteOffset: start };
      const cursor = this.inputCursors.get(row.transcript_path);
      let inputSecond = cursor?.offset === start && start > 0 &&
        cursor.dev === identity.dev && cursor.ino === identity.ino ? cursor.inputSecond : -Infinity;
      const result = this.store.db.transaction(() => {
        if (!sameSourceFile(row.transcript_path, identity) ||
            transcriptPath(row.session_id, this.config.homeDir) !== row.transcript_path) {
          return { written: 0, byteOffset: row.byte_offset };
        }
        let written = 0;
        const byteOffset = readBatch(fd, start, identity.size, text => {
          let step;
          try { step = JSON.parse(text); } catch { return; }
          const response = readTranscriptStep(step, inputSecond);
          inputSecond = response.inputSecond;
          if (response.hasText) this.ingestAssistantMessage(row, step, response.responseAt);
          written += this.ingestStep(row, step);
        }, withinBudget);
        return { written, byteOffset };
      }).immediate();
      if (result.byteOffset > start) {
        this.inputCursors.set(row.transcript_path, {
          dev: identity.dev, ino: identity.ino, offset: result.byteOffset, inputSecond,
        });
      }
      return result;
    } finally {
      fs.closeSync(fd);
    }
  }

  ingestAssistantMessage(row, step, responseAt) {
    if (!Number.isSafeInteger(step.step_index) || step.step_index < 0) return;
    const summary = this.sanitizer.safeAssistantSummary(step.content);
    if (!summary) return;
    const ingestId = `agy-${row.session_id}-${step.step_index}`;
    this.store.insertEvent({
      id: ingestId, ingest_id: ingestId, timestamp: new Date(responseAt).toISOString(), runtime,
      session_id: row.session_id, session_group: row.session_group, run_id: row.run_id,
      event_type: 'assistant_message', category: 'assistant', summary,
      metadata: childTranscript(row) ? { agent_id: row.session_id } : undefined,
      source, confidence: 'actual',
    });
  }

  ingestStep(row, step) {
    if (!isModelOutputStep(step) ||
        !Number.isSafeInteger(step.step_index) || step.step_index < 0 ||
        typeof step.model !== 'string' || !step.model.trim() || typeof step.created_at !== 'string') return 0;
    const timestamp = Date.parse(step.created_at);
    if (!Number.isFinite(timestamp)) return 0;

    const dimensions = usageDimensions(step, step.model, this.config);
    if (!dimensions.total_input && !dimensions.output) return 0;
    dimensions.event_id = String(step.step_index);
    dimensions.run_id = row.run_id;
    if (childTranscript(row)) dimensions.child = true;
    return this.store.insertMetricOnce({
      timestamp: new Date(timestamp).toISOString(), runtime,
      session_id: row.session_id, session_group: row.session_group,
      metric_name: 'usage_event', metric_value: dimensions.total_input, dimensions, source, confidence: 'actual',
    }).changes;
  }

  start(intervalMs = 5_000) {
    this.stop();
    this.timer = setInterval(() => this.collect().catch(error => {
      process.stderr.write(`[agy-usage-collector] ${error.message}\n`);
    }), intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}

function ownedFiles(row, { homeDir, ownedPath, sharedSession, fail }) {
  const home = { home: homeDir };
  const file = transcript.pathForSession(home, row.session_id);
  if (!file || file !== row.transcript_path) throw fail('group_delete_path_unavailable');
  const root = transcript.root(home);
  const files = [[ownedPath(file, root), root]];
  if (!sharedSession(row.session_id)) files.push([path.join(root, row.session_id), root]);
  return files;
}

function usageDimensions(usage, model, config) {
  // The native record reports uncached input and cache hits separately.
  // Thinking is saved as text. The reported output is the only output count.
  const input = tokenCount(usage.input_tokens);
  const cache_read = tokenCount(usage.cache_read_tokens);
  const output = tokenCount(usage.output_tokens);
  const total_input = input + cache_read;
  const dimensions = { model, input, uncached_input: input, total_input, cache_read, cache_creation: 0, output };
  if (total_input > 0) dimensions.cache_hit_rate = cache_read / total_input;
  const cost = usageCost(config, model, dimensions);
  if (cost !== null) dimensions.cost = cost;
  return dimensions;
}

const collector = Object.freeze({
  callUsageDims({ model, usage }, config) {
    const dims = usageDimensions(usage, model, config);
    if (dims.cost != null) dims.cost_confidence = 'estimated';
    return dims;
  },
  create: (store, config, options) => new AgyUsageCollector(store, config, options),
  taskName: 'agyUsage',
  logName: 'Antigravity usage collector',
  eventDriven: false,
  sourceHealth: Object.freeze({ source, options: Object.freeze({ signalType: 'collector_liveness', checkedWhenIdle: true }) }),
  discover: UNSUPPORTED,
  resolveTranscript: (row, config) => transcriptPath(row.session_id, config.homeDir),
  onRegistered: UNSUPPORTED,
  currentTranscript: UNSUPPORTED,
  ownedFiles,
  discoverChildren: UNSUPPORTED,
  flush(instance, row, file, identity, { withinBudget, fail }) {
    let offset = row.byte_offset <= identity.size ? row.byte_offset : 0;
    while (offset < identity.size) {
      withinBudget();
      const { byteOffset } = instance.collectMapping({ ...row, transcript_path: file, byte_offset: offset }, withinBudget);
      if (byteOffset <= offset) throw fail('group_delete_usage_pending');
      offset = byteOffset;
    }
    return offset;
  },
  projectWeights: UNSUPPORTED,
});

export default collector;
