import { parentPort, workerData } from 'node:worker_threads';
import { Store } from '../store.js';

const { dbPath, lane } = workerData;
const store = new Store(dbPath, { readonly: true });
let operations;
if (lane === 'realtime') {
  const { readSnapshotEvents } = await import('./snapshot-events.js');
  operations = { snapshot: store.db.transaction(options => readSnapshotEvents(store, options)) };
} else {
  const { usageSummary, usageCostSummary, usagePricing } = await import('./usage-api.js');
  const { readUsageSeries } = await import('./usage-series.js');
  const { readSchedulePreviews } = await import('./schedule-preview.js');
  // Each report sees a single WAL snapshot while the main thread can still write.
  operations = {
    usageSummary: store.db.transaction(options => usageSummary(store, options)),
    usageCost: store.db.transaction(options => usageCostSummary(store, options)),
    usagePricing: store.db.transaction(options => usagePricing(store, options)),
    usageSeries: store.db.transaction(options => readUsageSeries(store, options)),
    schedulePreviews: options => readSchedulePreviews(options),
  };
}

parentPort.on('message', async ({ id, operation, options }) => {
  let result;
  try {
    result = { value: await operations[operation](options) };
  } catch (error) {
    result = error?.code === 'invalid_range' ? { invalidRange: true } : { unavailable: true };
  }
  parentPort.postMessage({ id, result });
});
