import { parentPort, workerData } from 'node:worker_threads';
import { Store } from '../store.js';

const { dbPath, lane, zylosDir } = workerData;
const store = new Store(dbPath, { readonly: true });
let operations;
if (lane === 'realtime') {
  const { readSnapshotEvents } = await import('./snapshot-events.js');
  operations = { snapshot: store.db.transaction(options => readSnapshotEvents(store, options)) };
} else {
  const { C4Reader } = await import('../c4-reader.js');
  const { usageSummary, usageCostSummary, usagePricing } = await import('./usage-api.js');
  const { readUsageSeries } = await import('./usage-series.js');
  const { readSchedulePreviews } = await import('./schedule-preview.js');
  const c4Reader = new C4Reader(zylosDir);
  const readSeries = store.db.transaction(options => readUsageSeries(store, options));
  // Each report sees a single WAL snapshot while the main thread can still write.
  operations = {
    usageSummary: store.db.transaction(options => usageSummary(store, options)),
    usageCost: store.db.transaction(options => usageCostSummary(store, options)),
    usagePricing: store.db.transaction(options => usagePricing(store, options)),
    usageSeries: options => {
      const { series, intervals } = readSeries(options);
      const messages = c4Reader.getMessageSeries({ since: series.since, until: series.until, intervals });
      return { ...series, messages: messages.points, messagesReason: messages.reason ?? null,
        messagesSampledAt: messages.sampledAt ?? null, totals: { ...series.totals, messages: messages.total } };
    },
    schedulePreviews: options => readSchedulePreviews(options),
  };
}

parentPort.on('message', async ({ id, operation, options }) => {
  let result;
  try {
    const value = await operations[operation](options);
    if (operation === 'snapshot') {
      const { counts, ...snapshot } = value;
      result = { value: snapshot, counts };
    } else {
      result = { value };
    }
  } catch (error) {
    result = error?.code === 'invalid_range' ? { invalidRange: true } : { unavailable: true };
  }
  parentPort.postMessage({ id, result });
});
