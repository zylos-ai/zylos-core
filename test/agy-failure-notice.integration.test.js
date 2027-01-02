import { healthTarget } from '../cli/lib/runtime-credential.js';
import { getRuntime } from '../cli/lib/runtime/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardDatabase } from '../skills/comm-bridge/scripts/sqlite-schema.js';
import * as schema from '../skills/comm-bridge/scripts/c4-schema.js';
import { freezeFirstFailureNotice, processFirstFailureNotices } from '../skills/comm-bridge/scripts/first-failure-notice.js';
import { reserveStatusNoticeCooldown } from '../skills/comm-bridge/scripts/c4-db.js';
import { reserveStatusNotice } from '../skills/comm-bridge/scripts/status-notice.js';
import { HealthStore } from '../skills/activity-monitor/scripts/health-store.js';
import { handleAgyHook } from '../skills/activity-monitor/scripts/agy-hooks.js';
import { collectHealthHook } from '../skills/activity-monitor/scripts/hook-health.js';
import { readScopedHealthQuota } from '../skills/activity-monitor/scripts/health-quota.js';
import { publishContextSample } from '../skills/activity-monitor/scripts/context-monitor.js';
import { groupRunDir } from '../cli/lib/session-group-paths.js';
import { currentOutageNotice } from '../skills/activity-monitor/scripts/outage-notice.js';
import { messageForStatus } from '../skills/comm-bridge/scripts/status-notice-templates.js';

const identity = { session_id: 'session', claude_pid: 123 };

