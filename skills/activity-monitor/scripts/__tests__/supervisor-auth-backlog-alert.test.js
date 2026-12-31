import { credentialDirectory } from '../../../../cli/lib/credentials/store.js';
import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PENDING_MAX_AGE_SECONDS } from '../../../comm-bridge/scripts/c4-config.js';
import { OPS_NOTICE_OFF } from '../../../comm-bridge/scripts/c4-owner-alert.js';
import { startSupervisor } from '../supervisor-main.js';

// Real supervisor entry with injected alert transport. Run for entry alert
// formatting or wiring; skip unrelated lifecycle work. The runner isolates HOME,
// ZYLOS_DIR, PM2_HOME and short TMPDIR/TMUX_TMPDIR. Private am.sock, injected
// scenes/database/sender; no live tmux/PM2/network. Stop before owned-file cleanup.
const oldestAt = 1795226404;
const target = { channel: 'telegram', endpoint: 'owner' };

async function startAlertFixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'origin-alert-entry-'));
  const messages = [];
  const fixture = { messages, now: oldestAt * 1000, usedBytes: 2 * 1024 ** 3, pending: false, opsToTarget: false };
  let service;
  t.after(async()=>{try{await service?.stop();}finally{fs.rmSync(root,{recursive:true,force:true});}});
  const db={getModeTransition:()=>null,listDrainFences:()=>[],getDrainFence:()=>null,
    listPendingSessionGroups:()=>[],listPendingContinuations:()=>[],listRunEndings:()=>[],
    listSessionRuns: () => [], listSlotOccupancy:()=>[],pruneSlots:()=>({deletedHeld:0,deletedOrphans:[]}),
    getLastCompletedModeTransition:()=>null,getControlById:()=>null,
    getOriginNeed:()=>({inbound:{count:0,oldestAt:null},controls:{count:0,oldestAt:null}}),
    listOldPendingInboundGroups:cutoff=>fixture.pending && oldestAt<=cutoff?[{sessionGroup:'telegram:waiting',oldestAt,count:1}]:[],
    resolveSessionLaunchConfig:()=>({runtime:'claude',mode:'default', ...(fixture.credential && { credential: fixture.credential })})};
  const scenes={observe:async()=>[],readIdentity:async()=>({present:false}),
    observeGroup:async()=>({present:false}),listRuns:async()=>[],readRun:async()=>null};
  service=await startSupervisor({env:{...process.env,HOME:root,ZYLOS_DIR:root,PM2_HOME:path.join(root,'.pm2')},
    db,scenes,now:()=>fixture.now,readMode:()=>({mode:'multi',keyPresent:true}),
    readConfig:()=>({session_mode:'multi',runtime:'claude',session_pool_size:2,alert_target:'telegram:owner',ops_alerts:fixture.opsToTarget,statusNotices:{timeZone:'Asia/Singapore'}}),
    readMemoryInputs:async()=>({source:'host',limitBytes:8*1024**3,usedBytes:fixture.usedBytes}),
    legacyStatus:{tick(){},close(){}},machineTasks:{tick(){},stop(){}},
    sendAlert:async(target,message)=>{messages.push({target,message});return true;},
    log:()=>{},loopOptions:{schedule:()=>1,cancel(){}}});
  return Object.assign(fixture, { root, service });
}

