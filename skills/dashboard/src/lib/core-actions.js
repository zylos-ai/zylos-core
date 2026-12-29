import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import path from 'node:path';
import { loadCoreModule } from './core-modules.js';
import { interruptSession, loadQueueCancellationStore, validateInterruptBody } from './workbench/stop-all.js';

const { SUPPORTED_RUNTIMES, runtimeDisplayName, runtimeInstallPolicy } = await loadCoreModule('runtime/descriptors.js');
const SWITCH_TIMEOUT_MS = 65_000;
// Leave the normal switch budget available after installation and version verification.
const INSTALL_TIMEOUT_MS = 610_000;
// Allow five minutes for the longest adapter, plus time for observation and restart admission.
const UPGRADE_TIMEOUT_MS = 365_000;

const execute = promisify(execFile);
const isTargetError = code => code === 'STALE_TARGET' || String(code || '').startsWith('TARGET_');
function envelope(text) {
  try { const value = JSON.parse(text.trim()); return typeof value?.ok === 'boolean' ? value : null; } catch { return null; }
}

async function command(file, args, { timeout = 10000 } = {}) {
  try {
    const { stdout } = await execute(file, args, { timeout, maxBuffer: 1024 * 1024 });
    return envelope(stdout || '') || { ok: false, unknown: true, error: { code: 'RESULT_UNKNOWN' } };
  } catch (error) {
    return envelope(error.stdout || '') || { ok: false, unknown: true, error: { code: 'RESULT_UNKNOWN', message: error.message } };
  }
}

async function control(content, target, zylosDir) {
  const script = path.join(zylosDir, '.claude/skills/comm-bridge/scripts/c4-control.js');
  const args = [script, 'enqueue', '--content', content, '--priority', '0', '--bypass-state', '--no-ack-suffix', '--target-run', target.runId, '--json'];
  if (target.sessionGroup !== null) args.push('--group', 'origin');
  if (target.sessionId) args.push('--expected-session', target.sessionId);
  const reply = await command(process.execPath, args);
  if (reply.ok && !Number.isSafeInteger(reply.data?.id)) return { ok: false, unknown: true, error: { code: 'RESULT_UNKNOWN' } };
  return { ...reply, controlId: reply.data?.id ?? null, submission: reply.ok ? 'submitted' : reply.unknown ? 'unknown' : 'rejected', rejectionCode: reply.error?.code ?? null, targetChanged: isTargetError(reply.error?.code), currentRunId: reply.error?.runId ?? null };
}

export function waitForDashboardRestarts(data, sessionMode, log, { modelRuntime, loadCore = loadCoreModule } = {}) {
  if (!data?.waiting) return;
  const groups = data.groups.filter(group => group.restart?.status === 'waiting');
  void loadCore('config-restart.js').then(({ waitForConfigRestart, configRestartMessage }) =>
    Promise.allSettled(groups.map(async group => {
      try {
        const result = await waitForConfigRestart(group, sessionMode, { modelRuntime });
        log(`${group.sessionGroup}: ${configRestartMessage(result)}`);
      } catch (error) { log(group.sessionGroup + ' restart check failed: ' + error.message + '. Configuration saved.'); }
    }))).catch(error => log('Restart checks failed: ' + error.message + '. Configuration saved.'));
}

