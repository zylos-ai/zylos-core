import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from '../../../../../comm-bridge/scripts/sqlite-driver.js';
import { createGroupsApi, groupChannel, groupCounts } from '../groups-api.js';
import { createScheduleRead, scheduleListQuery, taskInChannel } from '../schedule-read.js';

const NOW = 1_800_000_000;

// Catalog rows: telegram owns a, b and c; slack owns s; a running group the catalog does not list has no c4 record.
const ROWS = [
  { sessionGroup: null, presence: 'running', c4: null },
  ...['a', 'b', 'c'].map((name, index) => ({ sessionGroup: `telegram:${name}`, presence: 'not_running',
    c4: { componentName: 'telegram', sessionGroupName: name, lastActivityAt: (NOW - index) * 1000 } })),
  { sessionGroup: 'slack:s', presence: 'not_running', c4: { componentName: 'slack', sessionGroupName: 's', lastActivityAt: NOW * 1000 } },
  { sessionGroup: 'telegram:unlisted', presence: 'not_running', c4: null },
];

function workbench() {
  const snapshot = { readAt: NOW * 1000, listKnown: true, sources: { c4: { ok: true } }, rows: ROWS,
    instance: { pool: { used: 3, capacity: 4 } } };
  const seen = [];
  return {
    seen,
    getSnapshot: async () => snapshot,
    activity: async (range, ids) => { seen.push(ids); return { range, groups: Object.fromEntries(ids.map(id => [id, {}])) }; },
    snapshot,
  };
}

test('group channel attribution comes only from the C4 catalog', () => {
  const { snapshot } = workbench();
  assert.equal(groupChannel(snapshot, 'telegram:a'), 'telegram');
  assert.equal(groupChannel(snapshot, 'slack:s'), 'slack');
  assert.equal(groupChannel(snapshot, 'origin'), null);
  assert.equal(groupChannel(snapshot, 'telegram:unlisted'), null);
  assert.equal(groupChannel(snapshot, 'telegram:missing'), null);
});

test('a channel-scoped list pages and totals only that channel\'s groups', async () => {
  const wb = workbench();
  const api = createGroupsApi({ workbench: wb });
  const first = await api.list(new URLSearchParams('limit=2&include=total'), { channel: 'telegram' });
  assert.deepEqual(first.items.map(item => item.id), ['telegram:a', 'telegram:b']);
  assert.equal(first.total, 3);
  assert.ok(first.nextCursor);
  const second = await api.list(new URLSearchParams(`limit=2&include=total&cursor=${first.nextCursor}`), { channel: 'telegram' });
  assert.deepEqual(second.items.map(item => item.id), ['telegram:c']);
  assert.equal(second.nextCursor, null);
  assert.equal(second.total, 3);
  const slack = await api.list(new URLSearchParams('include=total'), { channel: 'slack' });
  assert.deepEqual(slack.items.map(item => item.id), ['slack:s']);
  assert.equal((await api.list(new URLSearchParams('include=total'))).total, ROWS.length);
});

test('channel-scoped counts cover only that channel and withhold the instance slot pool', async () => {
  const wb = workbench();
  const api = createGroupsApi({ workbench: wb });
  const scoped = await api.counts({ channel: 'telegram' });
  assert.equal(scoped.offline.total, 3);
  assert.equal(scoped.running.total, 0);
  assert.equal(scoped.pool, null);
  assert.deepEqual(groupCounts(wb.snapshot, { channel: 'telegram' }), scoped);
  const all = await api.counts();
  assert.equal(all.offline.total + all.running.total, ROWS.length);
  assert.deepEqual(all.pool, { used: 3, capacity: 4 });
});

