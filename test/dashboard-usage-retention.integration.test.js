import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runMetricMaintenance } from '../skills/dashboard/src/lib/metric-maintenance.js';
import { Store } from '../skills/dashboard/src/lib/store.js';

// Covers the configured cutoff and the independent retention rules on real
// SQLite rows. Run for Dashboard retention, config wiring, or Store changes.
// Skip for UI-only edits. The fixture uses only a private temporary DB and config.
test('configured usage retention changes only the usage and legacy metric cutoffs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-retention-'));
  const configPath = path.join(dir, 'config.json');
  const store = new Store(path.join(dir, 'dashboard.db'));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(configPath, JSON.stringify({ usageRetentionDays: 30 }));
  const now = new Date('2026-06-10T14:40:03.250Z');
  const timestamp = (days) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const metricCutoffs = [
    ['usage_event', 30], ['ttft', 30], ['turn_duration', 30], ['statusline_summary', 30],
    ['system_summary', 14], ['pm2_summary', 7],
  ];
  for (const [name, cutoff] of metricCutoffs) {
    for (const age of [cutoff + 1, cutoff, cutoff - 1]) {
      store.insertMetric({ metric_name: name, timestamp: timestamp(age), metric_value: age, source: 'collector' });
    }
  }
  store.insertMetric({ metric_name: 'pm2_cpu', timestamp: timestamp(1), metric_value: 1, source: 'collector' });
  store.insertMetric({ metric_name: 'external', timestamp: timestamp(366), metric_value: 1, source: 'otel_sample' });
  for (const age of [8, 6]) {
    store.insertEvent({
      id: `event-${age}`, ingest_id: `event-${age}`, timestamp: timestamp(age),
      session_id: `session-${age}`, event_type: 'post_tool_use', category: 'tool',
    });
    store.db.prepare('INSERT INTO state_snapshots (runtime, last_progress_cursor, snapshot_at) VALUES (?, 0, ?)')
      .run('fixture', timestamp(age));
  }
  for (const age of [366, 364]) {
    store.insertFact({ timestamp: timestamp(age), fact_type: 'retention_fixture' });
  }

  await runMetricMaintenance(store, { now, configPath });

  for (const [name, cutoff] of metricCutoffs) {
    assert.deepEqual(store.queryMetrics({ name }).map(row => row.metric_value), [cutoff, cutoff - 1], name);
  }
  assert.equal(store.queryMetrics({ name: 'pm2_cpu' }).length, 0);
  assert.equal(store.queryMetrics({ name: 'external' }).length, 1);
  assert.deepEqual(store.eventsSince(0).map(row => row.id), ['event-6']);
  assert.deepEqual(store.db.prepare('SELECT snapshot_at FROM state_snapshots').pluck().all(), [timestamp(6)]);
  assert.deepEqual(store.queryFacts({}).map(row => row.timestamp), [timestamp(364)]);
});
