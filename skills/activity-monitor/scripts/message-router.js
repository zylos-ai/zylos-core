import { loadCoreModule } from './core-modules.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { messageForStatus } from '../../comm-bridge/scripts/status-notice-templates.js';
import { runtimeRoot } from './runtime-generation.js';
import { normalizeHealth, recoveryEligibility } from './runtime-health.js';
const { assertSessionGroup } = await loadCoreModule('session-group-paths.js');
const { RUNTIME, healthTarget, healthFileName, recordCredential } = await loadCoreModule('runtime-credential.js');

export const PROBE_CACHE_TTL_MS = 30000;
export const ROUTE_PROBE_TIMEOUT_MS = 25000;
export const messageForRoute = ({ health, reason }) => messageForStatus({ health, reason });
const runtimeValid = runtime => typeof runtime === 'string' && RUNTIME.test(runtime);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
export const validAuthCompletedRequest = request => object(request) && request.version === 1
  && request.type === 'auth_completed' && typeof request.requestId === 'string' && request.requestId.length > 0
  && runtimeValid(request.runtime) && request.runtime !== 'unknown' && recordCredential(request) !== null;
export function validRouteRequest(request) {
  if (!object(request) || request.version !== 2 || request.type !== 'route'
      || typeof request.requestId !== 'string' || !request.requestId || typeof request.noReply !== 'boolean'
      || !Number.isSafeInteger(request.receivedAt)) return false;
  if (!Object.hasOwn(request, 'channel') || !Object.hasOwn(request, 'endpoint')
      || !Object.hasOwn(request, 'componentName') || !Object.hasOwn(request, 'sessionGroup')) return false;
  if (request.channel !== null && typeof request.channel !== 'string') return false;
  if (request.endpoint !== null && typeof request.endpoint !== 'string') return false;
  if (request.componentName !== null && typeof request.componentName !== 'string') return false;
  if (request.sessionGroup !== null) { try { assertSessionGroup(request.sessionGroup); } catch { return false; } }
  return (request.coreSide === undefined || typeof request.coreSide === 'boolean') && (request.coreSide !== true || request.coreSource === 'scheduler');
}

