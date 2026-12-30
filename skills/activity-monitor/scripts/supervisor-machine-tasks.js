import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { loadCoreModule } from './core-modules.js';
import { durableJson } from './runtime-generation.js';
import { enqueueMachineControl } from './machine-control.js';
import { UsageMonitor } from './usage-monitor.js';
import { systemSendEnvironment } from '../../comm-bridge/scripts/c4-system-send-env.js';
import { calendarInTimeZone } from '../../zylos-memory/scripts/shared.js';
const { BUILTIN_CREDENTIAL, healthKey, healthTarget, quotaStateFiles } = await loadCoreModule('runtime-credential.js');

const { findRuntime, getRuntime, runtimesWith } = await loadCoreModule('runtime/index.js');
const { UNSUPPORTED } = await loadCoreModule('runtime/contract.js');
const { readSessionMode, readZylosConfigOrThrow } = await loadCoreModule('config.js');
const { readRuntimeHealth, readLiveAccountUsage } = await loadCoreModule('session-state-reader.js');
const { zylosRoot } = await loadCoreModule('session-group-paths.js');
const { refreshCatalog } = await loadCoreModule('model-catalog.js');
const { dreamEnabled } = await loadCoreModule('dream-settings.js');
const { readWorkspaceTimezone } = await loadCoreModule('env.js');
const number = (value, fallback) => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;
const enabled = (value, fallback) => value === undefined ? fallback : value === true || value === 'true';
const MAX_ERROR_LENGTH=500;
const truncate=text=>text.length>MAX_ERROR_LENGTH?`${text.slice(0,MAX_ERROR_LENGTH)}…`:text;
/** Preserve stderr as the failure message; state and log each bound the original text once. */
function runScript(script, timeoutMs, { args = [], signal, env } = {}) {
  return new Promise((resolve,reject)=>execFile(process.execPath,[script,...args],{encoding:'utf8',...(timeoutMs ? { timeout: timeoutMs } : {}),signal,env,maxBuffer:1024*1024},(error,stdout,stderr)=>{
    if(!error)return resolve(stdout);
    const detail=String(stderr??'').trim();
    reject(detail?new Error(`${error.killed?'timed out: ':''}${detail}`):error);
  }));
}

