import { HealthStore } from './health-store.js';
import { safeHealthReason } from './health-evidence.js';
import { parseSessionGroup } from '../../comm-bridge/scripts/c4-session-group.js';

import { loadCoreModule } from './core-modules.js';
const { RUNTIME, credentialOf, healthKey, healthTarget, sameTarget, sceneTarget } = await loadCoreModule('runtime-credential.js');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST = /^sa-\d+-[0-9a-f]{12}$/;
const RESTRICTED = new Set(['rate_limited', 'unavailable', 'recovering', 'down']);
export const recoveryBackoff = n => n <= 0 ? 0 : Math.min(3600, 60 * 5 ** (n - 1));
export const normalizeHealth = health => ['ok', 'rate_limited', 'auth_failed'].includes(health) ? health : 'unavailable';

/** One recovery gate for registration, background demand and inbound routing. */
export function recoveryEligibility(state, { runtime, cache = null, nowMs = Date.now(), continuingAttempt = false } = {}) {
  if (state.health === 'ok') return { eligible: false, code: 'not_restricted' };
  if (state.health === 'auth_failed') return { eligible: false, code: 'auth_blocked' };
  if (!RESTRICTED.has(state.health)) return { eligible: false, code: 'invalid_request' };
  const budget = state.scheduling ?? {}, now = Math.floor(nowMs / 1000);
  if (state.health === 'rate_limited' && budget.cooldownUntil > now) {
    return { eligible: false, code: 'rate_limit_cooldown', notBefore: budget.cooldownUntil * 1000 };
  }
  const health = normalizeHealth(state.health), reason = state.reason || health;
  if (cache?.version === 2 && cache.runtime === runtime && cache.recovered === false && cache.health === health &&
      cache.reason === reason && cache.expiresAt > nowMs) {
    return { eligible: false, code: 'probe_cache', notBefore: cache.expiresAt };
  }
  const down = state.health === 'down';
  const last = (down ? budget.lastDownCheckAt : budget.lastRecoveryAt) || 0;
  const accelerated = (budget.lastUserMessageRecoveryAt || 0) > last;
  const due = last + (down ? 3600 : recoveryBackoff(budget.restartFailureCount || 0));
  const confirmingRateLimit = state.health === 'rate_limited' && continuingAttempt;
  if (!confirmingRateLimit && !accelerated && now < due) {
    return { eligible: false, code: down ? 'down_retry_interval' : 'attempt_backoff', notBefore: due * 1000 };
  }
  return { eligible: true, accelerated };
}

/** Return matching facts only after both observations identify the same run. */
export function classifyRecoveryResult({ runtime, runId, current, terminal, matches = {} }) {
  if (!current || current.runtime !== runtime || current.runId !== runId || terminal === 'STALE_TARGET') return 'stale';
  if (terminal === 'done') return 'ok';
  if (!['failed','timeout','cancelled','superseded'].includes(terminal)) return 'pending';
  if (matches.rateLimit?.detected) return 'rate_limited';
  if (matches.authFailure?.detected) return 'auth_error';
  return 'other';
}

/** Rebuilt every tick; a failed authoritative read propagates, never becomes empty. */
export async function aggregateHealthDemand({ mode, pendingGroups, fences = [], resolveHealthTarget, baselineTarget }) {
  const result = new Map();
  const blocked = new Set(fences.map(row => row.sessionGroup));
  if (blocked.has('*')) return result;
  for (const item of pendingGroups) {
    const group = mode === 'single' ? 'origin' : item.sessionGroup;
    if (blocked.has(group)) continue;
    const target = mode === 'single' ? baselineTarget : await resolveHealthTarget(group);
    if (!RUNTIME.test(target.runtime)) throw new Error('Invalid resolved runtime');
    const key = healthKey(target);
    if (!result.has(key)) result.set(key, { target, groups: new Set() });
    result.get(key).groups.add(group);
  }
  return result;
}