export class MessageRouter {
  constructor({ healthCoordinator, resolveHealthTarget, getModeTransition = () => null,
    checkAuth, requestProbe, cacheDirectory = path.join(runtimeRoot(), 'activity-monitor', 'message-router-probe-cache'),
    log = () => {}, now = Date.now } = {}) {
    if (!healthCoordinator || !resolveHealthTarget) throw new Error('MessageRouter requires runtime health and target resolution');
    Object.assign(this, { healthCoordinator, resolveHealthTarget, getModeTransition, checkAuth, requestProbe, cacheDirectory, log, now });
  }
  cachePath(target) { return path.join(this.cacheDirectory, healthFileName(healthTarget(target.runtime, target.credential))); }
  clearLegacyCache(file = path.join(runtimeRoot(), 'activity-monitor', 'message-router-probe-cache.json')) {
    try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') this.log(`Cannot clear old probe cache: ${error.message}`); }
  }
  async route(request) {
    if (!validRouteRequest(request)) throw Object.assign(new Error('Invalid route request'), { code: 'invalid_request' });
    if (await this.getModeTransition()) return this.decision(request, 'unknown', { health: 'unavailable', reason: 'transition_open', decision: 'pending', transitionHold: true });
    const resolution = await this.resolveHealthTarget(request.sessionGroup);
    const runtime = resolution?.runtime;
    if (!runtimeValid(runtime) || runtime === 'unknown') {
      this.log('MessageRouter: target runtime is unknown');
      return this.decision(request, 'unknown', { health: 'unavailable', reason: 'runtime_unknown', observation: 'runtime_unknown', decision: 'pending' });
    }
    return this.recoverRuntime(request, resolution);
  }
  async notifyAuthCompleted(request) {
    if (!validAuthCompletedRequest(request)) {
      throw Object.assign(new Error('Invalid authentication notification'), { code: 'invalid_request' });
    }
    if (!await this.getModeTransition()) await this.recoverRuntime({ ...request, noReply: false }, healthTarget(request.runtime, request.credential));
  }
  async recoverRuntime(request, target) {
    const { runtime } = target;
    let state = this.healthCoordinator.store(target).read();
    if (!state) return this.decision(request, runtime, { health: 'ok', reason: 'ok', decision: 'pending', observation: 'health_record_missing' });
    const rawHealth = state.health ?? 'ok';
    let health = normalizeHealth(rawHealth);
    let reason = this.reason(state);
    if (health === 'ok') { this.clearCache(target); return this.decision(request, runtime, { health, reason, decision: 'pending' }); }
    if (health === 'auth_failed') return this.authDecision(request, target, state);
    let accelerated = false;
    if (!request.noReply) {
      accelerated = await this.healthCoordinator.notifyUserMessage(target, { force: request.type === 'auth_completed' });
    }
    if (accelerated) this.clearCache(target);
    const cache = !accelerated && this.readNegativeCache(target);
    const gate = recoveryEligibility(this.healthCoordinator.store(target).read(), { runtime, cache, nowMs: this.now() });
    const probe = gate.eligible ? await this.awaitBudget(Promise.resolve().then(() => this.requestProbe?.(target))) : null;
    state = this.healthCoordinator.store(target).read();
    health = normalizeHealth(state.health ?? rawHealth); reason = this.reason(state);
    if (health === 'ok') { this.clearCache(target); return this.decision(request, runtime, { health, reason, decision: 'pending' }); }
    if (health === 'auth_failed') return this.authDecision(request, target, state);
    // No eligible scene means no probe took place. Keep input acceleration
    // available for the dispatcher to register a launch in its next scheduling round.
    if (gate.eligible && !probe?.noTarget) this.writeNegativeCache(target, health, reason);
    return this.decision(request, runtime, { health, reason, decision: 'pending', ...(gate.code === 'probe_cache' ? { cacheHit: true } : {}) });
  }
  async authDecision(request, target, state) {
    const { runtime } = target;
    const health = 'auth_failed'; const reason = this.reason(state);
    if (request.type === 'auth_completed') {
      await this.awaitBudget(Promise.resolve(this.checkAuth?.(target)));
    } else if (!request.coreSide && (!request.noReply || request.componentName)) {
      void Promise.resolve().then(() => this.checkAuth?.(target, { background: true }))
        .catch(error => this.log(`MessageRouter: authentication check failed: ${error.message}`));
    }
    return this.decision(request, runtime, { health, reason, decision: 'pending' });
  }
  reason(state) { return state.reason || normalizeHealth(state.health); }
  decision(request, runtime, result) {
    return { version: request.version, type: 'route', requestId: request.requestId, runtime,
      health: result.health, reason: result.reason || normalizeHealth(result.health), recovered: true, transitionHold: false, ...result };
  }
  async awaitBudget(promise) {
    let timer;
    try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), ROUTE_PROBE_TIMEOUT_MS); })]); }
    finally { clearTimeout(timer); }
  }
  readNegativeCache(target) {
    try { return JSON.parse(fs.readFileSync(this.cachePath(target), 'utf8')); }
    catch { return null; }
  }
  writeNegativeCache(target, health, reason) {
    const { runtime } = target;
    const file = this.cachePath(target); const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      const createdAt = this.now(); fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ version: 2, runtime, health, reason, recovered: false,
        userMessage: messageForRoute({ health, reason }), createdAt, expiresAt: createdAt + PROBE_CACHE_TTL_MS, probeStartedAt: createdAt }));
      fs.renameSync(tmp, file);
    } catch (error) { try { fs.unlinkSync(tmp); } catch {} this.log(`MessageRouter: cache write failed: ${error.message}`); }
  }
  clearCache(target) { try { fs.unlinkSync(this.cachePath(target)); } catch (error) { if (error.code !== 'ENOENT') this.log(`MessageRouter: cache clear failed: ${error.message}`); } }
}
