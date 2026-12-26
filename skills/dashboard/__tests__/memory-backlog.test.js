import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryBacklog } from '../src/lib/workbench/memory-backlog.js';

// Dream reads up to local midnight, so a message waits for the next local day's Dream: the first time that day's local
// hour reaches the configured Dream hour in the workspace time zone. A group is late an hour after that Dream.
test('a backlog is late an hour after the Dream scheduled to read it', async () => {
  const backlog = async ({ timeZone, hour, firstAt, enabled = true }, at) => (await createMemoryBacklog({
    getSnapshot: async () => ({ view: 'multi', rows: [{ sessionGroup: 'origin' }] }),
    groupBacklog: { many: async () => [{ count: 1, firstAt }] },
    dreamSchedule: () => ({ timeZone, hour }), dreamEnabled: () => enabled,
    loadBudgets: async () => { throw new Error('not read'); },
  })(Date.parse(at))).groups[0];
  const aged = async (...args) => (await backlog(...args)).aged;
  // 01:00 on 2026-11-21 in Singapore: the default 08:00 Dream on 2026-11-22 makes it late after 09:00 (01:00Z).
  const singapore = { timeZone: 'Asia/Singapore', hour: 8, firstAt: '2026-11-20 17:00:00' };
  assert.equal(await aged(singapore, '2026-11-22T00:59:00Z'), false);
  assert.equal(await aged(singapore, '2026-11-22T01:01:00Z'), true);
  // With daily dreaming turned off no Dream is scheduled: the same group is listed with its count but is never late.
  assert.deepEqual(await backlog({ ...singapore, enabled: false }, '2026-11-25T01:01:00Z'),
    { sessionGroup: 'origin', displayName: null, c4: { componentName: null }, count: 1, firstAt: singapore.firstAt, aged: false });
  // A configured 02:00 on a day the clock is set back: Antarctica/Troll goes from local 02:59 back to 01:00 at 01:00Z
  // on 2026-10-25, so the first local 02:00 is 00:00Z and the backlog is late after 01:00Z, not after the second 02:00.
  const troll = { timeZone: 'Antarctica/Troll', hour: 2, firstAt: '2026-10-24 12:00:00' };
  assert.equal(await aged(troll, '2026-10-25T00:59:00Z'), false);
  assert.equal(await aged(troll, '2026-10-25T01:01:00Z'), true);
});
