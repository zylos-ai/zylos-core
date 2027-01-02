import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RuntimeHealthCoordinator } from '../runtime-health.js';
import { SupervisorHealthObserver } from '../supervisor-health-observer.js';
import { SessionActivity } from '../session-activity.js';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'supervisor-health-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let clock=1792000000000,transition=null,manual=false,matches={},state={state:'idle',tools:[],sessionId:'session-a'},auth={status:'failure'};
  let scenes=[{sessionGroup:'telegram:a',runtime:'claude',runId:randomUUID(),ready:true,present:true,sessionId:'session-a'}];
  const controls=[],stops=[],events=[],interrupts=[],fences=new Map(),errors=[];
  const coordinator=new RuntimeHealthCoordinator({zylosDir:root,now:()=>clock,resolveHealthTarget:()=> healthTarget('claude'),listScenes:()=>scenes});
  const observer=new SupervisorHealthObserver({coordinator,now:()=>clock,listScenes:()=>scenes,
    readIdentity:g=>scenes.find(s=>s.sessionGroup===g),readState:()=>state,readScreen:()=>'',matchScreen:()=>matches,
    insertControl:(content,opts)=>{controls.push({id:controls.length+1,content,...opts,status:'pending'});return controls.at(-1);},
    getControlById:id=>controls[id-1],buildTargetBinding:s=>({runId:s.runId}),stop:async(s,validate)=>{if(!validate || await validate(s))stops.push(s);else return false;},
    getModeTransition:()=>transition,getDrainFence:g=>fences.get(g),manualPending:()=>manual,
    resolveToolRule:()=>({watchdog:{enabled:true,maxRuntimeSec:10,interruptKey:'Escape',interruptGraceSec:5,cooldownSec:2}}),
    nudge:async(s,validate)=>{if(!await validate(s))return {ok:false};interrupts.push({s});return {ok:true};},checkAuth:()=>auth,diagnostic:e=>events.push(e),log:e=>errors.push(e)});
  coordinator.probeInFlight=r=>observer.probeInFlight(r);
  return {coordinator,observer,controls,stops,events,interrupts,fences,errors,now:()=>clock,advance:ms=>clock+=ms,
    scene:()=>scenes[0],scenes:()=>scenes,setScenes:v=>scenes=v,setTransition:v=>transition=v,setManual:v=>manual=v,
    setState:v=>state={tools:[],sessionId:scenes[0]?.sessionId,state:v.tools?.length?'busy':'idle',...v},setMatches:v=>matches=v,setAuth:v=>auth=v,
    health:()=>coordinator.store(healthTarget('claude')).read(),setHealth:health=>{const s=coordinator.store(healthTarget('claude')).read();s.health=health;s.reason='';coordinator.store(healthTarget('claude')).write(s);},
    delivered:(extra={})=>observer.notifyDelivered({...scenes[0],pastedAt:clock,...extra}),
    prepared:async()=>{for(let i=0;i<30 && [...observer.probes.values()].some(p=>p.preparing);i++)await new Promise(resolve=>setImmediate(resolve));}};
}

test('AI work permanently disarms a paste and only a later paste arms another observation',async t=>{
  const f=fixture(t);f.delivered();f.advance(1);f.setState({lastResponseAt:f.now()});await f.observer.tick();
  assert.equal(f.observer.sceneState(f.scene()).delivery.noResponseEligible,false);
  f.advance(1800000);await f.observer.tick();assert.equal(f.interrupts.length,0);
  f.delivered();f.advance(900000);await f.observer.tick();assert.equal(f.interrupts.length,1);
  f.advance(1);f.setState({lastResponseAt:f.now()});await f.observer.tick();
  f.advance(1800000);await f.observer.tick();assert.equal(f.interrupts.length,1);assert.equal(f.stops.length,0);
});
test('pane rate needs two delivered hits and auth requires failed checkAuth',async t=>{
  const f=fixture(t);f.delivered();f.setMatches({rateLimit:{detected:true}});f.advance(5000);await f.observer.tick();assert.equal(f.health().health,'ok');
  f.advance(1);f.delivered();f.advance(5000);await f.observer.tick();assert.equal(f.health().health,'rate_limited');
  f.setHealth('ok');f.setMatches({authFailure:{detected:true}});f.setAuth({status:'uncertain'});f.advance(1);f.delivered();f.advance(5000);await f.observer.tick();assert.equal(f.health().health,'ok');
  f.setAuth({status:'failure'});f.advance(1);f.delivered();f.advance(5000);await f.observer.tick();assert.equal(f.health().health,'auth_failed');
});