test('fresh non-Origin auth backlog alerts immediately, once per outage, and after recovery', {timeout:5000}, async t=>{
  const fixture = await startAlertFixture(t);
  const { service, messages } = fixture;
  const store=service.supervisor.health.store(healthTarget('claude')),health=store.read();
  health.health='auth_failed';health.reason='authentication_failed';store.write(health);
  await service.supervisor.loop.tick();
  assert.equal(messages.length,0);
  fixture.pending = true;
  await service.supervisor.loop.tick();
  assert.equal(messages.length,1);
  assert.deepEqual(messages[0].target, target);
  assert.equal(messages[0].message, [
    '[Zylos] 登录已失效。最早一条待处理消息从 2026-11-21 10:00 Asia/Singapore 起排队。需要重新登录才能恢复。托管的智能体请联系平台。',
    '[Zylos] Sign-in has expired or become invalid. The oldest waiting message has been queued since 2026-11-21 10:00 Asia/Singapore. Sign in again to resume delivery. If your agent is hosted, contact the platform.',
  ].join('\n'));
  await service.supervisor.loop.tick();
  assert.equal(messages.length,1);
  store.write({...store.read(),health:'ok'});
  await service.supervisor.loop.tick();
  assert.equal(messages.length,1);
  store.write({...store.read(),health:'auth_failed'});
  await service.supervisor.loop.tick();
  assert.deepEqual(messages,[messages[0],messages[0]]);

  const credential = 'fixture00001';
  const directory = credentialDirectory(fixture.root, credential);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'meta.json'), JSON.stringify({
    v: 1, id: credential, runtime: 'claude', kind: 'oauth', name: 'Work login',
    rev: '1111111111111111', baseUrl: null,
  }));
  fixture.credential = credential;
  const savedStore = service.supervisor.health.store(healthTarget('claude', credential));
  savedStore.write({ ...savedStore.read(), health: 'auth_failed' });
  await service.supervisor.loop.tick();

  savedStore.write({ ...savedStore.read(), health: 'ok' });
  await service.supervisor.loop.tick();
  savedStore.write({ ...savedStore.read(), health: 'unavailable' });
  fixture.now += Math.max(0, PENDING_MAX_AGE_SECONDS - 300) * 1000;
  await service.supervisor.loop.tick();

  // The overdue queue notice follows the credential-specific alerts.
  assert.deepEqual(messages.slice(2, 4).map(({ message }) => message), [
    'Claude / Work login — ' + messages[0].message,
    [
      'Claude / Work login — [Zylos] 暂时无法处理消息。最早一条待处理消息从 2026-11-21 10:00 Asia/Singapore 起排队。恢复后会自动继续，无需重发。',
      '[Zylos] Messages cannot be processed right now. The oldest waiting message has been queued since 2026-11-21 10:00 Asia/Singapore. Delivery will resume automatically after recovery. There is no need to resend it.',
    ].join('\n'),
  ]);
});

test('supervisor routes alerts by audience and reloads the operational alert switch', { timeout: 5000 }, async t => {
  const fixture = await startAlertFixture(t);
  const { service, messages } = fixture;
  await service.supervisor.loop.tick();
  const { startupAlert } = service.supervisor.loop.deps;
  await startupAlert({ event: 'repeated_unexpected_run_end', sessionGroup: 'telegram:waiting', count: 3 });
  for (const status of ['no_slot', 'retained', 'deleted', 'unexpected']) {
    await startupAlert({ event: 'run_ending_reconciliation_failed', status });
  }
  const beforeUnreadable = messages.length;
  await startupAlert({ event: 'startup_configuration_unreadable' });
  const unreadable = messages[beforeUnreadable]?.message ?? '';
  assert.match(unreadable, /无法读取设置/);
  assert.match(unreadable, /could not read its settings/);
  fixture.usedBytes = 8 * 1024 ** 3;
  for (let round = 0; round < 2; round++) {
    fixture.now += 10000;
    await service.supervisor.loop.tick();
  }
  fixture.opsToTarget = true;
  await service.supervisor.loop.tick();
  await startupAlert({ event: 'restart_requests_unreadable' });
  await service.stop();
  assert.deepEqual(messages.map(({ target: destination }) => destination), [
    target, target, target, target, target,
  ]);
});

test('supervisor skips operational alerts when the configured switch is a string', { timeout: 5000 }, async t => {
  const fixture = await startAlertFixture(t);
  fixture.opsToTarget = 'true';
  const { service, messages } = fixture;
  await service.supervisor.loop.tick();
  const outcome = await service.supervisor.loop.deps.startupAlert({ event: 'restart_requests_unreadable' });
  assert.equal(outcome, OPS_NOTICE_OFF);
  assert.deepEqual(messages, []);
});

test('overdue messages reach the configured owner with operational alerts disabled', async t => {
  const fixture = await startAlertFixture(t);
  fixture.pending = true;
  fixture.now += 60 * 60_000;
  await fixture.service.supervisor.loop.tick();
  await fixture.service.supervisor.loop.tick();
  assert.deepEqual(fixture.messages.map(({ target }) => target), [target]);
  assert.match(fixture.messages[0].message, /1 message has been queued/);
});