function fixture(t, sessionGroup, now, runtime) {
  fs.mkdirSync(path.join(process.env.ZYLOS_DIR,'.claude','skills','fake'),{recursive:true});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-notice-file-'));
  const db = new Database(':memory:'); guardDatabase(db,schema);
  t.after(() => { db.close(); fs.rmSync(root,{recursive:true,force:true}); });
  const store = new HealthStore({target: healthTarget(runtime),zylosDir:root,now:()=>now,
    freezeNotice: options => freezeFirstFailureNotice(db,{...options,sessionGroup})});
  return {root,db,store};
}
function inbound(db,id,{status='delivered',channel='fake',endpoint='group|thread:t|msg:'+id,sessionGroup='fake'}={}) {
  db.prepare("INSERT INTO conversations(id,direction,channel,endpoint_id,content,status,session_group) VALUES (?,'in',?,?,'private request',?,?)")
    .run(id,channel,endpoint,status,sessionGroup);
}
function options(f,{now=100100,scope,sent=[],outcome='sent',quota=()=>null,...extra}={}) {
  return {store:f.store,database:f.db,identity:()=>scope,now:()=>now,quota,
    reserve(channel,endpoint,route) {
      return reserveStatusNotice(channel,endpoint,route,{reserve:input=>reserveStatusNoticeCooldown({...input,now:Math.floor(now/1000)},f.db)});
    },
    async send(claim,message,route) {sent.push({claim,message,route});return {outcome};}, ...extra};
}
// Boundary: native Stop, persisted health event, failure state and user notice. Run for hook, pool or notice changes.
// Skip for Dashboard-only rendering or version checks.
test('native terminal failures name only the exhausted pool for the failing model', async t => {
  const runtime = await getRuntime('agy');
  const scope = { ...identity, runtime: runtime.id };
  const group = 'fake';
  const sampledAt = 1_800_000_000_000;
  const resetAt = sampledAt + 3_600_000;
  const reset = new Date(resetAt).toISOString();
  t.mock.timers.enable({ apis: ['Date'], now: sampledAt });
  t.after(() => t.mock.timers.reset());
  const rateLimit = 'generating and executing: Error 429, Message: fixture@example.test, Status: RESOURCE_EXHAUSTED, Details: []';
  for (const { error, modelName, code, pool, delayed = true, deliveryAt = sampledAt, recovered = false } of [
    { error: rateLimit, modelName: 'gemini-3.1-pro-low', code: 'quota_exhausted_reset', pool: 'Gemini', delayed: false },
    { error: rateLimit, modelName: 'gemini-3.1-pro-low', code: 'rate_limited', delayed: false, deliveryAt: resetAt },
    { error: rateLimit, modelName: 'gemini-3.1-pro-low', code: 'rate_limited', delayed: false,
      deliveryAt: sampledAt + 30_000, recovered: true },
    { error: rateLimit, modelName: 'claude-opus-5-5-high', code: 'quota_exhausted_reset', pool: 'Claude/GPT' },
    { error: rateLimit, modelName: 'claude-opus-5-5-high', code: 'rate_limited' },
    { error: rateLimit, modelName: 'gemini-pro-orchestrator', code: 'rate_limited' },
    { error: 'generating and executing: Error 503, Message: busy, Status: UNAVAILABLE, Details: []',
      modelName: 'gemini-3.1-pro-low', code: 'service_error' },
  ]) {
    t.mock.timers.setTime(sampledAt);
    const f = fixture(t, group, sampledAt, runtime.id);
    inbound(f.db, 1, { sessionGroup: group });
    const runId = 'fixture-run';
    const env = { ZYLOS_DIR: f.root, ZYLOS_RUN_ID: runId, ZYLOS_SESSION_GROUP: group,
      ZYLOS_MODEL_CONFIG: JSON.stringify({ runtime: runtime.id }) };
    const runDir = groupRunDir(group, env);
    await publishContextSample({ conversation_id: scope.session_id, quota: {
      'gemini-5h': { remaining_fraction: 0, reset_time: reset },
      '3p-5h': { remaining_fraction: pool === 'Claude/GPT' ? 0 : 0.5, reset_time: reset },
    } }, { env, now: sampledAt });
    let event;
    await handleAgyHook({ conversationId: scope.session_id, hookEventName: 'Stop', modelName, error,
      terminationReason: 'ERROR', fullyIdle: true }, {
      env, activity: () => {}, wake: () => {},
      health: async normalized => {
        event = await collectHealthHook(normalized, { env, zylosDir: f.root,
          nowMs: delayed ? sampledAt - 1 : sampledAt, pid: scope.claude_pid });
        return event;
      },
    });
    const quota = () => readScopedHealthQuota({ runDir, runId, identity: scope, nowMs: Date.now(), read: runtime.usage.healthQuota });
    const result = f.store.consume(event, { identity: scope, hookHealth: runtime.health.hookHealth,
      quota: quota(), runId, sessionGroup: group });
    assert.equal(result.status, 'processed');
    assert.equal(f.store.read(group).health, code === 'service_error' ? 'ok' : 'rate_limited');
    if (code === 'service_error') {
      assert.equal(result.notice.noticeCode, code);
      assert.equal(f.store.read(group).pending_notice, undefined);
      assert.ok(f.store.read(group).failure_retry);
      continue;
    }
    const frozen = f.store.read(group).pending_notice.notice;
    t.mock.timers.setTime(deliveryAt);
    if (recovered) {
      await publishContextSample({ conversation_id: scope.session_id, quota: {
        'gemini-5h': { remaining_fraction: 0.9, reset_time: reset },
      } }, { env, now: deliveryAt });
    }
    if (deliveryAt !== sampledAt) {
      assert.equal(frozen.noticeCode, 'quota_exhausted_reset');
      assert.deepEqual(frozen.quotaPools, ['Gemini']);
      assert.equal(currentOutageNotice(f.store.read(group), scope, quota(), deliveryAt).notice.noticeCode, code);
    }
    if (deliveryAt === resetAt) {
      const route = { ...frozen, health: 'rate_limited' };
      assert.match(messageForStatus(route, {}, 'en'), /rate-limited/);
      assert.match(messageForStatus({ ...route, quotaPools: undefined }, {}, 'en'), /exhausted/);
    }
    const sent = [];
    await processFirstFailureNotices(options(f, { now: deliveryAt, scope, sent, quota, sessionGroup: group }));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].route.noticeCode, code);
    assert.deepEqual(sent[0].route.quotaPools, pool ? [pool] : undefined);
    assert.equal(sent[0].route.resetAt, pool ? resetAt : null);
    assert.equal(sent[0].message.includes('Gemini'), pool === 'Gemini');
    assert.equal(sent[0].message.includes('Claude/GPT'), pool === 'Claude/GPT');
    assert.doesNotMatch(JSON.stringify({ event, sent }), /fixture@example\.test/);
  }
});
