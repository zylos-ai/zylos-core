import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { loadCoreModule } from '../../comm-bridge/scripts/router/core-modules.js';
import { runApprovedScript } from '../../comm-bridge/scripts/c4-channel-hooks.js';
import { estimateTokens, fitToBudget, DEFAULT_SHARD_BUDGET } from './shard-registry.js';

const { readComponentHook } = await loadCoreModule('component-hook-declarations.js');
const { authorizeComponentHook } = await loadCoreModule('component-hook-approvals.js');
const SHARD_CLEANUP_MS = 500;
const { loadComponents } = await loadCoreModule('components.js');

export function parseSessionStartOutput(stdout) {
  let output;
  try { output = JSON.parse(stdout); } catch { /* Reject malformed JSON below. */ }
  if (output?.version !== 1 || typeof output.text !== 'string' || Object.keys(output).length !== 2) {
    throw Object.assign(new Error('SessionStart hook returned invalid output'), { code: 'HOOK_INVALID_OUTPUT' });
  }
  return output.text;
}

export async function emitComponentHook(root, declaration, payload, {
  env = process.env, timeoutMs = 5000, deadline, signal, run,
} = {}) {
  const group = env.ZYLOS_SESSION_GROUP ?? 'origin';
  const approval = authorizeComponentHook(root, declaration, group);
  if (!approval) return '';
  if (!approval.entry) return approval.text;
  const context = { component: declaration.component, session_group: group };
  for (const key of ['session_id', 'source']) {
    if (typeof payload?.[key] === 'string' && payload[key]) context[key] = payload[key];
  }
  const input = {
    version: 1, hook_event_name: 'SessionStart', hook_id: declaration.hookId,
    request_id: randomUUID(), invocation_id: randomUUID(), context,
  };
  return parseSessionStartOutput(await runApprovedScript(root, approval, input, {
    timeoutMs: Math.min(approval.timeoutMs, timeoutMs),
    deadline: deadline === undefined ? undefined : deadline - SHARD_CLEANUP_MS, signal, run,
  }));
}

export async function emitRegisteredComponentHooks(root, payload, {
  env = process.env, run, log = console.error, deadline, signal,
} = {}) {
  const components = loadComponents(path.join(root, '.zylos', 'components.json'));
  const skillsDir = path.join(root, '.claude', 'skills');
  // Preserve the shared five-second cap when invoked outside shard mode.
  const hookDeadline = Math.min(deadline ?? Infinity, performance.now() + 5000 + SHARD_CLEANUP_MS);
  let output = '';
  for (const component of Object.keys(components ?? {}).sort()) {
    const remaining = hookDeadline - SHARD_CLEANUP_MS - performance.now();
    if (remaining <= 0) break;
    try {
      const declaration = readComponentHook(component, 'session_start', skillsDir);
      if (!declaration) continue;
      const text = await emitComponentHook(root, declaration, payload, { env, deadline: hookDeadline, signal, run });
      if (!text) continue;
      const available = {
        maxChars: DEFAULT_SHARD_BUDGET.maxChars - output.length - 2,
        maxTokens: DEFAULT_SHARD_BUDGET.maxTokens - estimateTokens(output) - 2,
      };
      output += (output ? '\n\n' : '') + fitToBudget(text, available).text;
      if (available.maxChars <= text.length || available.maxTokens <= estimateTokens(text)) break;
    } catch (error) {
      log(`[session-start] ${component}: ${error.code ?? 'HOOK_EXEC_FAILED'} ${error.message}`);
    }
  }
  return output;
}
