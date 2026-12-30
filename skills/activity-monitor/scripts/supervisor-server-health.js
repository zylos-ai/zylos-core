import { renderProgramNotice } from '../../comm-bridge/scripts/notice-language.js';
import { OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../comm-bridge/scripts/c4-owner-alert.js';

/** Where alerts go when the owner has set no other destination: the pinned Origin conversation in Dashboard. */
export const DEFAULT_ALERT_DESTINATION = Object.freeze({ channel: 'dashboard', endpoint: 'origin' });

/** An unavailable tmux server is unknown, never evidence of process exit.
 * Alert periodically until tmux observations succeed; do not terminate it.
 */
export class SupervisorServerHealth {
  constructor({ now = Date.now, readAlertTarget = () => null,
    readOpsToTarget = () => false, sendAlert,
    log = () => {} } = {}) {
    Object.assign(this, { now, readAlertTarget, readOpsToTarget, sendAlert, log });
    this.episodes = new Map();
  }
  observeSuccess({ socketKey = 'default' } = {}) {
    this.episodes.delete(socketKey);
    return { status: 'observable' };
  }
  observeFailure({ socketKey = 'default', error }) {
    if (error?.code !== 'TMUX_UNAVAILABLE') throw error;
    if (!this.episodes.has(socketKey)) this.episodes.set(socketKey, { since: this.now(), lastAlert: null });
    return { status: 'unavailable' };
  }
  /** Routes system notices by audience and falls back to Origin after a definite failure. */
  async notify(message, { reportUnknown = false, audience = 'ops' } = {}) {
    let useTarget = audience === 'user';
    if (!useTarget) {
      try { useTarget = (await this.readOpsToTarget()) === true; } catch { /* Leave operational alerts off. */ }
      if (!useTarget) {
        this.log(`Operational alert skipped because ops_alerts_to_target is off: ${JSON.stringify(message)}`);
        return OPS_NOTICE_OFF;
      }
    }
    let target;
    try { target = await this.readAlertTarget(); } catch { /* Use Origin. */ }
    const valid = target && typeof target.channel === 'string' && target.channel && typeof target.endpoint === 'string' && target.endpoint;
    const isOrigin = target?.channel === DEFAULT_ALERT_DESTINATION.channel &&
      target.endpoint === DEFAULT_ALERT_DESTINATION.endpoint;
    const destinations = valid ? [target] : [];
    if (!isOrigin) destinations.push({ ...DEFAULT_ALERT_DESTINATION });
    for (const destination of destinations) {
      try {
        if (await this.sendAlert(destination, message) !== false) return true;
      } catch (error) {
        this.log(error);
        if (error?.code === OWNER_NOTICE_SEND_UNKNOWN) {
          if (reportUnknown) throw error;
          return false;
        }
      }
    }
    return false;
  }
  async advance({ socketKey = 'default' } = {}) {
    const episode = this.episodes.get(socketKey);
    if (!episode) return { status: 'observable' };
    const now = this.now();
    // First alert after 60 seconds, then at most once every thirty minutes.
    if (now - episode.since >= 60000 && (episode.lastAlert === null || now - episode.lastAlert >= 1800000)) {
      episode.lastAlert = now;
      const seconds = Math.floor((now - episode.since) / 1000);
      await this.notify(renderProgramNotice({
        zh: `已连续 ${seconds} 秒无法观测 tmux，会话状态仍待确认。`,
        en: `tmux observation has been unavailable for ${seconds} seconds. Sessions remain unconfirmed.`,
      }, { legacy: ['en'] }), { audience: 'ops' });
    }
    return { status: 'unavailable' };
  }
}
