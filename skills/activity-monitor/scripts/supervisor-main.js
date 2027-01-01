import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import * as defaultDb from '../../comm-bridge/scripts/c4-db.js';
import { processFailureContinuation } from './failure-continuation.js';
import { freezeFirstFailureNotice, drainFirstFailureNotices } from '../../comm-bridge/scripts/first-failure-notice.js';
import { loadCoreModule } from './core-modules.js';
import { createSupervisor } from './supervisor.js';
import { prepareReferenceReorg } from './reference-reorg-proposal.js';
import { SupervisorServerHealth } from './supervisor-server-health.js';
import { SupervisorServerObservation, parseServerAlertTarget } from './supervisor-server-observation.js';
import { SupervisorLegacyStatus } from './supervisor-legacy-status.js';
import { SupervisorScenes } from './supervisor-scenes.js';
import { SupervisorMachineTasks } from './supervisor-machine-tasks.js';
import { parseSupervisorConfiguration } from './supervisor-configuration.js';
import { readScopedHealthQuota } from './health-quota.js';
import { HealthEventReader } from './health-event-reader.js';
import { RestartRequestStore } from './restart-request-store.js';
import { findMatchingToolRule } from './tool-rules.js';
import { PoolCapacity } from './pool-capacity.js';
import { renderProgramNotice } from '../../comm-bridge/scripts/notice-language.js';
import { messageForStatus, SUPERVISOR_USER_NOTICES } from '../../comm-bridge/scripts/status-notice-templates.js';
import { createStatusNoticeSender } from '../../comm-bridge/scripts/c4-status-notice.js';
import { sendOwnerAlert } from '../../comm-bridge/scripts/c4-owner-alert.js';
import { PRE_RECLAIM_CHECK_PROMPT, ROTATION_PROMPT, UPGRADE_RESTART_CHECK_PROMPT } from './reclaim-prompts.js';
const { prepareSocketDirectory, listenPrivate } = await loadCoreModule('private-socket.js');
const { readSessionMode, readZylosConfigOrThrow } = await loadCoreModule('config.js');
const { UNSUPPORTED } = await loadCoreModule('runtime/contract.js');
const { getRuntime, runtimeDisplayName, SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/index.js');
const { openTmuxConnection } = await loadCoreModule('runtime/tmux-connection.js');
const { observeSessionTarget } = await loadCoreModule('runtime/session-target.js');
const { zylosRoot, LEGACY_TMUX_NAMES } = await loadCoreModule('session-group-paths.js');
const { loadRuntimeContexts, readDefaultModels, readModelWindows } = await loadCoreModule('model-rotation-thresholds.js');
const { resolveSessionHotTtl } = await loadCoreModule('session-hot-ttl.js');
const { BUILTIN_CREDENTIAL, healthTarget, sceneTarget } = await loadCoreModule('runtime-credential.js');
const { credentialStoreRoot, readCredentialMeta } = await loadCoreModule('credentials/store.js');
const { checkCredentialAuth } = await loadCoreModule('credentials/check-auth.js');
const { createSessionReader } = await loadCoreModule('session-state-reader-async.js');
const unavailable = name => Object.assign(new Error(`${name} is unavailable on this code baseline`),{code:'DEPENDENCY_UNAVAILABLE',dependency:name});

/** Entry construction performs no launch, installation or configuration repair. */
export async function startSupervisor({ env=process.env, log=message=>console.error(typeof message==='string'?message:JSON.stringify(message)), ...overrides }={}) {
  const runtimes = new Map(await Promise.all(SUPPORTED_RUNTIMES.map(async id => [id, await getRuntime(id)])));
  const healthOf = id => runtimes.get(id)?.health;
  const healthQuotaReader = id => {
    const usage = runtimes.get(id)?.usage;
    return usage === UNSUPPORTED || usage?.healthQuota === UNSUPPORTED ? undefined : usage?.healthQuota;
  };
  const root=zylosRoot(env), directory=path.join(root,'activity-monitor');
  prepareSocketDirectory(directory);
  const db=overrides.db ?? defaultDb, readModeSource=overrides.readMode ?? readSessionMode, readConfig=overrides.readConfig ?? readZylosConfigOrThrow;
  const normalizeMode=result=>{
    if(result?.keyPresent===false && result.mode===null)return {...result,mode:'single',legacy:true};
    if(!['single','multi'].includes(result?.mode))throw Object.assign(new Error('Session mode is unavailable'),{code:'CONFIG_UNREADABLE'});
    return {...result,legacy:false};
  };
  const readMode=()=>{const result=readModeSource();return result?.then?result.then(normalizeMode):normalizeMode(result);};
  let supervisor,events,configuration,machineTasks,legacy,lifecycleConfiguration,stopping;
  let poolReader,capacityController,poolDependencyLogged=false;
  const capacityWork=new Set(),clock=overrides.now ?? Date.now;
  const applyPublishedCapacity=()=>{
    const result=poolReader.readPoolCapacity({env,record:capacityController.lastPublished,
      baseline:()=>poolReader.resolveSessionPoolBaseline({env,config:configuration}),now:clock()});
    configuration.capacity=result.k;configuration.capacitySource=result.source;
  };
  const updateCapacity=context=>{
    if(!capacityController)return;
    // Memory commands run independently of the one-second lifecycle loop.
    const work=capacityController.tick({mode:context.configuration.mode,
      scenes:context.scenes.map(scene=>({...scene})),transitioning:Boolean(context.transition),now:clock()});
    capacityWork.add(work);
    work.catch(error=>log({error:error.code ?? error.message,phase:'capacity'}))
      .finally(()=>capacityWork.delete(work));
  };
  const pendingAlerts=new Set(),pendingNotices=new Set();
  const sendStatusNotice = createStatusNoticeSender({ db, now: () => Math.floor(clock() / 1000), log });
  const notifyRateLimited = (scene, conversationId, change) => {
    const [record] = db.getConversationsByRange(conversationId, conversationId);
    if (record?.direction !== 'in' || !record.endpoint_id ||
        !['running', 'delivered'].includes(record.status) ||
        ['void', 'system', 'internal', 'control', 'scheduler'].includes(record.channel)) return;
    const group = record.session_group || 'origin';
    if (group !== scene.sessionGroup && configuration?.mode !== 'single') return;
    const pending = sendStatusNotice({ ...record, session_group: group },
      { ...change, runtime: scene.runtime, context: 'failure', noticeKind: 'screen-rate-limit' });
    pendingNotices.add(pending);
    pending.finally(() => pendingNotices.delete(pending)).catch(log);
  };
  const sendAlert=overrides.sendAlert ?? ((target,message)=>sendOwnerAlert(target,message,{env}));
  const guard = new SupervisorServerHealth({
    readAlertTarget: () => parseServerAlertTarget(configuration?.alert_target),
    readOpsToTarget: () => configuration?.ops_alerts === true,
    sendAlert,
    log,
  });
  const capacityAlert=()=>{
    const options={context:'capacity',noticeCode:'memory_low'};
    const pending=(async()=>{
      const message=messageForStatus(options,configuration?.statusNotices ?? {});
      await guard.notify(message, { audience: 'ops' });
    })();
    pendingAlerts.add(pending);pending.finally(()=>pendingAlerts.delete(pending)).catch(log);
  };
  const baseScenes=overrides.scenes ?? new SupervisorScenes({env,readMode:readMode,readActivity:scene=>supervisor.readActivity(scene)});
  const scenes=overrides.scenes ?? new SupervisorServerObservation(baseScenes,{guard});
  const reclaimCapacity=()=>supervisor.admission.serialize(async()=>{
    // Re-read configuration without applying another capacity refresh. A bad
    // configuration still blocks lifecycle mutations, including pressure reclaim.
    const raw=await readConfig(), {mode}=await readMode();
    if(mode!=='multi' || poolReader.resolveSessionPoolBaseline({env,config:raw}).fixed)return null;
    const context={configuration:{...configuration,...raw,...lifecycleConfiguration,mode,rotationPolicy:raw},
      transition:await db.getModeTransition(),fences:await db.listDrainFences(),restartRequests:supervisor.admission.readRequests()};
    context.scenes=await scenes.observe(context);
    if(stopping)return null;
    return supervisor.lifecycle.checkCapacityPressure(context);
  });
  const targetReader=createSessionReader({env,connectionOptions:baseScenes.connectionOptions ?? {},resolveConfig:input=>db.resolveSessionLaunchConfig(input)});
  const resolveHealthTarget=async group=>targetReader.resolveHealthTarget(group==='origin' && (await readMode()).legacy?null:group);
  const credentialDisplayName = (name, id) =>
    typeof name === 'string' ? name.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100) : id;
  const credentialLabel = ({ runtime, credential }) => {
    const engine = runtimeDisplayName(runtime);
    if (!credential || credential === BUILTIN_CREDENTIAL) return engine;
    try {
      const { name } = readCredentialMeta(root, credential);
      return engine + ' / ' + credentialDisplayName(name, credential);
    }
    catch { return engine + ' / ' + credential; }
  };
  const alert=event=>{
    const statusNotices = configuration?.statusNotices ?? {};
    let message;
    let audience = 'ops';
    const userNotice = event.event === 'startup_configuration_unreadable' ? SUPERVISOR_USER_NOTICES.startup_configuration_unreadable
      : event.event === 'run_ending_reconciliation_failed' && ['retained', 'deleted'].includes(event.status)
        ? SUPERVISOR_USER_NOTICES['run_ending_' + event.status] : null;
    if (userNotice) {
      audience = 'user';
      log(event);
      message = renderProgramNotice(userNotice);
    } else if (event.event === 'repeated_unexpected_run_end') {
      audience = 'user';
      log(event);
      message = messageForStatus({context:'repeated_failure',noticeCode:'ended_unexpectedly',group:event.sessionGroup ?? event.session_group,count:event.count},statusNotices);
    } else if (event.event === 'launch_reservation_expired') {
      const group = event.session_group;
      message = renderProgramNotice({
        zh: `会话组 ${group} 的启动记录已满 10 分钟，仍没有 tmux 会话，记录已清除。下一条消息会重新启动会话。`,
        en: `Session group ${group}: ${event.message}`,
      }, { legacy: ['en'] });
    } else if (event.event === 'runtime_backlog') {
      audience = 'user';
      message = messageForStatus({
        context: 'repeated_failure',
        noticeCode: event.health === 'auth_failed' ? 'runtime_backlog_auth_failed' : 'runtime_backlog',
        runtime: credentialLabel(event),
        oldestAt: event.oldestAt,
      }, statusNotices);
      if (message && event.credential !== BUILTIN_CREDENTIAL) {
        message = credentialLabel(event) + ' — ' + message;
      }
    } else if (event.event === 'group_fence_backlog') {
      message = messageForStatus({
        context: 'repeated_failure',
        noticeCode: 'group_fence_backlog',
        group: event.sessionGroup,
        reason: event.reason,
        count: event.count,
        oldestAt: event.oldestAt,
      }, statusNotices);
    } else {
      const details=[event.requestId && `requestId=${event.requestId}`,event.reason && `reason=${event.reason}`,
        event.message].filter(Boolean).join(' ');
      const group = event.sessionGroup ?? event.session_group;
      message = renderProgramNotice({
        zh: `监管服务：${event.event ?? '会话生命周期需要关注'}（${group ?? '全局'}）。 ${details}`.trim(),
        en: `Supervisor: ${event.event ?? 'lifecycle requires attention'} (${group ?? 'global'}). ${details}`.trim(),
      }, { legacy: ['en'] });
    }
    const pending=guard.notify(message, { audience });
    pendingAlerts.add(pending);pending.finally(()=>pendingAlerts.delete(pending)).catch(log);return pending;
  };
  const prompts={
    ROTATION_PROMPT,
    PRE_RECLAIM_CHECK_PROMPT,
    UPGRADE_RESTART_CHECK_PROMPT,
  };
  try {
    const memoryPrompts = await import('../../zylos-memory/scripts/sync-prompts.js');
    prompts.REFERENCE_REORG_PROMPT = memoryPrompts.REFERENCE_REORG_PROMPT;
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    log({ error: 'DEPENDENCY_UNAVAILABLE', dependency: 'Reference reorganization prompt' });
  }
  const healthIdentity=scene=>Number.isSafeInteger(scene.runtimePid)?{runtime:scene.runtime,session_id:scene.sessionId,claude_pid:scene.runtimePid}:null;
  let unreadableCredentials = new Set();
  const listHealthTargets = () => {
      const targets = SUPPORTED_RUNTIMES.map(runtime => healthTarget(runtime));
      let ids;
      try { ids = fs.readdirSync(credentialStoreRoot(root)); }
      catch (error) {
        if (error.code !== 'ENOENT') log('Cannot list saved credentials for health checks');
        return targets;
      }
      const unreadable = new Set();
      for (const id of ids) {
        if (!/^[a-z0-9]{12}$/.test(id)) continue;
        try {
          const { runtime, name } = readCredentialMeta(root, id);
          if (runtimes.has(runtime)) targets.push({ ...healthTarget(runtime, id), name: credentialDisplayName(name, id) });
        } catch {
          unreadable.add(id);
          if (!unreadableCredentials.has(id)) log('Cannot read credential metadata for health checks: ' + id);
        }
      }
      unreadableCredentials = unreadable;
      return targets;
    };
  supervisor=createSupervisor({env,zylosDir:root,db,scenes,readMode,requestStore:new RestartRequestStore({file:path.join(directory,'restart-requests.json')}),
    readReclaimConfiguration:async()=>parseSupervisorConfiguration(await readConfig(),env),
    readConfiguration:async()=>{
      const raw=await readConfig(), {mode,legacy}=await readMode();
      lifecycleConfiguration ??= parseSupervisorConfiguration(raw,env);
      const contexts = await loadRuntimeContexts();
      configuration={...raw,...lifecycleConfiguration,mode,legacy,capacityUnavailable:false,
        hotTtlSeconds:resolveSessionHotTtl(raw,env).seconds,
        rotationPolicy: raw, contexts, defaultModels: readDefaultModels({ zylosDir: root, contexts }),
        modelWindows: readModelWindows({ home: env.HOME, env, contexts })};
      if(mode!=='multi') {
        if(capacityController)updateCapacity({configuration,scenes:[]});
        return configuration;
      }
      try {
        const pool=await loadCoreModule('session-pool-config.js');
        if(!['readMemoryInputs','resolveSessionPoolBaseline','readPoolCapacity'].every(name=>typeof pool[name]==='function'))throw unavailable('Session pool configuration reader');
        poolReader=pool;
        capacityController ??=new PoolCapacity({directory,now:clock,log:event=>supervisor.diagnostic(event),
          readMemory:overrides.readMemoryInputs ?? (()=>poolReader.readMemoryInputs({env})),
          resolveBaseline:()=>poolReader.resolveSessionPoolBaseline({env,config:configuration}),
          notify:capacityAlert,reclaim:reclaimCapacity});
        applyPublishedCapacity();
      } catch (error) {
        if (!['ERR_MODULE_NOT_FOUND', 'DEPENDENCY_UNAVAILABLE'].includes(error.code)) throw error;
        delete configuration.capacity;
        configuration.capacityUnavailable = true;
        if (!poolDependencyLogged) {
          poolDependencyLogged = true;
          log({ error: 'DEPENDENCY_UNAVAILABLE', dependency: 'Session pool configuration reader', affected: 'eviction' });
        }
      }
      return configuration;
    },
    legacyPresent:async()=>{
      let connection;
      try {
        connection=await openTmuxConnection(baseScenes.connectionOptions ?? {});
        for(const tmuxName of LEGACY_TMUX_NAMES) {
          const target=await observeSessionTarget({sessionGroup:null,tmuxName,connection});
          if(target.present)return true;
        }
        return false;
      } catch(error) { if(error.code==='TMUX_NO_SERVER')return false;throw error; }
      finally {await connection?.close();}
    },
    resolveHealthTarget,
    listHealthTargets,
    checkAuth: ({ runtime, credential }) => checkCredentialAuth(runtimes.get(runtime), runtime, credential, { root }),
    matchScreen:(runtime,screen)=>{
      const source=healthOf(runtime)?.screen;
      return source && source!==UNSUPPORTED ? source.match(screen) : {};
    },
    resolveToolRule:(runtime,tool)=>findMatchingToolRule({runtimeId:runtime,watchdog:healthOf(runtime)?.toolWatchdog,toolName:tool.name,toolInput:tool.input,config:configuration}),
    prepareReferenceReorg:()=>prepareReferenceReorg({root}),prompts,
    freezeNotice:options=>{
      const {mode,legacy}=configuration ?? readMode();
      if(!['single','multi'].includes(mode))throw Object.assign(new Error('Notice mode is unavailable'),{code:'CONFIG_UNREADABLE'});
      return freezeFirstFailureNotice(db.getDb(),{...options,sessionGroup:legacy?null:options.sessionGroup});
    },
    consumeHealthEvents:async(scene,coordinator,activity)=>{
      const identity=healthIdentity(scene);if(!identity)return;
      events ??= new HealthEventReader({coordinator,zylosDir:root,warn:log,getControl:db.getControlById,expireControl:id=>{try{db.expireControlById(id);}catch(error){if(error.code!=='CONTROL_NOT_ACTIVE')throw error;}},quota:(identity,current)=>readScopedHealthQuota({runDir:current.runDir,runId:current.runId,identity,read:healthQuotaReader(identity.runtime)})});
      const health=healthOf(scene.runtime);
      const hook=health?.hookHealth;
      const hookHealth=hook===UNSUPPORTED ? null : hook;
      const results=await events.consumeScene(scene,identity,{hookHealth});
      if (activity?.turnFailures.length) {
        const current = await scenes.readIdentity(scene.sessionGroup);
        await events.consumeTurnFailures(activity, current, identity, { turnFailure: health?.turnFailure });
      }
      if(results.some(result=>result?.verify))void supervisor.observer.requestVerification(sceneTarget(scene));
      const awaitingAuth=results.some(result=>result?.status==='awaiting_auth');
      // The queued terminal hook must supersede any continuation it replaces.
      if(hookHealth && !awaitingAuth) await coordinator.serial(sceneTarget(scene),()=>processFailureContinuation({
        store:coordinator.store(sceneTarget(scene)),scene,identity:()=>scenes.readIdentity(scene.sessionGroup),
        bindTarget:()=>scenes.bindTarget(scene),insertControl:db.insertControl,getControl:db.getControlById,now:clock,
        // Native single delivers every group's inbound to Origin, so any pending inbound cancels a continuation.
        getPending:configuration.mode==='single' && !configuration.legacy ? ()=>db.getNextPending({sessionMode:'single'}) : db.getNextPending,
        readNativeActivity:()=>supervisor.readActivity(scene),
        expireControl:async id=>{try{await db.expireControlById(id);}catch(error){if(error.code!=='CONTROL_NOT_ACTIVE')throw error;}},
        scope:configuration.legacy?null:scene.sessionGroup}));
      const target = sceneTarget(scene);
      const pending=drainFirstFailureNotices({store:coordinator.store(target),
        credentialLabel: target.credential === BUILTIN_CREDENTIAL ? undefined : credentialLabel(target),sessionGroup:scene.sessionGroup ?? 'origin',
        identity:async()=>{const current=await scenes.readIdentity(scene.sessionGroup);return current.present && current.ready && current.runId===scene.runId && current.sessionId===scene.sessionId && current.runtime===scene.runtime?identity:null;},
        quota:current=>readScopedHealthQuota({runDir:scene.runDir,runId:scene.runId,identity:current,read:healthQuotaReader(current.runtime)}),mutate:fn=>coordinator.serial(sceneTarget(scene),fn),database:db.getDb(),zylosDir:root,send:overrides.sendFirstFailureNotice});
      pendingNotices.add(pending);pending.finally(()=>pendingNotices.delete(pending)).catch(log);
      return awaitingAuth;
    },alert,log,notifyRateLimited,notifyPendingBacklog:(message, options)=>guard.notify(message, options),...overrides,readMode,scenes,updateCapacity,afterRound:async({context})=>{await scenes.advance?.();try{await legacy.tick();}catch(error){log({error:error.code ?? error.message,phase:'legacy-status'});}await machineTasks.tick(context);await overrides.afterRound?.();},
  });
  legacy=overrides.legacyStatus ?? new SupervisorLegacyStatus({env,connectionOptions:baseScenes.connectionOptions ?? {},readHealth:target=>supervisor.health.store(target).read(),log});
  machineTasks=overrides.machineTasks ?? new SupervisorMachineTasks({zylosDir:root,readMode,readConfig,resolveHealthTarget,listHealthTargets,readHealth:target=>supervisor.health.store(target).read(),log});
  const socketPath=path.join(directory,'am.sock');
  const sockets=new Set();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.once('close',()=>sockets.delete(socket));
    supervisor.connectionHandler(socket);
  });
  const stop=()=>stopping ??= (async()=>{
    // Reject new work before draining accepted work. Idle or partial-line peers
    // must not keep shutdown alive indefinitely.
    supervisor.admission.closeEntry();
    const closing=server.listening ? new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())) : Promise.resolve();
    for(const socket of sockets)socket.destroy();
    const stoppingSupervisor=supervisor.stop();stoppingSupervisor.catch(()=>{});
    await supervisor.loop.stop();await supervisor.connectionHandler.drain();
    await Promise.allSettled([...capacityWork]);
    await machineTasks.stop();
    while(pendingNotices.size)await Promise.allSettled([...pendingNotices]);
    await stoppingSupervisor;await supervisor.drainHealthWrites?.();
    events?.close();legacy.close();
    await Promise.allSettled([...pendingAlerts]);await closing;
  })();
  try {
    // A stale socket may be removed only after proving no listener accepts it.
    if(fs.existsSync(socketPath)) {
      const stat=fs.lstatSync(socketPath);
      if(!stat.isSocket())throw Object.assign(new Error('Supervisor socket path is not a socket'),{code:'EADDRINUSE'});
      const active=await new Promise((resolve,reject)=>{
        const socket=net.createConnection(socketPath);
        socket.setTimeout(3000,()=>{socket.destroy();reject(Object.assign(new Error('Existing Supervisor listener check timed out'),{code:'ETIMEDOUT'}));});
        socket.once('connect',()=>{socket.destroy();resolve(true);});
        socket.once('error',error=>{if(['ECONNREFUSED','ENOENT'].includes(error.code))resolve(false);else reject(error);});
      });
      if(active)throw Object.assign(new Error('Supervisor socket already has a listener'),{code:'EADDRINUSE'});
      fs.unlinkSync(socketPath);
    }
    await listenPrivate(server, socketPath);
    server.on('error',error=>log({error:error.code ?? error.message,phase:'socket'}));
    await supervisor.loop.start();
  } catch(error) {
    try{await stop();}catch(cleanupError){log({error:cleanupError.code ?? cleanupError.message,phase:'startup-cleanup'});}
    throw error;
  }
  return {supervisor,server,stop};
}
