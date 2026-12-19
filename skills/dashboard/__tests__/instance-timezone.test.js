import '../../../cli/lib/__tests__/helpers/pm2-path.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'dotenv';
import { shellTool } from '../../comm-bridge/scripts/tool-paths.js';
import { createInstanceTimezone } from '../src/lib/instance-timezone.js';

const ALL_SERVICES = ['scheduler', 'activity-monitor', 'c4-dispatcher'];

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'instance-timezone-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'));
  const envFile = path.join(root, '.env');
  fs.writeFileSync(envFile, options.text ?? 'TZ=UTC\nOTHER=keep\n');
  const processes = ALL_SERVICES.map((name, index) => {
    const script = ['scheduler/scripts/daemon.js', 'activity-monitor/scripts/activity-monitor.js', 'comm-bridge/scripts/c4-dispatcher.js'][index];
    const file = path.join(root, '.claude/skills', script);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '');
    return { name, pm2_env: { status: 'online', pm_exec_path: file, ZYLOS_DIR: root } };
  });
  const restarted = [], logs = [];
  const timezone = createInstanceTimezone({ zylosDir: root,
    zoneTabPath: path.join(root, 'missing-zone1970.tab'),
    readTimezone: () => parse(fs.readFileSync(envFile)).TZ || 'UTC',
    readPm2: async () => ({ processes }), restartService: async (...args) => { restarted.push(args); },
    log: message => logs.push(message), ...options.dependencies });
  return { root, envFile, processes, restarted, logs, timezone,
 };
}

const zoneTabPath = new URL('./fixtures/zone1970.tab', import.meta.url);
function tableFixture(t) {
  const zoneinfoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instance-zoneinfo-'));
  t.after(() => fs.rmSync(zoneinfoDir, { recursive: true, force: true }));
  for (const tz of ['Europe/Stockholm', 'Europe/Berlin', 'Asia/Shanghai', 'UTC', 'Etc/Future_City']) {
    const file = path.join(zoneinfoDir, tz);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'TZif');
  }
  return fixture(t, { text: 'TZ=Europe/Stockholm\n', dependencies: { zoneTabPath, zoneinfoDir } });
}

test('Dashboard rejects an installed zone outside the host selection table', async t => {
  const f = tableFixture(t);
  await assert.rejects(f.timezone.save({ tz: 'Europe/Stockholm' }), { code: 'invalid_timezone', status: 400 });
  assert.equal(fs.readFileSync(f.envFile, 'utf8'), 'TZ=Europe/Stockholm\n');
});

for (const tz of ['Asia/Shanghai', 'Europe/Berlin', 'UTC']) {
  test(`Dashboard accepts ${tz} from the host selection table`, async t => {
    const f = tableFixture(t);
    const result = await f.timezone.save({ tz });
    assert.equal(result.tz, tz);
    assert.equal(fs.readFileSync(f.envFile, 'utf8'), `TZ=${tz}\n`);
    assert.equal(result.configured_tz_outside_table, false);
  });
}

test('Dashboard reports the host choices and an existing out-of-table setting', async t => {
  const f = tableFixture(t);
  const result = await f.timezone.get();
  assert.equal(result.tz, 'Europe/Stockholm');
  assert.equal(result.configured_tz_outside_table, true);
  assert.deepEqual(result.timezone_options, [
    { tz: 'Asia/Kuching', countries: ['MY', 'BN'], search_terms: ['Kuala Lumpur'] },
    { tz: 'Asia/Shanghai', countries: ['CN'], search_terms: [] },
    { tz: 'Asia/Singapore', countries: ['SG', 'MY'], search_terms: ['Kuala Lumpur'] },
    { tz: 'Europe/Berlin', countries: ['DE', 'DK', 'NL', 'NO', 'SE', 'SJ'], search_terms: ['Amsterdam', 'Copenhagen', 'Oslo', 'Stockholm'] },
    { tz: 'UTC', countries: [], search_terms: [] },
  ]);
});

test('Dashboard refuses an installed table entry the runtime cannot read', async t => {
  const f = tableFixture(t);
  await assert.rejects(f.timezone.save({ tz: 'Etc/Future_City' }), { code: 'invalid_timezone', status: 400 });
  assert.equal(fs.readFileSync(f.envFile, 'utf8'), 'TZ=Europe/Stockholm\n');
});

test('Dashboard falls back to the existing choices without a readable table', async t => {
  const f = fixture(t, { dependencies: { zoneinfoDir: null } });
  const result = await f.timezone.save({ tz: 'Europe/Stockholm' });
  assert.equal(result.tz, 'Europe/Stockholm');
  assert.equal(result.timezone_options, null);
  assert.equal(result.configured_tz_outside_table, false);
});

