import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import { SUPPORTED_RUNTIMES } from '../../../../cli/lib/runtime/descriptors.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSupervisor, pendingBacklogAge } from '../supervisor.js';
import { PENDING_MAX_AGE_SECONDS } from '../../../comm-bridge/scripts/c4-config.js';
import { RestartRequestStore } from '../restart-request-store.js';
import { fixture as c4Fixture } from '../../../comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
function fixture(t,{batchIdentities,badRequests=false,readMode=()=>({mode:'multi'}),resolveLaunchConfig=()=>({runtime:'claude',mode:'default'}),consumeHealthEvents,notifyPendingBacklog,readConfiguration=async()=>({mode:'multi',runtime:'claude',capacity:2}),checkAuth=async()=>({status:'uncertain'}),alert,now=Date.now,database={},prepareReferenceReorg,prompts,resolveHealthTarget=async()=> healthTarget('claude')}={}) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-assembly-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'requests.json');if(badRequests)fs.writeFileSync(file,'broken');
 const calls=[],db={getOriginNeed:()=>({controls:{count:0},inbound:{oldestAt:null}}),getModeTransition:()=>null,listDrainFences:()=>[],getDrainFence:()=>null,listSessionRuns: () => [], listSlotOccupancy:()=>[],pruneSlots:()=>({deletedHeld:0,deletedOrphans:[]}),listPendingContinuations:()=>[],listRunEndings:()=>[],getLastCompletedModeTransition:()=>null,listPendingSessionGroups:()=>[],getLatestContentCheckpoint:()=>null,getControlById:()=>null,resolveSessionLaunchConfig:resolveLaunchConfig,...database};
 const scenes={observe:async()=>[],readIdentity(group) { return this.observeGroup(group); }, observeGroup:async()=>({present:false}),listRuns:async()=>[],readRun:async()=>null};
 if(batchIdentities)scenes.readIdentities=batchIdentities;
 const supervisor=createSupervisor({listHealthTargets: () => SUPPORTED_RUNTIMES.map(runtime => healthTarget(runtime)),db,scenes,zylosDir:root,env:{ZYLOS_DIR:root},readConfiguration,readMode,resolveHealthTarget,requestStore:new RestartRequestStore({file}),consumeHealthEvents,notifyPendingBacklog,checkAuth,alert,now,prepareReferenceReorg,prompts,log:item=>calls.push(item),loopOptions:{schedule:()=>1,cancel:()=>{}}});
 t.after(()=>supervisor.stop());return {supervisor,calls,file,root,scenes,db};
}

// Exercise the real Supervisor assembly and socket dispatch, with private paths
// and live-run scene data supplied by the existing isolated fixture.

test('runtime backlog alerts once at the threshold and resets after recovery', async t => {
  const { db, store } = c4Fixture(t);
  const oldestAt = 1800000000;
  const threshold = PENDING_MAX_AGE_SECONDS - 300;
  let now = (oldestAt + threshold - 1) * 1000;
  const alerts = [];
  const f = fixture(t, {
    now: () => now,
    alert: event => alerts.push(event),
    database: { listOldPendingInboundGroups: store.listOldPendingInboundGroups },
    resolveHealthTarget: async group => healthTarget(group === 'codex-group' ? 'codex' : 'claude'),
  });
  for (const [group, age, status] of [
    ['origin', 60, 'pending'], ['claude-group', 0, 'pending'],
    ['codex-group', -60, 'pending'], ['claude-group', -120, 'failed'],
  ]) {
    const row = store.insertConversation('in', group, 'endpoint', 'test', { status });
    db.prepare("UPDATE conversations SET session_group = ?, timestamp = datetime(?, 'unixepoch') WHERE id = ?")
      .run(group, oldestAt + age, row.id);
  }
  const setHealth = (runtime, health) => {
    const store = f.supervisor.health.store(healthTarget(runtime));
    store.write({ ...store.read(), health });
  };
  const { loop } = f.supervisor;
  await loop.deps.readConfiguration();
  const tick = () => loop.deps.writeMetricsAndMaintain({ scenes: [], fences: [] });
  setHealth('claude', 'unavailable');
  setHealth('codex', 'ok');
  await tick();
  assert.deepEqual(alerts, []);
  now += 1000;
  await tick();
  const expected = { event: 'runtime_backlog', runtime: 'claude', credential: 'builtin', health: 'unavailable', oldestAt: oldestAt * 1000 };
  assert.deepEqual(alerts, [expected]);
  now += 1000;
  await tick();
  assert.deepEqual(alerts, [expected], 'a continuing outage does not alert again');
  setHealth('claude', 'rate_limited');
  await tick();
  assert.deepEqual(alerts, [expected]);
  setHealth('claude', 'ok');
  await tick();
  assert.deepEqual(alerts, [expected]);
  now += 1000;
  setHealth('claude', 'rate_limited');
  await tick();
  assert.deepEqual(alerts, [expected], 'a rate-limited runtime with an overdue backlog does not alert');
  setHealth('claude', 'unavailable');
  await tick();
  assert.deepEqual(alerts, [expected, expected]);
  setHealth('claude', 'auth_failed');
  await tick();
  assert.deepEqual(alerts, [expected, expected], 'a change in cause within the outage does not alert again');
  setHealth('codex', 'auth_failed');
  await tick();
  assert.deepEqual(alerts, [expected, expected, {
    event: 'runtime_backlog', runtime: 'codex', credential: 'builtin', health: 'auth_failed', oldestAt: (oldestAt - 60) * 1000,
  }]);
});