test('screen evidence notifies only the delivery that moves health into rate limit', async t => {
  const f = fixture(t);
  const notices = [];
  f.observer.notifyRateLimited = (scene, id, change) => notices.push([scene.sessionGroup, id, change.health]);
  f.setMatches({rateLimit:{detected:true}});
  f.delivered({conversationId:41});
  f.advance(5000); await f.observer.tick();
  assert.equal(f.health().health, 'ok');
  assert.deepEqual(notices, []);

  f.delivered({conversationId:42});
  f.advance(5000); await f.observer.tick();
  assert.equal(f.health().health, 'rate_limited');
  assert.deepEqual(notices, [[f.scene().sessionGroup, 42, 'rate_limited']]);

  f.delivered({conversationId:43});
  for (let i = 0; i < 240; i++) {
    f.advance(30000);
    await f.observer.tick();
  }
  assert.equal(f.health().health, 'rate_limited');
  assert.deepEqual(notices, [[f.scene().sessionGroup, 42, 'rate_limited']]);
  assert.deepEqual(f.errors, []);
});

test('committed control remains single-flight when subsequent health budget write fails',async t=>{
  const f=fixture(t);f.setHealth('unavailable');f.coordinator.markProbeQueued=()=>{throw new Error('disk failure');};
  const p=f.observer.requestProbe(healthTarget('claude'));await f.prepared();assert.equal(f.observer.requestProbe(healthTarget('claude')),p);assert.equal(f.controls.length,1);
  f.controls[0].status='done';await f.observer.tick();assert.equal((await p).recovered,true);assert.equal(f.errors.length,1);
});

test('fresh activity at stop admission cancels restart',async t=>{
  const f=fixture(t);f.delivered();f.advance(900000);await f.observer.tick();
  f.observer.stop=async(scene,validate)=>{
    f.setState({lastSubagentActivityAt:f.now(),lastResponseAt:f.now()});
    if(await validate(scene))f.stops.push(scene);else return false;
  };
  f.advance(180000);await f.observer.tick();assert.equal(f.stops.length,0);
});

test('unrelated activity does not exempt a web tool that remains past its fallback deadline',async t=>{
  const f=fixture(t);const tools=[{id:'web',name:'WebFetch',startedAt:f.now()-11000}];
  f.setState({tools});await f.observer.tick();f.advance(5001);
  f.setState({tools,lastSubagentActivityAt:f.now()});await f.observer.tick();
  assert.equal(f.stops.length,1);assert.equal(f.interrupts.length,1);
});

test('a replacement run is not owned by the previous run\'s episode',{ timeout: 5000 },async t=>{
  const f=fixture(t);f.delivered();f.advance(900000);await f.observer.tick();assert.equal(f.interrupts.length,1);
  const replacement={...f.scene(),runId:randomUUID()};f.setScenes([replacement]);
  assert.equal(f.observer.noResponseActive(replacement),false);
  f.setHealth('unavailable');const probe=f.observer.requestProbe(healthTarget('claude'));await f.prepared();
  assert.equal(f.controls.length,1);assert.equal(f.controls[0].targetBinding.runId,replacement.runId);
  f.controls[0].status='done';await f.observer.tick();assert.equal((await probe).recovered,true);
});

const failedDelivery = f => ({ ...f.scene(), conversationId: 42, pastedAt: f.now() - 1 });