test('channel-scoped activity reads the channel\'s groups and refuses a batch naming any other group', async () => {
  const wb = workbench();
  const api = createGroupsApi({ workbench: wb });
  await api.activity(new URLSearchParams('range=6h'), { channel: 'telegram' });
  assert.deepEqual(wb.seen.at(-1), ['telegram:a', 'telegram:b', 'telegram:c']);
  await api.activity(new URLSearchParams('ids=telegram:b'), { channel: 'telegram' });
  assert.deepEqual(wb.seen.at(-1), ['telegram:b']);
  const calls = wb.seen.length;
  for (const query of ['ids=telegram:a,slack:s', 'ids=telegram:a,origin', 'ids=telegram:unlisted', 'ids=telegram:missing',
    'ids=telegram:a&groups=slack:s', 'groups=slack:s']) {
    await assert.rejects(api.activity(new URLSearchParams(query), { channel: 'telegram' }),
      { code: 'CROSS_CHANNEL_FORBIDDEN', statusCode: 403 }, query);
  }
  await assert.rejects(api.activity(new URLSearchParams('ids=telegram:a,'), { channel: 'telegram' }), { code: 'INVALID_IDS' });
  assert.equal(wb.seen.length, calls);
  await assert.rejects(api.activity(new URLSearchParams('range=6h')), { code: 'INVALID_IDS' });
});