test('authentication failure does not advance the alert threshold for another unavailable runtime', async t => {
  const oldestAt = 1800000000;
  let now = oldestAt * 1000;
  const alerts = [];
  const groups = ['claude-group', 'codex-group'].map(sessionGroup => ({ sessionGroup, oldestAt }));
  const { supervisor } = fixture(t, {
    now: () => now,
    alert: event => alerts.push(event),
    database: { listOldPendingInboundGroups: cutoff => groups.filter(group => group.oldestAt <= cutoff) },
    resolveHealthTarget: group => healthTarget(group === 'codex-group' ? 'codex' : 'claude'),
  });
  for (const [runtime, health] of [['claude', 'auth_failed'], ['codex', 'unavailable']]) {
    const store = supervisor.health.store(healthTarget(runtime));
    store.write({ ...store.read(), health });
  }
  const tick = () => supervisor.loop.deps.writeMetricsAndMaintain({ scenes: [], fences: [] });
  await supervisor.loop.deps.readConfiguration();
  await tick();
  const authAlert = { event: 'runtime_backlog', runtime: 'claude', credential: 'builtin', health: 'auth_failed', oldestAt: oldestAt * 1000 };
  const unavailableAlert = { ...authAlert, runtime: 'codex', health: 'unavailable' };
  assert.deepEqual(alerts, [authAlert]);
  now += (PENDING_MAX_AGE_SECONDS - 300) * 1000 - 1000;
  await tick();
  assert.deepEqual(alerts, [authAlert]);
  now += 1000;
  await tick();
  assert.deepEqual(alerts, [authAlert, unavailableAlert]);
});

test('a hosted pending group alerts for the host runtime', async t => {
  const oldestAt = 1800000000;
  const alerts = [];
  const { supervisor } = fixture(t, {
    now: () => oldestAt * 1000,
    alert: event => alerts.push(event),
    database: {
      listOldPendingInboundGroups: cutoff => cutoff >= oldestAt ? [{ sessionGroup: 'chat:guest', oldestAt }] : [],
      getSessionHost: group => group === 'chat:guest' ? 'chat:host' : null,
    },
    resolveHealthTarget: group => healthTarget(group === 'chat:host' ? 'codex' : 'claude'),
  });
  const store = supervisor.health.store(healthTarget('codex'));
  store.write({ ...store.read(), health: 'auth_failed' });
  await supervisor.loop.deps.readConfiguration();
  await supervisor.loop.deps.writeMetricsAndMaintain({ scenes: [], fences: [] });
  assert.deepEqual(alerts, [
    { event: 'runtime_backlog', runtime: 'codex', credential: 'builtin', health: 'auth_failed', oldestAt: oldestAt * 1000 },
  ]);
});

test('shutdown: accepted lifecycle mutation finishes before Supervisor stop resolves',async t=>{
 const {supervisor}=fixture(t);supervisor.admission.openEntry();
 let release,entered;const running=new Promise(resolve=>{entered=resolve;});
 const barrier=new Promise(resolve=>{release=resolve;});let written=false;
 const accepted=supervisor.admission.serialize(async()=>{entered();await barrier;written=true;});
 await running;let stopped=false;const stopping=supervisor.stop().then(()=>{stopped=true;});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(supervisor.admission.open,false);assert.equal(stopped,false);assert.equal(written,false);
 release();await accepted;await stopping;assert.equal(written,true);assert.equal(stopped,true);
});

