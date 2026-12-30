import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { loadCoreModule } from './core-modules.js';

const { readConfigStrict } = await loadCoreModule('config-store.js');
const DEFAULT_USAGE_RETENTION_DAYS = 90;
const USAGE_METRICS = ['usage_event', 'ttft', 'turn_duration'];
const FIXED_METRIC_RETENTION_DAYS = [
  ['system_summary', 14],
  ['pm2_summary', 7],
  ['pm2_cpu', 0],
  ['pm2_memory', 0],
  ['pm2_restarts', 0],
  ['pm2_status', 0],
  ['pm2_uptime', 0],
];

function readUsageRetentionDays(configPath) {
  if (!configPath) return DEFAULT_USAGE_RETENTION_DAYS;
  const result = readConfigStrict(configPath);
  const days = result.config?.usageRetentionDays;
  return Number.isInteger(days) && days >= 7 && days <= 365 ? days : DEFAULT_USAGE_RETENTION_DAYS;
}

export async function runMetricMaintenance(store, {
  configPath, requestCheckpoint = () => store.walCheckpoint(),
  now = new Date(), lastConversionDate = null,
  conversionMaxBytes = 2 * 1024 * 1024 * 1024,
  vacuumChunkPages = 50, vacuumMaxPages = 10000, signal,
} = {}) {
  if (!Number.isSafeInteger(vacuumChunkPages) || vacuumChunkPages < 1 ||
      !Number.isSafeInteger(vacuumMaxPages) || vacuumMaxPages < 1) {
    throw new RangeError('Invalid incremental vacuum limits');
  }
  const anchor = now.toISOString();
  const usageDays = readUsageRetentionDays(configPath);
  for (const name of USAGE_METRICS) {
    await store.deleteMetricsByExactName(name, usageDays, anchor, signal);
  }
  for (const [name, days] of FIXED_METRIC_RETENTION_DAYS) {
    await store.deleteMetricsByExactName(name, days, anchor, signal);
  }
  await store.deleteOtherLegacyMetricsOlderThan(usageDays, anchor, signal);
  // Events feed the live timeline (last 30 min), the state engine (events after
  // the last snapshot) and project attribution of unattributed output tokens.
  // Seven days covers those; older events were rarely read.
  await store.deleteEventsOlderThan(7, anchor, signal);
  await store.deleteSnapshotsOlderThan(7, anchor, signal);
  await store.deleteFactsOlderThan(365, anchor, signal);
  if (signal?.aborted) return { conversion: null, lastConversionDate, pagesFreed: 0, chunks: 0 };
  await requestCheckpoint();

  const dateKey = anchor.slice(0, 10);
  let conversion = null;
  if (store.autoVacuumMode() !== 2 && now.getUTCDay() === 0 && lastConversionDate !== dateKey && !signal?.aborted) {
    lastConversionDate = dateKey;
    try {
      conversion = store.enableIncrementalVacuum(conversionMaxBytes);
    } catch (error) {
      // Return the attempt date even on failure so the hourly caller does not
      // repeat a costly conversion throughout the same Sunday.
      conversion = { converted: false, failed: true, reason: 'conversion_failed' };
      process.stderr.write(`[retention] auto_vacuum conversion failed: ${error.message}; retry on a later Sunday\n`);
    }
    if (conversion.skipped) {
      process.stderr.write(`[retention] Skipped auto_vacuum conversion: ${conversion.reason}; effectiveBytes=${conversion.effectiveBytes}, freeBytes=${conversion.freeBytes ?? 'unknown'}; see docs/modules/db-maintenance.md\n`);
    }
  }

  let pagesFreed = 0;
  let chunks = 0;
  if (store.autoVacuumMode() === 2) {
    for (let budget = vacuumMaxPages; budget > 0 && !signal?.aborted;) {
      if (store.spaceUsage().freePages === 0) break;
      const pages = Math.min(vacuumChunkPages, budget);
      const freed = store.incrementalVacuum(pages);
      pagesFreed += freed;
      chunks += 1;
      budget -= pages;
      if (freed === 0) break;
      // Let HTTP, Observer heartbeats and shutdown run between bounded chunks.
      await yieldToEventLoop();
    }
    if (pagesFreed > 0 && !signal?.aborted) await requestCheckpoint();
  }
  return { conversion, lastConversionDate, pagesFreed, chunks };
}

export function createMetricMaintenance({ store, readers, eventLoopMonitor, configPath, requestCheckpoint }) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  let running;
  let lastConversionDate = null;

  async function refresh(converted = false) {
    let changed = false;
    try {
      if (!signal.aborted) {
        ({ changed } = await store.refreshPlannerStats({ signal }));
      }
    } catch (error) {
      process.stderr.write(`[db.stats] Refresh failed: ${error.message}\n`);
    } finally {
      if (changed || converted) readers.recycle();
    }
  }

  function run(name, logPrefix, task) {
    if (running || signal.aborted) return;
    running = Promise.resolve().then(() => {
      if (!signal.aborted) return eventLoopMonitor.runTask(name, task);
    }).catch(error => {
      process.stderr.write(`[${logPrefix}] Error: ${error.message}\n`);
    }).finally(() => { running = undefined; });
  }

  return {
    start() {
      if (timer || signal.aborted) return;
      run('db.stats', 'db.stats', () => refresh());
      timer = setInterval(() => {
        run('metrics.retention', 'retention', async () => {
          const result = await runMetricMaintenance(store, { configPath, requestCheckpoint, lastConversionDate, signal });
          lastConversionDate = result.lastConversionDate;
          await refresh(result.conversion?.converted);
        });
      }, 60 * 60 * 1000);
      timer.unref();
    },
    async stop() {
      controller.abort();
      clearInterval(timer);
      await running;
    },
  };
}