for (const mode of ['nudge', 'delivery failure']) {
  test(`AGY in-turn text suppresses ${mode} through the real transcript reader`, async t => {
    const f = fixture(t);
    f.scene().runtime = 'agy';
    const { runId, sessionId } = f.scene();
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-response-'));
    const paste = Date.parse('2026-12-12T14:37:39.474Z');
    f.advance(paste - f.now());
    const activity = new SessionActivity({ runDir, runId, sessionId, runtime: 'agy', startedAt: paste - 2000 });
    t.after(() => { activity.close(); fs.rmSync(runDir, { recursive: true, force: true }); });
    const file = path.join(runDir, 'transcript_full.jsonl');
    const hook = { v: 1, run_id: runId, session_id: sessionId, runtime: 'agy', ts: paste - 1500 };
    fs.writeFileSync(path.join(runDir, 'events.jsonl'), [
      { ...hook, event: 'session_start', transcript_path: file },
      { ...hook, event: 'prompt', ts: paste - 800 },
    ].map(JSON.stringify).join('\n') + '\n');
    const step = (step_index, second, content) => ({
      step_index, created_at: `2026-12-12T14:37:${second}Z`,
      ...(content ? { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content } : { type: 'USER_INPUT' }),
    });
    const records = [step(10, 38), step(11, 38, 'Previous reply'), step(12, 39), step(13, 54, 'In-turn reply')];
    const append = rows => fs.appendFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
    append(records.slice(0, 3));
    f.observer.readState = () => activity.read(f.now());
    f.delivered({ conversationId: 42 });
    assert.ok(activity.read(f.now()).lastResponseAt < paste);
    append(records.slice(3));
    f.advance(900_000);
    const expected = Date.parse('2026-12-12T14:37:54.000Z');
    assert.equal(activity.read(f.now()).lastResponseAt, expected);
    // Reopen from the hook log and the transcript, with no parser state carried over.
    const reopened = new SessionActivity({ runDir, runId, sessionId, runtime: 'agy', startedAt: paste - 2000 });
    t.after(() => reopened.close());
    assert.equal(reopened.read(f.now()).lastResponseAt, expected);
    if (mode === 'nudge') {
      await f.observer.tick();
      assert.equal(f.observer.sceneState(f.scene()).delivery.noResponseEligible, false);
      assert.equal(f.interrupts.length, 0);
      assert.equal(f.events.some(event => event.event === 'no_response_nudge'), false);
    } else {
      assert.equal(await f.observer.notifyDeliveryFailed({ ...f.scene(), conversationId: 42, pastedAt: paste }), false);
      assert.equal(f.stops.length, 0);
    }
  });
}