// Boundary: real supervisor admission -> activity facts -> control insertion. Scenes/DB/clock are private injected objects; no native
// process, network or service is started. Run for quiet-turn/admission changes;
// unrelated UI work may skip. The official runner isolates all runtime paths.
for(const runtime of ['claude','codex','agy'])test(`assembled ${runtime} quiet-turn interruption queues one Escape before allowing idle`,async t=>{
 let now=1000;const controls=[];
 const f=fixture(t,{now:()=>now,database:{insertControl:(content,options)=>{controls.push({content,...options});return {id:controls.length};}}});
 const scene={sessionGroup:'a',runDir:f.root,runId:'r',sessionId:'s',runtime,createdAt:0,present:true,ready:true};
 f.scenes.readIdentity=async()=>scene;
 f.scenes.bindTarget=async()=>({expectedRunId:'r',tmuxTarget:{serverGeneration:'1:1',sessionId:'$1',paneId:'%1'}});
 const file=path.join(f.root,'events.jsonl');
 fs.writeFileSync(file,JSON.stringify({run_id:'r',session_id:'s',runtime,ts:1000,event:'prompt'})+'\n');
 if(runtime==='agy')fs.writeFileSync(path.join(f.root,'statusline.json'),JSON.stringify({session_id:'s',agent_state:'working',zylos:{v:1,runId:'r',capturedAt:1000}}));
 now=1000+20*60*1000-1;
 assert.equal(await f.supervisor.interruptQuietTurn(scene),false);assert.equal(controls.length,0);
 assert.equal(f.supervisor.readActivity(scene).state,'busy');
 now++;
 assert.equal(await f.supervisor.interruptQuietTurn(scene),true);
 assert.equal(controls.length,1);assert.equal(controls[0].content,'[KEYSTROKE]Escape');
 assert.equal(controls[0].priority,0);assert.equal(controls[0].bypassState,true);assert.equal(controls[0].appendAckSuffix,false);
 assert.equal(controls[0].targetBinding.expectedSessionId,'s');
 if(runtime==='agy') {assert.equal(f.supervisor.readActivity(scene).state,'busy');now+=500;}
 const idle=f.supervisor.readActivity(scene);
 assert.equal(idle.state,'idle');assert.equal(idle.turnOpen,false);assert.equal(idle.lastResponseAt,runtime==='agy'?1000:null);assert.equal(idle.lastActivityAt,1000);
 for(let tick=0;tick<3;tick++){now+=1200000;assert.equal(await f.supervisor.interruptQuietTurn(scene),false);}
 assert.equal(controls.length,1);
 fs.appendFileSync(file,JSON.stringify({run_id:'r',session_id:'s',runtime,ts:now+1,event:'prompt'})+'\n');
 now+=1200001;
 assert.equal(await f.supervisor.interruptQuietTurn(scene),true);assert.equal(controls.length,2);
});

for(const outcome of ['pending','done','unknown'])test(`quiet-turn ${outcome} admission is one-shot across supervisor restart`,async t=>{
 let now=1201000,attempts=0,fail=outcome==='unknown';const controls=[];
 const f=fixture(t,{now:()=>now,database:{insertControl:(content,options)=>{
  attempts++;
  if(fail)throw new Error('uncertain insertion');
  const row={id:controls.length+1,status:outcome==='done'?'done':'pending',content,...options};controls.push(row);return row;
 },getControlById:id=>controls.find(row=>row.id===id)}});
 const scene={sessionGroup:'a',runDir:f.root,runId:'r',sessionId:'s',runtime:'claude',createdAt:0,present:true,ready:true};
 f.scenes.readIdentity=async()=>scene;
 f.scenes.bindTarget=async()=>({expectedRunId:'r',tmuxTarget:{serverGeneration:'1:1',sessionId:'$1',paneId:'%1'}});
 const file=path.join(f.root,'events.jsonl');
 const prompt=ts=>JSON.stringify({run_id:'r',session_id:'s',runtime:'claude',ts,event:'prompt'})+'\n';
 fs.writeFileSync(file,prompt(1000));
 if(fail)await assert.rejects(f.supervisor.interruptQuietTurn(scene),/uncertain insertion/);
 else assert.equal(await f.supervisor.interruptQuietTurn(scene),true);
 await f.supervisor.stop();
 const restarted=createSupervisor({listHealthTargets: () => SUPPORTED_RUNTIMES.map(runtime => healthTarget(runtime)),db:f.db,scenes:f.scenes,zylosDir:f.root,env:{ZYLOS_DIR:f.root},
  readConfiguration:async()=>({mode:'multi',runtime:'claude',capacity:2}),readMode:()=>({mode:'multi'}),
  resolveHealthTarget:async()=> healthTarget('claude'),requestStore:new RestartRequestStore({file:f.file}),
  now:()=>now,loopOptions:{schedule:()=>1,cancel:()=>{}}});
 t.after(()=>restarted.stop());
 const recovered=restarted.readActivity(scene);
 assert.equal(recovered.state,fail?'busy':'idle');assert.equal(recovered.lastActivityAt,1000);assert.equal(recovered.lastResponseAt,null);
 for(let tick=0;tick<3;tick++){now+=1200000;assert.equal(await restarted.interruptQuietTurn(scene),false);}
 assert.equal(attempts,1);
 const facts=fs.readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line));
 assert.equal(facts.filter(row=>row.event==='quiet_turn_interrupt_attempt').length,1);
 assert.equal(facts.filter(row=>row.event==='quiet_turn_interrupt').length,fail?0:1);
 fail=false;
 fs.appendFileSync(file,JSON.stringify({run_id:'r',session_id:'s',runtime:'claude',ts:now,event:'stop'})+'\n'+prompt(now+1));now+=1200001;
 assert.equal(await restarted.interruptQuietTurn(scene),true);assert.equal(attempts,2);
});


