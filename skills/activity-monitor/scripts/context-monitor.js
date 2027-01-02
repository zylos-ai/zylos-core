#!/usr/bin/env node
import { loadCoreModule } from './core-modules.js';
/** Publish the native statusLine sample with its producing run identity. */
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from './is-main-module.js';

const { DEFAULT_RUNTIME } = await loadCoreModule('runtime/descriptors.js');
const { findHookCapabilities } = await loadCoreModule('runtime/hook-capabilities.js');
const { UNSUPPORTED } = await loadCoreModule('runtime/contract.js');
const { runDirFromEnv, RUN_FILES, hookErrorLogPath } = await loadCoreModule('session-group-paths.js');

function failureIdentity(env) {
  try {
    const location = runDirFromEnv(env);
    const runId = typeof env.ZYLOS_RUN_ID === 'string' && env.ZYLOS_RUN_ID.trim()
      ? env.ZYLOS_RUN_ID : null;
    if (location.kind === 'legacy' || !runId) return { sessionGroup: 'unknown', runId: 'unknown' };
    return { sessionGroup: location.sessionGroup ?? 'origin', runId };
  } catch {
    return { sessionGroup: 'unknown', runId: 'unknown' };
  }
}

function appendPublicationFailure(env = process.env, now = Date.now()) {
  const identity = failureIdentity(env);
  const file = hookErrorLogPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${new Date(now).toISOString()} session_group=${JSON.stringify(identity.sessionGroup)} run_id=${JSON.stringify(identity.runId)} statusline: invalid sample or publication failure\n`);
}

export async function publishContextSample(raw, { env = process.env, now = Date.now() } = {}) {
  const status = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!status || typeof status !== 'object' || Array.isArray(status)) throw new Error('Invalid statusLine sample');
  const location = runDirFromEnv(env);
  let id = DEFAULT_RUNTIME;
  let launchConfig;
  try {
    launchConfig = JSON.parse(env.ZYLOS_MODEL_CONFIG);
    id = launchConfig?.runtime || DEFAULT_RUNTIME;
  } catch { /* Keep the default for malformed optional metadata. */ }
  const runtime = await findHookCapabilities(id);
  const statusLine = runtime?.context.statusLine;
  if (!statusLine || statusLine === UNSUPPORTED) throw new Error('Unsupported statusLine runtime');
  const sample = statusLine.normalize({ ...status });
  if (location.kind === 'legacy') {
    // Pre-upgrade sessions have no authoritative run identity. Keep the native
    // sample at the legacy path without claiming a versioned run envelope.
    delete sample.zylos;
  } else {
    if (typeof env.ZYLOS_RUN_ID !== 'string' || !env.ZYLOS_RUN_ID.trim()) {
      throw new Error('Missing statusLine run identity');
    }
    sample.zylos = { v: 1, runId: env.ZYLOS_RUN_ID, sessionGroup: location.sessionGroup ?? 'origin', capturedAt: now };
    if (!launchConfig || Array.isArray(launchConfig) || typeof launchConfig.runtime !== 'string') {
      sample.zylos.credential = null;
    } else if (Object.hasOwn(launchConfig, 'credential')) {
      sample.zylos.credential = launchConfig.credential;
    }
  }
  fs.mkdirSync(location.dir, { recursive: true });
  const file = path.join(location.dir, RUN_FILES.STATUSLINE);
  const temporary = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(sample));
  fs.renameSync(temporary, file);
  return sample;
}

if (isMainModule(import.meta.url)) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', async () => {
    try { if (input.trim()) await publishContextSample(input); }
    catch (error) {
      try { appendPublicationFailure(); } catch {}
    }
  });
}
