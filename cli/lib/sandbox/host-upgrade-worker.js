import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAutomaticHostUpgrade } from '../../commands/component.js';
import { loadComponents } from '../components.js';
import { ZYLOS_DIR } from '../config.js';
import { isLocalComponentSource } from '../upgrade.js';
import { notifyComponentUpgradeFailure } from '../upgrade-failure.js';
import { notifyComponentUpgradeSuccess } from '../upgrade-success.js';
import { prepareUpstreams, withUpstreamSnapshot } from '../upstreams.js';
import { authorizeHostUpgrade } from './host-upgrade-request.js';

function logNoticeFailure(message) {
  // The detached worker has no stderr consumer.
  try {
    fs.appendFileSync(path.join(ZYLOS_DIR, 'activity-monitor', 'activity.log'), `[${new Date().toISOString()}] ${message}\n`);
  } catch { /* best effort */ }
}

export async function runHostUpgradeWorker(component, {
  notify = notifyComponentUpgradeFailure,
  notifySuccess = notice => notifyComponentUpgradeSuccess(notice, { log: logNoticeFailure }),
  upgrade = runAutomaticHostUpgrade,
} = {}) {
  let current;
  let result;
  try {
    const registration = loadComponents()[component];
    current = registration?.version;
    authorizeHostUpgrade(component);
    const source = registration?.source;
    const run = () => upgrade(component);
    result = isLocalComponentSource(source) || source?.type === 'git'
      ? await run()
      : await withUpstreamSnapshot(await prepareUpstreams(), run);
  } catch (error) {
    result = { success: false, error: error?.code };
  }
  if (result.success) {
    if (result.to) {
      try {
        await notifySuccess({ name: component, current: result.from ?? current, latest: result.to });
      } catch {
        logNoticeFailure('Host upgrade success notification failed');
      }
    }
    return result;
  }
  if (result.error === 'UPGRADE_IN_PROGRESS') return result;

  current = result.from ?? result.current ?? current;
  const steps = result.rollback?.steps ?? [];
  const rollback = !result.rollback?.performed ? 'none'
    : steps.some(step => !step.success) ? 'failed' : 'succeeded';
  const filesRestored = steps.some(step => step.action === 'restore_files' && step.success);
  const hookFailed = steps.some(step => step.action === 'rollback_hook' && !step.success);
  const failedStep = result.steps?.find(step => step.status === 'failed');
  try {
    await notify({
      name: component, current, latest: result.latest, host: true,
      code: failedStep?.name ?? (result.failedStep === 0 ? 'UPGRADE_PREFLIGHT_FAILED' : result.error)
        ?? 'COMPONENT_UPGRADE_FAILED',
      rollback, rollbackDetail: filesRestored && hookFailed ? 'hook_failed' : undefined,
      restoredVersion: rollback === 'succeeded' ? current : undefined,
    });
  } catch {
    console.error('Host upgrade failure notification failed');
  }
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await runHostUpgradeWorker(process.argv[2]);
  if (!result.success) process.exitCode = 1;
}
