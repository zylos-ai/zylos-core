import { loadCoreModule } from './core-modules.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { SupervisorLoop } from './supervisor-loop.js';
import { SupervisorAdmission } from './supervisor-admission.js';
import { GlobalMemoryHandoverCoordinator } from './global-memory-handover.js';
import { ModeSwitchCoordinator } from './mode-switch.js';
import { SupervisorLifecycle } from './supervisor-lifecycle.js';
import { RuntimeHealthCoordinator, aggregateRuntimeDemand, normalizeHealth } from './runtime-health.js';
import { SupervisorHealthObserver } from './supervisor-health-observer.js';
import { MessageRouter } from './message-router.js';
import { SupervisorExits } from './supervisor-exits.js';
import { SupervisorRunEndings } from './supervisor-run-endings.js';
import { SessionActivity } from './session-activity.js';
import { publishSessionStatus } from './status-writer.js';
import { createSupervisorConnectionHandler } from './router-socket.js';
import { renderProgramNotice } from '../../comm-bridge/scripts/notice-language.js';
import { PENDING_MAX_AGE_SECONDS } from '../../comm-bridge/scripts/c4-config.js';
import { isTmuxDirectoryError } from '../../comm-bridge/scripts/tmux-client-args.js';
import { cleanupOutboundMedia } from '../../comm-bridge/scripts/c4-outbound-media.js';

const { SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/descriptors.js');
const { nudgeSession } = await loadCoreModule('session-nudge.js');
const { appendEvent, rotateEventLog } = await loadCoreModule('event-log.js');
const { writeSessionModeAtCutover } = await loadCoreModule('config.js');
const { RUN_FILES, assertSessionGroup, groupRunDir, sessionGroupRunRoot, supervisorDiagnosticPath, poolMetricsPath, hookErrorLogPath } = await loadCoreModule('session-group-paths.js');

export const AUTH_DEMAND_RETRY_MS = 60000;

export function pendingBacklogAge(maxAge) {
  return maxAge > 600 ? maxAge - 300 : Math.floor(maxAge / 2);
}

/** Compose observation, runtime health and the single lifecycle queue. */
export function createSupervisor(deps) {
  const { db, scenes, readConfiguration, readMode, prepareReferenceReorg, prompts, now=Date.now, log=()=>{} }=deps;
  const activities=new Map();let configuration;let lastMetrics=null;let lastMaintenance=0;
  let observer,router,admission,lifecycle,modeSwitch,globalMemoryHandover,loop,stopping=false,stopPromise,roundContext;
  const authChecks=new Set(),authFlights=new Map(),authRetryAt=new Map();
  const startupAuthChecks=new Set();
  let pendingBacklogNotified = false;
  async function alertOnPendingBacklog() {
    if (!deps.notifyPendingBacklog) return;
    const age = pendingBacklogAge(PENDING_MAX_AGE_SECONDS);
    let groups;
    try {
      groups = await db.listOldPendingInboundGroups(Math.floor(now() / 1000) - age, { externalOnly: true });
    } catch (error) {
      log({ phase: 'pending-backlog-query', error: error.code ?? error.message });
      return;
    }
    if (groups.length === 0) {
      pendingBacklogNotified = false;
      return;
    }
    if (pendingBacklogNotified) return;
    pendingBacklogNotified = true;
    const count = groups.reduce((total, group) => total + group.count, 0);
    const earliest = groups.reduce((oldest, group) => Math.min(oldest, group.oldestAt), Infinity);
    const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .format(earliest * 1000);
    const minutes = Number((age / 60).toFixed(2));
    const message = renderProgramNotice({
      zh: `目前有 ${count} 条消息已排队超过 ${minutes} 分钟，最早于 ${time} 收到。请勿重复发送。`,
      en: `${count} ${count === 1 ? 'message has' : 'messages have'} been queued for more than ${minutes} minutes. The oldest arrived at ${time}. Please do not resend.`,
    });
    try {
      if (await deps.notifyPendingBacklog(message, { audience: 'user' })) return;
    } catch (error) {
      log({ phase: 'pending-backlog-notice', error: error.code ?? error.message });
      return;
    }
    log({ phase: 'pending-backlog-notice', error: 'NOTICE_DELIVERY_UNCONFIRMED' });
  }

  const runtimeBacklogAlerted = new Set();
  async function alertOnRuntimeBacklog() {
    const blocked = new Map();
    for (const runtime of SUPPORTED_RUNTIMES) {
      const status = normalizeHealth(health.store(runtime).read().health);
      if (status === 'ok') runtimeBacklogAlerted.delete(runtime);
      if (['auth_failed', 'unavailable'].includes(status) && !runtimeBacklogAlerted.has(runtime)) {
        blocked.set(runtime, { status, oldestAt: Infinity });
      }
    }
    if (blocked.size === 0) return;

    const seconds = Math.floor(now() / 1000);
    const unavailableCutoff = seconds - (PENDING_MAX_AGE_SECONDS - 300);
    const cutoff = [...blocked.values()].some(entry => entry.status === 'auth_failed') ? seconds : unavailableCutoff;
    const groups = await db.listOldPendingInboundGroups(cutoff);
    if (groups.length === 0) return;
    const originRuntime = configuration.mode === 'single' ? await deps.resolveTargetRuntime('origin') : null;
    for (const { sessionGroup, oldestAt } of groups) {
      const group = sessionGroup || 'origin';
      const runtime = originRuntime ?? await deps.resolveTargetRuntime(await db.getSessionHost?.(group) ?? group);
      const entry = blocked.get(runtime);
      if (entry && (entry.status === 'auth_failed' || oldestAt <= unavailableCutoff)) {
        entry.oldestAt = Math.min(entry.oldestAt, oldestAt);
      }
    }
    for (const [runtime, { status, oldestAt }] of blocked) {
      if (!Number.isFinite(oldestAt)) continue;
      if (normalizeHealth(health.store(runtime).read().health) !== status) continue;
      await deps.alert({ event: 'runtime_backlog', runtime, health: status, oldestAt: oldestAt * 1000 });
      runtimeBacklogAlerted.add(runtime);
    }
  }
  const alertedGroupFences = new Map();
  async function alertOnFencedBacklog(fences) {
    const sessionGroups = fences.map(fence => fence.sessionGroup).filter(group => group !== 'origin' && group !== '*');
    if (sessionGroups.length === 0) {
      alertedGroupFences.clear();
      return;
    }

    const { groups } = await db.listGroupQueues({ sessionGroups });
    const activeGroups = new Set();
    const threshold = now() - (PENDING_MAX_AGE_SECONDS - 300) * 1000;
    for (const { sessionGroup, pending, fence } of groups) {
      if (!fence) continue;
      activeGroups.add(sessionGroup);
      const key = JSON.stringify([fence.runId, fence.reason, fence.createdAt]);
      if (alertedGroupFences.get(sessionGroup) === key) continue;
      alertedGroupFences.delete(sessionGroup);
      if (!Number.isFinite(pending.oldestAt) || pending.oldestAt > threshold) continue;
      await deps.alert({
        event: 'group_fence_backlog', sessionGroup, reason: fence.reason,
        count: pending.count, oldestAt: pending.oldestAt,
      });
      alertedGroupFences.set(sessionGroup, key);
    }
    for (const group of alertedGroupFences.keys()) {
      if (!activeGroups.has(group)) alertedGroupFences.delete(group);
    }
  }
  const missingDependencies=deps.missingDependencies ?? new Set();
  let restartRequestsUnreadable=false;
  const restartRequestsPath=()=>admission?.store.file ?? path.join(deps.zylosDir,'activity-monitor','restart-requests.json');
  const reportError=(error,context={})=>{
    if(isTmuxDirectoryError(error)) {
      if(loop.directoryError)return;
      loop.directoryError=error;
      diagnostic({event:'tmux_directory_unavailable',reason:error.code});
      log({error:error.code,phase:'tmux-directory'});
      return;
    }
    if(error.code==='requests_unreadable') {
      if(restartRequestsUnreadable)return;
      // Restore and round reads belong to one episode until a read succeeds.
      restartRequestsUnreadable=true;
      const file=restartRequestsPath(),cause=error.cause instanceof SyntaxError ? 'Invalid JSON' : error.cause?.code ?? error.message;
      log({error:error.code,...context,path:file,cause});
      void Promise.resolve().then(()=>deps.alert?.({event:'restart_requests_unreadable',session_group:'*',reason:error.code,
        message:`Supervisor has paused new actions because the restart request file is unreadable: ${file}. Cause: ${cause}`,
        path:file,cause})).catch(alertError=>log({error:alertError.code ?? alertError.message,phase:'restart-requests-alert'}));
      return;
    }
    if(['ERR_MODULE_NOT_FOUND','DEPENDENCY_UNAVAILABLE'].includes(error.code)) {
      const dependency=error.dependency ?? error.message;
      if(missingDependencies.has(dependency))return;
      missingDependencies.add(dependency);
      log({error:error.code,dependency,...context});return;
    }
    log({error:error.code || error.message,...context});
  };
  const restartRequestsReadable=()=>{
    if(!restartRequestsUnreadable)return;
    restartRequestsUnreadable=false;
    log({event:'restart_requests_recovered',phase:'restart-requests',path:restartRequestsPath()});
  };
  const diagnostic=event=>{try{appendEvent(supervisorDiagnosticPath(deps.env),{v:1,ts:now(),session_group:event.sessionGroup ?? null,conversation_id:null,decision:event.decision ?? event.event,reason:event.reason ?? '',...event});}catch(error){reportError(error,{phase:'diagnostic'});}};
  const readActivity=scene=>{
    let activity=activities.get(scene.sessionGroup);
    if(!activity || activity.runId!==scene.runId || activity.sessionId!==scene.sessionId) {
      activity?.close();activity=new SessionActivity({runDir:scene.runDir,runId:scene.runId,sessionId:scene.sessionId,runtime:scene.runtime,startedAt:scene.currentSessionTs ?? scene.createdAt,warn:log});activities.set(scene.sessionGroup,activity);
    }
    return activity.read(now(), {subagentTtlMs:(configuration?.hotTtlSeconds ?? 3300)*1000});
  };
  const listScenes=async()=>legacyMode(await readMode()) ? [] : scenes.observe({configuration});
  const legacyMode=value=>value.legacy===true;
  const oldUnique=(scene,value=configuration)=>!legacyMode(value) && scene.sessionGroup==='origin' && scene.sourceScope===null;
  const stopScene=async scene=>{
    await scenes.stop(scene);
    const sampled=roundContext?.scenes?.find(current=>current.sessionGroup===scene.sessionGroup && current.runId===scene.runId);
    if(sampled)Object.assign(sampled,{present:false,ready:false,processRunning:false});
  };
  const health=new RuntimeHealthCoordinator({zylosDir:deps.zylosDir,now,
    resolveTargetRuntime:deps.resolveTargetRuntime,listScenes,probeInFlight:runtime=>observer.probeInFlight(runtime),
    readNegativeCache:(runtime,state)=>router.readNegativeCache(runtime,state.health,state.reason),clearNegativeCache:runtime=>router.clearCache(runtime),freezeNotice:deps.freezeNotice,checkAuth:runtime=>probeAuth(runtime),log});
  const manualPending=(group='origin')=>admission.readRequests().some(row=>row.reason==='manual_restart' &&
    (row.mode==='single' ? group===null || group==='origin' : (row.sessionGroup ?? 'origin')===group));
  const manualAllows=group=>{
    try {return !manualPending(group);}
    catch(error) {
      if(error.code!=='requests_unreadable' || group==='origin' || group===null)throw error;
      return true;
    }
  };
  const guardedAction=(scene,action,{requireOpen=false,validate=async()=>true}={})=>admission.serialize(async()=>{
    if(stopping || await db.getModeTransition() || !manualAllows(scene.sessionGroup))return false;
    if(requireOpen && (await db.getDrainFence('*') || await db.getDrainFence(scene.sessionGroup)))return false;
    const current=await scenes.readIdentity(scene.sessionGroup);
    if(!current.present || !current.ready || current.runId!==scene.runId || current.runtime!==scene.runtime || oldUnique(current,await readMode()))return false;
    if(!await validate(current))return false;
    return await action(current) !== false;
  });
  const interruptQuietTurn=async scene=>{
    const sampled=readActivity(scene);
    if(!sampled.quietTurnDue || observer.noResponseActive(scene))return false;
    let interrupted=false;
    await guardedAction(scene,async current=>{
      if(current.sessionId!==scene.sessionId || observer.noResponseActive(current))return false;
      const targetBinding={...await scenes.bindTarget(current),expectedSessionId:current.sessionId};
      if(!await observer.canAct(current,{requireReady:true,requireOpen:true}) || observer.noResponseActive(current))return false;
      const fresh=readActivity(current),activity=activities.get(current.sessionGroup);
      if(fresh.lastActivityAt!==sampled.lastActivityAt || !fresh.quietTurnDue ||
         !activity.claimQuietTurn(sampled.lastActivityAt,now()))return false;
      const interruptFact=(event,extra={})=>appendEvent(path.join(activity.runDir,'events.jsonl'),{
        v:1,ts:now(),run_id:current.runId,session_id:current.sessionId,runtime:current.runtime,
        session_group:current.sessionGroup,event,last_activity_at:sampled.lastActivityAt,
        turn_started_at:sampled.turnStartedAt,last_native_activity_at:fresh.lastNativeActivityAt,
        last_response_at:fresh.lastResponseAt,...extra});
      // Record the one-shot attempt before an insertion whose outcome can be unknown.
      interruptFact('quiet_turn_interrupt_attempt');
      const enqueuedAt=now();
      // Use the shared recovery priority; equal-priority controls retain FIFO order.
      // The existing per-group C4 lane still owns every terminal write.
      const control=await db.insertControl('[KEYSTROKE]Escape',{sessionGroup:current.sessionGroup,
        targetBinding,priority:0,bypassState:true,appendAckSuffix:false});
      const result={ok:Number.isSafeInteger(control?.id) && control.id>0,controlId:control?.id ?? null,enqueuedAt};
      if(!result.ok)return false;
      // Queue admission, rather than a runtime-stop confirmation, permits idle.
      // Re-read facts so a new prompt/tool arriving during insertion stays busy.
      const latest=readActivity(current);
      if(latest.turnStartedAt===sampled.turnStartedAt && latest.lastNativeActivityAt===fresh.lastNativeActivityAt &&
         latest.lastResponseAt===fresh.lastResponseAt && latest.turnOpen && !latest.transcriptPending && latest.tools.length===0) {
        interruptFact('quiet_turn_interrupt',{control_id:result.controlId});
        interrupted=readActivity(current).turnOpen===false;
      }
      return interrupted;
    },{requireOpen:true});
    return interrupted;
  };
  const probeAuth=(runtime,{background=false}={})=>{
    if(stopping)return Promise.resolve({status:'uncertain',reason:'supervisor_stopping'});
    // Hook confirmation, router, pane checks and pending demand share one adapter call.
    if(authFlights.has(runtime))return authFlights.get(runtime);
    // Pending demand and inbound messages share the retry interval. Explicit
    // authentication completion can still check immediately after sign-in.
    if(background && now()<(authRetryAt.get(runtime) ?? 0))return Promise.resolve({status:'uncertain',reason:'auth_retry_backoff'});
    const task=Promise.resolve().then(()=>deps.checkAuth(runtime));
    authFlights.set(runtime,task);authChecks.add(task);
    task.finally(()=>{
      authRetryAt.set(runtime,now()+AUTH_DEMAND_RETRY_MS);
      authFlights.delete(runtime);authChecks.delete(task);
    }).catch(()=>{});return task;
  };
  const checkAuth=async(runtime,options)=>{
    const result=await probeAuth(runtime,options);
    if(!stopping && (result.status==='success' || result.result==='success') && health.store(runtime).read().health==='auth_failed') {
      await health.beginAuthRecovery(runtime,result,await listScenes());
    }
    return result;
  };
  observer=new SupervisorHealthObserver({coordinator:health,listScenes,readIdentity:async group=>{
    const current=await scenes.readIdentity(group);
    // Transitional unscoped runs remain observable for reclaim, but receive no health controls or keys.
    return oldUnique(current,await readMode()) ? {...current,ready:false} : current;
  },readState:scene=>({...readActivity(scene),healthIdentity:scene.healthIdentity}),
    readScreen:scene=>scenes.readScreen(scene),matchScreen:deps.matchScreen,insertControl:db.insertControl,getControlById:db.getControlById,
    buildTargetBinding:scene=>scenes.bindTarget(scene),stop:(scene,validate)=>guardedAction(scene,current=>stopScene(current),validate?{requireOpen:true,validate}:{}),
    getModeTransition:db.getModeTransition,getDrainFence:db.getDrainFence,manualPending,
    resolveToolRule:deps.resolveToolRule,nudge:(scene,validate)=>nudgeSession({enqueue:async content=>{
      let result={ok:false};
      const check=current=>validate(current,{continuing:content==='continue'});
      await guardedAction(scene,async current=>{
        const targetBinding=await scenes.bindTarget(current);
        // Binding may await I/O; sample identity, activity and fences again before the write.
        if(!manualAllows(current.sessionGroup) || !await observer.canAct(current,{requireReady:true,requireOpen:true}) || !await check(current))return false;
        const enqueuedAt=now();
        const control=await db.insertControl(content,{sessionGroup:current.sessionGroup,
          targetBinding,priority:0,bypassState:true,appendAckSuffix:false});
        result={ok:Number.isSafeInteger(control?.id) && control.id>0,controlId:control?.id ?? null,enqueuedAt};
      },{requireOpen:true,validate:check});
      return result;
    }}),checkAuth,notifyRateLimited:deps.notifyRateLimited,diagnostic,now,log});
  router=new MessageRouter({healthCoordinator:health,resolveTargetRuntime:deps.resolveTargetRuntime,getModeTransition:db.getModeTransition,
    cacheDirectory:path.join(deps.zylosDir,'activity-monitor','message-router-probe-cache'),
    checkAuth,requestProbe:runtime=>observer.requestProbe(runtime),log,now});
  const deletionInterrupts = new Map();
  admission=new SupervisorAdmission({db,deletionInterrupts,store:deps.requestStore,readMode,listRuns:()=>scenes.listRuns(),readRun:group=>scenes.readRun(group),
    requestRelease: async (scene, options) => lifecycle.requestRelease(scene, {
      configuration: { ...await (deps.readReclaimConfiguration ?? readConfiguration)(), mode: (await readMode()).mode },
      scenes: [scene],
    }, options),
    interruptRelease:async (scene,fence)=>lifecycle.interruptRelease(scene,fence,{configuration:await readConfiguration(),scenes:[scene]}),
    deferReclaim:async request=>lifecycle.deferReclaim(request,{configuration:await (deps.readReclaimConfiguration ?? readConfiguration)()}),
    startGroup:async request=>{
      const context={configuration:await readConfiguration(),transition:await db.getModeTransition(),
        fences:await db.listDrainFences(),restartRequests:admission.readRequests()};
      context.scenes=context.configuration.mode==='multi' && !context.configuration.legacy ? await scenes.observe({configuration:context.configuration}) : [];
      return lifecycle.requestStart(request,context);
    },
    modeSwitch:request=>modeSwitch.handle(request),startAttempt:request=>health.registerStartAttempt(request),diagnostic,now});
  const exits=new SupervisorExits({scenes:{observeGroup:group=>scenes.observeGroup(group),stop:stopScene},db,serialize:operation=>admission.serialize(operation),diagnostic,reportError,env:deps.env});
  const endings=new SupervisorRunEndings({db,readIdentity:group=>scenes.readIdentity(group),isObservable:()=>!scenes.guard?.episodes.has(scenes.socketKey),env:deps.env,alert:deps.alert,diagnostic,reportError,now});
  lifecycle=new SupervisorLifecycle({db,deletionInterrupts,observeGroup:group=>scenes.observeGroup(group),stop:stopScene,prepareReferenceReorg,prompts,
    requests:admission.store,alert:deps.alert,bindTarget:scene=>scenes.bindTarget(scene),diagnostic,reportError,
    readCurrentSession:async group=>{try{return await endings.currentSession(group);}catch{return null;}},
    intentionalStop:(group,runId)=>exits.forget(group,runId)},{now});
  globalMemoryHandover=new GlobalMemoryHandoverCoordinator({db,zylosDir:deps.zylosDir,readMode,readConfiguration,
    readRequests:()=>admission.readRequests(),legacyPresent:deps.legacyPresent,observe:context=>scenes.observe(context),
    serialize:operation=>admission.serialize(operation),diagnostic,now});
  modeSwitch=new ModeSwitchCoordinator({db,readMode,readConfiguration,requestStore:admission.store,
    legacyPresent:deps.legacyPresent,observe:context=>scenes.observe(context),lifecycle,serialize:operation=>admission.serialize(operation),
    globalMemoryPending:()=>globalMemoryHandover.pending(),
    writeMode:deps.writeMode ?? writeSessionModeAtCutover,restart:deps.restartDispatcherConfirmation,diagnostic,now});
  const lifecycleMethods=Object.fromEntries(['advanceManual','advanceRestarts','advanceReleases','advanceReclaim','checkRotation','checkTtl','checkEviction','checkReferenceReorg'].map(name=>[name,(...args)=>lifecycle[name](...args)]));
  loop=new SupervisorLoop({
    beginRound:()=>lifecycle.beginRound(),
    readConfiguration:async transition=>{
      roundContext=null;
      try {configuration=await readConfiguration();modeSwitch.recordConfigurationRead();return configuration;}
      catch(error) {
        if(transition===null)modeSwitch.recordConfigurationRead(error);
        throw error;
      }
    },
    startupAlert:deps.alert,
    restore:async()=>{
      try{admission.restore();restartRequestsReadable();}catch(error){if(error.code!=='requests_unreadable')throw error;await reportError(error,{phase:'restart-requests'});}
      for(const runtime of SUPPORTED_RUNTIMES) {
        if((await health.restore(runtime)).health==='auth_failed')startupAuthChecks.add(runtime);
      }
      router.clearLegacyCache(path.join(deps.zylosDir,'activity-monitor','message-router-probe-cache.json'));await deps.restoreTransition?.();
    },openAdmission:()=>admission.openEntry(),reportError,getModeTransition:db.getModeTransition,listDrainFences:db.listDrainFences,readRestartRequests:()=>admission.readRequests(),restartRequestsReadable,
    advanceAutomaticMigration:()=>modeSwitch.automatic(),
    discardLegacyManualRestarts:fences=>modeSwitch.discardLegacyManualRestarts(fences),
    advanceTransition:()=>modeSwitch.advance(),
    advanceGlobalMemoryHandover:()=>globalMemoryHandover.advance(),
    lifecycleSerial:operation=>admission.serialize(operation),checkManualFences:context=>lifecycle.checkManualFences(context),...lifecycleMethods,observe:context=>{roundContext=context;return listScenes();},
    observeExits:current=>exits.advance(current),
    updateCapacity:context=>deps.updateCapacity?.(context),
    reconcileRunEndings:async context=>{await lifecycle.pruneInterrupts(); return endings.advance(context);},
    reconciliationReadFailed:error=>endings.reportReadFailure(error),
    afterRound:async()=>{
      await alertOnPendingBacklog();
      await deps.afterRound?.({health,lifecycle,admission,context:roundContext});
    },
    preparePublication: typeof scenes.readIdentities === 'function' ? async context=>{
      context.publicationIdentities = new Map();
      context.publicationActivities = new Map();
      const candidates = context.scenes.filter(scene=>scene.ready && scene.processRunning===true && scene.runId && scene.sessionId);
      if(!candidates.length)return;
      const matches=(scene,current)=>current?.present && current.ready && current.runId===scene.runId && current.sessionId===scene.sessionId && current.runtime===scene.runtime;
      const first=await scenes.readIdentities(candidates.map(scene=>scene.sessionGroup));
      for(const scene of candidates) {
        if(!matches(scene,first.get(scene.sessionGroup)))continue;
        try {
          const activity=readActivity(scene);
          const awaitingAuth=await deps.consumeHealthEvents?.(scene,health);
          context.publicationActivities.set(scene.sessionGroup,{activity,awaitingAuth});
        } catch(error) { await reportError(error,{phase:'observe',sessionGroup:scene.sessionGroup}); }
      }
      context.publicationIdentities=await scenes.readIdentities([...context.publicationActivities.keys()]);
    } : undefined,
    probeAndPublish:async(scene,context)=>{
      if(!scene.ready || scene.processRunning!==true || !scene.runId || !scene.sessionId)return;
      const matches=current=>current.present && current.ready && current.runId===scene.runId && current.sessionId===scene.sessionId && current.runtime===scene.runtime;
      // The round owns the process sample. Recheck only run/session identity at
      // publication boundaries; do not resample every read-only health check.
      let activity,awaitingAuth;
      if(context.publicationIdentities) {
        if(!context.publicationActivities.has(scene.sessionGroup) || !matches(context.publicationIdentities.get(scene.sessionGroup) ?? {}))return;
        ({activity,awaitingAuth}=context.publicationActivities.get(scene.sessionGroup));
      } else {
        if(!matches(await scenes.readIdentity(scene.sessionGroup)))return;
        activity=readActivity(scene);
        awaitingAuth=await deps.consumeHealthEvents?.(scene,health);
        if(!matches(await scenes.readIdentity(scene.sessionGroup)))return;
      }
      const observeBeforePublication=activity.quietTurnDue;
      if(observeBeforePublication) {
        // Existing no-response recovery gets first ownership at its earlier deadline.
        await observer.observeScene(scene,{awaitingAuth});
        if(scene.present===false)return;
        if(await interruptQuietTurn(scene))activity=readActivity(scene);
      }
      publishSessionStatus({statusFile:path.join(scene.runDir,'agent-status.json'),scene,activity,health:health.store(scene.runtime).read(),proc:scene.proc,now:now()});
      if(!observeBeforePublication)await observer.observeScene(scene,{awaitingAuth});
    },
    writeMetricsAndMaintain:async context=>{
      if (configuration.legacy) return;
      const current=context.scenes.filter(scene=>scene.present!==false);
      for(const probe of [...observer.probes.values()]) {
        try { await observer.pollProbe(probe); }
        catch(error) { reportError(error,{phase:'recovery-probe',runtime:probe.runtime}); }
      }
      const pendingGroups=await db.listPendingSessionGroups();
      const continuationGroups=configuration.mode==='multi'?await db.listPendingContinuations():[];
      const pending=[...pendingGroups,...continuationGroups];
      const baselineRuntime=configuration.mode==='single' && pending.length
        ? await deps.resolveTargetRuntime('origin') : configuration.runtime;
      const demand=await aggregateRuntimeDemand({mode:configuration.mode,pendingGroups:pending,fences:context.fences,resolveTargetRuntime:deps.resolveTargetRuntime,baselineRuntime});
      if(!context.fences.some(fence=>['origin','*'].includes(fence.sessionGroup))) {
        const need=await db.getOriginNeed(Math.floor(now()/1000),{sessionMode:configuration.mode});
        if(need.controls.count>0 || need.continuation?.pending) {
          const runtime=await deps.resolveTargetRuntime('origin');
          if(!demand.has(runtime))demand.set(runtime,new Set());
          demand.get(runtime).add('origin');
        }
      }
      try { await observer.reconcileRecoveryWaits(demand,current); }
      catch(error) { reportError(error,{phase:'recovery-wait'}); }
      for(const runtime of demand.keys())observer.driveDemand(runtime);
      const metrics={ready:current.filter(s=>s.sessionGroup!=='origin' && s.ready).length,starting:current.filter(s=>s.sessionGroup!=='origin' && !s.ready).length,
        reclaiming:context.fences.filter(f=>f.sessionGroup!=='*').length,waiting:pendingGroups.filter(g=>!current.some(s=>s.sessionGroup===g.sessionGroup)).length,
        k:configuration.capacity ?? null,kSource:configuration.capacitySource ?? null};
      if(JSON.stringify(metrics)!==lastMetrics) {
        try { appendEvent(poolMetricsPath(deps.env),{v:1,ts:now(),...metrics});lastMetrics=JSON.stringify(metrics); }
        catch(error) { reportError(error,{phase:'pool-metrics'}); }
      }
      if(now()-lastMaintenance>=60000) {
        const activeGroups=new Set([...current.map(scene=>scene.sessionGroup ?? 'origin'),
          ...pendingGroups.map(group=>group.sessionGroup),...continuationGroups.map(group=>group.sessionGroup)]);
        for (const runtime of SUPPORTED_RUNTIMES) {
          try {
            await health.serial(runtime,()=>health.store(runtime).pruneGroups({activeGroups,isDeleted:async group=>{
              try { await fs.stat(groupRunDir(group,deps.env));return false; }
              catch(error) { if(error.code==='ENOENT')return true;throw error; }
            }}));
          } catch(error) { reportError(error,{phase:'health-maintenance',runtime}); }
        }
        const files=new Set([supervisorDiagnosticPath(deps.env),poolMetricsPath(deps.env),hookErrorLogPath(deps.env),path.join(path.dirname(supervisorDiagnosticPath(deps.env)),'child-sessions.jsonl'),path.join(path.dirname(supervisorDiagnosticPath(deps.env)),RUN_FILES.MODEL_CALLS),...current.map(s=>path.join(s.runDir,'events.jsonl'))]);
        try {
          const entries=await fs.readdir(sessionGroupRunRoot(deps.env),{withFileTypes:true});
          for(const entry of entries) {
            if(!entry.isDirectory())continue;
            try { assertSessionGroup(entry.name); }
            catch { continue; }
            files.add(path.join(sessionGroupRunRoot(deps.env),entry.name,'events.jsonl'));
            files.add(path.join(sessionGroupRunRoot(deps.env),entry.name,'child-sessions.jsonl'));
          }
        } catch(error) {
          if(error.code!=='ENOENT')reportError(error,{phase:'log-maintenance-discovery'});
        }
        for(const file of files) {
          try { rotateEventLog(file,{now:now()}); }
          catch(error) { reportError(error,{phase:'log-maintenance'}); }
        }
        try { cleanupOutboundMedia(deps.zylosDir,{now:now()}); }
        catch(error) { reportError(error,{phase:'outbound-media-maintenance'}); }
        lastMaintenance=now();
      }
      try { await alertOnRuntimeBacklog(); }
      catch (error) { reportError(error, { phase: 'runtime-backlog-alert' }); }
      for(const runtime of SUPPORTED_RUNTIMES) {
        // Consume before checking: failure, exceptions or changed health must not retry while idle.
        const startupCheck=startupAuthChecks.delete(runtime);
        if(health.store(runtime).read().health!=='auth_failed')continue;
        if(!health.authRecoveries.has(runtime)) {
          if(!startupCheck && !demand.has(runtime))continue;
          const result=await checkAuth(runtime,{background:true});
          if(result.status!=='success')continue;
        }
        const targets=health.authTargets(runtime);
        await admission.serialize(async()=>{
          const fresh={configuration:await readConfiguration(),transition:await db.getModeTransition(),
            fences:await db.listDrainFences(),restartRequests:admission.readRequests()};
          if(fresh.configuration.legacy || fresh.transition)return;
          fresh.scenes=await scenes.observe({configuration:fresh.configuration});
          for(const target of targets) {
            if(fresh.restartRequests.some(row=>row.reason==='manual_restart' &&
              (row.mode==='single' ? target.sessionGroup===null || target.sessionGroup==='origin' : (row.sessionGroup ?? 'origin')===target.sessionGroup)))continue;
            const observed=fresh.scenes.find(scene=>scene.sessionGroup===target.sessionGroup || (scene.sessionGroup==='origin' && target.sessionGroup===null));
            if(!observed?.present || observed.runId!==target.runId || !observed.ready)continue;
            await lifecycle.beginReclaim(observed,'auth',fresh);
          }
        });
        await health.completeAuthRecovery(runtime,{isGone:async target=>{
          const observed=await scenes.readIdentity(target.sessionGroup);
          return observed.present===false || (typeof observed.runId==='string' && observed.runId!==target.runId);
        },hasAuthFence:async target=> (await db.getDrainFence(target.sessionGroup))?.reason==='auth'});
      }
      try { await alertOnFencedBacklog(context.fences); }
      catch (error) { reportError(error, { phase: 'fenced-backlog-alert' }); }
    },
  },deps.loopOptions);
  const connectionHandler=createSupervisorConnectionHandler({admission,router,isOpen:()=>admission.open && !stopping,readRun:group=>scenes.readRun(group),
    onDelivered:async(notification,current)=>{
      const delivered={...notification,sessionGroup:notification.sessionGroup ?? 'origin'};
      if(notification.controlId===undefined){
        observer.notifyDelivered(delivered,{currentSessionTs:current?.currentSessionTs});
        lifecycle.messageDelivered(delivered);
        await health.serial(notification.runtime,()=>{
          const store=health.store(notification.runtime),state=store.read(delivered.sessionGroup),retry=state.failure_retry;
          if(!retry || retry.runId!==delivered.runId || delivered.pastedAt<=retry.failedAt)return;
          if(retry.controlId)try{db.expireControlById(retry.controlId);}catch(error){if(error.code!=='CONTROL_NOT_ACTIVE')throw error;}
          delete state.failure_retry;
          if (state.pending_notice?.status !== 'sending') delete state.pending_notice;
          store.write(state,delivered.sessionGroup);
        });
      }
      await admission.serialize(()=>lifecycle.workDelivered(delivered));
    },onDeliveryFailed:(notification,current)=>observer.notifyDeliveryFailed(notification,current),
    onHealthEvents:()=>{void loop.tick();},log});
  const drainHealthWrites=async()=>{
    while(health.queues.size)await Promise.allSettled([...health.queues.values()]);
  };
  return {loop,health,observer,router,admission,lifecycle,modeSwitch,globalMemoryHandover,connectionHandler,readActivity,interruptQuietTurn,drainHealthWrites,diagnostic,
    stop(){
      if(stopPromise)return stopPromise;
      stopping=true;admission.closeEntry();
      const observerStopping=observer.shutdown();
      stopPromise=(async()=>{
        await loop.stop();await observerStopping;
        await Promise.allSettled([...authChecks]);
        await connectionHandler.drain?.();await admission.tail;await drainHealthWrites();
        for(const activity of activities.values())activity.close();
      })();
      return stopPromise;
    }};
}
