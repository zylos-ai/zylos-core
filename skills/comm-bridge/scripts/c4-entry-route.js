import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveCoreConfigModule } from './core-config-loader.js';
import { ACTIVITY_MONITOR_DIR } from './c4-config.js';
import { getModeTransition } from './c4-db.js';

const { resolveHealthTarget, readRuntimeHealth } = await import(
  pathToFileURL(path.join(path.dirname(resolveCoreConfigModule()), 'session-state-reader.js')).href);

export function validRouteResponse(response, request) {
  if (!response || response.version !== 2 || response.type !== request.type || response.requestId !== request.requestId ||
      response.recovered !== true || response.decision !== 'pending' ||
      typeof response.runtime !== 'string' || !response.runtime ||
      !['ok', 'rate_limited', 'auth_failed', 'unavailable'].includes(response.health) ||
      typeof response.reason !== 'string' || typeof response.transitionHold !== 'boolean') return false;
  return response.auth === undefined;
}

export function ipcRoute(request, { socketPath = path.join(ACTIVITY_MONITOR_DIR, 'am.sock'), timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = '', settled = false;
    const settle = (fn, value) => { if (!settled) { settled = true; socket.destroy(); fn(value); } };
    const parse = () => {
      const end = data.indexOf('\n');
      if (end < 0) return;
      try { settle(resolve, JSON.parse(data.slice(0, end))); }
      catch { settle(reject, new Error('Invalid route JSON')); }
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', chunk => { data += chunk; parse(); });
    socket.on('end', () => { parse(); if (!settled) settle(reject, new Error('Incomplete route response')); });
    socket.on('timeout', () => settle(reject, new Error('Route timeout')));
    socket.on('error', error => settle(reject, error));
  });
}

export async function fallbackFileRoute(request, dependencies = {}) {
  const transition = dependencies.getModeTransition ?? getModeTransition;
  const resolve = dependencies.resolveHealthTarget ?? resolveHealthTarget;
  const readHealth = dependencies.readRuntimeHealth ?? readRuntimeHealth;
  const diagnostic = dependencies.diagnostic ?? console.error;
  const pending = (runtime = 'unknown', extra = {}) => ({ decision: 'pending', recovered: true,
    runtime, health: 'unavailable', reason: 'router_unavailable', transitionHold: false, fallback: true, ...extra });
  try {
    if (transition()) return pending('unknown', { transitionHold: true });
  } catch { diagnostic('route fallback: mode transition read failed'); return pending(); }
  let target;
  try { target = await resolve(request.sessionGroup); }
  catch { target = null; }
  const runtime = target?.runtime;
  if (runtime === 'unknown' || !runtime) {
    diagnostic('route fallback: target runtime unknown'); return pending('unknown', { observation: 'runtime_unknown' });
  }
  let status;
  try { status = await readHealth(runtime, target.credential); }
  catch { status = { unreadable: true }; }
  if (!status || status.missing || status.unreadable) {
    diagnostic(`route fallback: ${runtime} health record missing or unreadable`);
    return pending(runtime, { observation: 'health_record_missing' });
  }
  const health = status.publicHealth;
  if (!['ok', 'rate_limited', 'auth_failed', 'unavailable'].includes(health)) {
    return pending(runtime, { observation: 'health_record_unknown' });
  }
  return pending(runtime, { health, reason: status.reason || health });
}

export async function queryRoute(request, dependencies = {}) {
  try {
    const response = await (dependencies.ipcRoute ?? ipcRoute)(request);
    if (!validRouteResponse(response, request)) throw new Error('Invalid route response');
    return response;
  } catch { return (dependencies.fallbackFileRoute ?? fallbackFileRoute)(request, dependencies); }
}
