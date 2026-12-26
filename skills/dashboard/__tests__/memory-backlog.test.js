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

const lateAt = async ({ firstAt, timeZone, hour, loadTime }, at) => (await createMemoryBacklog({
  getSnapshot: async () => ({ view: 'multi', rows: [{ sessionGroup: 'origin' }] }),
  groupBacklog: { many: async () => [{ count: 1, firstAt }] },
  dreamSchedule: () => ({ timeZone, hour }),
  loadBudgets: async () => { throw new Error('not read'); },
  ...(loadTime ? { loadTime } : {}),
})(Date.parse(at))).groups[0].aged;

// The supervisor runs Dream at its first check on a later local date whose hour reaches the Dream hour.
test('a clock change moves the scheduled Dream to the first time the local hour reaches it', async () => {
  // Antarctica/Troll sets its clock back two hours on 2026-10-25 (local 02:59 -> 01:00 at 01:00Z): the first local
  // 02:00 is 00:00Z, so the backlog is late after 01:00Z, not after the second 02:00 (02:00Z).
  const troll = { firstAt: '2026-10-24 12:00:00', timeZone: 'Antarctica/Troll', hour: 2 };
  assert.equal(await lateAt(troll, '2026-10-25T00:59:00Z'), false);
  assert.equal(await lateAt(troll, '2026-10-25T01:01:00Z'), true);
  // New York skips 02:00 on 2026-03-08: Dream runs at 03:00 EDT (07:00Z), late after 08:00Z.
  const spring = { firstAt: '2026-03-07 17:00:00', timeZone: 'America/New_York', hour: 2 };
  assert.equal(await lateAt(spring, '2026-03-08T07:59:00Z'), false);
  assert.equal(await lateAt(spring, '2026-03-08T08:01:00Z'), true);
  // Goose Bay set its clock back at local 00:01 on 2009-11-01, into 23:01 on the day before. That hour is past 05:00
  // but on the earlier date, so Dream still runs at 05:00 AST on 2009-11-01 (09:00Z), late after 10:00Z.
  const back = { firstAt: '2009-10-31 15:00:00', timeZone: 'America/Goose_Bay', hour: 5 };
  assert.equal(await lateAt(back, '2009-11-01T09:59:00Z'), false);
  assert.equal(await lateAt(back, '2009-11-01T10:01:00Z'), true);
  // Goose Bay jumped from 00:00:59 to 01:01 at 04:01Z on 2009-03-08: a 01:00 Dream runs at 04:01Z, between two
  // quarter hours, so it is late after 05:01Z.
  const skip = { firstAt: '2009-03-07 15:00:00', timeZone: 'America/Goose_Bay', hour: 1 };
  assert.equal(await lateAt(skip, '2009-03-08T05:00:00Z'), false);
  assert.equal(await lateAt(skip, '2009-03-08T05:02:00Z'), true);
});

test('a backlog is late after a day when the Dream time cannot be worked out', async () => {
  // 01:00 on 2026-11-21 in Singapore; the 24-hour rule makes it late after 2026-11-21T17:00Z.
  const day = { firstAt: '2026-11-20 17:00:00', timeZone: 'Asia/Singapore' };
  for (const [name, input] of [
    ['unreadable hour', { ...day, hour: Number('x') }],
    ['hour out of range', { ...day, hour: 24 }],
    ['no time zone', { ...day, timeZone: null, hour: 8 }],
    ['time helpers missing', { ...day, hour: 8, loadTime: async () => ({}) }],
    ['time helpers unreadable', { ...day, hour: 8, loadTime: async () => { throw new Error('no module'); } }],
  ]) {
    assert.equal(await lateAt(input, '2026-11-21T16:59:00Z'), false, name);
    assert.equal(await lateAt(input, '2026-11-21T17:01:00Z'), true, name);
  }
});

test('groups whose oldest messages fall on different local dates wait for different Dreams', async () => {
  const firsts = { origin: '2026-11-20 17:00:00', 'chat:later': '2026-11-21 17:00:00' }; // 01:00 on 11-21 and 11-22
  const { groups } = await createMemoryBacklog({
    getSnapshot: async () => ({ view: 'multi', rows: Object.keys(firsts).map(sessionGroup => ({ sessionGroup })) }),
    groupBacklog: { many: async keys => keys.map(key => ({ count: 1, firstAt: firsts[key] })) },
    dreamSchedule: () => ({ timeZone: 'Asia/Singapore', hour: 8 }),
    loadBudgets: async () => { throw new Error('not read'); },
  })(Date.parse('2026-11-22T01:01:00Z'));
  assert.deepEqual(Object.fromEntries(groups.map(row => [row.sessionGroup, row.aged])), { origin: true, 'chat:later': false });
});