function schedulerDb(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scheduler'));
  const db = new Database(path.join(root, 'scheduler', 'scheduler.db'));
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, name TEXT, prompt TEXT, command TEXT, type TEXT, status TEXT,
      cron_expression TEXT, interval_seconds INTEGER, next_run_at INTEGER, last_run_at INTEGER, updated_at INTEGER,
      priority INTEGER DEFAULT 3, require_idle INTEGER DEFAULT 0, miss_threshold INTEGER, last_error TEXT,
      timeout_seconds INTEGER, reply_channel TEXT, reply_endpoint TEXT, session_component TEXT, session_group_name TEXT);
    CREATE TABLE task_history (id INTEGER PRIMARY KEY, task_id TEXT, status TEXT, executed_at INTEGER,
      completed_at INTEGER, duration_ms INTEGER, error TEXT);`);
  const insert = db.prepare(`INSERT INTO tasks (id, name, prompt, type, status, next_run_at, updated_at, session_component,
    session_group_name, reply_channel, reply_endpoint) VALUES (?, ?, 'p', 'one-time', ?, ?, ?, ?, ?, ?, ?)`);
  // [id, status, session_component, session_group_name, reply_channel, reply_endpoint]
  const tasks = [
    ['own', 'pending', 'telegram', 'a', 'telegram', 'chat-a'],
    ['own-paused', 'paused', 'telegram', 'b', null, null],
    ['cross-reply', 'failed', 'telegram', 'c', 'slack', 'C-secret'],
    ['origin', 'pending', null, null, null, null],
    ['other', 'pending', 'slack', 's', 'slack', 'C1'],
    ['stale-group', 'pending', 'telegram', 'gone', 'telegram', 'chat-gone'],
    ['unresolved', 'pending', 'unknown', 'a', null, null],
    ['bare-name', 'pending', 'telegram', null, null, null],
    ['reply-only', 'pending', null, null, 'telegram', 'chat-x'],
  ];
  for (const [id, status, component, name, reply, endpoint] of tasks) {
    insert.run(id, id, status, NOW + 60, NOW, component, name, reply, endpoint);
  }
  const history = db.prepare('INSERT INTO task_history (task_id, status, executed_at, completed_at) VALUES (?, ?, ?, ?)');
  for (const [id, status] of [['own', 'success'], ['cross-reply', 'failed'], ['other', 'failed'], ['origin', 'success'], ['gone-task', 'failed']]) {
    history.run(id, status, NOW - 3600, NOW - 3500);
  }
  db.close();
  return root;
}

test('task channel ownership needs the complete resolved group in the catalog under that channel', () => {
  const task = (component, name, reply = null) => ({ session_component: component, session_group_name: name, reply_channel: reply });
  assert.equal(taskInChannel(task('telegram', 'a'), ROWS, 'telegram'), true);
  assert.equal(taskInChannel(task('telegram', 'a', 'slack'), ROWS, 'telegram'), true);
  assert.equal(taskInChannel(task('telegram', 'gone'), ROWS, 'telegram'), false);
  assert.equal(taskInChannel(task('telegram', 'unlisted'), ROWS, 'telegram'), false);
  assert.equal(taskInChannel(task('telegram', null), ROWS, 'telegram'), false);
  assert.equal(taskInChannel(task(null, null, 'telegram'), ROWS, 'telegram'), false);
  assert.equal(taskInChannel(task('unknown', 'a'), ROWS, 'telegram'), false);
  assert.equal(taskInChannel(task(null, null), ROWS, 'telegram'), false);
  assert.equal(taskInChannel(task('slack', 's'), ROWS, 'telegram'), false);
});

test('a channel-scoped schedule read filters the list, counts, timeline and history and withholds foreign replies', async t => {
  const root = schedulerDb(t);
  const reader = createScheduleRead({ zylosDir: root, now: () => NOW * 1000, scheduleTz: async () => ({ tz: 'UTC' }),
    getSnapshot: async () => ({ rows: ROWS }) });
  const scoped = await reader.read(undefined, scheduleListQuery(new URLSearchParams('include=total')), { channel: 'telegram' });
  assert.deepEqual(scoped.items.map(item => item.id).sort(), ['cross-reply', 'own', 'own-paused']);
  assert.equal(scoped.total, 3);
  assert.deepEqual(scoped.counts, { all: 3, enabled: 1, paused: 1, failed: 1, completed: 0 });
  assert.equal(scoped.kpi.enabled, 1);
  assert.equal(scoped.kpi.runs7d, 2);
  assert.equal(scoped.kpi.bad7d, 1);
  assert.deepEqual(scoped.timelineTasks.map(task => task.id), ['own']);
  const byId = Object.fromEntries(scoped.items.map(item => [item.id, item]));
  assert.deepEqual(byId.own.reply, { channel: 'telegram', endpoint: 'chat-a' });
  assert.equal(byId['cross-reply'].reply, null);
  assert.equal(byId['cross-reply'].target.sessionGroup, 'telegram:c');
  assert.equal(JSON.stringify(scoped).includes('C-secret'), false);

  const paged = await reader.read(undefined, scheduleListQuery(new URLSearchParams('limit=1&include=total')), { channel: 'telegram' });
  assert.equal(paged.items.length, 1);
  assert.equal(paged.total, 3);
  assert.ok(paged.nextCursor);

  const all = await reader.read(undefined, scheduleListQuery(new URLSearchParams('include=total')));
  assert.equal(all.total, 9);
  assert.equal(all.items.find(item => item.id === 'cross-reply').reply.endpoint, 'C-secret');
});

test('a channel-scoped task detail refuses other, unresolved and missing tasks and withholds a foreign reply', async t => {
  const root = schedulerDb(t);
  const reader = createScheduleRead({ zylosDir: root, now: () => NOW * 1000, scheduleTz: async () => ({ tz: 'UTC' }),
    getSnapshot: async () => ({ rows: ROWS }) });
  const own = await reader.detail('own', undefined, { channel: 'telegram' });
  assert.equal(own.task.reply.endpoint, 'chat-a');
  const cross = await reader.detail('cross-reply', undefined, { channel: 'telegram' });
  assert.equal(cross.task.reply, null);
  for (const id of ['origin', 'other', 'stale-group', 'unresolved', 'bare-name', 'reply-only', 'missing']) {
    await assert.rejects(reader.detail(id, undefined, { channel: 'telegram' }), { statusCode: 403, code: 'CROSS_CHANNEL_FORBIDDEN' }, id);
  }
  await assert.rejects(reader.detail('missing'), { statusCode: 404 });
  assert.equal((await reader.detail('cross-reply')).task.reply.endpoint, 'C-secret');

  const unreadable = createScheduleRead({ zylosDir: root, now: () => NOW * 1000, scheduleTz: async () => ({ tz: 'UTC' }),
    getSnapshot: async () => { throw new Error('down'); } });
  await assert.rejects(unreadable.read(undefined, scheduleListQuery(new URLSearchParams()), { channel: 'telegram' }), { statusCode: 503 });
  await assert.rejects(unreadable.detail('own', undefined, { channel: 'telegram' }), { statusCode: 503 });
});
