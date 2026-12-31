import { toolPath, shellTool } from '../../skills/comm-bridge/scripts/tool-paths.js';
import { readSessionMode } from '../lib/config.js';
import { collectStatus } from '../lib/status-view.js';
import { describeOrigin, formatOriginDescription } from '../lib/origin-presence.js';
/**
 * Attach to the active runtime's tmux session with a detach hint.
 */

import { execSync, execFileSync } from 'node:child_process';
import { bold } from '../lib/colors.js';
import { resolveCliSession } from '../lib/cli-session.js';
import { tmuxSessionTarget } from '../lib/session-group-paths.js';
import { TMUX_COMMAND as C, TMUX_FORMAT as F } from '../lib/runtime/tmux-protocol.js';
import { tmuxClientArgs, tmuxClientEnvironment, isTmuxDirectoryError } from '../lib/runtime/tmux-client-args.js';

export async function attachCommand({ resolve = resolveCliSession, exec = execFileSync, collect = collectStatus } = {}) {
  const { sessionGroup, live, runtime } = await resolve();
  const SESSION = tmuxSessionTarget(live.tmuxName);
  const RUNTIME_LABEL = runtime;
  // Check if tmux session exists
  try {
    exec(toolPath('tmux'), [...tmuxClientArgs({ utf8: false }), C.hasSession, '-t', SESSION], { stdio: 'pipe' });
  } catch (error) {
    if (isTmuxDirectoryError(error)) throw error;
    const nativeSingle = sessionGroup == null && readSessionMode().mode === 'single';
    if (sessionGroup != null || nativeSingle) {
      if (sessionGroup === 'origin' || nativeSingle) {
        const data = await collect();
        const target = data.originHealthTarget;
        const targetRuntime = target?.runtime ?? runtime;
        const description = describeOrigin({
          ...data, targetRuntime, originCredential: target?.credential, originHealth: target?.record ?? null,
          nowSec: Math.floor(data.readAt / 1000),
        });
        console.error(formatOriginDescription(description, targetRuntime, data.originNeed) ?? `Origin session: ${description.state}.`);
      } else {
        console.error(`No active session for ${sessionGroup}. Group sessions start when a message for the group arrives.`);
      }
      process.exit(1);
      return;
    }
    // No tmux session — check why and give appropriate advice
    let pm2Running = false;
    try {
      const pm2Out = execSync(`${shellTool('pm2')} jlist 2>/dev/null`, { encoding: 'utf8' });
      const procs = JSON.parse(pm2Out);
      pm2Running = procs.some(p => p.name === 'activity-monitor' && p.pm2_env?.status === 'online');
    } catch {}

    if (pm2Running) {
      console.error(`No active ${RUNTIME_LABEL} session yet. Activity monitor is running — ${RUNTIME_LABEL} should start shortly.`);
      console.error(`  Check status: ${bold('zylos status')}`);
    } else {
      console.error(`No active ${RUNTIME_LABEL} session found.`);
      console.error(`  First time? Run ${bold('zylos init')}`);
      console.error(`  Otherwise:  Run ${bold('zylos start')}`);
    }
    process.exit(1);
  }

  // Show detach hint inside tmux for 3 seconds on attach
  try {
    exec(toolPath('tmux'), [...tmuxClientArgs({ utf8: false }), C.setHook, '-t', `${SESSION}:`, 'client-attached', F.detachHint], { stdio: 'pipe' });
  } catch (error) { if (isTmuxDirectoryError(error)) throw error; console.error(`Detach hint unavailable: ${error.message}`); }

  // Attach — hands over terminal to tmux
  try {
    exec(toolPath('tmux'), [...tmuxClientArgs({ utf8: false }), C.attach, '-t', SESSION], { stdio: 'inherit', env: tmuxClientEnvironment() });
  } catch (error) {
    if (isTmuxDirectoryError(error)) throw error;
    // Normal exit when detaching
  }
}
