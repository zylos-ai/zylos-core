import { stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { createWorkerClient } from './worker-client.js';
import { DEFAULT_AUTO_CHECKPOINT, WAL_SIZE_BUDGET_BYTES } from './wal-settings.js';

const INTERVAL_MS = 5_000;
const FAILURE_LIMIT = 3;
const WAL_ALERT_BYTES = 256 * 1024 ** 2;
const NO_PROGRESS_MS = 5 * 60_000;
const ALERT_INTERVAL_MS = 60_000;

export class CheckpointFallback {
  failures = 0;
  workerFailure = false;
  backlog = false;
  stalledRounds = 0;
  previous = null;
  noProgressSince = null;

  constructor(highFrames, lowFrames) {
    this.highFrames = highFrames;
    this.lowFrames = lowFrames;
  }

  recordFailure() {
    this.failures++;
    if (this.failures >= FAILURE_LIMIT) this.workerFailure = true;
  }

  recordWorkerSuccess() {
    this.failures = 0;
    this.workerFailure = false;
  }

  recordFrames(sample, now) {
    if (sample.busy !== 0 || sample.log < 0 || sample.checkpointed < 0) return false;
    const pending = sample.log - sample.checkpointed;
    const previousPending = this.previous && this.previous.log - this.previous.checkpointed;
    const advanced = !this.previous || sample.log < this.previous.log ||
      sample.checkpointed > this.previous.checkpointed || pending < previousPending;
    this.previous = sample;
    this.stalledRounds = pending && !advanced ? this.stalledRounds + 1 : 0;

    if (!pending) this.noProgressSince = null;
    else if (advanced || this.noProgressSince === null) this.noProgressSince = now;

    if (this.backlog) {
      if (!pending || pending <= this.lowFrames) this.backlog = false;
    } else if (sample.log >= this.highFrames &&
        (pending >= this.highFrames || (pending > this.lowFrames && this.stalledRounds >= 2))) {
      this.backlog = true;
    }
    return true;
  }

  snapshot() {
    return {
      auto_checkpoint: this.workerFailure || this.backlog ? DEFAULT_AUTO_CHECKPOINT : 0,
      worker_failure: this.workerFailure,
      backlog: this.backlog,
    };
  }
}

export function createCheckpointService({
  store, dbPath, options = {}, clock = Date.now, onEvent,
  createClient = createWorkerClient, intervalMs = INTERVAL_MS,
}) {
  if (!store.checkpointWorkerEnabled) {
    return {
      start() {}, close() {}, request() {},
      snapshot: () => ({ enabled: false, auto_checkpoint: DEFAULT_AUTO_CHECKPOINT }),
    };
  }

  const pageSize = store.db.pragma('page_size', { simple: true });
  const budgetFrames = Math.floor((WAL_SIZE_BUDGET_BYTES - 32) / (pageSize + 24));
  const high = Number.isSafeInteger(options?.highFrames) && options.highFrames >= 2 ? options.highFrames : budgetFrames;
  const low = Number.isSafeInteger(options?.lowFrames) && options.lowFrames >= 0 && options.lowFrames < high
    ? options.lowFrames : Math.floor(high / 2);
  const state = new CheckpointFallback(high, low);
  const client = createClient({
    workerURL: new URL('./checkpoint-worker.js', import.meta.url),
    workerData: { dbPath },
    timeoutMs: 4 * INTERVAL_MS,
    failure: () => null,
    waitForExit: true,
  });
  let timer;
  let inFlight;
  let retryAt = 0;
  let nextAlertAt = 0;
  let closed = false;
  let lastCheckpoint;

  async function checkDisk(now) {
    if (now < nextAlertAt) return;
    const walBytes = await stat(dbPath + '-wal').then(file => file.size, () => null);
    const stalledMs = state.noProgressSince === null ? 0 : now - state.noProgressSince;
    if (!(walBytes > WAL_ALERT_BYTES) && stalledMs < NO_PROGRESS_MS) return;
    nextAlertAt = now + ALERT_INTERVAL_MS;
    const freeBytes = await statfs(path.dirname(dbPath)).then(stats => stats.bavail * stats.bsize, () => null);
    if (!closed) onEvent?.('warning', { wal_bytes: walBytes, stalled_ms: stalledMs, free_bytes: freeBytes });
  }

  async function run() {
    const result = await client.run({});
    if (closed) return;

    const before = state.snapshot();
    const now = clock();
    if (!result) {
      state.recordFailure();
      retryAt = now + Math.min(intervalMs * 2 ** Math.min(state.failures - 1, 4), 60_000);
      onEvent?.('failure', { consecutive: state.failures });
    } else {
      lastCheckpoint = { ...result, at: now };
      onEvent?.('checkpoint', lastCheckpoint);
      // A competing checkpoint can return SQLITE_BUSY with no frame counts.
      // It says nothing about the backlog or whether backfill can run yet.
      if (state.recordFrames(result, now)) state.recordWorkerSuccess();
    }
    const after = state.snapshot();
    if (after.auto_checkpoint !== before.auto_checkpoint) {
      store.db.pragma('wal_autocheckpoint = ' + after.auto_checkpoint);
    }
    if (after.worker_failure !== before.worker_failure || after.backlog !== before.backlog) {
      onEvent?.('transition', after);
    }
  }

  function request() {
    if (closed) return;
    if (inFlight) return inFlight;
    const now = clock();
    inFlight = (async () => {
      if (now >= retryAt) await run();
      if (!closed) await checkDisk(clock());
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  return {
    request,
    start() {
      if (timer || closed) return;
      timer = setInterval(() => {
        if (!inFlight) void request().catch(error => onEvent?.('error', { message: error.message }));
      }, intervalMs);
      timer.unref();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await client.close();
      await inFlight;
    },
    snapshot: () => ({ enabled: true, ...state.snapshot(), last_checkpoint: lastCheckpoint ?? null }),
  };
}
