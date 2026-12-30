import { createWorkerClient } from '../worker-client.js';
import { listFailure } from '../list-query.js';

const workerURL = new URL('./read-worker.js', import.meta.url);

export function createWorkbenchReadWorkers(dbPath, zylosDir) {
  const openLane = (lane, timeoutMs) => createWorkerClient({
    workerURL, timeoutMs, workerData: { dbPath, lane, zylosDir }, failure: () => ({ unavailable: true }),
  });
  const realtime = openLane('realtime', 10_000);
  const reports = openLane('reports', 30_000);
  let snapshotCounts = null;

  async function request(client, operation, options) {
    const result = await client.run({ operation, options });
    if (result.invalidRange) throw listFailure(400, 'invalid_range', 'invalid_range');
    if (result.unavailable) throw listFailure(503, 'unavailable', 'Dashboard data is temporarily unavailable');
    if (operation === 'snapshot') snapshotCounts = result.counts;
    return result.value;
  }

  return {
    readEvents: options => request(realtime, 'snapshot', options),
    getSnapshotCounts: () => snapshotCounts,
    report: (operation, options) => request(reports, operation, options),
    recycle() {
      realtime.recycle();
      reports.recycle();
    },
    close() {
      realtime.close();
      reports.close();
    },
  };
}