test('invalid timezone and unknown fields cannot change the environment', async t => {
  const f = fixture(t, { dependencies: { zoneinfoDir: null } }), original = fs.readFileSync(f.envFile, 'utf8');
  for (const body of [{ tz: 'Not/AZone' }, { tz: 'asia/tokyo' }, { tz: '+08:00' }, { tz: '-05:30' }, { tz: 'Japan' }, { tz: 'US/Eastern' }, { tz: 'Asia/Calcutta' }, { tz: 'Europe/Kiev' }, { tz: '' }, { tz: ' UTC' }, { tz: 'UTC', command: 'bad' }, null]) {
    await assert.rejects(f.timezone.save(body), { code: 'invalid_timezone', status: 400 });
  }
  assert.equal(fs.readFileSync(f.envFile, 'utf8'), original); assert.equal(f.restarted.length, 0);
});

test('saving preserves unrelated bytes and private permissions without restarting', async t => {
  const f = fixture(t, { text: '# keep\r\nTZ="UTC" # local\r\nSECRET=do-not-log\r\n' });
  const result = await f.timezone.save({ tz: 'Europe/London' });
  assert.equal(result.changed, true); assert.equal(result.previous, 'UTC'); assert.equal(result.tz, 'Europe/London');
  assert.equal(fs.readFileSync(f.envFile, 'utf8'), '# keep\r\nTZ="Europe/London" # local\r\nSECRET=do-not-log\r\n');
  assert.equal(fs.statSync(f.envFile).mode & 0o777, 0o600); assert.equal(f.restarted.length, 0);
  assert.equal(f.logs.length, 1); assert.equal(f.logs[0].includes('do-not-log'), false);
  const unchanged = await f.timezone.save({ tz: 'Europe/London' });
  assert.equal(unchanged.changed, false); assert.equal(unchanged.restart_services.length, 3);
});

test('confirmed restart uses only current owned candidates and preserves partial failures', async t => {
  const calls = [];
  const f = fixture(t, { dependencies: { restartService: async (name, tz) => { calls.push([name, tz]); if (name === 'activity-monitor') throw Error('private output'); } } });
  const result = await f.timezone.restart({ tz: 'UTC', confirm: true, services: ALL_SERVICES });
  assert.equal(result.ok, false); assert.equal(result.status, 502); assert.equal(result.error, 'restart_failed');
  assert.deepEqual(result.restarted, ['scheduler', 'c4-dispatcher']);
  assert.deepEqual(result.failed, [{ name: 'activity-monitor', error: 'restart_failed' }]);
  assert.deepEqual(result.restart_services, [{ name: 'activity-monitor', status: 'online' }]);
  assert.equal(calls.length, 3); assert.equal(calls.every(item => item[1] === 'UTC'), true);
});

test('concurrent timezone saves preserve the other environment assignments', async t => {
  const other = 'OTHER="keep # literal" # comment';
  const f = fixture(t, { text: `TZ=UTC\n${other}\n` });
  const zones = ['Asia/Tokyo', 'Europe/London'];
  const results = await Promise.allSettled(Array.from({ length: 5 }, (_, index) =>
    f.timezone.save({ tz: zones[index % zones.length] })));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  assert.deepEqual(errors, [], 'all five saves should fulfill');
  const text = fs.readFileSync(f.envFile, 'utf8');
  const tz = parse(text).TZ;
  assert.ok(zones.includes(tz), `unexpected stored timezone: ${tz}`);
  assert.equal(text, `TZ=${tz}\n${other}\n`);
  assert.equal(fs.statSync(f.envFile).mode & 0o777, 0o600);
});

test('concurrent timezone saves with the same expected value allow exactly one write', async t => {
  const f = fixture(t, { dependencies: { zoneinfoDir: null } });
  const zones = ['Asia/Tokyo', 'Europe/London', 'Europe/Berlin', 'Asia/Shanghai', 'Asia/Singapore'];
  const results = await Promise.allSettled(zones.map(tz => f.timezone.save({ tz }, { expected: 'UTC' })));
  const winners = zones.filter((_, index) => results[index].status === 'fulfilled');
  assert.equal(winners.length, 1, `successful saves: ${winners.join(', ') || 'none'}`);
  for (const result of results.filter(result => result.status === 'rejected')) {
    assert.equal(result.reason.code, 'timezone_changed');
    assert.equal(result.reason.status, 409);
  }
  assert.equal(parse(fs.readFileSync(f.envFile, 'utf8')).TZ, winners[0]);
});

test('dispatcher restart uses the delivery drain timeout without injecting caller environment', async t => {
  const calls = [];
  const f = fixture(t, { dependencies: { restartService: undefined, execute: async (command, options) => { calls.push({ command, options }); } } });
  const result = await f.timezone.restart({ tz: 'UTC', confirm: true, services: ['c4-dispatcher'] });
  assert.equal(result.ok, true); assert.deepEqual(result.restarted, ['c4-dispatcher']);
  assert.equal(calls[0].command, `${shellTool('pm2')} restart "c4-dispatcher" --kill-timeout 10000 2>/dev/null`);
  assert.equal(Object.hasOwn(calls[0].options, 'env'), false);
});