export async function handleCoreAction(action, body, config, { run = command, runtimeFor, loadCancellationStore = loadQueueCancellationStore, readMode, log = message => process.stderr.write(`[actions switch-runtime] ${message}\n`) } = {}) {
  if (action === 'upgrade-cc') {
    if (!SUPPORTED_RUNTIMES.includes(body?.runtime)) {
      return { ok: false, error: { code: 'RUNTIME_UNSUPPORTED', message: 'Choose a supported runtime for the CLI upgrade.' },
        messageKey: 'result.runtime_upgrade_unsupported' };
    }
    const { resolveCoreDirectory } = await import('./core-modules.js');
    const cli = path.resolve(resolveCoreDirectory(), '..', 'zylos.js');
    const args = [cli, 'runtime', 'upgrade', body.runtime, '--json'];
    if (body.confirmed === true) args.push('--yes');
    const result = await run(process.execPath, args, { timeout: UPGRADE_TIMEOUT_MS });
    if (result.ok && result.data?.result === 'updated') {
      return { ...result, messageKey: 'result.runtime_updated', messageParams: { runtime: runtimeDisplayName(body.runtime) } };
    }
    return result;
  }
  const readSessionMode = readMode ?? (await loadCoreModule('config.js')).readSessionMode;
  const { mode, keyPresent } = readSessionMode();
  const sessionGroup = keyPresent ? 'origin' : null;
  if (body?.sessionGroup !== undefined && body.sessionGroup !== (mode === 'multi' ? 'origin' : null)) return { ok: false, error: 'TARGET_SCOPE_MISMATCH', messageKey: 'result.target_scope_mismatch', message: 'Refresh the Origin target before submitting.' };
  const target = Object.freeze({ sessionGroup, runId: body?.runId, sessionId: body?.sessionId || null });
  if (action === 'interrupt') {
    const input = body ?? {};
    try {
      validateInterruptBody(input);
      const store = await loadCancellationStore(config.zylosDir);
      return await interruptSession(store, 'origin', input, { targetGroup: sessionGroup });
    } catch (error) {
      if (error.statusCode === 400 || error.code === 'INVALID_ARGUMENT') {
        return { ok: false, status: 400, error: { code: error.code, message: error.message } };
      }
      throw error;
    }
  }
  if (action === 'chop-chop') {
    if (typeof target.runId !== 'string' || !target.runId) return { ok: false, error: 'TARGET_REQUIRED', messageKey: 'result.target_required', message: 'Refresh and confirm the current Origin run.' };
    const { nudgeSession } = await loadCoreModule('session-nudge.js');
    const result = await nudgeSession({ enqueue: content => control(content, target, config.zylosDir) });
    if (result.steps.length === 1) return { ...result, messageKey: result.ok ? 'result.interrupt_submitted' : result.unknown ? 'result.control_unknown' : 'result.control_rejected', messageParams: { code: result.rejectionCode || 'unknown' } };
    return { ...result, messageKey: result.ok ? 'result.controls_submitted' : result.targetChanged ? 'result.control_target_changed' : result.unknown ? 'result.control_unknown' : 'result.control_rejected', messageParams: { code: result.rejectionCode || 'unknown', runId: result.currentRunId || 'unknown' }, refreshState: result.targetChanged };
  }
  if (action === 'restart-session') {
    const { submit, lookupRestartRequest } = await loadCoreModule('am-sock-client.js');
    const requestId = crypto.randomUUID();
    const deadlineAt = Date.now() + 10000;
    const request = { version: 1, type: 'manual_restart', requestId, ...(target.runId ? { expectedRunId: target.runId } : {}), ...(target.sessionId ? { expectedSessionId: target.sessionId } : {}) };
    const result = await submit(request, { deadlineAt });
    if (result.kind === 'accepted' || result.kind === 'rejected') {
      const messageKey = keyPresent && !target.runId && result.reply.result === 'already_stopped' ? 'result.restart_wake_requested'
        : keyPresent && result.kind === 'rejected' && result.reply.reason === 'wake_failed' ? 'result.restart_wake_failed'
        : result.kind === 'rejected' ? (result.reply.result === 'stale_target' ? 'result.restart_target_changed' : 'result.restart_rejected')
        : result.reply.result === 'already_stopped' ? 'result.restart_already_stopped'
        : result.reply.result === 'already_accepted' ? 'result.restart_already_accepted' : 'result.restart_accepted';
      return { ok: result.kind === 'accepted', requestId, submission: result.kind, ...result.reply, messageKey,
        messageParams: { code: result.reply.reason || result.reply.code || result.reply.result || 'unknown', runId: result.reply.currentRunId || 'unknown' },
        message: `Restart ${result.reply.result || result.reply.code || result.reply.reason}; old-run completion and new Origin readiness are separate.` };
    }
    const notSubmitted = result.kind === 'connect_failed' || (result.kind === 'deadline_exceeded' && !result.sent);
    let completion = 'unknown';
    if (!notSubmitted) { try { completion = await lookupRestartRequest(requestId, { deadlineAt }); } catch {} }
    if (completion === 'deadline_exceeded') completion = 'unknown';
    return { ok: false, requestId, submission: notSubmitted ? 'not_submitted' : 'unknown', completion, error: result.kind, messageKey: notSubmitted ? 'result.restart_not_submitted' : 'result.restart_unknown' };
  }
  if (action === 'switch-mode') {
    if (!['single', 'multi'].includes(body?.mode)) return { ok: false, error: 'INVALID_MODE', messageKey: 'result.invalid_mode' };
    const result = await command('zylos', ['session-mode', 'switch', body.mode, '--json'], { timeout: 30000 });
    const unchanged = result.ok && result.data?.result === 'noop';
    return { ...result, messageKey: result.ok ? (unchanged ? 'result.mode_switch_unchanged' : 'result.mode_switch_accepted')
      : (result.unknown || result.error?.persisted === null) ? 'result.mode_switch_unknown' : 'result.mode_switch_rejected',
      messageParams: { value: body.mode, code: result.error?.code || 'unknown' } };
  }
  if (action === 'switch-runtime') {
    if (!SUPPORTED_RUNTIMES.includes(body?.runtime)) return { ok: false, error: 'INVALID_RUNTIME', messageKey: 'result.invalid_runtime' };
    const args = ['runtime', body.runtime, '--json', '--no-wait'];
    if (body.confirmed === true) args.push('--yes');
    let timeout = SWITCH_TIMEOUT_MS;
    if (runtimeInstallPolicy(body.runtime) === 'whenUsed') {
      const getRuntime = runtimeFor ?? (await loadCoreModule('runtime/index.js')).getRuntime;
      const runtime = await getRuntime(body.runtime);
      if (runtime.identity.findExecutable() === null) timeout += INSTALL_TIMEOUT_MS;
    }
    const result = await run('zylos', args, { timeout });
    const saved = result.ok && result.data?.result === 'saved';
    if (saved) waitForDashboardRestarts(result.data, result.data.sessionMode, log);
    const unchanged = result.ok && result.data?.result === 'unchanged';
    return { ...result, messageKey: saved ? 'result.runtime_saved' : unchanged ? 'result.runtime_unchanged'
      : result.error?.code === 'CONFIRMATION_REQUIRED' ? 'wb.settings.runtimeConfirmationRequired'
      : result.unknown || result.error?.persisted === null ? 'result.runtime_unknown' : null,
      messageParams: { value: body.runtime } };
  }
  return { ok: false, error: 'UNKNOWN_ACTION', messageKey: 'result.unknown_action' };
}