test('supervisor alerts once per group fence when pending inbound work reaches the age threshold', async t => {
  const oldestAt = 1_800_000_000_000;
  const fence = { sessionGroup: 'chat:blocked', runId: 'run-blocked', reason: 'auth', createdAt: oldestAt / 1000 };
  let now = oldestAt + (PENDING_MAX_AGE_SECONDS - 360) * 1000;
  const alerts = [];
  const { supervisor } = fixture(t, {
    now: () => now,
    alert: async event => { alerts.push(event); },
    database: {
      listGroupQueues: () => ({
        groups: [{ sessionGroup: fence.sessionGroup, fence, pending: { oldestAt, count: 2 } }],
      }),
    },
  });
  const context = { scenes: [], fences: [fence] };
  await supervisor.loop.deps.readConfiguration();
  await supervisor.loop.deps.writeMetricsAndMaintain(context);
  assert.equal(alerts.length, 0);

  now += 60_000;
  await supervisor.loop.deps.writeMetricsAndMaintain(context);
  await supervisor.loop.deps.writeMetricsAndMaintain(context);
  assert.deepEqual(alerts, [{
    event: 'group_fence_backlog', sessionGroup: fence.sessionGroup, reason: fence.reason, count: 2, oldestAt,
  }]);
});

test('supervisor maintenance removes expired outbound media copies', async t => {
  const now = 1_800_000_000_000;
  const { supervisor, root } = fixture(t, { now: () => now });
  const expired = path.join(root, 'components', 'demo', '.c4-outbound', 'a'.repeat(32));
  fs.mkdirSync(expired, { recursive: true });
  fs.utimesSync(expired, (now - 3_600_001) / 1000, (now - 3_600_001) / 1000);
  await supervisor.loop.deps.readConfiguration();
  await supervisor.loop.deps.writeMetricsAndMaintain({ scenes: [], fences: [] });
  assert.equal(fs.existsSync(expired), false);
});

