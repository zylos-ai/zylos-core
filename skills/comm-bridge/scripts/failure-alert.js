import { messageForFailureAlert } from './failure-receipt-template.js';
import { replyEndpoint } from './dashboard-endpoint.js';

const REPLY_WAIT_MS = 5 * 60 * 1000;

/** Best-effort owner alerts after a terminal failure commits. */
export function createFailureAlertSender({ db, notifyOwner, log, now = Date.now }) {
  const pending = new Set();
  let stopped = false;

  async function notify(record, audience) {
    const claim = db.reserveStatusNoticeCooldown({
      cooldownKey: 'delivery_failure:' + JSON.stringify([record.session_group, record.reason, audience]),
      channel: 'dashboard', endpoint: 'origin', statusType: 'unavailable', reason: record.reason,
      ttl: 600, now: Math.floor(now() / 1000),
    });
    // The notifier handles suppressed ops notices. There is no send retry.
    if (!claim.suppressed) await notifyOwner(messageForFailureAlert(record), audience);
  }

  function timedAudience(record, pastedAt) {
    if (!record.endpoint_id) return 'ops';
    try {
      return db.hasDeliveredOutboundTo(record.channel, replyEndpoint(record), Math.floor(pastedAt / 1000))
        ? 'ops' : 'user';
    } catch (error) {
      log(error);
      return 'user';
    }
  }

  return {
    send(row, reason, pastedAt) {
      void Promise.resolve().then(() => {
        if (stopped) return;
        const source = typeof row === 'number' ? db.getConversationsByRange(row, row)[0] : row;
        if (!source || source.channel === 'internal' || source.delivery_action === 'failure_receipt') return;
        const record = { ...source, reason };
        if (reason !== 'delivery_unverified' || pastedAt == null) return notify(record, 'user');

        // Pending checks are in memory and are lost on Router restart.
        const timer = setTimeout(() => {
          pending.delete(timer);
          if (!stopped) void notify(record, timedAudience(record, pastedAt)).catch(log);
        }, REPLY_WAIT_MS);
        timer.unref();
        pending.add(timer);
      }).catch(log);
    },
    stop() {
      stopped = true;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    },
  };
}
