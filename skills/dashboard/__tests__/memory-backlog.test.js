import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryBacklog } from '../src/lib/workbench/memory-backlog.js';

// Dream reads up to local midnight, so a message waits for the next local day's Dream. A group is late only an hour
// after that Dream should have started, at the configured hour in the workspace time zone.
test('a backlog is late an hour after the Dream scheduled to read it', async () => {
  const backlog = hour => createMemoryBacklog({
    getSnapshot: async () => ({ view: 'multi', rows: [{ sessionGroup: 'origin' }] }),
    // 01:00 on 2026-11-21 in Singapore.
    groupBacklog: { many: async () => [{ count: 1, firstAt: '2026-11-20 17:00:00' }] },
    dreamSchedule: () => ({ timeZone: 'Asia/Singapore', hour }),
    loadBudgets: async () => { throw new Error('not read'); },
  });
  const aged = async (hour, at) => (await backlog(hour)(Date.parse(at))).groups[0].aged;
  // Default 08:00 on 2026-11-22, late after 09:00 (01:00Z).
  assert.equal(await aged(8, '2026-11-22T00:59:00Z'), false);
  assert.equal(await aged(8, '2026-11-22T01:01:00Z'), true);
  // A configured 03:00 is late after 04:00 (20:00Z the day before).
  assert.equal(await aged(3, '2026-11-21T19:59:00Z'), false);
  assert.equal(await aged(3, '2026-11-21T20:01:00Z'), true);
});