/** Machine maintenance never owns lifecycle state and never blocks the loop on a child. */
export class SupervisorMachineTasks {
  constructor({zylosDir=zylosRoot(),readMode=readSessionMode,readConfig=readZylosConfigOrThrow,
    resolveHealthTarget,listHealthTargets=()=>runtimesWith('accountQuota').map(runtime=>healthTarget(runtime)),
    readHealth=({runtime,credential})=>readRuntimeHealth(runtime,credential),readUsage=readLiveAccountUsage,now=Date.now,
    enqueue=enqueueMachineControl,execute=runScript,refresh=refreshCatalog,log=()=>{}}={}) {
    Object.assign(this,{zylosDir,readMode,readConfig,resolveHealthTarget,listHealthTargets,readHealth,readUsage,now,enqueue,execute,refresh,log});
    this.pending=new Map();this.monitors=new Map();this.stopped=false;
    this.dreamAbort = new AbortController();
  }
  state(name) {try{return JSON.parse(fs.readFileSync(path.join(this.zylosDir,'activity-monitor',name+'.json'),'utf8'));}catch{return null;}}
  write(name,value) {durableJson(path.join(this.zylosDir,'activity-monitor',name+'.json'),value);}
  schedule(key,operation) {
    if(this.stopped||this.pending.has(key))return false;
    const promise=Promise.resolve().then(operation).catch(error=>this.log(`${key}: ${truncate(String(error.code??error.message))}`)).finally(()=>{if(this.pending.get(key)===promise)this.pending.delete(key);});
    this.pending.set(key,promise);return true;
  }
  async control(content,priority=3) {
    const result=await this.enqueue(['enqueue','--content',content,'--priority',String(priority),'--no-ack-suffix'],{readMode:this.readMode});
    if(!result.ok)throw new Error(result.output);return result;
  }
  /** recordFailure: a failed run is recorded for the day too (last_status/last_error); the next attempt is the next day. */
  daily(id,hour,parts,operation,{catchUp=false,recordFailure=false}={}) {
    if((catchUp?parts.hour<hour:parts.hour!==hour)||this.state(id)?.last_date===parts.date)return;
    this.schedule(id,async()=>{
      let result;
      try{result=await operation();}
      catch(error){
        if(recordFailure)this.write(id,{last_date:parts.date,last_status:'failed',last_error:truncate(String(error?.message??error)),updated_at:new Date(this.now()).toISOString()});
        throw error;
      }
      if(result===false)return;
      this.write(id,{last_date:parts.date,...(recordFailure?{last_status:'ok'}:{}),updated_at:new Date(this.now()).toISOString()});
    });
  }
  async #accountQuotas() {
    this.quotas ??= new Map(await Promise.all(runtimesWith('accountQuota').map(async id =>
      [id, (await getRuntime(id)).usage.accountQuota])));
    return this.quotas;
  }
  monitor(target,config,hour,quota) {
    const key = healthKey(target);
    const { stateFile, alertStateFile } = quotaStateFiles(quota, target.credential);
    let monitor=this.monitors.get(key);
    const opts={zylosDir:this.zylosDir,usageStateFile:path.join(this.zylosDir,'activity-monitor',stateFile),
      usageAlertStateFile:path.join(this.zylosDir,'activity-monitor',alertStateFile),
      monitorEnabled:enabled(config.usage_monitor_enabled,true),alertEnabled:enabled(config.usage_alert_enabled,false),
      checkIntervalSec:number(config.usage_check_interval,3600),
      warnThreshold:number(config.usage_warn_threshold,80),highThreshold:number(config.usage_high_threshold,90),criticalThreshold:number(config.usage_critical_threshold,95),
      notifyCooldownSec:number(config.usage_notify_cooldown,14400),activeHoursStart:number(config.usage_active_hours_start,8),activeHoursEnd:number(config.usage_active_hours_end,23),
      getLocalHour:()=>hour,readMode:this.readMode,log:this.log,
      enqueueMachineControl:this.enqueue};
    if(!monitor){monitor=new UsageMonitor({runtimeId:target.runtime,credential:target.credential,accountQuota:quota},opts);monitor.lastUsageCheckAt=monitor.initializeLastCheckAt(Math.floor(this.now()/1000));this.monitors.set(key,monitor);}
    else monitor.options=opts;
    return monitor;
  }
  async tick(context) {
    if(this.stopped||!context)return;
    const config=await this.readConfig();const now=this.now(),seconds=Math.floor(now/1000);
    const date = new Date(now);
    const timezone = readWorkspaceTimezone(this.zylosDir);
    const parts = calendarInTimeZone(date, timezone);
    // Retrying cannot fix what makes a commit fail (a large or unreadable file, a full disk) and each retry repeats the work.
    this.daily('daily-memory-commit-state',3,parts,async()=>{
      const output=String(await this.execute(fileURLToPath(new URL('../../zylos-memory/scripts/daily-commit.js',import.meta.url)),30000)??'').trim();
      if(output)this.log(`daily-memory-commit-state: ${output}`);
    },{catchUp:true,recordFailure:true});
    this.daily('model-catalog-refresh-state', 1, parts, async () => {
      const { status, revision, reason } = await this.refresh({ zylosDir: this.zylosDir });
      if (status === 'failed') throw new Error(`Model catalog refresh failed: ${reason}`);
      this.log(`model-catalog-refresh-state: ${status} (revision ${revision})`);
    }, { catchUp: true, recordFailure: true });
    if (!context.transition && dreamEnabled(config)) {
      this.daily('daily-memory-dream-state', Number(config.memory_dream_hour ?? 8), parts, async () => {
        const output = await this.execute(fileURLToPath(new URL('../../zylos-memory/scripts/dream.js', import.meta.url)), undefined, {
          args: [parts.date], signal: this.dreamAbort.signal, env: systemSendEnvironment({ ...process.env, ZYLOS_DIR: this.zylosDir }),
        });
        if (output?.trim()) this.log(`daily-memory-dream-state: ${output.trim()}`);
      }, { catchUp: true, recordFailure: true });
    }
    if(context.transition || context.configuration?.legacy)return;
    const dailyDue=(id,hour)=>parts.hour>=hour && this.state(id)?.last_date!==parts.date && !this.pending.has(id);
    const upgradeDue=enabled(config.upgrade_check_enabled,true) && dailyDue('upgrade-check-state',6);
    const dailyUpgradeDue=enabled(config.daily_upgrade_enabled,false) && dailyDue('daily-upgrade-state',5);
    const quotas=await this.#accountQuotas();
    const targets = (await this.listHealthTargets()).filter(({ runtime }) => quotas.has(runtime));
    const keys = new Set(targets.map(healthKey));
    const multiple = new Set(targets.filter(({ credential }) => credential !== BUILTIN_CREDENTIAL).map(({ runtime }) => runtime));
    for (const key of this.monitors.keys()) {
      if (!keys.has(key) && !this.pending.has('usage:' + key)) this.monitors.delete(key);
    }
    const usageDue=targets.flatMap(target=>{
      const key = 'usage:' + healthKey(target);
      if(this.pending.has(key))return [];
      const monitor=this.monitor(target,config,parts.hour,quotas.get(target.runtime));
      const sample=monitor.isMonitorEnabled() && seconds-monitor.getLastMonitorRunAt()>=monitor.options.checkIntervalSec;
      const alert=monitor.isAlertEnabled() && seconds-monitor.getLastAlertRunAt()>=number(config.usage_alert_interval,3600);
      return sample||alert?[{target,key,monitor,sample,alert}]:[];
    });
    if(!upgradeDue && !dailyUpgradeDue && !usageDue.length)return;
    if (upgradeDue || dailyUpgradeDue) {
      const target = await this.resolveHealthTarget('origin');
      const health = await this.readHealth(target);
      if (health && !health.unreadable && (health.missing || health.health === 'ok')) {
        if (upgradeDue) this.daily('upgrade-check-state', 6, parts, () => this.execute(fileURLToPath(new URL('./upgrade-check.js', import.meta.url)), 300000), { catchUp: true });
        if (dailyUpgradeDue) {
          const rt = await findRuntime(target.runtime);
          const prompt = rt?.install.dailyUpgradePrompt;
          if (prompt && prompt !== UNSUPPORTED) {
            this.daily('daily-upgrade-state', 5, parts, () => this.control(prompt), { catchUp: true });
          }
        }
      }
    }
    const scans = new Map();
    for (const { target, key, monitor, sample, alert } of usageDue) {
      const { runtime, credential } = target;
      const account = await this.readHealth(target);
      if (account.unreadable || (!account.missing && account.health !== 'ok')) continue;
      if (!monitor.canRunTask() || (!sample && (!alert || !monitor.canRunTask({ activeHoursOnly: true })))) continue;
      const credentialLabel = multiple.has(runtime)
        ? (target.name ?? (credential === BUILTIN_CREDENTIAL ? 'Built-in' : credential)) + ' (' + runtime + ')'
        : undefined;
      this.schedule(key, async () => {
        if (!scans.has(runtime)) scans.set(runtime, Promise.resolve().then(() => this.readUsage(runtime)));
        const limits = (await scans.get(runtime)).get(credential) ?? null;
        const options = { currentTime: seconds, limits, credentialLabel };
        return sample ? monitor.runMonitor(options) : monitor.runAlert(options);
      });
    }
  }
  async stop(){this.stopped=true;this.dreamAbort.abort();await Promise.allSettled([...this.pending.values()]);}
}