/** Runtime health writes share one serial section, including hook and budget writes. */
export class RuntimeHealthCoordinator {
  constructor({ zylosDir, now = Date.now, resolveHealthTarget, listScenes,
    probeInFlight = () => false, readNegativeCache = () => null, clearNegativeCache = () => {},
    freezeNotice, checkAuth, log = () => {}, createStore } = {}) {
    Object.assign(this, { zylosDir, now, resolveHealthTarget, listScenes, probeInFlight,
      readNegativeCache, clearNegativeCache, freezeNotice, checkAuth, log });
    this.createStore = createStore ?? (target => new HealthStore({ target, zylosDir, now, freezeNotice, log }));
    this.stores = new Map();
    this.queues = new Map();
    this.associations = new Map();
    this.authRecoveries = new Map();
  }
  registeredAttempt(target) {
    const attempt = this.associations.get(healthKey(target));
    return attempt ? { ...attempt } : null;
  }
  store(target) {
    const validated = healthTarget(target?.runtime, credentialOf(target));
    const key = healthKey(validated);
    if (!this.stores.has(key)) this.stores.set(key, this.createStore(validated));
    return this.stores.get(key);
  }
  async serial(target, operation) {
    const key = healthKey(healthTarget(target?.runtime, credentialOf(target)));
    const previous = this.queues.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    this.queues.set(key, pending);
    pending.finally(() => { if (this.queues.get(key) === pending) this.queues.delete(key); }).catch(() => {});
    return pending;
  }
  restore(target) {
    return this.serial(target, () => {
      const store = this.store(target), state = store.read();
      if (state.health === 'rate_limited' && state.scheduling.cooldownUntil > 0 && state.scheduling.cooldownUntil <= Math.floor(this.now() / 1000)) {
        state.scheduling.cooldownUntil = 0;
        store.write(state);
      }
      return state;
    });
  }
  registerStartAttempt(request) {
    const envelope = {version:1,type:'start_attempt',requestId:typeof request?.requestId === 'string' ? request.requestId : null};
    const reject = (code, notBefore) => ({...envelope,ok:false,code,...(notBefore === undefined ? {} : {notBefore})});
    if (request?.version !== 1 || request.type !== 'start_attempt' || !REQUEST.test(request.requestId) ||
        typeof request.runtime !== 'string' || !RUNTIME.test(request.runtime) || !UUID.test(request.runId) ||
        !parseSessionGroup(request.sessionGroup)) return Promise.resolve(reject('invalid_request'));
    let target;
    try {
      target = healthTarget(request.runtime, credentialOf(request));
    } catch (error) {
      if (error.code !== 'CREDENTIAL_INVALID') throw error;
      return Promise.resolve(reject('invalid_request'));
    }
    return this.serial(target, async () => {
      let resolved;
      try { resolved = await this.resolveHealthTarget(request.sessionGroup); }
      catch (error) {
        if (error.code === 'CREDENTIAL_INVALID') return reject('invalid_request');
        throw error;
      }
      if (!sameTarget(resolved, target)) return reject('invalid_request');
      const store = this.store(target);
      let state;
      try { state = store.read(); } catch { return {...envelope,ok:true,result:'not_restricted'}; }
      if (state.health === 'ok') return {...envelope,ok:true,result:'not_restricted'};
      if (state.health === 'auth_failed') return reject('auth_blocked');
      if ((await this.listScenes()).some(scene => sameTarget(sceneTarget(scene), target))) return reject('scene_present');
      if (await this.probeInFlight(target)) return reject('probe_inflight');
      const nowMs = this.now(), now = Math.floor(nowMs / 1000);
      const cache = await this.readNegativeCache(target, state);
      const gate = recoveryEligibility(state, { runtime: target.runtime, cache, nowMs });
      if (!gate.eligible) return reject(gate.code, gate.notBefore);
      const next = structuredClone(state);
      if (state.health === 'down') next.scheduling.lastDownCheckAt = now;
      else { next.scheduling.restartFailureCount++; next.scheduling.lastRecoveryAt = now; }
      try { store.write(next); } catch { return reject('health_write_failed'); }
      this.associations.set(healthKey(target), {sessionGroup:request.sessionGroup,runId:request.runId});
      return {...envelope,ok:true,result:'registered',reason:gate.accelerated ? 'user_message' : 'recovery_due'};
    });
  }
  notifyUserMessage(target) {
    return this.serial(target, async () => {
      const store = this.store(target), state = store.read(), now = Math.floor(this.now() / 1000);
      if (state.health === 'ok' || now - state.scheduling.lastUserMessageRecoveryAt < 60) return false;
      const budget = state.scheduling;
      budget.lastUserMessageRecoveryAt = now;
      if (state.health === 'unavailable' || state.health === 'recovering') { budget.restartFailureCount = 0; budget.lastRecoveryAt = 0; }
      else if (state.health === 'down') budget.lastDownCheckAt = 0;
      else if (state.health === 'rate_limited') budget.cooldownUntil = 0;
      store.write(state);
      if (state.health === 'unavailable' || state.health === 'recovering') this.associations.delete(healthKey(target));
      await this.clearNegativeCache(target);
      return true;
    });
  }
  async consumeHook(target, event, options) {
    let { confirmed: authConfirmed = false, frozenNotice } = options?.auth ?? {};
    if (!options?.auth && event.event === 'stop_failure' &&
        event.error === 'authentication_failed' && this.checkAuth) {
      frozenNotice = await this.serial(target, () => this.store(target).prepareAuthConfirmation(event, options));
      // Probe outside the writer so concurrent checks can share the in-flight call.
      // The event reader can defer this event until the result is available.
      const confirm = async () => {
        try {
          return (await this.checkAuth(target))?.status === 'failure';
        } catch {
          return false;
        }
      };
      if (frozenNotice !== undefined) {
        if (options?.confirmAuth) {
          options.confirmAuth(confirm, frozenNotice);
          return {status:'awaiting_auth'};
        }
        authConfirmed = await confirm();
      }
    }
    return this.serial(target, () => {
      const store = this.store(target), before = store.read();
      const result = store.consume(event, { ...options, authConfirmed, frozenNotice });
      if (result.status === 'processed' && (result.state.health === 'ok' || result.state.health === 'auth_failed' ||
          (before.health !== 'rate_limited' && result.state.health === 'rate_limited'))) this.associations.delete(healthKey(target));
      if (result.reason === 'hook_failure' && result.state.health === 'auth_failed') this.authRecoveries.delete(healthKey(target));
      return result;
    });
  }
  applyScreenEvidence({target,runId,current,matches,identity}) {
    return this.serial(target, () => {
      if (!current || !sameTarget(sceneTarget(current), target) || current.runId !== runId) return false;
      const store=this.store(target), state=store.read();
      if (state.source === 'hook' && state.session_id === identity?.session_id && state.hook_pid === identity?.claude_pid && !state.hook_ok) return false;
      const now=Math.floor(this.now()/1000);
      if (matches.rateLimit?.detected) {
        if (state.health !== 'ok') return false;
        state.scheduling.restartFailureCount=0;
        state.health='rate_limited';state.reason=safeHealthReason('rate_limited',matches.rateLimit.reason);state.rateLimitActive=true;
        state.scheduling.cooldownUntil=matches.rateLimit.cooldownUntil || now+3600;
        state.scheduling.rateLimitResetTime=matches.rateLimit.resetTime || '';
      } else if (matches.authFailure?.detected) {
        state.health='auth_failed';state.reason='authentication_failed';
      } else return false;
      state.source='screen';state.revision++;store.write(state);this.associations.delete(healthKey(target));
      if(state.health==='auth_failed')this.authRecoveries.delete(healthKey(target));
      return { health: state.health, reason: state.reason };
    });
  }
  markProbeQueued(target) {
    return this.serial(target, () => {
      const store = this.store(target), state = store.read();
      const field = state.health === 'down' ? 'lastDownCheckAt' : 'lastRecoveryAt';
      state.scheduling[field] = Math.floor(this.now() / 1000);
      store.write(state);
    });
  }
  applyProbeResult(input) {
    return this.serial(input.target, () => {
      let classification = classifyRecoveryResult({ ...input, runtime: input.target.runtime });
      if (classification === 'stale' || classification === 'pending') return {classification};
      if (!sameTarget(sceneTarget(input.current), input.target)) return {classification:'stale'};
      const target = input.target, store = this.store(target), state = store.read();
      const currentHook = input.terminal !== 'done' && input.identity && state.source === 'hook' && !state.hook_ok &&
        state.session_id === input.identity.session_id && state.hook_pid === input.identity.claude_pid;
      if(currentHook) classification = state.health === 'rate_limited' ? 'rate_limited' : state.health === 'auth_failed' ? 'auth_error' : 'other';
      if (classification === 'other' && input.waitForIdle && !currentHook) return {classification:'waiting'};
      const hookReason = state.reason;
      const priorHealth = state.health, now = Math.floor(this.now() / 1000), budget = state.scheduling;
      const linked = this.associations.get(healthKey(target))?.runId === input.runId;
      if (classification === 'ok') {
        state.health = 'ok'; state.reason = ''; state.rateLimitActive = false;
        budget.restartFailureCount = 0; budget.cooldownUntil = 0; budget.lastUserMessageRecoveryAt = 0;
        budget.unavailableSince = 0;
        state.recovered = {session_id:input.identity?.session_id ?? state.session_id,revision:state.revision + 1,
          evidence_id:state.evidence_id,screen_fingerprint:input.screenFingerprint ?? null,observed_at:this.now()};
      } else if (classification === 'rate_limited') {
        state.health = 'rate_limited'; state.reason = safeHealthReason('rate_limited', input.matches?.rateLimit?.reason);
        state.rateLimitActive = true;
        if (priorHealth !== 'rate_limited') budget.restartFailureCount = 0;
        const cooldown = input.matches?.rateLimit?.cooldownUntil;
        budget.cooldownUntil = Math.max(budget.cooldownUntil, Number.isSafeInteger(cooldown) && cooldown >= 0 ? cooldown : now + 3600);
        budget.rateLimitResetTime = input.matches?.rateLimit?.resetTime || budget.rateLimitResetTime;
      } else if (classification === 'auth_error') {
        state.health = 'auth_failed'; state.reason = 'authentication_failed';
      } else {
        state.health = 'unavailable'; state.reason = 'runtime_unavailable'; state.rateLimitActive = false;
        if (!linked) budget.restartFailureCount++;
        budget.lastRecoveryAt = now;
        if (!budget.unavailableSince) budget.unavailableSince = now;
      }
      state.revision++;
      state.source = currentHook ? 'hook' : 'recovery';
      if(currentHook) state.reason = hookReason;
      store.write(state);
      if (state.health === 'auth_failed' || state.health === 'ok') this.authRecoveries.delete(healthKey(target));
      if (linked || state.health === 'ok' || state.health === 'auth_failed' || (priorHealth !== 'rate_limited' && state.health === 'rate_limited')) this.associations.delete(healthKey(target));
      return {classification,state,linked};
    });
  }
  noteRunExited(target, runId) {
    return this.serial(target, () => { if (this.associations.get(healthKey(target))?.runId === runId) this.associations.delete(healthKey(target)); });
  }
  beginAuthRecovery(target, checkResult, scenes) {
    return this.serial(target, () => {
      const state = this.store(target).read();
      if (state.health !== 'auth_failed' || checkResult.status !== 'success') return false;
      if (!this.authRecoveries.has(healthKey(target))) this.authRecoveries.set(healthKey(target), scenes.filter(scene => sameTarget(sceneTarget(scene), target)).map(scene => ({...scene})));
      return true;
    });
  }
  authTargets(target) { return (this.authRecoveries.get(healthKey(target)) ?? []).map(scene => ({...scene})); }
  completeAuthRecovery(target, { isGone, hasAuthFence = () => false }) {
    // Lifecycle checks run outside the health queue; no cross-queue lock inversion.
    const targets = this.authRecoveries.get(healthKey(target));
    if (!targets) return Promise.resolve(false);
    return Promise.all(targets.map(async target => await isGone(target) && !await hasAuthFence(target))).then(confirmed => {
      if (confirmed.some(value => !value)) return false;
      return this.serial(target, () => {
        if (this.authRecoveries.get(healthKey(target)) !== targets) return false;
        const store = this.store(target), state = store.read(), now = Math.floor(this.now() / 1000);
        if (state.health !== 'auth_failed') { this.authRecoveries.delete(healthKey(target)); return false; }
        state.health = state.rateLimitActive ? 'rate_limited' : 'ok';
        state.reason = safeHealthReason(state.health, state.reason);
        if (state.health === 'rate_limited') {
          if (state.scheduling.cooldownUntil <= now) state.scheduling.cooldownUntil = 0;
        } else { state.scheduling.restartFailureCount = 0; state.scheduling.cooldownUntil = 0; state.scheduling.lastUserMessageRecoveryAt = 0; state.scheduling.unavailableSince = 0; }
        state.revision++;
        store.write(state);
        this.authRecoveries.delete(healthKey(target));
        this.associations.delete(healthKey(target));
        return true;
      });
    });
  }
}