test('overdue external messages produce one owner notice per backlog episode', async t => {
  const { db, store } = c4Fixture(t);
  const oldestAt = Date.parse('2026-01-01T10:05:30+08:00') / 1000;
  const age = PENDING_MAX_AGE_SECONDS - 300;
  const attempts = [];
  const { supervisor } = fixture(t, {
    now: () => (oldestAt + age + 50) * 1000,
    readConfiguration: async () => ({ mode: 'multi', runtime: 'claude', capacity: 2,
      statusNotices: { timeZone: 'America/Los_Angeles' } }),
    database: { listOldPendingInboundGroups: store.listOldPendingInboundGroups },
    notifyPendingBacklog: (message, options) => { attempts.push({ message, options }); return true; },
  });
  await supervisor.loop.deps.readConfiguration();
  function enqueue({ group = 'telegram:topic', channel = 'telegram', status = 'pending', endpoint = 'reply', at = oldestAt, content = 'test' } = {}) {
    const row = store.insertConversation('in', 'test-channel', 'endpoint', content);
    db.prepare("UPDATE conversations SET session_group=?, channel=?, endpoint_id=?, status=?, timestamp=datetime(?, 'unixepoch') WHERE id=?")
      .run(group, channel, endpoint, status, at, row.id);
    return row.id;
  }
  const globallyCancelled = enqueue({ group: '' });
  db.prepare('INSERT INTO queue_cancel_cutoffs (session_group,cutoff_id,global_cutoff_id) VALUES (?,0,?)')
    .run('origin', globallyCancelled);
  const round = () => supervisor.loop.deps.afterRound();
  const scheduledAt = oldestAt - 60;
  enqueue({ group: 'openmax:topic', channel: 'openmax', at: scheduledAt,
    content: '[Scheduled Task: reminder]\nReminder body' });
  await round();
  assert.equal(attempts.length, 0);
  assert.equal(store.listOldPendingInboundGroups(oldestAt).find(group => group.sessionGroup === 'openmax:topic')?.oldestAt, scheduledAt);

  const cancelled = enqueue();
  db.prepare('INSERT INTO queue_cancel_cutoffs (session_group,cutoff_id) VALUES (?,?)')
    .run('telegram:topic', cancelled);
  for (const channel of ['internal', 'system', 'control', 'scheduler', 'void']) enqueue({ channel });
  enqueue({ status: 'running' });
  enqueue({ status: 'delivered' });
  enqueue({ endpoint: null });
  enqueue({ at: oldestAt + 51 });
  for (const group of ['*', 'telegram:topic']) {
    db.prepare('INSERT INTO drain_fences (session_group,reason,run_id,created_at) VALUES (?,?,?,?)')
      .run(group, 'test', 'test', oldestAt);
  }
  await round();
  assert.equal(attempts.length, 0);
  const pending = [
    enqueue({ group: 'openmax:topic', channel: 'openmax', content: 'User quoted [Scheduled Task: reminder]' }),
    enqueue({ group: '' }),
    enqueue({ at: oldestAt + 40 }),
    enqueue({ group: 'openmax:topic', channel: 'openmax' }),
  ];
  await round();
  assert.deepEqual(attempts.map(item => item.options), [{ audience: 'user' }]);
  assert.match(attempts[0].message, new RegExp(`4 messages have been queued for more than ${age / 60} minutes.*2025-12-31 18:05 America/Los_Angeles`));
  await round();
  assert.equal(attempts.length, 1);
  for (const id of pending) db.prepare("UPDATE conversations SET status='delivered' WHERE id=?").run(id);
  await round();
  enqueue();
  await round();
  assert.deepEqual(attempts.map(item => item.options), [{ audience: 'user' }, { audience: 'user' }]);
  assert.match(attempts[1].message, /1 message has been queued/);
});

test('short configured queue limits keep a positive threshold at 600 and 60 seconds', () => {
  assert.equal(pendingBacklogAge(1800), 1500);
  assert.equal(pendingBacklogAge(600), 300);
  assert.equal(pendingBacklogAge(60), 30);
});

for (const legacy of [false, true]) {
  test(legacy ? 'legacy rounds still check overdue external messages' :
    'a cold-start observation failure still checks overdue external messages', async t => {
    const sends = [];
    const now = Date.UTC(2026, 0, 1, 3);
    const mode = legacy ? 'single' : 'multi';
    const { supervisor, scenes } = fixture(t, {
      now: () => now,
      readMode: () => ({ mode, legacy }),
      readConfiguration: async () => ({ mode, legacy, runtime: 'claude', capacity: 1 }),
      database: { listOldPendingInboundGroups: () => [{ sessionGroup: '', count: 1, oldestAt: now / 1000 - 10000 }] },
      notifyPendingBacklog: (message, options) => { sends.push(options); return true; },
    });
    const observe = t.mock.method(scenes, 'observe', async () => { throw new Error('cold-start observation error'); });
    await supervisor.loop.start();
    assert.equal(observe.mock.callCount(), legacy ? 0 : 1);
    assert.deepEqual(sends, [{ audience: 'user' }]);
  });
}

test('a query error preserves the existing episode and a failed send does not repeat it', async t => {
  const sends = [];
  const now = Date.UTC(2026, 0, 1, 3);
  const pending = [{ count: 1, oldestAt: now / 1000 - 10000 }];
  let result = pending;
  const { supervisor, calls } = fixture(t, {
    now: () => now,
    database: { listOldPendingInboundGroups: () => {
      if (result === null) throw new Error('read failed');
      return result;
    } },
    notifyPendingBacklog: (message, options) => { sends.push(options); return false; },
  });
  const round = () => supervisor.loop.deps.afterRound();
  await round();
  result = null;
  await round();
  result = pending;
  await round();
  assert.deepEqual(sends, [{ audience: 'user' }]);
  assert.ok(calls.some(item => item.phase === 'pending-backlog-query'));
  assert.ok(calls.some(item => item.phase === 'pending-backlog-notice'));
  result = [];
  await round();
  result = pending;
  await round();
  assert.deepEqual(sends, [{ audience: 'user' }, { audience: 'user' }]);
});
