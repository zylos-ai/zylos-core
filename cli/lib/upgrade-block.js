import fs from 'node:fs';
import path from 'node:path';
import { ZYLOS_DIR } from './config.js';
import { RestartRequestStore } from '../../skills/activity-monitor/scripts/restart-request-store.js';

function unreadable(cause) {
  return Object.assign(new Error('Cannot verify Core upgrade state. Retry when the state is readable.', { cause }), {
    code: 'UPGRADE_STATE_UNREADABLE', persisted: [],
  });
}

export function readUpgradeBlock({ zylosDir = ZYLOS_DIR, lstat = fs.lstatSync } = {}) {
  try {
    lstat(path.join(zylosDir, '.zylos', 'upgrade', 'active.json'));
    return { blocked: true, phase: 'install' };
  } catch (error) {
    if (error.code !== 'ENOENT') throw unreadable(error);
  }
  let rows;
  try {
    rows = new RestartRequestStore({ file: path.join(zylosDir, 'activity-monitor', 'restart-requests.json') }).read();
  } catch (error) {
    throw unreadable(error);
  }
  const upgrades = rows.filter(row => row.reason === 'upgrade');
  if (upgrades.length) {
    return { blocked: true, phase: 'restart', waiting: new Set(upgrades.flatMap(row => row.runIds)).size };
  }
  return { blocked: false };
}

export function assertNoUpgrade(options) {
  const state = readUpgradeBlock(options);
  if (!state.blocked) return;
  const message = state.phase === 'install'
    ? 'Core upgrade is installing. Retry after it finishes.'
    : `Core upgrade is waiting for ${state.waiting} session(s) to restart. Retry after it finishes.`;
  throw Object.assign(new Error(message), { code: 'UPGRADE_IN_PROGRESS', persisted: [], phase: state.phase,
    ...(state.waiting !== undefined && { waiting: state.waiting }), });
}

export function upgradeErrorDetails({ phase, waiting }) {
  return {
    ...(phase !== undefined && { phase }),
    ...(waiting !== undefined && { waiting }),
  };
}

export function restartRejectedByUpgrade(result) {
  return result.groups.some(group => group.restart?.reason === 'restart_all_pending');
}

export const SAVED_DURING_UPGRADE = 'Configuration was saved, but Core upgrade is in progress. Some sessions may not have switched. Restart sessions after the upgrade finishes.';
export const UPDATED_DURING_UPGRADE = 'Runtime CLI was updated, but Core upgrade is in progress. Some sessions may not have restarted. Restart sessions after the upgrade finishes.';