test('terminal unverified delivery stops its silent run once, including concurrent duplicate facts', async t => {
  const f = fixture(t), fact = failedDelivery(f);
  const results = await Promise.all([f.observer.notifyDeliveryFailed(fact), f.observer.notifyDeliveryFailed(fact)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(f.stops.length, 1);
  assert.equal(await f.observer.notifyDeliveryFailed(fact), false);
  assert.equal(f.stops.length, 1);
  assert.equal(f.events.at(-1).event, 'delivery_failure_restart');
  assert.equal(f.events.at(-1).conversation_id, 42);
});


test('recovery demand probes only scenes using the affected credential', async t => {
  const f = fixture(t);
  const affected = f.scene();
  // Origin sorts first among idle scenes. It would take the probe if only the engine matched.
  const unaffected = { ...affected, sessionGroup: 'origin', runId: randomUUID(), credential: 'x' };
  f.setScenes([affected, unaffected]);
  f.setHealth('unavailable');
  f.observer.driveDemand(healthTarget('claude'));
  await f.prepared();
  assert.deepEqual(f.controls.map(control => control.sessionGroup), [affected.sessionGroup]);
  assert.equal(f.coordinator.store(healthTarget('claude', 'x')).read().health, 'ok');
  await f.observer.shutdown();
});

test('Claude reasoning_extraction refusal in transcript triggers immediate sticky_context_restart unless superseded by a normal response', async t => {
  const f = fixture(t);
  const { runId, sessionId } = f.scene();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-refusal-'));
  const startMs = Date.parse('2027-01-02T05:00:00.000Z');
  f.advance(startMs - f.now());
  const activity = new SessionActivity({ runDir, runId, sessionId, runtime: 'claude', startedAt: startMs });
  t.after(() => { activity.close(); fs.rmSync(runDir, { recursive: true, force: true }); });
  const file = path.join(runDir, 'transcript.jsonl');
  const eventsFile = path.join(runDir, 'events.jsonl');
  fs.writeFileSync(eventsFile, JSON.stringify({
    v: 1, run_id: runId, session_id: sessionId, runtime: 'claude', ts: startMs,
    event: 'session_start', transcript_path: file,
  }) + '\n');
  const append = row => fs.appendFileSync(file, JSON.stringify(row) + '\n');
  f.observer.readState = () => activity.read(f.now());

  // Non-reasoning_extraction refusal must not set stickyContextError or trigger restart.
  append({
    type: 'assistant', sessionId, timestamp: '2027-01-02T05:00:05.000Z',
    isApiErrorMessage: true, error: 'invalid_request',
    message: { role: 'assistant', model: '<synthetic>', stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' }, content: [{ type: 'text', text: 'API Error' }] },
  });
  f.advance(5000);
  await f.observer.tick();
  assert.equal(f.stops.length, 0);
  assert.equal(activity.read(f.now()).stickyContextError, null);

  // Non-synthetic assistant entry with reasoning_extraction must not set stickyContextError.
  append({
    type: 'assistant', sessionId, timestamp: '2027-01-02T05:00:06.000Z',
    message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'reasoning_extraction' }, content: [{ type: 'text', text: 'Not synthetic' }] },
  });
  f.advance(1000);
  await f.observer.tick();
  assert.equal(f.stops.length, 0);
  assert.equal(activity.read(f.now()).stickyContextError, null);

  // A refusal superseded during stop revalidation by a main-agent reply cancels restart.
  append({
    type: 'assistant', sessionId, timestamp: '2027-01-02T05:00:10.000Z',
    isApiErrorMessage: true, error: 'invalid_request',
    message: { role: 'assistant', model: '<synthetic>', stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'reasoning_extraction' }, content: [{ type: 'text', text: 'API Error' }] },
  });
  const origStop = f.observer.stop;
  f.observer.stop = async (scene, validate) => {
    append({
      type: 'assistant', sessionId, timestamp: '2027-01-02T05:00:11.000Z',
      message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Recovered reply' }] },
    });
    return origStop(scene, validate);
  };
  f.advance(6000);
  await f.observer.tick();
  assert.equal(f.stops.length, 0);
  f.observer.stop = origStop;

  // An unsuperseded reasoning_extraction refusal triggers sticky_context_restart immediately, even if a background subagent runs a tool.
  append({
    type: 'assistant', sessionId, timestamp: '2027-01-02T05:00:15.000Z',
    isApiErrorMessage: true, error: 'invalid_request',
    message: { role: 'assistant', model: '<synthetic>', stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'reasoning_extraction' }, content: [{ type: 'text', text: 'API Error' }] },
  });
  fs.appendFileSync(eventsFile, JSON.stringify({
    v: 1, run_id: runId, session_id: sessionId, runtime: 'claude', agent_id: 'sub-1',
    ts: Date.parse('2027-01-02T05:00:16.000Z'), event: 'pre_tool', tool: 'Bash',
  }) + '\n');
  f.advance(5000);
  await f.observer.tick();
  assert.equal(f.stops.length, 1);
  assert.equal(f.events.at(-1).event, 'sticky_context_restart');
  assert.equal(f.events.at(-1).reason, 'refusal_reasoning_extraction');
});
