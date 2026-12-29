import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { loadCoreModule } from './router/core-modules.js';
import { resolveCoreConfigModule } from './core-config-loader.js';
import { sendError } from './c4-send-args.js';
import { runHookProcess } from './c4-hook-process.js';
import { normalizeHookMessage, validateHookOutput } from './c4-content-schema.js';

const { readHookMetadata, readComponentHook } = await loadCoreModule('component-hook-declarations.js');
const { authorizeComponentHook } = await loadCoreModule('component-hook-approvals.js');
const { assertTransactionAdmission, upgradeInProgress, UPGRADE_BLOCKED_EXIT } = await loadCoreModule('sandbox/admission.js');
const { zylosRoot } = await loadCoreModule('session-group-paths.js');

export function readChannelHookMetadata(channel, { skillsDir } = {}) {
  return readHookMetadata(channel, skillsDir);
}

export function readBeforeSendHook(channel, { skillsDir } = {}) {
  return readComponentHook(channel, 'before_send', skillsDir);
}

export async function runApprovedScript(root, approval, input, {
  run = runHookProcess, timeoutMs = approval.timeoutMs, deadline = Infinity, signal,
} = {}) {
  const { componentHookProcess } = await loadCoreModule('sandbox/runner.js');
  const { sandboxed, ...processOptions } = componentHookProcess(root, approval);
  const serialized = JSON.stringify(input);
  const remaining = Math.min(timeoutMs, deadline - performance.now());
  if (signal?.aborted || remaining <= 0) throw sendError('HOOK_TIMEOUT', 'Component hook timed out');
  const result = await run({ ...processOptions, input: serialized, timeoutMs: remaining,
    ...(signal && { signal }) });
  return readHookOutput(result, sandboxed);
}

function readHookOutput(result, sandboxed = false) {
  if (result.timedOut) throw sendError('HOOK_TIMEOUT', 'Component hook timed out');
  if (result.outputTooLarge) throw sendError('HOOK_INVALID_OUTPUT', 'Component hook output exceeds 1 MiB');
  if (sandboxed && result.exitCode === UPGRADE_BLOCKED_EXIT) throw upgradeInProgress();
  if (result.error || result.exitCode !== 0 || result.signal) {
    throw sendError('HOOK_EXEC_FAILED', 'Component hook execution failed');
  }
  return result.stdout;
}

export function parseBeforeSendOutput(stdout) {
  const invalid = () => { throw sendError('HOOK_INVALID_OUTPUT', 'BeforeSend hook returned invalid output'); };
  let output;
  try { output = JSON.parse(stdout); } catch { invalid(); }
  if (!validateHookOutput(output)) invalid();
  return output.decision === 'abort'
    ? { ...output, message: normalizeHookMessage(output.message) }
    : output;
}

function available(value) { return typeof value === 'string' && value.trim() !== ''; }

async function existingContext(channel, env, group) {
  const context = { component: channel };
  if (available(group)) context.session_group = group;
  if (available(env.ZYLOS_RUN_ID)) context.run_id = env.ZYLOS_RUN_ID;
  try {
    const runtime = JSON.parse(env.ZYLOS_MODEL_CONFIG).runtime;
    if (available(runtime)) context.runtime = runtime;
  } catch { /* Optional launch context is unavailable outside a managed run. */ }
  const { findRuntime, SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/index.js');
  const { UNSUPPORTED } = await loadCoreModule('runtime/contract.js');
  const runtimes = context.runtime ? [await findRuntime(context.runtime)] : await Promise.all(SUPPORTED_RUNTIMES.map(findRuntime));
  const candidates = runtimes
    .filter(runtime => runtime && runtime.hooks.sessionIdEnv !== UNSUPPORTED)
    .map(runtime => env[runtime.hooks.sessionIdEnv])
    .filter(available);
  if (candidates.length === 1) context.session_id = candidates[0];
  return context;
}

/** The bundled Dashboard validator is a Core control, independent of component declarations. */
export async function runBeforeSendHook(request, content, { skillsDir, env = process.env, run = runHookProcess,
  group = env.ZYLOS_SESSION_GROUP, bundledDashboard = false } = {}) {
  const root = zylosRoot(env);
  assertTransactionAdmission(root, request.channel);
  const declaration = readBeforeSendHook(request.channel, { skillsDir });
  const approval = declaration && authorizeComponentHook(root, declaration, group);
  if (!approval && !bundledDashboard) return null;
  if ((request.endpoint !== null && typeof request.endpoint !== 'string') || typeof content !== 'string' ||
      (request.groupName !== undefined && typeof request.groupName !== 'string') ||
      (request.wholeGroup !== undefined && typeof request.wholeGroup !== 'boolean')) {
    throw sendError('INVALID_ARGS', 'Invalid BeforeSend request content or options');
  }
  const options = {};
  if (request.groupName !== undefined) options.groupName = request.groupName;
  if (request.wholeGroup !== undefined) options.wholeGroup = request.wholeGroup;
  const context = await existingContext(request.channel, env, group);
  const packet = (hookId, currentContent) => ({
    version: 1, hook_event_name: 'BeforeSend', hook_id: hookId,
    request_id: randomUUID(), invocation_id: randomUUID(),
    request: { channel: request.channel, endpoint: request.endpoint, content: currentContent, options },
    context,
  });
  let output;
  if (approval) {
    output = parseBeforeSendOutput(await runApprovedScript(root, approval, packet(approval.hookId, content), { run }));
    if (output.decision === 'abort') throw sendError('HOOK_ABORTED', output.message);
  }
  if (bundledDashboard) {
    const directory = path.resolve(path.dirname(resolveCoreConfigModule()), '../../skills/dashboard');
    const input = JSON.stringify(packet('dashboard.content', output?.content ?? content));
    const result = await run({ command: process.execPath, args: [path.join(directory, 'scripts/send-hook.js')],
      input, timeoutMs: 1500, cwd: directory, env });
    const dashboardOutput = parseBeforeSendOutput(readHookOutput(result));
    if (dashboardOutput.decision === 'abort') throw sendError('HOOK_ABORTED', dashboardOutput.message);
  }
  return output;
}
